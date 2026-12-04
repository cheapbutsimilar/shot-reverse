/**
 * The analysis pipeline: probe → cut detection → per-shot motion, framing,
 * colour and rhythm → optional vision pass.
 *
 * Three ffmpeg decodes are involved. Two run concurrently and are tiny (scene
 * scores, and a 48x27 thumbnail stream at the native frame rate that feeds the
 * frame-difference cut fallback and the koma analysis). The third streams
 * downscaled RGB at up to 12 fps through sharp for motion, framing and colour.
 */
import sharp from "sharp";
import { colorStats, describeLighting, extractPalette, kmeansLab, labToHex, rgbBufferToLab, rgbToHex } from "./color.js";
import { cutsToShots, detectDiffCuts, mergeCuts } from "./cuts.js";
import { ShotReverseError } from "./errors.js";
import { detectSceneScores, extractJpeg, probe, streamRawFrames } from "./ffmpeg.js";
import { analyzeFraming } from "./framing.js";
import { estimatePairMotion, summarizeShotMotion, type PairMotion } from "./motion.js";
import { aggregateKoma, analyzeCutRhythm, analyzeKoma, movedFlags } from "./rhythm.js";
import type { AnalysisResult, ColorScriptEntry, ShotRecord, VisionMode } from "./types.js";
import { formatTimecode, round } from "./util.js";
import { resolveVisionAdapter, type VisionAdapter } from "./vision.js";

export interface AnalyzeOptions {
  /** Shots shorter than this many seconds are merged into a neighbour. Default 0.4. */
  minShot?: number;
  /** Upper bound on the number of shots. Default 60. */
  maxShots?: number;
  /** "auto" uses a vision adapter when an API key is configured; "off" never does. Default "auto". */
  vision?: VisionMode;
  /** Explicit adapter; takes precedence over `vision` and the environment. Pass null to force offline. */
  visionAdapter?: VisionAdapter | null;
  /** Frames per second sampled for motion / colour analysis. Default 12. */
  analysisFps?: number;
  /** Progress messages, e.g. for a CLI spinner. */
  onProgress?: (message: string) => void;
}

export const DEFAULTS = {
  minShot: 0.4,
  maxShots: 60,
  analysisFps: 12,
  /** Cap on analysed frames; longer clips are sampled more sparsely. */
  maxAnalysisFrames: 3600,
  thumbWidth: 48,
  thumbHeight: 27,
  /** Longest side, in pixels, of the gray frames used for motion and framing. */
  motionSide: 128,
} as const;

interface AnalysisFrame {
  time: number;
  gray: Uint8Array;
  rgb: Uint8Array;
}

function even(v: number, min: number): number {
  const r = Math.max(min, Math.round(v));
  return r % 2 === 0 ? r : r + 1;
}

