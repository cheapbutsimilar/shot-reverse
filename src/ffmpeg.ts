/**
 * Thin ffmpeg / ffprobe wrappers built on child_process. No shell is involved:
 * arguments are passed as an array, so paths with spaces or quotes are safe.
 */
import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import path from "node:path";
import { ShotReverseError } from "./errors.js";
import type { SourceInfo } from "./types.js";
import { aspectLabel } from "./util.js";

export function ffmpegBin(): string {
  return process.env.SHOT_REVERSE_FFMPEG || "ffmpeg";
}

export function ffprobeBin(): string {
  return process.env.SHOT_REVERSE_FFPROBE || "ffprobe";
}

interface RunResult {
  code: number;
  stdout: Buffer;
  stderr: string;
}

function missingBinary(bin: string, cause: unknown): ShotReverseError {
  return new ShotReverseError("FFMPEG_MISSING", `Could not run "${bin}".`, {
    hint:
      "Install ffmpeg (which ships ffprobe) and make sure it is on PATH, " +
      "or point SHOT_REVERSE_FFMPEG / SHOT_REVERSE_FFPROBE at the binaries.",
    cause,
  });
}

function isSpawnMissing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "EACCES" || code === "ENOTDIR";
}

function run(bin: string, args: string[]): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => out.push(c));
    child.stderr.on("data", (c: Buffer) => {
      if (stderr.length < 64_000) stderr += c.toString("utf8");
    });
    child.on("error", (err) => reject(isSpawnMissing(err) ? missingBinary(bin, err) : err));
    child.on("close", (code) => resolve({ code: code ?? 1, stdout: Buffer.concat(out), stderr }));
  });
}

let versionCache: { key: string; value: Promise<{ major: number; minor: number }> } | null = null;

/** Verifies both binaries start, and reports the ffmpeg version (0.0 if unparseable). */
export function ensureFfmpeg(): Promise<{ major: number; minor: number }> {
  const key = `${ffmpegBin()}\n${ffprobeBin()}`;
  if (versionCache?.key === key) return versionCache.value;
  const value = (async () => {
    const [ff, probe] = await Promise.all([run(ffmpegBin(), ["-version"]), run(ffprobeBin(), ["-version"])]);
    if (ff.code !== 0) throw missingBinary(ffmpegBin(), ff.stderr);
    if (probe.code !== 0) throw missingBinary(ffprobeBin(), probe.stderr);
    const m = /ffmpeg version n?(\d+)\.(\d+)/i.exec(ff.stdout.toString("utf8"));
    // Git builds ("N-1234-g…") have no dotted version; treat them as current.
    return m ? { major: Number(m[1]), minor: Number(m[2]) } : { major: 99, minor: 0 };
  })();
  versionCache = { key, value };
  value.catch(() => {
    if (versionCache?.value === value) versionCache = null;
  });
  return value;
}

const UNSUPPORTED_PATTERN =
  /decoder .*not found|unknown decoder|no decoder|not currently supported|invalid data found|could not find codec parameters|moov atom not found|unsupported codec|does not contain any stream|unknown format|error opening input/i;

function lastLine(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return lines[lines.length - 1] ?? "";
}

function parseRate(rate: unknown): number {
  if (typeof rate !== "string") return NaN;
  const [n, d] = rate.split("/").map(Number);
  if (!Number.isFinite(n)) return NaN;
  if (d === undefined) return n;
  return d > 0 ? n / d : NaN;
}

export interface ProbeResult {
  source: SourceInfo;
  /** Display dimensions after rotation and pixel aspect ratio. */
  displayWidth: number;
  displayHeight: number;
  startTime: number;
}

