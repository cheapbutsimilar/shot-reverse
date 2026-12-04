/**
 * Rhythm analysis, in two layers:
 *
 *  - Cut rhythm: shot lengths, cuts per second, an estimated cut beat and the
 *    shots that break the pattern.
 *  - Koma rhythm (コマ打ち): whether motion inside a shot is exposed on 1s, 2s
 *    or 3s (one new image every 1 / 2 / 3 frames at a 24 fps base), and where
 *    that timing changes — the modulation animators call sakuga timing.
 *
 * All functions are pure and work on plain numbers.
 */
import type { ClipRhythm, KomaAnalysis, KomaBreak, KomaCadence, RhythmBreak } from "./types.js";
import { median, round, stddev } from "./util.js";

/** Thresholds for calling a frame a repeat of the previous one. */
export const HOLD_MAX_DIFF = 0.5;
export const HOLD_MAX_CHANGED = 0.004;

/**
 * Converts the per-frame difference signals into "this frame shows a new image"
 * flags. `mad` is the mean absolute difference to the previous frame (0..255),
 * `changed` the share of pixels that changed visibly.
 */
export function movedFlags(mad: ArrayLike<number>, changed: ArrayLike<number>, start = 0, end = mad.length): boolean[] {
  const flags: boolean[] = [];
  for (let i = start; i < end; i++) {
    flags.push(i === start || mad[i] >= HOLD_MAX_DIFF || changed[i] > HOLD_MAX_CHANGED);
  }
  return flags;
}

type ExposureClass = "ones" | "twos" | "threes" | "hold";

const CLASS_LABEL: Record<ExposureClass, KomaCadence | "hold"> = {
  ones: "on 1s",
  twos: "on 2s",
  threes: "on 3s",
  hold: "hold",
};

function classify(koma: number): ExposureClass {
  if (koma <= 1) return "ones";
  if (koma === 2) return "twos";
  if (koma === 3) return "threes";
  return "hold";
}

/**
 * Frame-hold analysis of one shot.
 *
 * @param moved  one flag per frame: true when the frame differs from the one before it
 * @param fps    source frame rate; exposure lengths are rescaled to a 24 fps koma base
 * @param frameOffset  absolute index of the shot's first frame, used for break timecodes
 */
export function analyzeKoma(moved: ArrayLike<boolean>, fps: number, frameOffset = 0): KomaAnalysis {
  const n = moved.length;
  const empty: KomaAnalysis = {
    cadence: "held",
    grid: { ones: 0, twos: 0, threes: 0, holds: n > 0 ? 1 : 0 },
    drawingsPerSecond: 0,
    heldRatio: n > 0 ? 1 : 0,
    breaks: [],
  };
  if (n === 0 || !(fps > 0)) return empty;

  // Exposures: one drawing plus the frames that repeat it.
  const exposures: Array<{ start: number; length: number; cls: ExposureClass }> = [];
  let start = 0;
  for (let i = 1; i <= n; i++) {
    if (i === n || moved[i]) {
      const length = i - start;
      const koma = Math.max(1, Math.round((length * 24) / fps));
      exposures.push({ start, length, cls: classify(koma) });
      start = i;
    }
  }
  // A shot that never changes is one long hold, however short it is.
  if (exposures.length === 1) exposures[0].cls = "hold";

  const frames: Record<ExposureClass, number> = { ones: 0, twos: 0, threes: 0, hold: 0 };
  let movingExposures = 0;
  for (const e of exposures) {
    frames[e.cls] += e.length;
    if (e.cls !== "hold") movingExposures++;
  }
  const movingFrames = frames.ones + frames.twos + frames.threes;
  const grid = {
    ones: round(frames.ones / n),
    twos: round(frames.twos / n),
    threes: round(frames.threes / n),
    holds: round(frames.hold / n),
  };

  let cadence: KomaCadence;
  if (movingFrames / n < 0.15) {
    cadence = "held";
  } else {
    const ranked = (["ones", "twos", "threes"] as const).map((k) => [k, frames[k]] as const).sort((a, b) => b[1] - a[1]);
    cadence = ranked[0][1] / movingFrames >= 0.6 ? (CLASS_LABEL[ranked[0][0]] as KomaCadence) : "mixed";
  }

  // Timing changes. Runs of one class become segments; blips shorter than three
  // exposures (and under a quarter second) are ignored as noise.
  type Segment = { cls: ExposureClass; start: number; frames: number; count: number };
  const segments: Segment[] = [];
  for (const e of exposures) {
    const last = segments[segments.length - 1];
    if (last && last.cls === e.cls) {
      last.frames += e.length;
      last.count++;
    } else {
      segments.push({ cls: e.cls, start: e.start, frames: e.length, count: 1 });
    }
  }
  const stable = segments.filter((s) =>
    s.cls === "hold" ? s.frames / fps >= 0.5 : s.count >= 3 || s.frames / fps >= 0.25,
  );
  const breaks: KomaBreak[] = [];
  let lastMoving: ExposureClass | null = null;
  let previous: ExposureClass | null = null;
  for (const s of stable) {
    if (s.cls === "hold") {
      if (previous && previous !== "hold") {
        breaks.push(makeBreak(s.start, previous, "hold", fps, frameOffset));
      }
    } else if (lastMoving && lastMoving !== s.cls) {
      breaks.push(makeBreak(s.start, lastMoving, s.cls, fps, frameOffset));
    }
    if (s.cls !== "hold") lastMoving = s.cls;
    previous = s.cls;
  }

  return {
    cadence,
    grid,
    drawingsPerSecond: movingFrames > 0 ? round((movingExposures / movingFrames) * fps, 2) : 0,
    heldRatio: grid.holds,
    breaks: breaks.slice(0, 24),
  };
}

