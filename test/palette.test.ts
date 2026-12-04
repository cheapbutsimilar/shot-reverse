import { describe, expect, it } from "vitest";
import {
  colorName,
  colorStats,
  describeLighting,
  extractPalette,
  hexToRgb,
  kmeansLab,
  labToHex,
  labToRgb,
  rgbBufferToLab,
  rgbToLab,
} from "../src/color.js";

/** An RGB buffer filled with colours in the given proportions. */
function swatches(parts: Array<[[number, number, number], number]>): Uint8Array {
  const total = parts.reduce((s, [, n]) => s + n, 0);
  const buf = new Uint8Array(total * 3);
  let o = 0;
  for (const [rgb, n] of parts) {
    for (let i = 0; i < n; i++) {
      buf[o++] = rgb[0];
      buf[o++] = rgb[1];
      buf[o++] = rgb[2];
    }
  }
  return buf;
}

describe("Lab conversion", () => {
  it("matches reference values", () => {
    const white = rgbToLab(255, 255, 255);
    expect(white[0]).toBeCloseTo(100, 1);
    expect(Math.abs(white[1])).toBeLessThan(0.1);
    expect(Math.abs(white[2])).toBeLessThan(0.1);
    const red = rgbToLab(255, 0, 0);
    expect(red[0]).toBeCloseTo(53.24, 1);
    expect(red[1]).toBeCloseTo(80.09, 1);
    expect(red[2]).toBeCloseTo(67.2, 1);
  });

  it("round-trips through Lab", () => {
    for (const rgb of [
      [12, 200, 90],
      [240, 30, 180],
      [128, 128, 128],
    ] as const) {
      const lab = rgbToLab(rgb[0], rgb[1], rgb[2]);
      expect(labToRgb(lab[0], lab[1], lab[2])).toEqual([...rgb]);
    }
  });
});

describe("k-means palette", () => {
  it("separates two colours with the right weights", () => {
    const buf = swatches([
      [[200, 30, 30], 700],
      [[20, 40, 200], 300],
    ]);
    const clusters = kmeansLab(rgbBufferToLab(buf), 5);
    expect(clusters).toHaveLength(2);
    expect(labToHex(clusters[0].lab)).toBe("#c81e1e");
    expect(clusters[0].weight).toBeCloseTo(0.7, 5);
    expect(labToHex(clusters[1].lab)).toBe("#1428c8");
    expect(clusters[1].weight).toBeCloseTo(0.3, 5);
  });

  it("collapses a flat image to a single colour", () => {
    const palette = extractPalette([swatches([[[31, 111, 139], 500]])], 5);
    expect(palette.colors).toHaveLength(1);
    expect(palette.colors[0].hex).toBe("#1f6f8b");
    expect(palette.colors[0].weight).toBe(1);
    expect(palette.contrast).toBe(0);
  });

  it("orders the palette by weight and is deterministic", () => {
    const frame = swatches([
      [[240, 200, 40], 500],
      [[30, 30, 30], 300],
      [[40, 160, 220], 150],
      [[250, 250, 250], 50],
    ]);
    const a = extractPalette([frame], 5);
    const b = extractPalette([frame], 5);
    expect(a).toEqual(b);
    expect(a.colors.map((c) => c.hex)).toEqual(["#f0c828", "#1e1e1e", "#28a0dc", "#fafafa"]);
    const weights = a.colors.map((c) => c.weight);
    expect(weights).toEqual([...weights].sort((x, y) => y - x));
    expect(weights.reduce((s, w) => s + w, 0)).toBeCloseTo(1, 2);
  });

  it("keeps near-identical shades together but distinct hues apart", () => {
    const buf = swatches([
      [[200, 30, 30], 300],
      [[204, 33, 28], 300],
      [[30, 200, 60], 400],
    ]);
    const clusters = kmeansLab(rgbBufferToLab(buf), 5);
    expect(clusters).toHaveLength(2);
    expect(clusters[0].weight).toBeCloseTo(0.6, 5);
  });

  it("pools pixels across several frames", () => {
    const palette = extractPalette([swatches([[[255, 0, 0], 100]]), swatches([[[0, 0, 255], 100]])], 4);
    expect(palette.colors.map((c) => c.hex).sort()).toEqual(["#0000ff", "#ff0000"]);
  });
});

describe("colour statistics", () => {
  it("scores saturation", () => {
    expect(colorStats([swatches([[[128, 128, 128], 10]])]).saturation).toBe(0);
    expect(colorStats([swatches([[[255, 0, 0], 10]])]).saturation).toBe(1);
  });

  it("reads warm and cool temperature", () => {
    const warm = colorStats([swatches([[[230, 150, 60], 10]])]);
    const cool = colorStats([swatches([[[60, 120, 220], 10]])]);
    expect(warm.temperature).toBeGreaterThan(0.3);
    expect(warm.temperatureLabel).toBe("warm");
    expect(cool.temperature).toBeLessThan(-0.3);
    expect(cool.temperatureLabel).toBe("cool");
    expect(warm.kelvin).toBeLessThan(cool.kelvin);
    expect(colorStats([swatches([[[128, 128, 128], 10]])]).temperatureLabel).toBe("neutral");
  });

  it("measures contrast and brightness", () => {
    const split = colorStats([
      swatches([
        [[0, 0, 0], 50],
        [[255, 255, 255], 50],
      ]),
    ]);
    expect(split.contrast).toBeGreaterThan(0.95);
    expect(split.brightness).toBeCloseTo(0.5, 1);
    expect(colorStats([swatches([[[20, 20, 20], 10]])]).brightness).toBeLessThan(0.1);
  });

  it("names colours in plain words", () => {
    expect(colorName("#ff0000")).toBe("vivid red");
    expect(colorName("#000000")).toBe("black");
    expect(colorName("#ffffff")).toBe("white");
    expect(colorName("#808080")).toBe("gray");
    expect(colorName("#0a3d4f")).toMatch(/^deep (cyan|teal|azure)$/);
    expect(colorName("#f4c7c3")).toMatch(/pale .*red|pale .*pink|pale .*orange/);
    expect(hexToRgb("#1f6f8b")).toEqual([31, 111, 139]);
  });

  it("describes lighting key and direction", () => {
    // 4x2 frame: bright left half, dark right half.
    const frame = new Uint8Array(4 * 2 * 3);
    for (let y = 0; y < 2; y++) {
      for (let x = 0; x < 4; x++) frame.fill(x < 2 ? 230 : 15, (y * 4 + x) * 3, (y * 4 + x) * 3 + 3);
    }
    const palette = extractPalette([frame], 3);
    const light = describeLighting([frame], 4, 2, palette);
    expect(light.direction).toBe("left");
    expect(light.quality).toBe("hard");
    expect(light.description).toContain("key light from frame left");

    const dark = new Uint8Array(4 * 2 * 3).fill(18);
    expect(describeLighting([dark], 4, 2, extractPalette([dark], 3))).toMatchObject({ key: "low-key", direction: "even" });
  });
});
