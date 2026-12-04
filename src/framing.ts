/**
 * Lens and framing heuristics from a few representative frames of a shot.
 *
 * None of this sees faces or objects. It reads where detail, colour contrast and
 * motion concentrate, and turns that into a subject region; shot size, angle,
 * composition notes and a focal-length class follow from the region and from
 * depth cues (focus spread, parallax). Treat the output as an informed guess.
 */
import { rgbToLab } from "./color.js";
import type { CameraAngle, DepthOfField, FocalClass, FramingRecord, MotionRecord, NormalizedBox, ShotSize } from "./types.js";
import { clamp01, mean, quantile, round, stddev } from "./util.js";

export interface FramingFrame {
  gray: Uint8Array;
  rgb: Uint8Array;
}

export interface FramingInput {
  frames: FramingFrame[];
  grayWidth: number;
  grayHeight: number;
  rgbWidth: number;
  rgbHeight: number;
  /** Changed-pixel counts on the saliency grid, when the camera is locked off. */
  motionHeat?: Float32Array | null;
  motion?: Pick<MotionRecord, "pan" | "tilt" | "zoom" | "parallax" | "subjectDirection" | "label">;
  /** Saliency grid cell size in gray pixels. */
  cell?: number;
}

function sobel(gray: Uint8Array, w: number, h: number): { mag: Float32Array; gy: Float32Array } {
  const mag = new Float32Array(w * h);
  const gyOut = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const tl = gray[i - w - 1];
      const tc = gray[i - w];
      const tr = gray[i - w + 1];
      const ml = gray[i - 1];
      const mr = gray[i + 1];
      const bl = gray[i + w - 1];
      const bc = gray[i + w];
      const br = gray[i + w + 1];
      const gx = tr + 2 * mr + br - tl - 2 * ml - bl;
      const gy = bl + 2 * bc + br - tl - 2 * tc - tr;
      mag[i] = Math.hypot(gx, gy) / 4;
      gyOut[i] = Math.abs(gy) / 4;
    }
  }
  return { mag, gy: gyOut };
}

function normalise(values: Float32Array): Float32Array {
  let max = 0;
  for (const v of values) if (v > max) max = v;
  const out = new Float32Array(values.length);
  if (max > 0) for (let i = 0; i < values.length; i++) out[i] = values[i] / max;
  return out;
}

/** Largest 4-connected region of a boolean grid. */
function largestComponent(mask: Uint8Array, w: number, h: number): number[] {
  const seen = new Uint8Array(mask.length);
  let best: number[] = [];
  for (let start = 0; start < mask.length; start++) {
    if (!mask[start] || seen[start]) continue;
    const stack = [start];
    const cells: number[] = [];
    seen[start] = 1;
    while (stack.length) {
      const i = stack.pop() as number;
      cells.push(i);
      const x = i % w;
      const y = (i - x) / w;
      const push = (j: number) => {
        if (mask[j] && !seen[j]) {
          seen[j] = 1;
          stack.push(j);
        }
      };
      if (x > 0) push(i - 1);
      if (x < w - 1) push(i + 1);
      if (y > 0) push(i - w);
      if (y < h - 1) push(i + w);
    }
    if (cells.length > best.length) best = cells;
  }
  return best;
}

const FOCAL_RANGES: Record<FocalClass, [number, number]> = {
  wide: [16, 28],
  normal: [35, 50],
  tele: [85, 135],
};

