/**
 * Cut detection. Two independent detectors feed one merge step:
 *
 *  - "scene": ffmpeg's scene-change score (see ffmpeg.ts)
 *  - "diff":  a frame-difference fallback computed here from tiny decoded frames
 *
 * Everything in this file is pure so it can be unit-tested without ffmpeg.
 */
import type { SceneScore } from "./ffmpeg.js";
import type { Cut, CutSource } from "./types.js";
import { clamp01, median, round } from "./util.js";

export interface DiffCut {
  frame: number;
  time: number;
  confidence: number;
}

export interface DiffCutOptions {
  /** Minimum mean absolute difference (0..255) for a frame to be a candidate. */
  minDiff?: number;
  /** How many times the local median the candidate has to exceed. */
  minRatio?: number;
}

/**
 * Finds hard cuts in a per-frame difference signal. `diffs[i]` is the mean
 * absolute difference between frame `i` and frame `i - 1` on a 0..255 scale
 * (`diffs[0]` is ignored). A cut is an isolated spike: large in absolute terms
 * and large relative to the motion around it, which keeps sustained fast motion
 * (pans, shake) from reading as a string of cuts.
 */
export function detectDiffCuts(diffs: ArrayLike<number>, fps: number, options: DiffCutOptions = {}): DiffCut[] {
  const minDiff = options.minDiff ?? 8;
  const minRatio = options.minRatio ?? 3;
  const n = diffs.length;
  const window = Math.max(4, Math.round(fps * 0.5));
  const cuts: DiffCut[] = [];
  for (let i = 1; i < n; i++) {
    const d = diffs[i];
    if (d < minDiff) continue;
    let isPeak = true;
    for (let j = Math.max(1, i - 2); j <= Math.min(n - 1, i + 2); j++) {
      if (j !== i && diffs[j] > d) {
        isPeak = false;
        break;
      }
    }
    if (!isPeak) continue;
    const neighbours: number[] = [];
    for (let j = Math.max(1, i - window); j <= Math.min(n - 1, i + window); j++) {
      if (j !== i) neighbours.push(diffs[j]);
    }
    const local = neighbours.length ? median(neighbours) : 0;
    const ratio = d / (local + 1);
    if (ratio < minRatio) continue;
    const relative = clamp01((ratio - minRatio) / 7);
    const absolute = clamp01((d - minDiff) / 32);
    const confidence = 0.35 + 0.65 * (0.5 * relative + 0.5 * absolute);
    cuts.push({ frame: i, time: i / fps, confidence: round(confidence) });
  }
  return cuts;
}

/** Maps an ffmpeg scene score to a 0..1 confidence (0.1 → 0, 0.5 and up → 1). */
export function sceneScoreToConfidence(score: number): number {
  return clamp01((score - 0.1) / 0.4);
}

export interface MergeOptions {
  /** Clip length in seconds. */
  duration: number;
  /** Two detections closer than this are the same cut. */
  tolerance?: number;
  /** Shots shorter than this are merged into a neighbour. */
  minShot?: number;
  maxShots?: number;
  /** ffmpeg scene score that counts as a cut on its own. */
  strongScene?: number;
  /** Candidates below this merged confidence are dropped. */
  minConfidence?: number;
}

/**
 * Merges the two detectors into one ordered cut list.
 *
 *  1. Detections within `tolerance` are fused (noisy-or of the confidences);
 *     the scene detector's timestamp wins because it is frame accurate.
 *  2. Weak scene scores only survive when the diff detector agrees.
 *  3. Cuts that would create a shot shorter than `minShot` are removed,
 *     always dropping the least confident boundary of the short shot.
 *  4. If there are still more than `maxShots` shots, the least confident cuts go.
 */
