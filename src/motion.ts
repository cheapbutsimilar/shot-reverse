/**
 * Camera and subject motion from pairs of small grayscale frames.
 *
 * Per pair: a coarse whole-frame search finds the dominant translation, block
 * matching around it yields a sparse motion field, and a least-squares fit
 * separates translation (pan / tilt) from radial expansion (zoom / dolly).
 * Blocks that disagree with the fit are treated as independent subject motion.
 *
 * Per shot: the pair estimates are pooled into normalised pan / tilt / zoom /
 * shake / subject values and a camera-move label.
 *
 * Pure functions over typed arrays; no I/O.
 */
import type { CameraMove, MotionRecord } from "./types.js";
import { clamp, clamp01, mean, median, round, stddev, trimmedMean } from "./util.js";

export interface PairMotion {
  /** Global content translation in pixels, previous → current frame. */
  tx: number;
  ty: number;
  /** Relative radial expansion (+ = content grows, i.e. zoom in). */
  scale: number;
  /** Mean distance in pixels between inlier blocks and the fitted model. */
  residual: number;
  /** Share of textured blocks that do not follow the fitted model. */
  unexplained: number;
  /** Mean motion of the disagreeing blocks relative to the model. */
  outlierDx: number;
  outlierDy: number;
  validBlocks: number;
  totalBlocks: number;
  /** Mean absolute gray difference between the two frames, 0..255. */
  mad: number;
  /** Share of pixels that changed visibly. */
  changed: number;
}

export interface PairOptions {
  blockSize?: number;
  /** Per-block search radius around the coarse global vector, in pixels. */
  blockRange?: number;
  /** Coarse search radius in half-resolution pixels. */
  coarseRange?: number;
  /** Optional accumulator of changed-pixel counts on a grid of `heatCell` px cells. */
  heat?: Float32Array;
  heatCell?: number;
}

const CHANGE_THRESHOLD = 18;
const FLAT_VARIANCE = 20;
const BAD_MATCH = 22;

function halve(src: Uint8Array, w: number, h: number): { data: Uint8Array; w: number; h: number } {
  const hw = w >> 1;
  const hh = h >> 1;
  const out = new Uint8Array(hw * hh);
  for (let y = 0; y < hh; y++) {
    const r0 = y * 2 * w;
    const r1 = r0 + w;
    for (let x = 0; x < hw; x++) {
      const c = x * 2;
      out[y * hw + x] = (src[r0 + c] + src[r0 + c + 1] + src[r1 + c] + src[r1 + c + 1] + 2) >> 2;
    }
  }
  return { data: out, w: hw, h: hh };
}

/** Mean absolute difference between `a` and `b` shifted by (dx, dy), over their overlap. */
function shiftedMad(a: Uint8Array, b: Uint8Array, w: number, h: number, dx: number, dy: number): number {
  const x0 = Math.max(0, -dx);
  const x1 = Math.min(w, w - dx);
  const y0 = Math.max(0, -dy);
  const y1 = Math.min(h, h - dy);
  if (x1 - x0 < w / 3 || y1 - y0 < h / 3) return Infinity;
  let sum = 0;
  for (let y = y0; y < y1; y++) {
    const ra = y * w;
    const rb = (y + dy) * w + dx;
    for (let x = x0; x < x1; x++) {
      const d = a[ra + x] - b[rb + x];
      sum += d < 0 ? -d : d;
    }
  }
  return sum / ((x1 - x0) * (y1 - y0));
}

function blockSad(
  prev: Uint8Array,
  cur: Uint8Array,
  w: number,
  px: number,
  py: number,
  dx: number,
  dy: number,
  size: number,
  limit: number,
): number {
  let sum = 0;
  for (let y = 0; y < size; y++) {
    const rp = (py + y) * w + px;
    const rc = (py + y + dy) * w + px + dx;
    for (let x = 0; x < size; x++) {
      const d = prev[rp + x] - cur[rc + x];
      sum += d < 0 ? -d : d;
    }
    if (sum >= limit) return sum;
  }
  return sum;
}