/** Reads container and stream metadata. Throws INPUT_NOT_FOUND / UNSUPPORTED_CODEC. */
export async function probe(file: string): Promise<ProbeResult> {
  const resolved = path.resolve(file);
  let sizeBytes = 0;
  try {
    const st = await stat(resolved);
    if (!st.isFile()) throw new Error("not a regular file");
    sizeBytes = st.size;
  } catch (err) {
    throw new ShotReverseError("INPUT_NOT_FOUND", `Input video not found: ${file}`, { cause: err });
  }
  await ensureFfmpeg();

  const res = await run(ffprobeBin(), [
    "-v",
    "error",
    "-print_format",
    "json",
    "-show_format",
    "-show_streams",
    resolved,
  ]);
  if (res.code !== 0) {
    throw new ShotReverseError(
      "UNSUPPORTED_CODEC",
      `ffprobe could not read ${path.basename(resolved)}: ${lastLine(res.stderr) || "unknown error"}`,
      { hint: "Supported inputs are mp4, mov and webm files that your ffmpeg build can decode." },
    );
  }

  let parsed: any;
  try {
    parsed = JSON.parse(res.stdout.toString("utf8"));
  } catch (err) {
    throw new ShotReverseError("FFMPEG_FAILED", "ffprobe returned unparseable output.", { cause: err });
  }
  const streams: any[] = Array.isArray(parsed?.streams) ? parsed.streams : [];
  const video = streams.find((s) => s.codec_type === "video" && s.disposition?.attached_pic !== 1);
  if (!video) {
    throw new ShotReverseError("UNSUPPORTED_CODEC", `No video stream found in ${path.basename(resolved)}.`);
  }
  const codec = typeof video.codec_name === "string" ? video.codec_name : "unknown";
  const width = Number(video.width);
  const height = Number(video.height);
  if (codec === "unknown" || !(width > 0) || !(height > 0)) {
    throw new ShotReverseError(
      "UNSUPPORTED_CODEC",
      `Video stream in ${path.basename(resolved)} uses a codec this ffmpeg build cannot identify.`,
    );
  }

  let fps = parseRate(video.avg_frame_rate);
  if (!(fps > 0) || fps > 1000) fps = parseRate(video.r_frame_rate);
  if (!(fps > 0) || fps > 1000) fps = 25;

  const nbFrames = Number(video.nb_frames);
  let duration = Number(video.duration);
  if (!(duration > 0)) duration = Number(parsed?.format?.duration);
  if (!(duration > 0) && nbFrames > 0) duration = nbFrames / fps;
  if (!(duration > 0)) duration = 0; // resolved from the decode pass

  let rotation = 0;
  for (const sd of Array.isArray(video.side_data_list) ? video.side_data_list : []) {
    if (Number.isFinite(Number(sd?.rotation))) rotation = Number(sd.rotation);
  }
  if (!rotation && Number.isFinite(Number(video.tags?.rotate))) rotation = Number(video.tags.rotate);
  rotation = ((Math.round(rotation) % 360) + 360) % 360;

  const sar = parseRate(String(video.sample_aspect_ratio ?? "1:1").replace(":", "/"));
  let displayWidth = sar > 0 && Number.isFinite(sar) ? Math.round(width * sar) : width;
  let displayHeight = height;
  if (rotation === 90 || rotation === 270) [displayWidth, displayHeight] = [displayHeight, displayWidth];

  const formatName = String(parsed?.format?.format_name ?? "");
  const ext = path.extname(resolved).slice(1).toLowerCase();
  const container = formatName.split(",").includes(ext) ? ext : ext || formatName.split(",")[0] || "unknown";
  const startTime = Number(video.start_time);

  return {
    source: {
      file: path.basename(resolved),
      path: resolved,
      container,
      codec,
      width,
      height,
      aspectRatio: aspectLabel(displayWidth, displayHeight),
      fps,
      duration,
      frameCount: nbFrames > 0 ? nbFrames : Math.round(duration * fps),
      hasAudio: streams.some((s) => s.codec_type === "audio"),
      rotation,
      sizeBytes,
    },
    displayWidth,
    displayHeight,
    startTime: Number.isFinite(startTime) ? startTime : 0,
  };
}

function decodeFailure(file: string, stderr: string): ShotReverseError {
  const detail = lastLine(stderr) || "ffmpeg exited with an error";
  if (UNSUPPORTED_PATTERN.test(stderr)) {
    return new ShotReverseError("UNSUPPORTED_CODEC", `ffmpeg cannot decode ${path.basename(file)}: ${detail}`, {
      hint: "Re-encode the clip to H.264/MP4 or VP9/WebM, or use an ffmpeg build with the required decoder.",
    });
  }
  return new ShotReverseError("FFMPEG_FAILED", `ffmpeg failed on ${path.basename(file)}: ${detail}`);
}

export interface RawStreamOptions {
  /** ffmpeg video filter chain. Must end at exactly `width` x `height`. */
  filter: string;
  pixelFormat: "rgb24" | "gray";
  width: number;
  height: number;
  /** Keep the source frame cadence instead of resampling to a constant rate. */
  passthrough?: boolean;
}

/**
 * Decodes the first video stream to raw frames and hands them to `onFrame` one
 * at a time. Async handlers are awaited, which back-pressures the decoder.
 * Returns the number of frames delivered.
 */