export function mergeCuts(scene: SceneScore[], diff: DiffCut[], options: MergeOptions): Cut[] {
  const tolerance = options.tolerance ?? 0.085;
  const minShot = options.minShot ?? 0.4;
  const maxShots = Math.max(1, Math.floor(options.maxShots ?? 60));
  const strongScene = options.strongScene ?? 0.3;
  const minConfidence = options.minConfidence ?? 0.3;
  const duration = options.duration;

  type Candidate = { time: number; scene: number; diff: number; score: number };
  const candidates: Candidate[] = [];

  // Collapse runs of adjacent scene hits (flashes, dissolves) onto their strongest frame.
  const sceneSorted = [...scene].sort((a, b) => a.time - b.time);
  for (const s of sceneSorted) {
    const last = candidates[candidates.length - 1];
    if (last && s.time - last.time <= tolerance) {
      if (s.score > last.score) {
        last.time = s.time;
        last.score = s.score;
        last.scene = sceneScoreToConfidence(s.score);
      }
      continue;
    }
    candidates.push({ time: s.time, scene: sceneScoreToConfidence(s.score), diff: 0, score: s.score });
  }

  for (const d of [...diff].sort((a, b) => a.time - b.time)) {
    let match: Candidate | null = null;
    for (const c of candidates) {
      if (Math.abs(c.time - d.time) <= tolerance && (!match || Math.abs(c.time - d.time) < Math.abs(match.time - d.time))) {
        match = c;
      }
    }
    if (match) {
      match.diff = Math.max(match.diff, d.confidence);
      if (match.score === 0) match.time = Math.min(match.time, d.time);
    } else {
      candidates.push({ time: d.time, scene: 0, diff: d.confidence, score: 0 });
    }
  }

  let cuts: Cut[] = [];
  for (const c of candidates) {
    const hasScene = c.score > 0;
    const hasDiff = c.diff > 0;
    if (hasScene && !hasDiff && c.score < strongScene) continue;
    let confidence: number;
    if (hasScene && hasDiff) confidence = 1 - (1 - Math.max(c.scene, 0.25)) * (1 - c.diff);
    else if (hasScene) confidence = c.scene * 0.9;
    else confidence = c.diff * 0.85;
    if (confidence < minConfidence) continue;
    if (c.time <= 0 || c.time >= duration) continue;
    const sources: CutSource[] = [];
    if (hasScene) sources.push("scene");
    if (hasDiff) sources.push("diff");
    cuts.push({ time: c.time, confidence: round(clamp01(confidence)), sources });
  }
  cuts.sort((a, b) => a.time - b.time);

  cuts = enforceMinShot(cuts, duration, minShot);

  while (cuts.length + 1 > maxShots) {
    let weakest = 0;
    for (let i = 1; i < cuts.length; i++) if (cuts[i].confidence < cuts[weakest].confidence) weakest = i;
    cuts.splice(weakest, 1);
  }
  return cuts;
}

/** Removes cuts until no shot is shorter than `minShot` (a tiny epsilon forgives frame rounding). */
export function enforceMinShot(cuts: Cut[], duration: number, minShot: number): Cut[] {
  const out = [...cuts].sort((a, b) => a.time - b.time);
  const eps = 1e-6;
  for (;;) {
    let shortest = -1;
    let shortestLen = Infinity;
    for (let i = 0; i <= out.length; i++) {
      const start = i === 0 ? 0 : out[i - 1].time;
      const end = i === out.length ? duration : out[i].time;
      const len = end - start;
      if (len < minShot - eps && len < shortestLen) {
        shortest = i;
        shortestLen = len;
      }
    }
    if (shortest < 0 || out.length === 0) return out;
    // Shot `shortest` is bounded by cut[shortest - 1] (in) and cut[shortest] (out).
    const before = shortest - 1;
    const after = shortest;
    let drop: number;
    if (before < 0) drop = after;
    else if (after >= out.length) drop = before;
    else drop = out[before].confidence <= out[after].confidence ? before : after;
    out.splice(drop, 1);
  }
}

export interface ShotSpan {
  index: number;
  in: number;
  out: number;
  inFrame: number;
  /** Exclusive. */
  outFrame: number;
  inConfidence: number;
  outConfidence: number;
  sources: CutSource[];
}

/** Turns an ordered cut list into frame-snapped shot spans covering the whole clip. */
export function cutsToShots(cuts: Cut[], frameCount: number, fps: number): ShotSpan[] {
  const snapped: Array<{ frame: number; cut: Cut }> = [];
  for (const cut of [...cuts].sort((a, b) => a.time - b.time)) {
    const frame = Math.round(cut.time * fps);
    if (frame <= 0 || frame >= frameCount) continue;
    const last = snapped[snapped.length - 1];
    if (last && last.frame === frame) {
      if (cut.confidence > last.cut.confidence) last.cut = cut;
      continue;
    }
    snapped.push({ frame, cut });
  }
  const spans: ShotSpan[] = [];
  for (let i = 0; i <= snapped.length; i++) {
    const inFrame = i === 0 ? 0 : snapped[i - 1].frame;
    const outFrame = i === snapped.length ? frameCount : snapped[i].frame;
    spans.push({
      index: i,
      in: round(inFrame / fps, 4),
      out: round(outFrame / fps, 4),
      inFrame,
      outFrame,
      inConfidence: i === 0 ? 1 : snapped[i - 1].cut.confidence,
      outConfidence: i === snapped.length ? 1 : snapped[i].cut.confidence,
      sources: i === 0 ? [] : snapped[i - 1].cut.sources,
    });
  }
  return spans;
}