const spiralCache = new Map<number, Array<[number, number]>>();
function spiral(range: number): Array<[number, number]> {
  let offsets = spiralCache.get(range);
  if (!offsets) {
    offsets = [];
    for (let dy = -range; dy <= range; dy++) for (let dx = -range; dx <= range; dx++) offsets.push([dx, dy]);
    offsets.sort((a, b) => a[0] * a[0] + a[1] * a[1] - (b[0] * b[0] + b[1] * b[1]));
    spiralCache.set(range, offsets);
  }
  return offsets;
}

function subPixel(minus: number, centre: number, plus: number): number {
  const denom = minus - 2 * centre + plus;
  if (!(denom > 0)) return 0;
  return clamp((minus - plus) / (2 * denom), -0.5, 0.5);
}

/** Estimates global and local motion between two equally sized grayscale frames. */
export function estimatePairMotion(
  prev: Uint8Array,
  cur: Uint8Array,
  width: number,
  height: number,
  options: PairOptions = {},
): PairMotion {
  const size = options.blockSize ?? 12;
  const range = options.blockRange ?? 4;
  const coarseRange = options.coarseRange ?? 8;

  // Frame differencing: overall change and where it happens.
  let diffSum = 0;
  let changedCount = 0;
  const heat = options.heat;
  const cell = options.heatCell ?? 8;
  const heatW = Math.ceil(width / cell);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const d = Math.abs(cur[row + x] - prev[row + x]);
      diffSum += d;
      if (d > CHANGE_THRESHOLD) {
        changedCount++;
        if (heat) heat[Math.floor(y / cell) * heatW + Math.floor(x / cell)]++;
      }
    }
  }
  const mad = diffSum / (width * height);
  const changed = changedCount / (width * height);

  const cols = Math.floor((width - 2 * range) / size);
  const rows = Math.floor((height - 2 * range) / size);
  const totalBlocks = Math.max(0, cols) * Math.max(0, rows);
  const result: PairMotion = {
    tx: 0,
    ty: 0,
    scale: 0,
    residual: 0,
    unexplained: 0,
    outlierDx: 0,
    outlierDy: 0,
    validBlocks: 0,
    totalBlocks,
    mad,
    changed,
  };
  if (totalBlocks === 0) return result;

  // Coarse global translation at half resolution. Zero motion wins ties.
  let gx = 0;
  let gy = 0;
  if (mad > 0.75) {
    const a = halve(prev, width, height);
    const b = halve(cur, width, height);
    const zero = shiftedMad(a.data, b.data, a.w, a.h, 0, 0);
    let best = zero * 0.9 - 0.05;
    for (const [dx, dy] of spiral(coarseRange)) {
      if (dx === 0 && dy === 0) continue;
      const m = shiftedMad(a.data, b.data, a.w, a.h, dx, dy);
      if (m < best) {
        best = m;
        gx = dx * 2;
        gy = dy * 2;
      }
    }
  }

  const x0 = Math.floor((width - cols * size) / 2);
  const y0 = Math.floor((height - rows * size) / 2);
  const area = size * size;
  const offsets = spiral(range);
  const bx: number[] = [];
  const by: number[] = [];
  const vx: number[] = [];
  const vy: number[] = [];
  let textured = 0;
  let unmatched = 0;

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const px = x0 + c * size;
      const py = y0 + r * size;
      // Skip flat blocks: they match everywhere.
      let s = 0;
      let s2 = 0;
      for (let y = 0; y < size; y++) {
        const row = (py + y) * width + px;
        for (let x = 0; x < size; x++) {
          const v = prev[row + x];
          s += v;
          s2 += v * v;
        }
      }
      if (s2 / area - (s / area) ** 2 < FLAT_VARIANCE) continue;
      textured++;

      let bestSad = Infinity;
      let bestDx = 0;
      let bestDy = 0;
      for (const [ox, oy] of offsets) {
        const dx = gx + ox;
        const dy = gy + oy;
        if (px + dx < 0 || py + dy < 0 || px + dx + size > width || py + dy + size > height) continue;
        const sad = blockSad(prev, cur, width, px, py, dx, dy, size, bestSad);
        // Offsets are visited nearest-first, so a later one has to be clearly better.
        if (sad < bestSad * 0.985 - 1) {
          bestSad = sad;
          bestDx = dx;
          bestDy = dy;
          if (sad <= area * 0.75) break;
        }
      }
      if (!Number.isFinite(bestSad) || bestSad / area > BAD_MATCH) {
        unmatched++;
        continue;
      }
      // Parabolic sub-pixel refinement; an exact match needs none.
      let fx = bestDx;
      let fy = bestDy;
      const refine = bestSad > area * 0.75;
      const inside = (dx: number, dy: number) =>
        refine && px + dx >= 0 && py + dy >= 0 && px + dx + size <= width && py + dy + size <= height;
      if (inside(bestDx - 1, bestDy) && inside(bestDx + 1, bestDy)) {
        fx += subPixel(
          blockSad(prev, cur, width, px, py, bestDx - 1, bestDy, size, Infinity),
          bestSad,
          blockSad(prev, cur, width, px, py, bestDx + 1, bestDy, size, Infinity),
        );
      }
      if (inside(bestDx, bestDy - 1) && inside(bestDx, bestDy + 1)) {
        fy += subPixel(
          blockSad(prev, cur, width, px, py, bestDx, bestDy - 1, size, Infinity),
          bestSad,
          blockSad(prev, cur, width, px, py, bestDx, bestDy + 1, size, Infinity),
        );
      }
      bx.push(px + size / 2 - width / 2);
      by.push(py + size / 2 - height / 2);
      vx.push(fx);
      vy.push(fy);
    }
  }

  const n = vx.length;
  result.validBlocks = n;
  if (n < 3) {
    result.unexplained = textured > 0 ? unmatched / textured : 0;
    return result;
  }

  // Robust fit of v = t + s * p (translation + radial expansion about the centre).
  let tx = median(vx);
  let ty = median(vy);
  let scale = 0;
  let inlier = new Array<boolean>(n).fill(true);
  for (let iter = 0; iter < 3; iter++) {
    let num = 0;
    let den = 0;
    for (let i = 0; i < n; i++) {
      if (!inlier[i]) continue;
      num += bx[i] * (vx[i] - tx) + by[i] * (vy[i] - ty);
      den += bx[i] * bx[i] + by[i] * by[i];
    }
    scale = den > 0 ? num / den : 0;
    const rx: number[] = [];
    const ry: number[] = [];
    for (let i = 0; i < n; i++) {
      if (!inlier[i]) continue;
      rx.push(vx[i] - scale * bx[i]);
      ry.push(vy[i] - scale * by[i]);
    }
    tx = iter === 0 ? median(rx) : mean(rx);
    ty = iter === 0 ? median(ry) : mean(ry);
    const residuals = vx.map((v, i) => Math.hypot(v - tx - scale * bx[i], vy[i] - ty - scale * by[i]));
    const limit = Math.max(1, 2.5 * median(residuals));
    const next = residuals.map((res) => res <= limit);
    if (next.filter(Boolean).length < 3) break;
    inlier = next;
  }

  let residualSum = 0;
  let inliers = 0;
  let ox = 0;
  let oy = 0;
  let outliers = 0;
  for (let i = 0; i < n; i++) {
    const ex = vx[i] - tx - scale * bx[i];
    const ey = vy[i] - ty - scale * by[i];
    if (inlier[i]) {
      residualSum += Math.hypot(ex, ey);
      inliers++;
    } else {
      ox += ex;
      oy += ey;
      outliers++;
    }
  }
  result.tx = tx;
  result.ty = ty;
  result.scale = scale;
  result.residual = inliers ? residualSum / inliers : 0;
  result.unexplained = textured > 0 ? (outliers + unmatched) / textured : 0;
  result.outlierDx = outliers ? ox / outliers : 0;
  result.outlierDy = outliers ? oy / outliers : 0;
  return result;
}

