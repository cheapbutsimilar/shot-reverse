/** Small numeric helpers shared by the analysis modules. All pure. */

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function clamp01(v: number): number {
  return clamp(v, 0, 1);
}

export function round(v: number, digits = 3): number {
  const f = 10 ** digits;
  const r = Math.round(v * f) / f;
  return Object.is(r, -0) ? 0 : r;
}

export function mean(values: ArrayLike<number>): number {
  if (values.length === 0) return 0;
  let s = 0;
  for (let i = 0; i < values.length; i++) s += values[i];
  return s / values.length;
}

export function stddev(values: ArrayLike<number>): number {
  if (values.length < 2) return 0;
  const m = mean(values);
  let s = 0;
  for (let i = 0; i < values.length; i++) s += (values[i] - m) ** 2;
  return Math.sqrt(s / values.length);
}

/** Linear-interpolated quantile, q in [0, 1]. Does not mutate the input. */
export function quantile(values: ArrayLike<number>, q: number): number {
  const n = values.length;
  if (n === 0) return 0;
  const sorted = Array.from(values).sort((a, b) => a - b);
  const pos = clamp(q, 0, 1) * (n - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

export function median(values: ArrayLike<number>): number {
  return quantile(values, 0.5);
}

/** Mean after dropping `trim` (0..0.5) of the samples from each tail. */
export function trimmedMean(values: ArrayLike<number>, trim = 0.1): number {
  const n = values.length;
  if (n === 0) return 0;
  const sorted = Array.from(values).sort((a, b) => a - b);
  const k = Math.min(Math.floor(n * trim), Math.floor((n - 1) / 2));
  let s = 0;
  for (let i = k; i < n - k; i++) s += sorted[i];
  return s / (n - 2 * k);
}

/** Deterministic PRNG (mulberry32) so palette extraction is reproducible. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** `HH:MM:SS.mmm` */
export function formatClock(seconds: number): string {
  const totalMs = Math.max(0, Math.round(seconds * 1000));
  const ms = totalMs % 1000;
  const s = Math.floor(totalMs / 1000) % 60;
  const m = Math.floor(totalMs / 60000) % 60;
  const h = Math.floor(totalMs / 3600000);
  const p = (v: number, w = 2) => String(v).padStart(w, "0");
  return `${p(h)}:${p(m)}:${p(s)}.${p(ms, 3)}`;
}

/** Non-drop-frame SMPTE-style `HH:MM:SS:FF` computed from a frame index. */
export function formatTimecode(frame: number, fps: number): string {
  const base = Math.max(1, Math.round(fps));
  const f = Math.max(0, Math.round(frame));
  const ff = f % base;
  const totalSeconds = Math.floor(f / base);
  const s = totalSeconds % 60;
  const m = Math.floor(totalSeconds / 60) % 60;
  const h = Math.floor(totalSeconds / 3600);
  const p = (v: number) => String(v).padStart(2, "0");
  return `${p(h)}:${p(m)}:${p(s)}:${p(ff)}`;
}

/** Reduce a width/height pair to a familiar aspect-ratio label. */
export function aspectLabel(width: number, height: number): string {
  if (width <= 0 || height <= 0) return "unknown";
  const r = width / height;
  const known: Array<[string, number]> = [
    ["21:9", 21 / 9],
    ["2.39:1", 2.39],
    ["1.85:1", 1.85],
    ["16:9", 16 / 9],
    ["3:2", 3 / 2],
    ["4:3", 4 / 3],
    ["1:1", 1],
    ["4:5", 4 / 5],
    ["3:4", 3 / 4],
    ["2:3", 2 / 3],
    ["9:16", 9 / 16],
  ];
  let best = known[0];
  for (const k of known) if (Math.abs(k[1] - r) < Math.abs(best[1] - r)) best = k;
  if (Math.abs(best[1] - r) / r < 0.03) return best[0];
  return `${round(r, 2)}:1`;
}