function pick<T>(items: T[], count: number): T[] {
  if (items.length <= count) return items;
  const out: T[] = [];
  for (let i = 0; i < count; i++) out.push(items[Math.round(((i + 0.5) / count) * items.length - 0.5)]);
  return out;
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

export async function analyzeVideo(file: string, options: AnalyzeOptions = {}): Promise<AnalysisResult> {
  const minShot = options.minShot ?? DEFAULTS.minShot;
  const maxShots = options.maxShots ?? DEFAULTS.maxShots;
  if (!(minShot >= 0) || !Number.isFinite(minShot)) throw new ShotReverseError("USAGE", "--min-shot must be a non-negative number of seconds.");
  if (!Number.isInteger(maxShots) || maxShots < 1) throw new ShotReverseError("USAGE", "--max-shots must be a positive integer.");
  const progress = options.onProgress ?? (() => undefined);
  const warnings: string[] = [];

  progress("probing");
  const probed = await probe(file);
  const source = { ...probed.source };
  const fps = source.fps;

  // Pass 1 (concurrent): ffmpeg scene scores + native-rate thumbnail differences.
  progress("detecting cuts");
  const tw = DEFAULTS.thumbWidth;
  const th = DEFAULTS.thumbHeight;
  const mad: number[] = [];
  const changed: number[] = [];
  let previousThumb: Buffer | null = null;
  const thumbPass = streamRawFrames(
    source.path,
    { filter: `scale=${tw}:${th}:flags=area`, pixelFormat: "rgb24", width: tw, height: th, passthrough: true },
    (frame) => {
      if (!previousThumb) {
        mad.push(0);
        changed.push(0);
      } else {
        let sum = 0;
        let moved = 0;
        for (let i = 0; i < frame.length; i += 3) {
          const dr = Math.abs(frame[i] - previousThumb[i]);
          const dg = Math.abs(frame[i + 1] - previousThumb[i + 1]);
          const db = Math.abs(frame[i + 2] - previousThumb[i + 2]);
          sum += dr + dg + db;
          if (dr > 6 || dg > 6 || db > 6) moved++;
        }
        mad.push(sum / frame.length);
        changed.push(moved / (frame.length / 3));
      }
      previousThumb = frame;
    },
  );
  const scenePass = detectSceneScores(source.path, 0.1, probed.startTime).catch((err) => {
    // The scene filter is optional: the frame-difference detector covers for it.
    if (err instanceof ShotReverseError && err.code === "FFMPEG_MISSING") throw err;
    warnings.push(`ffmpeg scene detection failed (${(err as Error).message}); using frame differences only.`);
    return [];
  });
  const [frameCount, sceneScores] = await Promise.all([thumbPass, scenePass]);

  source.frameCount = frameCount;
  source.duration = round(frameCount / fps, 4);
  const duration = source.duration;

  const diffCuts = detectDiffCuts(mad, fps);
  const cuts = mergeCuts(sceneScores, diffCuts, {
    duration,
    minShot,
    maxShots,
    tolerance: Math.max(0.085, 1.5 / fps),
  });
  const spans = cutsToShots(cuts, frameCount, fps);

  // Pass 2: analysis frames through sharp.
  progress("analysing frames");
  const aspect = probed.displayWidth / probed.displayHeight;
  const side = DEFAULTS.motionSide;
  const mw = aspect >= 1 ? side : even(side * aspect, 16);
  const mh = aspect >= 1 ? even(side / aspect, 16) : side;
  const aw = mw * 2;
  const ah = mh * 2;
  const pw = mw / 2;
  const ph = mh / 2;
  const requestedFps = options.analysisFps ?? DEFAULTS.analysisFps;
  const analysisFps = Math.max(0.5, Math.min(requestedFps, fps, DEFAULTS.maxAnalysisFrames / Math.max(duration, 0.001)));
  if (analysisFps < Math.min(requestedFps, fps) - 1e-6) {
    warnings.push(`Long clip: motion and colour were sampled at ${round(analysisFps, 2)} fps instead of ${Math.min(requestedFps, fps)} fps.`);
  }

  const frames: AnalysisFrame[] = [];
  await streamRawFrames(
    source.path,
    { filter: `fps=${analysisFps.toFixed(4)},scale=${aw}:${ah}:flags=bilinear`, pixelFormat: "rgb24", width: aw, height: ah },
    async (frame, index) => {
      const image = sharp(frame, { raw: { width: aw, height: ah, channels: 3 } });
      const [gray, small] = await Promise.all([
        image.clone().resize(mw, mh, { fit: "fill", kernel: "cubic" }).greyscale().raw().toBuffer({ resolveWithObject: true }),
        image.clone().resize(pw, ph, { fit: "fill", kernel: "cubic" }).raw().toBuffer({ resolveWithObject: true }),
      ]);
      let grayData: Uint8Array = gray.data;
      if (gray.info.channels !== 1) {
        const step = gray.info.channels;
        const single = new Uint8Array(mw * mh);
        for (let i = 0; i < single.length; i++) single[i] = gray.data[i * step];
        grayData = single;
      }
      frames.push({ time: index / analysisFps, gray: grayData, rgb: small.data });
    },
  );

  progress("measuring shots");
  const cell = 8;
  const gridCells = Math.ceil(mw / cell) * Math.ceil(mh / cell);
  const longGap = Math.max(2, Math.round(analysisFps / 3));
  const cutRhythm = analyzeCutRhythm(spans, duration);
  const guard = 0.5 / fps + 1e-6;

  const shots: ShotRecord[] = spans.map((span, i) => {
    let shotFrames = frames.filter((f) => f.time >= span.in + guard && f.time < span.out - guard);
    if (shotFrames.length === 0 && frames.length > 0) {
      const mid = (span.in + span.out) / 2;
      shotFrames = [frames.reduce((best, f) => (Math.abs(f.time - mid) < Math.abs(best.time - mid) ? f : best), frames[0])];
    }

    const heat = new Float32Array(gridCells);
    const consecutive: PairMotion[] = [];
    for (let k = 1; k < shotFrames.length; k++) {
      consecutive.push(estimatePairMotion(shotFrames[k - 1].gray, shotFrames[k].gray, mw, mh, { heat, heatCell: cell }));
    }
    const long: PairMotion[] = [];
    for (let k = 0; k + longGap < shotFrames.length; k += 2) {
      long.push(estimatePairMotion(shotFrames[k].gray, shotFrames[k + longGap].gray, mw, mh));
    }
    const motion = summarizeShotMotion({ consecutive, long, longGap, fps: analysisFps, width: mw, height: mh });

    const framing = analyzeFraming({
      frames: pick(shotFrames, 3),
      grayWidth: mw,
      grayHeight: mh,
      rgbWidth: pw,
      rgbHeight: ph,
      motionHeat: motion.label === "static" ? heat : null,
      motion,
      cell,
    });

    const colourFrames = pick(shotFrames, 8).map((f) => f.rgb);
    const palette = extractPalette(colourFrames, 5);
    const lighting = describeLighting(colourFrames, pw, ph, palette);

    const koma = analyzeKoma(movedFlags(mad, changed, span.inFrame, span.outFrame), fps, span.inFrame);
    const beat = cutRhythm.perShot[i];
    const durationSeconds = round(span.out - span.in, 4);

    return {
      id: `s${String(i + 1).padStart(3, "0")}`,
      index: i,
      in: span.in,
      out: span.out,
      duration: durationSeconds,
      inFrame: span.inFrame,
      outFrame: span.outFrame,
      inTimecode: formatTimecode(span.inFrame, fps),
      outTimecode: formatTimecode(span.outFrame, fps),
      inConfidence: span.inConfidence,
      outConfidence: span.outConfidence,
      confidence: round(Math.min(span.inConfidence, span.outConfidence)),
      cutSources: span.sources,
      motion,
      framing,
      palette,
      lighting,
      rhythm: {
        duration: durationSeconds,
        frames: span.outFrame - span.inFrame,
        beats: beat.beats,
        onGrid: beat.onGrid,
        deviation: beat.deviation,
        isBreak: beat.isBreak,
        breakKind: beat.breakKind,
        koma,
      },
    };
  });

  // Colour script: evenly spaced samples inside every shot, in clip order.
  const step = Math.max(0.5, duration / 120);
  const colorScript: ColorScriptEntry[] = [];
  for (const shot of shots) {
    const samples = Math.max(1, Math.round(shot.duration / step));
    for (let s = 0; s < samples; s++) {
      const time = shot.in + ((s + 0.5) / samples) * shot.duration;
      if (frames.length === 0) break;
      const frame = frames.reduce((best, f) => (Math.abs(f.time - time) < Math.abs(best.time - time) ? f : best), frames[0]);
      const stats = colorStats([frame.rgb]);
      const clusters = kmeansLab(rgbBufferToLab(frame.rgb), 3, { seed: 7 });
      colorScript.push({
        time: round(time, 3),
        shotIndex: shot.index,
        dominant: clusters.length ? labToHex(clusters[0].lab) : rgbToHex(...stats.meanRgb),
        average: rgbToHex(...stats.meanRgb),
        brightness: stats.brightness,
        saturation: stats.saturation,
        temperature: stats.temperature,
      });
    }
  }

  const { perShot: _perShot, ...clipCuts } = cutRhythm;
  const rhythm = {
    ...clipCuts,
    koma: aggregateKoma(shots.map((s) => ({ koma: s.rhythm.koma, frames: s.rhythm.frames }))),
  };

  // Optional vision pass.
  const adapter =
    options.visionAdapter !== undefined ? options.visionAdapter : resolveVisionAdapter(options.vision ?? "auto");
  let visionUsed = false;
  if (adapter) {
    progress(`describing shots with ${adapter.name}`);
    let failures = 0;
    await mapLimit(shots, 3, async (shot) => {
      if (failures >= 3) return;
      try {
        const times = shot.duration > 1.5 ? [0.15, 0.5, 0.85] : [0.5];
        const stills = await Promise.all(
          times.map(async (p) => {
            const time = shot.in + p * shot.duration;
            return { jpeg: await extractJpeg(source.path, time), time };
          }),
        );
        const description = await adapter.describeShot({
          frames: stills,
          shotIndex: shot.index,
          duration: shot.duration,
          hints: { cameraMove: shot.motion.label, shotSize: shot.framing.shotSize, angle: shot.framing.angle },
        });
        shot.vision = description;
        if (description.shotSize || description.angle) {
          if (description.shotSize) shot.framing.shotSize = description.shotSize;
          if (description.angle) shot.framing.angle = description.angle;
          shot.framing.source = "vision";
        }
        visionUsed = true;
      } catch (err) {
        failures++;
        const message = err instanceof Error ? err.message : String(err);
        warnings.push(`Vision skipped for shot ${shot.index + 1}: ${message}`);
        if (failures === 3) warnings.push("Vision adapter failed repeatedly; remaining shots use heuristics only.");
      }
    });
  }

  return {
    source,
    shots,
    rhythm,
    colorScript,
    vision: { used: visionUsed, adapter: adapter ? adapter.name : null },
    warnings,
  };
}