export interface ShotMotionInput {
  /** Motion between each analysed frame and the next. */
  consecutive: PairMotion[];
  /** Motion across `longGap` frames, which resolves slow moves that are sub-pixel per frame. */
  long?: PairMotion[];
  longGap?: number;
  /** Analysed frames per second. */
  fps: number;
  width: number;
  height: number;
}

/** Smallest pan / tilt (frames per second) and zoom (scale per second) reported as a move. */
const MOVE_THRESHOLD = 0.015;
const ZOOM_THRESHOLD = 0.02;
const WHIP_THRESHOLD = 0.95;
const SHAKE_THRESHOLD = 0.35;

function smooth(series: number[], window: number): number[] {
  const half = Math.floor(window / 2);
  return series.map((_, i) => {
    let s = 0;
    let c = 0;
    for (let j = Math.max(0, i - half); j <= Math.min(series.length - 1, i + half); j++) {
      s += series[j];
      c++;
    }
    return s / c;
  });
}

/** Pools pair estimates into one normalised motion record with a camera-move label. */
export function summarizeShotMotion(input: ShotMotionInput): MotionRecord {
  const { consecutive, fps, width, height } = input;
  const usable = (p: PairMotion) => p.validBlocks >= 4;
  const validC = consecutive.filter(usable);
  const validL = (input.long ?? []).filter(usable);
  const gap = input.longGap ?? 1;

  const pooled = (pairs: PairMotion[], divisor: number) => ({
    tx: trimmedMean(pairs.map((p) => p.tx), 0.1) / divisor,
    ty: trimmedMean(pairs.map((p) => p.ty), 0.1) / divisor,
    scale: trimmedMean(pairs.map((p) => p.scale), 0.1) / divisor,
  });

  let rate = { tx: 0, ty: 0, scale: 0 };
  if (validC.length > 0) rate = pooled(validC, 1);
  // Slow moves are measured over the longer baseline, where they clear the pixel grid.
  const fast = Math.hypot(rate.tx, rate.ty) >= 2 || Math.abs(rate.scale) * (width / 2) >= 1.5;
  if (!fast && validL.length >= 2 && gap > 1) rate = pooled(validL, gap);

  // A net move has to stand clear of the frame-to-frame scatter, otherwise shake
  // or noise that happens not to average out would read as a slow pan.
  const significant = (values: number[], value: number) =>
    values.length < 4 || Math.abs(value) >= (2 * stddev(values)) / Math.sqrt(values.length);
  if (!significant(validC.map((p) => p.tx), rate.tx)) rate.tx = 0;
  if (!significant(validC.map((p) => p.ty), rate.ty)) rate.ty = 0;
  if (!significant(validC.map((p) => p.scale), rate.scale)) rate.scale = 0;

  const panSpeed = (-rate.tx / width) * fps;
  const tiltSpeed = (rate.ty / height) * fps;
  const zoomRate = rate.scale * fps;
  // Ignore estimates below what the block matcher can resolve.
  const deadband = (v: number, floor: number) => (Math.abs(v) < floor ? 0 : v);
  const pan = clamp(deadband(panSpeed, 0.004), -1, 1);
  const tilt = clamp(deadband(tiltSpeed, 0.004), -1, 1);
  const zoom = clamp(deadband(zoomRate, 0.008), -1, 1);

  // Shake: what is left of the translation track after removing the smooth move.
  let jitter = 0;
  if (validC.length >= 4) {
    const xs = validC.map((p) => p.tx);
    const ys = validC.map((p) => p.ty);
    const window = Math.max(3, Math.round(fps * 0.4) | 1);
    const sx = smooth(xs, window);
    const sy = smooth(ys, window);
    let sum = 0;
    for (let i = 0; i < xs.length; i++) sum += (xs[i] - sx[i]) ** 2 + (ys[i] - sy[i]) ** 2;
    jitter = Math.sqrt(sum / xs.length) / width;
  }
  const shake = clamp01(jitter / 0.008);

  const meanChanged = mean(consecutive.map((p) => p.changed));
  const meanMad = mean(consecutive.map((p) => p.mad));
  const unexplained = validC.length ? mean(validC.map((p) => p.unexplained)) : 0;
  const cameraStill = Math.abs(pan) < MOVE_THRESHOLD && Math.abs(tilt) < MOVE_THRESHOLD && Math.abs(zoom) < ZOOM_THRESHOLD;
  let subject = clamp01(unexplained * 2.5);
  if (cameraStill && shake < SHAKE_THRESHOLD) subject = Math.max(subject, clamp01(meanChanged * 4));

  const odx = mean(validC.map((p) => p.outlierDx));
  const ody = mean(validC.map((p) => p.outlierDy));
  let subjectDirection: MotionRecord["subjectDirection"] = "none";
  if (subject >= 0.08 && Math.hypot(odx, ody) > 0.25) {
    subjectDirection = Math.abs(odx) >= Math.abs(ody) ? (odx > 0 ? "right" : "left") : ody > 0 ? "down" : "up";
  }

  const source = !fast && validL.length >= 2 && gap > 1 ? validL : validC;
  const residual = source.length ? mean(source.map((p) => p.residual)) : 0;
  const perPair = source === validL ? gap : 1;
  const magnitude = (Math.hypot(rate.tx, rate.ty) + Math.abs(rate.scale) * (Math.min(width, height) / 3)) * perPair;
  const parallax = magnitude > 0.3 ? clamp01(residual / (0.5 + magnitude)) : 0;

  const coverage = validC.length ? mean(validC.map((p) => p.validBlocks / Math.max(1, p.totalBlocks))) : 0;
  const confidence = consecutive.length ? clamp01(coverage * 1.5) * (validC.length / consecutive.length) : 0;

  const { label, secondary } = labelMove({ pan, tilt, zoom, shake, parallax });

  return {
    label,
    secondary,
    pan: round(pan),
    tilt: round(tilt),
    zoom: round(zoom),
    shake: round(shake),
    subject: round(subject),
    subjectDirection,
    parallax: round(parallax),
    energy: round(clamp01(meanMad / 30)),
    confidence: round(confidence),
    raw: {
      panSpeed: round(panSpeed, 4),
      tiltSpeed: round(tiltSpeed, 4),
      zoomRate: round(zoomRate, 4),
      jitter: round(jitter, 5),
      pairs: consecutive.length,
      validPairs: validC.length,
    },
  };
}