function makeBreak(localFrame: number, from: ExposureClass, to: ExposureClass, fps: number, offset: number): KomaBreak {
  const frame = offset + localFrame;
  return { time: round(frame / fps, 3), frame, from: CLASS_LABEL[from], to: CLASS_LABEL[to] };
}

/** Frame-weighted roll-up of per-shot koma analyses into one clip-level summary. */
export function aggregateKoma(shots: Array<{ koma: KomaAnalysis; frames: number }>): ClipRhythm["koma"] {
  let total = 0;
  const grid = { ones: 0, twos: 0, threes: 0, holds: 0 };
  let drawings = 0;
  let movingWeight = 0;
  for (const s of shots) {
    total += s.frames;
    grid.ones += s.koma.grid.ones * s.frames;
    grid.twos += s.koma.grid.twos * s.frames;
    grid.threes += s.koma.grid.threes * s.frames;
    grid.holds += s.koma.grid.holds * s.frames;
    const moving = (1 - s.koma.grid.holds) * s.frames;
    drawings += s.koma.drawingsPerSecond * moving;
    movingWeight += moving;
  }
  if (total === 0) return { cadence: "held", grid, drawingsPerSecond: 0 };
  const moving = grid.ones + grid.twos + grid.threes;
  let cadence: KomaCadence;
  if (moving / total < 0.15) cadence = "held";
  else {
    const ranked = (
      [
        ["on 1s", grid.ones],
        ["on 2s", grid.twos],
        ["on 3s", grid.threes],
      ] as Array<[KomaCadence, number]>
    ).sort((a, b) => b[1] - a[1]);
    cadence = ranked[0][1] / moving >= 0.6 ? ranked[0][0] : "mixed";
  }
  return {
    cadence,
    grid: {
      ones: round(grid.ones / total),
      twos: round(grid.twos / total),
      threes: round(grid.threes / total),
      holds: round(grid.holds / total),
    },
    drawingsPerSecond: movingWeight > 0 ? round(drawings / movingWeight, 2) : 0,
  };
}

/**
 * Looks for a beat period that the shot lengths are whole multiples of.
 * Returns null when there are too few shots or nothing fits convincingly.
 */
export function estimateBeat(shotLengths: number[]): { period: number; bpm: number; fit: number } | null {
  // Clip-edge shots are usually truncated, so the grid is fitted to interior shots when possible.
  const interior = shotLengths.length >= 7 ? shotLengths.slice(1, -1) : shotLengths;
  if (interior.length < 5) return null;
  const shortest = Math.min(...interior);
  const lo = 0.25;
  const hi = Math.min(4, shortest * 1.05);
  if (hi < lo) return null;

  const fitness = (period: number): number => {
    let err = 0;
    for (const d of interior) {
      const beats = d / period;
      err += Math.abs(beats - Math.max(1, Math.round(beats)));
    }
    return 1 - (2 * err) / interior.length;
  };

  let best = 0;
  const scores: Array<[number, number]> = [];
  for (let period = lo; period <= hi + 1e-9; period += 0.01) {
    const f = fitness(period);
    scores.push([period, f]);
    if (f > best) best = f;
  }
  if (best < 0.8) return null;
  // Among near-best fits prefer the longest period: the simplest grid that explains the cuts.
  let chosen = scores[0];
  for (const s of scores) if (s[1] >= best - 0.04 && s[0] >= chosen[0]) chosen = s;
  // Refine onto the local optimum around the chosen period.
  let refined = chosen;
  for (const s of scores) if (Math.abs(s[0] - chosen[0]) <= 0.03 && s[1] > refined[1]) refined = s;
  const period = round(refined[0], 2);
  return { period, bpm: round(60 / period, 1), fit: round(refined[1]) };
}

