import type { AnalysisResult, ShotRecord } from "../src/types.js";

type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] };

function merge<T>(base: T, patch: DeepPartial<T> | undefined): T {
  if (!patch) return base;
  const out: any = Array.isArray(base) ? [...(base as any)] : { ...(base as any) };
  for (const [key, value] of Object.entries(patch)) {
    const current = (base as any)[key];
    out[key] =
      value && typeof value === "object" && !Array.isArray(value) && current && typeof current === "object"
        ? merge(current, value as any)
        : value;
  }
  return out;
}

/** A plausible shot record: a slow pan right over a warm, mid-key medium shot. */
export function makeShot(patch?: DeepPartial<ShotRecord>): ShotRecord {
  const base: ShotRecord = {
    id: "s001",
    index: 0,
    in: 0,
    out: 6,
    duration: 6,
    inFrame: 0,
    outFrame: 144,
    inTimecode: "00:00:00:00",
    outTimecode: "00:00:06:00",
    inConfidence: 1,
    outConfidence: 0.9,
    confidence: 0.9,
    cutSources: [],
    motion: {
      label: "pan-right",
      secondary: [],
      pan: 0.08,
      tilt: 0,
      zoom: 0,
      shake: 0.05,
      subject: 0.3,
      subjectDirection: "right",
      parallax: 0.1,
      energy: 0.2,
      confidence: 0.9,
      raw: { panSpeed: 0.08, tiltSpeed: 0, zoomRate: 0, jitter: 0.0004, pairs: 70, validPairs: 70 },
    },
    framing: {
      shotSize: "MS",
      angle: "eye-level",
      focalClass: "normal",
      focalLengthMm: [35, 50],
      depthOfField: "medium",
      composition: ["rule of thirds (left third)", "balanced headroom"],
      subjectBox: { x: 0.2, y: 0.1, w: 0.3, h: 0.6 },
      subjectCentroid: { x: 0.34, y: 0.45 },
      headroom: 0.1,
      symmetry: 0.4,
      confidence: { shotSize: 0.45, angle: 0.4, focal: 0.35 },
      cues: { focusSpread: 0.5, subjectArea: 0.18, horizon: null, parallax: 0.1 },
      source: "heuristic",
    },
    palette: {
      colors: [
        { hex: "#c9763a", name: "orange", weight: 0.5, lab: [58, 28, 45] },
        { hex: "#0a3d4f", name: "deep cyan", weight: 0.3, lab: [24, -9, -15] },
        { hex: "#222222", name: "charcoal", weight: 0.2, lab: [13, 0, 0] },
      ],
      saturation: 0.35,
      temperature: 0.4,
      temperatureLabel: "warm",
      kelvin: 4200,
      contrast: 0.55,
      brightness: 0.45,
    },
    lighting: {
      key: "mid-key",
      quality: "medium",
      direction: "left",
      description: "mid-key lighting, moderate contrast, warm cast, key light from frame left",
    },
    rhythm: {
      duration: 6,
      frames: 144,
      beats: null,
      onGrid: null,
      deviation: 1,
      isBreak: false,
      breakKind: null,
      koma: {
        cadence: "on 1s",
        grid: { ones: 1, twos: 0, threes: 0, holds: 0 },
        drawingsPerSecond: 24,
        heldRatio: 0,
        breaks: [],
      },
    },
  };
  return merge(base, patch);
}

export function makeResult(shots: ShotRecord[] = [makeShot()]): AnalysisResult {
  const duration = shots.length ? shots[shots.length - 1].out : 0;
  return {
    source: {
      file: "fixture.mp4",
      path: "/tmp/fixture.mp4",
      container: "mp4",
      codec: "h264",
      width: 1920,
      height: 1080,
      aspectRatio: "16:9",
      fps: 24,
      duration,
      frameCount: Math.round(duration * 24),
      hasAudio: false,
      rotation: 0,
      sizeBytes: 1000,
    },
    shots,
    rhythm: {
      shotCount: shots.length,
      cutCount: Math.max(0, shots.length - 1),
      cutsPerSecond: duration ? (shots.length - 1) / duration : 0,
      cutsPerMinute: duration ? ((shots.length - 1) / duration) * 60 : 0,
      averageShotLength: shots.length ? duration / shots.length : 0,
      medianShotLength: shots.length ? duration / shots.length : 0,
      minShotLength: 0,
      maxShotLength: duration,
      variation: 0,
      cadence: "single take",
      beat: null,
      shotLengths: shots.map((s) => s.duration),
      breaks: [],
      koma: { cadence: "on 1s", grid: { ones: 1, twos: 0, threes: 0, holds: 0 }, drawingsPerSecond: 24 },
    },
    colorScript: shots.map((s) => ({
      time: (s.in + s.out) / 2,
      shotIndex: s.index,
      dominant: s.palette.colors[0].hex,
      average: s.palette.colors[0].hex,
      brightness: s.palette.brightness,
      saturation: s.palette.saturation,
      temperature: s.palette.temperature,
    })),
    vision: { used: false, adapter: null },
    warnings: [],
  };
}
