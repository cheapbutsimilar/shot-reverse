import { describe, expect, it } from "vitest";
import { estimatePairMotion, labelMove, summarizeShotMotion, type PairMotion } from "../src/motion.js";
import { mulberry32 } from "../src/util.js";

const W = 128;
const H = 72;

/** A smooth random texture, large enough to crop moving windows out of. */
function texture(width: number, height: number, seed = 5): Float32Array {
  const rand = mulberry32(seed);
  const cell = 6;
  const gw = Math.ceil(width / cell) + 2;
  const gh = Math.ceil(height / cell) + 2;
  const grid = new Float32Array(gw * gh);
  for (let i = 0; i < grid.length; i++) grid[i] = rand() * 255;
  const out = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const gx = x / cell;
      const gy = y / cell;
      const x0 = Math.floor(gx);
      const y0 = Math.floor(gy);
      const fx = gx - x0;
      const fy = gy - y0;
      const a = grid[y0 * gw + x0];
      const b = grid[y0 * gw + x0 + 1];
      const c = grid[(y0 + 1) * gw + x0];
      const d = grid[(y0 + 1) * gw + x0 + 1];
      out[y * width + x] = a * (1 - fx) * (1 - fy) + b * fx * (1 - fy) + c * (1 - fx) * fy + d * fx * fy;
    }
  }
  return out;
}

const WORLD_W = 400;
const WORLD_H = 300;
const world = texture(WORLD_W, WORLD_H);

/** Renders the camera view: a window into the world at (cx, cy) with a zoom factor. */
function view(cx: number, cy: number, zoom = 1): Uint8Array {
  const out = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const wx = cx + (x - W / 2) / zoom;
      const wy = cy + (y - H / 2) / zoom;
      const x0 = Math.floor(wx);
      const y0 = Math.floor(wy);
      const fx = wx - x0;
      const fy = wy - y0;
      const i = y0 * WORLD_W + x0;
      out[y * W + x] = Math.round(
        world[i] * (1 - fx) * (1 - fy) + world[i + 1] * fx * (1 - fy) + world[i + WORLD_W] * (1 - fx) * fy + world[i + WORLD_W + 1] * fx * fy,
      );
    }
  }
  return out;
}

function track(frames: Uint8Array[], fps = 12) {
  const consecutive: PairMotion[] = [];
  for (let i = 1; i < frames.length; i++) consecutive.push(estimatePairMotion(frames[i - 1], frames[i], W, H));
  const long: PairMotion[] = [];
  const longGap = 4;
  for (let i = 0; i + longGap < frames.length; i += 2) long.push(estimatePairMotion(frames[i], frames[i + longGap], W, H));
  return summarizeShotMotion({ consecutive, long, longGap, fps, width: W, height: H });
}

describe("pair motion", () => {
  it("measures a horizontal content shift", () => {
    // Camera moves right by 3 px, so content moves left by 3 px.
    const m = estimatePairMotion(view(200, 150), view(203, 150), W, H);
    expect(m.tx).toBeCloseTo(-3, 0);
    expect(m.ty).toBeCloseTo(0, 0);
    expect(Math.abs(m.scale)).toBeLessThan(0.004);
    expect(m.validBlocks).toBeGreaterThan(m.totalBlocks * 0.8);
  });

  it("measures large shifts through the coarse search", () => {
    const m = estimatePairMotion(view(200, 150), view(189, 154), W, H);
    expect(m.tx).toBeCloseTo(11, 0);
    expect(m.ty).toBeCloseTo(-4, 0);
  });

  it("measures radial expansion as scale", () => {
    const m = estimatePairMotion(view(200, 150, 1), view(200, 150, 1.04), W, H);
    expect(m.scale).toBeGreaterThan(0.025);
    expect(m.scale).toBeLessThan(0.055);
    expect(Math.abs(m.tx)).toBeLessThan(0.5);
    expect(Math.abs(m.ty)).toBeLessThan(0.5);
  });

  it("reports nothing for identical or flat frames", () => {
    const frame = view(200, 150);
    const same = estimatePairMotion(frame, frame, W, H);
    expect(same).toMatchObject({ tx: 0, ty: 0, scale: 0, mad: 0, changed: 0 });
    const flat = new Uint8Array(W * H).fill(90);
    expect(estimatePairMotion(flat, flat, W, H).validBlocks).toBe(0);
  });

  it("accumulates a heat map of changed pixels", () => {
    const a = view(200, 150);
    const b = Uint8Array.from(a);
    for (let y = 16; y < 32; y++) for (let x = 80; x < 96; x++) b[y * W + x] = 255 - b[y * W + x];
    const heat = new Float32Array(Math.ceil(W / 8) * Math.ceil(H / 8));
    const m = estimatePairMotion(a, b, W, H, { heat, heatCell: 8 });
    expect(m.changed).toBeGreaterThan(0);
    expect(heat[2 * 16 + 10]).toBeGreaterThan(0);
    expect(heat[0]).toBe(0);
  });
});