function cadenceLabel(asl: number, variation: number, shotCount: number): string {
  if (shotCount <= 1) return "single take";
  const pace =
    asl < 1 ? "frenetic" : asl < 2.5 ? "fast" : asl < 5 ? "moderate" : asl < 10 ? "measured" : "slow";
  const regularity = variation < 0.25 ? "metronomic" : variation < 0.6 ? "regular" : "syncopated";
  return `${pace}, ${regularity}`;
}

export interface CutRhythm extends Omit<ClipRhythm, "koma"> {
  perShot: Array<{
    beats: number | null;
    onGrid: boolean | null;
    deviation: number;
    isBreak: boolean;
    breakKind: "hold" | "burst" | null;
  }>;
}

/** Clip-level cut rhythm from ordered shot spans. */
export function analyzeCutRhythm(shots: Array<{ in: number; out: number }>, duration: number): CutRhythm {
  const lengths = shots.map((s) => round(s.out - s.in, 4));
  const shotCount = lengths.length;
  const cutCount = Math.max(0, shotCount - 1);
  const asl = shotCount ? lengths.reduce((a, b) => a + b, 0) / shotCount : 0;
  const variation = asl > 0 ? stddev(lengths) / asl : 0;
  const beat = estimateBeat(lengths);

  const breaks: RhythmBreak[] = [];
  const perShot: CutRhythm["perShot"] = lengths.map((d, i) => {
    const neighbours: number[] = [];
    for (let j = Math.max(0, i - 2); j <= Math.min(shotCount - 1, i + 2); j++) if (j !== i) neighbours.push(lengths[j]);
    const local = neighbours.length ? median(neighbours) : d;
    const deviation = local > 0 ? d / local : 1;
    let breakKind: "hold" | "burst" | null = null;
    if (neighbours.length >= 2) {
      if (deviation >= 2) breakKind = "hold";
      else if (deviation <= 0.5) breakKind = "burst";
    }
    let beats: number | null = null;
    let onGrid: boolean | null = null;
    if (beat) {
      beats = round(d / beat.period, 2);
      onGrid = Math.abs(beats - Math.max(1, Math.round(beats))) <= 0.15;
    }
    if (breakKind) {
      breaks.push({
        shotIndex: i,
        time: round(shots[i].in, 3),
        kind: breakKind,
        ratio: round(deviation, 2),
        note:
          breakKind === "hold"
            ? `shot runs ${round(deviation, 1)}x longer than its neighbours`
            : `shot is ${round(1 / deviation, 1)}x shorter than its neighbours`,
      });
    } else if (beat && onGrid === false && i > 0 && i < shotCount - 1) {
      breaks.push({
        shotIndex: i,
        time: round(shots[i].in, 3),
        kind: "off-grid",
        ratio: round(deviation, 2),
        note: `length of ${round(d, 2)}s (${beats} beats) falls off the ${beat.period}s cut grid`,
      });
    }
    return { beats, onGrid, deviation: round(deviation, 2), isBreak: breakKind !== null, breakKind };
  });

  return {
    shotCount,
    cutCount,
    cutsPerSecond: duration > 0 ? round(cutCount / duration, 3) : 0,
    cutsPerMinute: duration > 0 ? round((cutCount / duration) * 60, 1) : 0,
    averageShotLength: round(asl, 3),
    medianShotLength: round(median(lengths), 3),
    minShotLength: shotCount ? round(Math.min(...lengths), 3) : 0,
    maxShotLength: shotCount ? round(Math.max(...lengths), 3) : 0,
    variation: round(variation, 3),
    cadence: cadenceLabel(asl, variation, shotCount),
    beat,
    shotLengths: lengths.map((l) => round(l, 3)),
    breaks,
    perShot,
  };
}