export async function streamRawFrames(
  file: string,
  options: RawStreamOptions,
  onFrame: (frame: Buffer, index: number) => void | Promise<void>,
): Promise<number> {
  const version = await ensureFfmpeg();
  const channels = options.pixelFormat === "rgb24" ? 3 : 1;
  const frameBytes = options.width * options.height * channels;
  const args = ["-v", "error", "-nostdin", "-i", file, "-map", "0:v:0", "-an", "-sn", "-dn", "-vf", options.filter];
  if (options.passthrough) {
    const modern = version.major > 5 || (version.major === 5 && version.minor >= 1);
    args.push(...(modern ? ["-fps_mode", "passthrough"] : ["-vsync", "0"]));
  }
  args.push("-pix_fmt", options.pixelFormat, "-f", "rawvideo", "pipe:1");

  const child = spawn(ffmpegBin(), args, { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (c: Buffer) => {
    if (stderr.length < 64_000) stderr += c.toString("utf8");
  });
  const closed = new Promise<number>((resolve, reject) => {
    child.on("error", (err) => reject(isSpawnMissing(err) ? missingBinary(ffmpegBin(), err) : err));
    child.on("close", (code) => resolve(code ?? 1));
  });
  // Surface spawn errors even if we are blocked reading stdout.
  closed.catch(() => child.stdout.destroy());

  let count = 0;
  let pending: Buffer[] = [];
  let pendingBytes = 0;
  try {
    for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
      pending.push(chunk);
      pendingBytes += chunk.length;
      if (pendingBytes < frameBytes) continue;
      const data = pending.length === 1 ? pending[0] : Buffer.concat(pending, pendingBytes);
      let offset = 0;
      while (data.length - offset >= frameBytes) {
        // Copy so the frame owns its memory independently of the pipe chunk.
        const frame = Buffer.from(data.subarray(offset, offset + frameBytes));
        offset += frameBytes;
        await onFrame(frame, count++);
      }
      const rest = data.subarray(offset);
      pending = rest.length ? [rest] : [];
      pendingBytes = rest.length;
    }
  } catch (err) {
    child.kill("SIGKILL");
    await closed.catch(() => undefined);
    throw err;
  }
  const code = await closed;
  if (code !== 0 && count === 0) throw decodeFailure(file, stderr);
  if (count === 0) {
    throw new ShotReverseError("UNSUPPORTED_CODEC", `ffmpeg decoded no video frames from ${path.basename(file)}.`);
  }
  return count;
}

export interface SceneScore {
  /** Presentation time of the first frame after the change, in seconds. */
  time: number;
  /** ffmpeg scene score, 0..1. */
  score: number;
}

/** Runs ffmpeg's `select=gt(scene,…)` detector and returns every frame above `threshold`. */
export async function detectSceneScores(file: string, threshold: number, startTime = 0): Promise<SceneScore[]> {
  await ensureFfmpeg();
  const filter = `select='gt(scene,${threshold})',metadata=print:file=-`;
  const res = await run(ffmpegBin(), [
    "-v",
    "error",
    "-nostdin",
    "-i",
    file,
    "-map",
    "0:v:0",
    "-an",
    "-sn",
    "-dn",
    "-vf",
    filter,
    "-f",
    "null",
    "-",
  ]);
  if (res.code !== 0) throw decodeFailure(file, res.stderr);
  const scores: SceneScore[] = [];
  let pendingTime: number | null = null;
  for (const line of res.stdout.toString("utf8").split(/\r?\n/)) {
    const t = /pts_time:\s*(-?[\d.]+)/.exec(line);
    if (t) {
      pendingTime = Number(t[1]);
      continue;
    }
    const s = /lavfi\.scene_score=([\d.]+)/.exec(line);
    if (s && pendingTime !== null) {
      scores.push({ time: Math.max(0, pendingTime - startTime), score: Number(s[1]) });
      pendingTime = null;
    }
  }
  return scores;
}

/** Grabs one JPEG still (longest side ≤ `maxSide`) for a vision adapter. */
export async function extractJpeg(file: string, time: number, maxSide = 768): Promise<Buffer> {
  await ensureFfmpeg();
  const scale = `scale='if(gte(iw,ih),min(${maxSide},iw),-2)':'if(gte(iw,ih),-2,min(${maxSide},ih))'`;
  const res = await run(ffmpegBin(), [
    "-v",
    "error",
    "-nostdin",
    "-ss",
    Math.max(0, time).toFixed(3),
    "-i",
    file,
    "-map",
    "0:v:0",
    "-frames:v",
    "1",
    "-vf",
    scale,
    "-c:v",
    "mjpeg",
    "-q:v",
    "4",
    "-f",
    "image2pipe",
    "pipe:1",
  ]);
  if (res.code !== 0 || res.stdout.length === 0) throw decodeFailure(file, res.stderr);
  return res.stdout;
}
