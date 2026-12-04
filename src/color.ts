/**
 * Colour analysis on small RGB buffers: Lab conversion, k-means palettes,
 * saturation / temperature / contrast statistics and plain-language colour names.
 * Pure functions; no I/O.
 */
import type { LightingRecord, PaletteColor, PaletteRecord } from "./types.js";
import { clamp, clamp01, mulberry32, quantile, round } from "./util.js";

export type Lab = [number, number, number];

function srgbToLinear(c: number): number {
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

function linearToSrgb(v: number): number {
  const c = v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055;
  return Math.round(clamp(c, 0, 1) * 255);
}

const LINEAR_LUT = new Float64Array(256);
for (let i = 0; i < 256; i++) LINEAR_LUT[i] = srgbToLinear(i);

// D65 reference white.
const XN = 0.95047;
const YN = 1;
const ZN = 1.08883;

function labF(t: number): number {
  return t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116;
}

function labFInv(t: number): number {
  const t3 = t * t * t;
  return t3 > 0.008856 ? t3 : (t - 16 / 116) / 7.787;
}

export function rgbToXyz(r: number, g: number, b: number): [number, number, number] {
  const rl = LINEAR_LUT[r];
  const gl = LINEAR_LUT[g];
  const bl = LINEAR_LUT[b];
  return [
    rl * 0.4124564 + gl * 0.3575761 + bl * 0.1804375,
    rl * 0.2126729 + gl * 0.7151522 + bl * 0.072175,
    rl * 0.0193339 + gl * 0.119192 + bl * 0.9503041,
  ];
}

export function rgbToLab(r: number, g: number, b: number): Lab {
  const [x, y, z] = rgbToXyz(r, g, b);
  const fx = labF(x / XN);
  const fy = labF(y / YN);
  const fz = labF(z / ZN);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

export function labToRgb(L: number, a: number, b: number): [number, number, number] {
  const fy = (L + 16) / 116;
  const x = XN * labFInv(fy + a / 500);
  const y = YN * labFInv(fy);
  const z = ZN * labFInv(fy - b / 200);
  return [
    linearToSrgb(x * 3.2404542 + y * -1.5371385 + z * -0.4985314),
    linearToSrgb(x * -0.969266 + y * 1.8760108 + z * 0.041556),
    linearToSrgb(x * 0.0556434 + y * -0.2040259 + z * 1.0572252),
  ];
}

export function rgbToHex(r: number, g: number, b: number): string {
  const h = (v: number) => clamp(Math.round(v), 0, 255).toString(16).padStart(2, "0");
  return `#${h(r)}${h(g)}${h(b)}`;
}

export function labToHex(lab: Lab): string {
  const [r, g, b] = labToRgb(lab[0], lab[1], lab[2]);
  return rgbToHex(r, g, b);
}

export function hexToRgb(hex: string): [number, number, number] {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return [0, 0, 0];
  const v = parseInt(m[1], 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}

/** Converts interleaved RGB bytes to interleaved Lab floats. */
export function rgbBufferToLab(rgb: Uint8Array, stride = 1): Float32Array {
  const pixels = Math.floor(rgb.length / 3);
  const count = Math.ceil(pixels / stride);
  const out = new Float32Array(count * 3);
  let o = 0;
  for (let p = 0; p < pixels; p += stride) {
    const lab = rgbToLab(rgb[p * 3], rgb[p * 3 + 1], rgb[p * 3 + 2]);
    out[o++] = lab[0];
    out[o++] = lab[1];
    out[o++] = lab[2];
  }
  return out;
}

export interface Cluster {
  lab: Lab;
  weight: number;
}

/**
 * k-means in CIE Lab with deterministic k-means++ seeding. Clusters closer than
 * `mergeDeltaE` are fused afterwards, so a flat image yields one colour rather
 * than k copies of it. Result is sorted by weight, heaviest first.
 */
export function kmeansLab(
  points: Float32Array,
  k: number,
  options: { seed?: number; maxIterations?: number; mergeDeltaE?: number } = {},
): Cluster[] {
  const n = Math.floor(points.length / 3);
  if (n === 0) return [];
  const rand = mulberry32(options.seed ?? 1337);
  const maxIterations = options.maxIterations ?? 24;
  const mergeDeltaE = options.mergeDeltaE ?? 7;
  k = Math.max(1, Math.min(k, n));

  const centers = new Float64Array(k * 3);
  const dist = new Float64Array(n).fill(Infinity);
  const first = Math.floor(rand() * n);
  centers.set([points[first * 3], points[first * 3 + 1], points[first * 3 + 2]], 0);
  for (let c = 1; c < k; c++) {
    let total = 0;
    const pc = (c - 1) * 3;
    for (let i = 0; i < n; i++) {
      const d =
        (points[i * 3] - centers[pc]) ** 2 +
        (points[i * 3 + 1] - centers[pc + 1]) ** 2 +
        (points[i * 3 + 2] - centers[pc + 2]) ** 2;
      if (d < dist[i]) dist[i] = d;
      total += dist[i];
    }
    let pick = n - 1;
    if (total > 0) {
      let target = rand() * total;
      for (let i = 0; i < n; i++) {
        target -= dist[i];
        if (target <= 0) {
          pick = i;
          break;
        }
      }
    } else {
      pick = Math.floor(rand() * n);
    }
    centers.set([points[pick * 3], points[pick * 3 + 1], points[pick * 3 + 2]], c * 3);
  }

  const assign = new Int32Array(n).fill(-1);
  const sums = new Float64Array(k * 3);
  const counts = new Int32Array(k);
  for (let iter = 0; iter < maxIterations; iter++) {
    let changed = 0;
    sums.fill(0);
    counts.fill(0);
    for (let i = 0; i < n; i++) {
      const L = points[i * 3];
      const a = points[i * 3 + 1];
      const b = points[i * 3 + 2];
      let best = 0;
      let bestD = Infinity;
      for (let c = 0; c < k; c++) {
        const d = (L - centers[c * 3]) ** 2 + (a - centers[c * 3 + 1]) ** 2 + (b - centers[c * 3 + 2]) ** 2;
        if (d < bestD) {
          bestD = d;
          best = c;
        }
      }
      if (assign[i] !== best) {
        assign[i] = best;
        changed++;
      }
      sums[best * 3] += L;
      sums[best * 3 + 1] += a;
      sums[best * 3 + 2] += b;
      counts[best]++;
    }
    for (let c = 0; c < k; c++) {
      if (counts[c] === 0) continue;
      centers[c * 3] = sums[c * 3] / counts[c];
      centers[c * 3 + 1] = sums[c * 3 + 1] / counts[c];
      centers[c * 3 + 2] = sums[c * 3 + 2] / counts[c];
    }
    if (changed === 0) break;
  }

  let clusters: Array<{ lab: Lab; count: number }> = [];
  for (let c = 0; c < k; c++) {
    if (counts[c] > 0) clusters.push({ lab: [centers[c * 3], centers[c * 3 + 1], centers[c * 3 + 2]], count: counts[c] });
  }
  // Fuse near-identical clusters, heaviest first.
  clusters.sort((a, b) => b.count - a.count);
  const merged: Array<{ lab: Lab; count: number }> = [];
  for (const c of clusters) {
    const target = merged.find(
      (m) => Math.hypot(m.lab[0] - c.lab[0], m.lab[1] - c.lab[1], m.lab[2] - c.lab[2]) < mergeDeltaE,
    );
    if (target) {
      const total = target.count + c.count;
      target.lab = [
        (target.lab[0] * target.count + c.lab[0] * c.count) / total,
        (target.lab[1] * target.count + c.lab[1] * c.count) / total,
        (target.lab[2] * target.count + c.lab[2] * c.count) / total,
      ];
      target.count = total;
    } else {
      merged.push({ lab: [...c.lab] as Lab, count: c.count });
    }
  }
  clusters = merged.sort((a, b) => b.count - a.count);
  return clusters.map((c) => ({ lab: c.lab, weight: c.count / n }));
}

const HUE_NAMES: Array<[number, string]> = [
  [15, "red"],
  [40, "orange"],
  [52, "amber"],
  [68, "yellow"],
  [95, "lime"],
  [150, "green"],
  [178, "teal"],
  [200, "cyan"],
  [225, "azure"],
  [255, "blue"],
  [275, "indigo"],
  [295, "violet"],
  [325, "magenta"],
  [345, "pink"],
  [361, "red"],
];

export function rgbToHsv(r: number, g: number, b: number): [number, number, number] {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let h = 0;
  if (d > 0) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return [h, max === 0 ? 0 : d / max, max / 255];
}

/** A short human name such as "deep teal" or "pale gray", for prompts and reports. */
export function colorName(hex: string): string {
  const [r, g, b] = hexToRgb(hex);
  const [L, a, bb] = rgbToLab(r, g, b);
  const chroma = Math.hypot(a, bb);
  if (chroma < 9) {
    if (L < 12) return "black";
    if (L < 32) return "charcoal";
    if (L < 58) return "gray";
    if (L < 82) return "silver gray";
    if (L < 95) return "off-white";
    return "white";
  }
  const [h, s] = rgbToHsv(r, g, b);
  let hue = "red";
  for (const [limit, name] of HUE_NAMES) {
    if (h < limit) {
      hue = name;
      break;
    }
  }
  if ((hue === "orange" || hue === "amber") && L < 45) hue = "brown";
  // Fully saturated colours read as "vivid" whatever their lightness.
  if (s > 0.8 && chroma > 55 && L >= 25) return `vivid ${hue}`;
  const tone = L < 28 ? "deep" : L < 48 ? "dark" : L > 82 ? "pale" : L > 66 ? "light" : "";
  const muted = s < 0.3 ? "muted" : "";
  return [tone, muted, hue].filter(Boolean).join(" ");
}

/** Planckian locus in CIE 1960 uv (Krystek's approximation, 1000–15000 K). */
function planckianUv(t: number): [number, number] {
  const u = (0.860117757 + 1.54118254e-4 * t + 1.28641212e-7 * t * t) / (1 + 8.42420235e-4 * t + 7.08145163e-7 * t * t);
  const v = (0.317398726 + 4.22806245e-5 * t + 4.20481691e-8 * t * t) / (1 - 2.89741816e-5 * t + 1.61456053e-7 * t * t);
  return [u, v];
}

/**
 * Correlated colour temperature of an average colour: the black-body
 * temperature whose chromaticity is nearest in CIE 1960 uv, searched over
 * 1500–15000 K. Saturated colours simply land on the nearest end of the scale.
 */
export function estimateKelvin(r: number, g: number, b: number): number {
  const [x, y, z] = rgbToXyz(clamp(Math.round(r), 0, 255), clamp(Math.round(g), 0, 255), clamp(Math.round(b), 0, 255));
  const denom = x + 15 * y + 3 * z;
  if (denom <= 1e-6) return 6500;
  const u = (4 * x) / denom;
  const v = (6 * y) / denom;
  let best = 6500;
  let bestDistance = Infinity;
  for (let t = 1500; t <= 15000; t += 50) {
    const [pu, pv] = planckianUv(t);
    const d = (pu - u) ** 2 + (pv - v) ** 2;
    if (d < bestDistance) {
      bestDistance = d;
      best = t;
    }
  }
  return best;
}

export interface ColorStats {
  saturation: number;
  temperature: number;
  temperatureLabel: "cool" | "neutral" | "warm";
  kelvin: number;
  contrast: number;
  brightness: number;
  meanRgb: [number, number, number];
}

/** Saturation, temperature, contrast and brightness of one or more RGB buffers. */
export function colorStats(buffers: Uint8Array[]): ColorStats {
  let n = 0;
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let chromaSum = 0;
  let sumA = 0;
  let sumBb = 0;
  let sumL = 0;
  const lum: number[] = [];
  for (const buf of buffers) {
    for (let i = 0; i + 2 < buf.length; i += 3) {
      const r = buf[i];
      const g = buf[i + 1];
      const b = buf[i + 2];
      sumR += r;
      sumG += g;
      sumB += b;
      chromaSum += (Math.max(r, g, b) - Math.min(r, g, b)) / 255;
      const lab = rgbToLab(r, g, b);
      sumL += lab[0];
      sumA += lab[1];
      sumBb += lab[2];
      lum.push(lab[0]);
      n++;
    }
  }
  if (n === 0) {
    return { saturation: 0, temperature: 0, temperatureLabel: "neutral", kelvin: 6500, contrast: 0, brightness: 0, meanRgb: [0, 0, 0] };
  }
  const meanRgb: [number, number, number] = [sumR / n, sumG / n, sumB / n];
  // Warmth follows the yellow-blue axis, with a smaller push from red-green.
  const warmth = clamp((sumBb / n + 0.35 * (sumA / n)) / 35, -1, 1);
  return {
    saturation: round(chromaSum / n),
    temperature: round(warmth),
    temperatureLabel: warmth > 0.15 ? "warm" : warmth < -0.15 ? "cool" : "neutral",
    kelvin: estimateKelvin(meanRgb[0], meanRgb[1], meanRgb[2]),
    contrast: round(clamp01((quantile(lum, 0.95) - quantile(lum, 0.05)) / 100)),
    brightness: round(clamp01(sumL / n / 100)),
    meanRgb,
  };
}

/** Dominant palette (k-means in Lab) plus colour statistics for a set of RGB frames. */
export function extractPalette(frames: Uint8Array[], k = 5, seed = 1337): PaletteRecord {
  const maxPoints = 24_000;
  const totalPixels = frames.reduce((s, f) => s + Math.floor(f.length / 3), 0);
  const stride = Math.max(1, Math.ceil(totalPixels / maxPoints));
  const parts = frames.map((f) => rgbBufferToLab(f, stride));
  const points = new Float32Array(parts.reduce((s, p) => s + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    points.set(p, offset);
    offset += p.length;
  }
  const clusters = kmeansLab(points, k, { seed });
  const colors: PaletteColor[] = clusters.map((c) => {
    const hex = labToHex(c.lab);
    return {
      hex,
      name: colorName(hex),
      weight: round(c.weight),
      lab: [round(c.lab[0], 1), round(c.lab[1], 1), round(c.lab[2], 1)],
    };
  });
  const stats = colorStats(frames);
  return {
    colors,
    saturation: stats.saturation,
    temperature: stats.temperature,
    temperatureLabel: stats.temperatureLabel,
    kelvin: stats.kelvin,
    contrast: stats.contrast,
    brightness: stats.brightness,
  };
}

/** Lighting read from luminance distribution: key, hardness and the brighter side of frame. */
export function describeLighting(frames: Uint8Array[], width: number, height: number, palette: PaletteRecord): LightingRecord {
  let left = 0;
  let right = 0;
  let top = 0;
  let bottom = 0;
  let nl = 0;
  let nr = 0;
  let nt = 0;
  let nb = 0;
  for (const buf of frames) {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 3;
        if (i + 2 >= buf.length) break;
        const l = 0.2126 * buf[i] + 0.7152 * buf[i + 1] + 0.0722 * buf[i + 2];
        if (x < width / 2) {
          left += l;
          nl++;
        } else {
          right += l;
          nr++;
        }
        if (y < height / 2) {
          top += l;
          nt++;
        } else {
          bottom += l;
          nb++;
        }
      }
    }
  }
  const lr = (nr ? right / nr : 0) - (nl ? left / nl : 0);
  const tb = (nb ? bottom / nb : 0) - (nt ? top / nt : 0);
  let direction: LightingRecord["direction"] = "even";
  const threshold = 14;
  if (Math.abs(lr) >= threshold || Math.abs(tb) >= threshold) {
    if (Math.abs(lr) >= Math.abs(tb)) direction = lr > 0 ? "right" : "left";
    else direction = tb > 0 ? "bottom" : "top";
  }
  const key: LightingRecord["key"] = palette.brightness < 0.33 ? "low-key" : palette.brightness > 0.68 ? "high-key" : "mid-key";
  const quality: LightingRecord["quality"] = palette.contrast > 0.7 ? "hard" : palette.contrast < 0.4 ? "soft" : "medium";

  const qualityText = quality === "hard" ? "hard and high-contrast" : quality === "soft" ? "soft and low-contrast" : "moderate contrast";
  const tempText =
    palette.temperatureLabel === "warm" ? "warm cast" : palette.temperatureLabel === "cool" ? "cool cast" : "neutral white balance";
  const dirText =
    direction === "even"
      ? "evenly distributed"
      : direction === "top"
        ? "brightest toward the top of frame"
        : direction === "bottom"
          ? "brightest toward the bottom of frame"
          : `key light from frame ${direction}`;
  return {
    key,
    quality,
    direction,
    description: `${key} lighting, ${qualityText}, ${tempText}, ${dirText}`,
  };
}