/** Names the dominant camera move from normalised components. */
export function labelMove(m: { pan: number; tilt: number; zoom: number; shake: number; parallax: number }): {
  label: CameraMove;
  secondary: string[];
} {
  const name = (kind: "pan" | "tilt" | "zoom", value: number): CameraMove => {
    if (kind === "pan") {
      if (Math.abs(value) >= WHIP_THRESHOLD) return value > 0 ? "whip-pan-right" : "whip-pan-left";
      return value > 0 ? "pan-right" : "pan-left";
    }
    if (kind === "tilt") {
      if (Math.abs(value) >= WHIP_THRESHOLD) return value > 0 ? "whip-tilt-up" : "whip-tilt-down";
      return value > 0 ? "tilt-up" : "tilt-down";
    }
    // Parallax separates a physical move through space from an optical zoom.
    if (m.parallax >= 0.3) return value > 0 ? "dolly-in" : "dolly-out";
    return value > 0 ? "zoom-in" : "zoom-out";
  };
  const parts = (
    [
      ["pan", m.pan],
      ["tilt", m.tilt],
      ["zoom", m.zoom],
    ] as Array<["pan" | "tilt" | "zoom", number]>
  )
    .filter(([k, v]) => Math.abs(v) >= (k === "zoom" ? ZOOM_THRESHOLD : MOVE_THRESHOLD))
    .sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]));

  const handheld = m.shake >= SHAKE_THRESHOLD;
  if (parts.length === 0) return { label: handheld ? "handheld" : "static", secondary: [] };
  const [kind, value] = parts[0];
  const secondary: string[] = [];
  for (const [k, v] of parts.slice(1)) {
    if (Math.abs(v) >= 0.5 * Math.abs(value)) secondary.push(name(k, v));
  }
  if (handheld) secondary.push("handheld");
  return { label: name(kind, value), secondary };
}