describe("shot motion summary", () => {
  it("labels a locked-off shot static", () => {
    const frame = view(200, 150);
    const m = track(new Array(12).fill(frame));
    expect(m).toMatchObject({ label: "static", pan: 0, tilt: 0, zoom: 0, shake: 0, subject: 0 });
  });

  it("labels pans with sign and normalised speed", () => {
    // 2 px per frame at 12 fps on a 128 px frame = 0.1875 frame widths per second.
    const right = track(Array.from({ length: 16 }, (_, i) => view(150 + 2 * i, 150)));
    expect(right.label).toBe("pan-right");
    expect(right.pan).toBeCloseTo(0.1875, 1);
    expect(Math.abs(right.tilt)).toBeLessThan(0.03);
    const left = track(Array.from({ length: 16 }, (_, i) => view(250 - 2 * i, 150)));
    expect(left.label).toBe("pan-left");
    expect(left.pan).toBeCloseTo(-0.1875, 1);
  });

  it("resolves a slow sub-pixel pan over the long baseline", () => {
    // 0.3 px per frame: invisible to integer matching on consecutive frames.
    const m = track(Array.from({ length: 24 }, (_, i) => view(180 + 0.3 * i, 150)));
    expect(m.label).toBe("pan-right");
    expect(m.pan).toBeGreaterThan(0.015);
    expect(m.pan).toBeLessThan(0.045);
  });

  it("labels tilts", () => {
    // Camera moves up: content moves down.
    const up = track(Array.from({ length: 16 }, (_, i) => view(200, 180 - 1.5 * i)));
    expect(up.label).toBe("tilt-up");
    expect(up.tilt).toBeGreaterThan(0.15);
    const down = track(Array.from({ length: 16 }, (_, i) => view(200, 120 + 1.5 * i)));
    expect(down.label).toBe("tilt-down");
  });

  it("labels zooms", () => {
    const zoomIn = track(Array.from({ length: 16 }, (_, i) => view(200, 150, 1.02 ** i)));
    expect(zoomIn.label).toBe("zoom-in");
    expect(zoomIn.zoom).toBeGreaterThan(0.15);
    const zoomOut = track(Array.from({ length: 16 }, (_, i) => view(200, 150, 1.4 / 1.02 ** i)));
    expect(zoomOut.label).toBe("zoom-out");
    expect(zoomOut.zoom).toBeLessThan(-0.15);
  });

  it("labels a whip pan", () => {
    const m = track(Array.from({ length: 12 }, (_, i) => view(100 + 12 * i, 150)));
    expect(m.label).toBe("whip-pan-right");
    expect(m.pan).toBe(1);
  });

  it("detects handheld shake around a fixed position", () => {
    const rand = mulberry32(11);
    const frames = Array.from({ length: 24 }, () => view(200 + (rand() - 0.5) * 5, 150 + (rand() - 0.5) * 5));
    const m = track(frames);
    expect(m.shake).toBeGreaterThan(0.35);
    expect(m.label).toBe("handheld");
  });

  it("separates subject motion from a still camera", () => {
    const background = view(200, 150);
    const frames = Array.from({ length: 12 }, (_, i) => {
      const f = Uint8Array.from(background);
      const left = 20 + i * 3;
      for (let y = 24; y < 48; y++) for (let x = left; x < left + 24; x++) f[y * W + x] = (x * 37 + y * 91) % 2 ? 250 : 5;
      return f;
    });
    const m = track(frames);
    expect(m.label).toBe("static");
    expect(m.subject).toBeGreaterThan(0.05);
    expect(Math.abs(m.pan)).toBeLessThan(0.015);
  });
});

describe("move labels", () => {
  const still = { pan: 0, tilt: 0, zoom: 0, shake: 0, parallax: 0 };
  it("names the dominant component", () => {
    expect(labelMove(still)).toEqual({ label: "static", secondary: [] });
    expect(labelMove({ ...still, shake: 0.6 }).label).toBe("handheld");
    expect(labelMove({ ...still, pan: -0.3 }).label).toBe("pan-left");
    expect(labelMove({ ...still, tilt: -0.99 }).label).toBe("whip-tilt-down");
    expect(labelMove({ ...still, zoom: -0.2 }).label).toBe("zoom-out");
  });
  it("uses parallax to tell a dolly from a zoom", () => {
    expect(labelMove({ ...still, zoom: 0.2, parallax: 0.5 }).label).toBe("dolly-in");
    expect(labelMove({ ...still, zoom: -0.2, parallax: 0.5 }).label).toBe("dolly-out");
    expect(labelMove({ ...still, zoom: 0.2, parallax: 0.1 }).label).toBe("zoom-in");
  });
  it("lists weaker simultaneous moves as secondary", () => {
    expect(labelMove({ ...still, pan: 0.4, tilt: 0.3, shake: 0.5 })).toEqual({ label: "pan-right", secondary: ["tilt-up", "handheld"] });
    expect(labelMove({ ...still, pan: 0.4, tilt: 0.05 }).secondary).toEqual([]);
  });
});