export function analyzeFraming(input: FramingInput): FramingRecord {
  const { grayWidth: w, grayHeight: h, rgbWidth: rw, rgbHeight: rh } = input;
  const cell = input.cell ?? 8;
  const gw = Math.ceil(w / cell);
  const gh = Math.ceil(h / cell);
  const cells = gw * gh;

  const edge = new Float32Array(cells);
  const colour = new Float32Array(cells);
  const rowProfile = new Float32Array(h);
  let symmetrySum = 0;
  const frames = input.frames.length ? input.frames : [];

  for (const frame of frames) {
    const { mag, gy } = sobel(frame.gray, w, h);
    const counts = new Float32Array(cells);
    const sums = new Float32Array(cells);
    for (let y = 0; y < h; y++) {
      let rowSum = 0;
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        const c = Math.floor(y / cell) * gw + Math.floor(x / cell);
        sums[c] += mag[i];
        counts[c]++;
        rowSum += gy[i];
      }
      rowProfile[y] += rowSum / w;
    }
    for (let c = 0; c < cells; c++) edge[c] += counts[c] ? sums[c] / counts[c] : 0;

    // Left/right mirror similarity on the gray frame.
    let diff = 0;
    let n = 0;
    for (let y = 0; y < h; y += 2) {
      for (let x = 0; x < w / 2; x += 2) {
        diff += Math.abs(frame.gray[y * w + x] - frame.gray[y * w + (w - 1 - x)]);
        n++;
      }
    }
    symmetrySum += n ? 1 - clamp01(diff / n / 64) : 0;

    // Colour distance of each cell from the frame border, in Lab.
    const lab = new Float32Array(cells * 3);
    const labCount = new Float32Array(cells);
    for (let y = 0; y < rh; y++) {
      for (let x = 0; x < rw; x++) {
        const i = (y * rw + x) * 3;
        const cx = Math.min(gw - 1, Math.floor((x / rw) * gw));
        const cy = Math.min(gh - 1, Math.floor((y / rh) * gh));
        const c = cy * gw + cx;
        const l = rgbToLab(frame.rgb[i], frame.rgb[i + 1], frame.rgb[i + 2]);
        lab[c * 3] += l[0];
        lab[c * 3 + 1] += l[1];
        lab[c * 3 + 2] += l[2];
        labCount[c]++;
      }
    }
    let bl = 0;
    let ba = 0;
    let bb = 0;
    let bn = 0;
    for (let c = 0; c < cells; c++) {
      if (!labCount[c]) continue;
      lab[c * 3] /= labCount[c];
      lab[c * 3 + 1] /= labCount[c];
      lab[c * 3 + 2] /= labCount[c];
      const x = c % gw;
      const y = (c - x) / gw;
      if (x === 0 || y === 0 || x === gw - 1 || y === gh - 1) {
        bl += lab[c * 3];
        ba += lab[c * 3 + 1];
        bb += lab[c * 3 + 2];
        bn++;
      }
    }
    if (bn) {
      bl /= bn;
      ba /= bn;
      bb /= bn;
    }
    for (let c = 0; c < cells; c++) {
      if (labCount[c]) colour[c] += Math.hypot(lab[c * 3] - bl, lab[c * 3 + 1] - ba, lab[c * 3 + 2] - bb);
    }
  }
  const frameCount = Math.max(1, frames.length);
  for (let c = 0; c < cells; c++) {
    edge[c] /= frameCount;
    colour[c] /= frameCount;
  }
  for (let y = 0; y < h; y++) rowProfile[y] /= frameCount;
  const symmetry = frames.length ? symmetrySum / frames.length : 0;

  // Focus spread: how much of the frame carries sharp detail.
  const edgeP95 = quantile(edge, 0.95);
  const hasDetail = edgeP95 >= 3;
  let focusSpread = 0;
  if (hasDetail) {
    let sharp = 0;
    for (const e of edge) if (e > 0.3 * edgeP95) sharp++;
    focusSpread = sharp / cells;
  }

  // Saliency: detail + colour contrast (+ motion when the camera is locked off).
  const edgeN = normalise(edge);
  const colourN = normalise(colour);
  const heat = input.motionHeat && input.motionHeat.length === cells ? normalise(input.motionHeat) : null;
  const heatActive = heat ? heat.some((v) => v > 0) : false;
  const saliency = new Float32Array(cells);
  for (let c = 0; c < cells; c++) {
    const x = (c % gw) / Math.max(1, gw - 1) - 0.5;
    const y = Math.floor(c / gw) / Math.max(1, gh - 1) - 0.5;
    const centre = 1 - 0.3 * Math.min(1, Math.hypot(x, y) / 0.7);
    const base = heatActive && heat ? 0.4 * edgeN[c] + 0.35 * colourN[c] + 0.25 * heat[c] : 0.55 * edgeN[c] + 0.45 * colourN[c];
    saliency[c] = base * centre;
  }
  const salMean = mean(saliency);
  const salStd = stddev(saliency);
  const hasSubject = salStd > 0.04 && (hasDetail || quantile(colour, 0.95) > 8);

  let subjectBox: NormalizedBox | null = null;
  let subjectCentroid: { x: number; y: number } | null = null;
  let subjectArea = 0;
  if (hasSubject) {
    const mask = new Uint8Array(cells);
    const threshold = salMean + 0.5 * salStd;
    for (let c = 0; c < cells; c++) mask[c] = saliency[c] > threshold ? 1 : 0;
    const region = largestComponent(mask, gw, gh);
    if (region.length) {
      let minX = gw;
      let maxX = 0;
      let minY = gh;
      let maxY = 0;
      let sx = 0;
      let sy = 0;
      let sw = 0;
      for (const c of region) {
        const x = c % gw;
        const y = (c - x) / gw;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        sx += (x + 0.5) * saliency[c];
        sy += (y + 0.5) * saliency[c];
        sw += saliency[c];
      }
      subjectBox = {
        x: round(minX / gw),
        y: round(minY / gh),
        w: round((maxX - minX + 1) / gw),
        h: round((maxY - minY + 1) / gh),
      };
      subjectCentroid = sw > 0 ? { x: round(sx / sw / gw), y: round(sy / sw / gh) } : { x: 0.5, y: 0.5 };
      subjectArea = region.length / cells;
    }
  }

  // Shot size from how much of the frame the subject region claims.
  let shotSize: ShotSize = "MS";
  let shotSizeConfidence = 0.1;
  if (subjectBox) {
    const boxHeight = subjectBox.h;
    if (focusSpread > 0.72 && subjectArea < 0.3) {
      shotSize = subjectArea < 0.08 ? "EWS" : "WS";
      shotSizeConfidence = 0.4;
    } else if (boxHeight >= 0.9 && subjectArea >= 0.5) {
      shotSize = "ECU";
      shotSizeConfidence = 0.4;
    } else if (boxHeight >= 0.7) {
      shotSize = "CU";
      shotSizeConfidence = 0.4;
    } else if (boxHeight >= 0.4) {
      shotSize = "MS";
      shotSizeConfidence = 0.45;
    } else if (boxHeight >= 0.18) {
      shotSize = "WS";
      shotSizeConfidence = 0.4;
    } else {
      shotSize = "EWS";
      shotSizeConfidence = 0.35;
    }
  }

  // Angle from the strongest horizontal line: a high horizon means the camera looks down.
  let horizon: number | null = null;
  let angle: CameraAngle = "eye-level";
  let angleConfidence = 0.2;
  {
    const profile = Array.from(rowProfile);
    const smoothed = profile.map((_, y) => mean(profile.slice(Math.max(0, y - 1), Math.min(h, y + 2))));
    const avg = mean(smoothed);
    let bestRow = -1;
    let bestValue = 0;
    for (let y = Math.floor(h * 0.15); y < Math.ceil(h * 0.85); y++) {
      if (smoothed[y] > bestValue) {
        bestValue = smoothed[y];
        bestRow = y;
      }
    }
    if (bestRow >= 0 && avg > 0.5 && bestValue / avg >= 2.5) {
      horizon = round(bestRow / h);
      if (horizon < 0.36) {
        angle = "high";
        angleConfidence = 0.45;
      } else if (horizon > 0.64) {
        angle = "low";
        angleConfidence = 0.45;
      } else {
        angleConfidence = 0.4;
      }
    }
  }

  // Depth of field and focal class from focus spread, parallax and shot size.
  const depthOfField: DepthOfField = !hasDetail ? "medium" : focusSpread < 0.3 ? "shallow" : focusSpread > 0.65 ? "deep" : "medium";
  let focalScore = 0; // negative = wide, positive = tele
  if (hasDetail) focalScore += focusSpread < 0.3 ? 1 : focusSpread > 0.65 ? -1 : 0;
  const parallax = input.motion?.parallax ?? 0;
  const translating = input.motion ? Math.abs(input.motion.pan) >= 0.015 || Math.abs(input.motion.tilt) >= 0.015 : false;
  if (translating) focalScore += parallax >= 0.3 ? -1 : parallax < 0.08 ? 0.5 : 0;
  if (subjectBox) focalScore += shotSize === "EWS" || shotSize === "WS" ? -0.75 : shotSize === "CU" || shotSize === "ECU" ? 0.75 : 0;
  const focalClass: FocalClass = focalScore <= -1 ? "wide" : focalScore >= 1 ? "tele" : "normal";
  const focalConfidence = hasDetail ? clamp01(0.25 + 0.15 * Math.abs(focalScore) + (translating ? 0.1 : 0)) : 0.1;

  // Composition notes.
  const composition: string[] = [];
  let headroom: number | null = null;
  if (subjectBox && subjectCentroid) {
    const { x, y } = subjectCentroid;
    if (Math.abs(x - 0.5) < 0.08 && Math.abs(y - 0.5) < 0.14) composition.push("centered subject");
    else if (Math.abs(x - 1 / 3) < 0.09) composition.push("rule of thirds (left third)");
    else if (Math.abs(x - 2 / 3) < 0.09) composition.push("rule of thirds (right third)");
    else if (x < 0.25) composition.push("subject at frame left edge");
    else if (x > 0.75) composition.push("subject at frame right edge");
    else composition.push("off-center subject");
    if (Math.abs(y - 1 / 3) < 0.07) composition.push("subject on upper third line");
    else if (Math.abs(y - 2 / 3) < 0.07) composition.push("subject on lower third line");

    headroom = subjectBox.y;
    if (shotSize !== "EWS" && shotSize !== "ECU") {
      if (headroom < 0.04) composition.push("tight headroom");
      else if (headroom <= 0.18) composition.push("balanced headroom");
      else if (headroom >= 0.35) composition.push("generous headroom");
    }
    if (subjectArea < 0.1) composition.push("large negative space");
    const direction = input.motion?.subjectDirection;
    if (direction === "right" && x < 0.45) composition.push("lead room to the right");
    if (direction === "left" && x > 0.55) composition.push("lead room to the left");
  } else {
    composition.push("no distinct subject region");
  }
  if (symmetry > 0.9 && hasDetail) composition.push("symmetrical frame");
  if (horizon !== null) {
    composition.push(horizon < 0.4 ? "high horizon line" : horizon > 0.6 ? "low horizon line" : "horizon near mid-frame");
  }

  return {
    shotSize,
    angle,
    focalClass,
    focalLengthMm: FOCAL_RANGES[focalClass],
    depthOfField,
    composition,
    subjectBox,
    subjectCentroid,
    headroom: headroom === null ? null : round(headroom),
    symmetry: round(symmetry),
    confidence: {
      shotSize: round(shotSizeConfidence, 2),
      angle: round(angleConfidence, 2),
      focal: round(focalConfidence, 2),
    },
    cues: {
      focusSpread: round(focusSpread),
      subjectArea: round(subjectArea),
      horizon,
      parallax: round(parallax),
    },
    source: "heuristic",
  };
}
