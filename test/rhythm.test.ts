import { describe, expect, it } from "vitest";
import { aggregateKoma, analyzeCutRhythm, analyzeKoma, estimateBeat, movedFlags } from "../src/rhythm.js";

/** Builds "new image" flags from a list of exposure lengths in frames. */
function exposures(lengths: number[]): boolean[] {
  const flags: boolean[] = [];
  for (const n of lengths) for (let i = 0; i < n; i++) flags.push(i === 0);
  return flags;
}
const repeat = (value: number, count: number) => new Array<number>(count).fill(value);
const spans = (lengths: number[]) => {
  let t = 0;
  return lengths.map((d) => ({ in: t, out: (t += d) }));
};

describe("koma (frame-hold) cadence", () => {
  it("reads motion on ones", () => {
    const k = analyzeKoma(exposures(repeat(1, 48)), 24);
    expect(k.cadence).toBe("on 1s");
    expect(k.grid.ones).toBe(1);
    expect(k.drawingsPerSecond).toBe(24);
    expect(k.breaks).toEqual([]);
  });

  it("reads motion on twos and threes", () => {
    const twos = analyzeKoma(exposures(repeat(2, 24)), 24);
    expect(twos.cadence).toBe("on 2s");
    expect(twos.grid.twos).toBe(1);
    expect(twos.drawingsPerSecond).toBe(12);

    const threes = analyzeKoma(exposures(repeat(3, 16)), 24);
    expect(threes.cadence).toBe("on 3s");
    expect(threes.drawingsPerSecond).toBe(8);
  });

  it("treats a frame that never changes as held", () => {
    const k = analyzeKoma(exposures([36]), 24);
    expect(k.cadence).toBe("held");
    expect(k.grid.holds).toBe(1);
    expect(k.heldRatio).toBe(1);
    expect(k.drawingsPerSecond).toBe(0);
  });

  it("rescales exposure lengths to a 24 fps base", () => {
    // Twos telecined to 30 fps alternate between 2 and 3 repeated frames.
    const pulldown = analyzeKoma(exposures([2, 3, 2, 3, 2, 3, 2, 3, 2, 3, 2, 3]), 30);
    expect(pulldown.cadence).toBe("on 2s");
    // Every frame new at 60 fps is still "on ones".
    expect(analyzeKoma(exposures(repeat(1, 60)), 60).cadence).toBe("on 1s");
  });

  it("reports where the timing changes", () => {
    const k = analyzeKoma(exposures([...repeat(3, 8), ...repeat(1, 24)]), 24, 100);
    expect(k.cadence).toBe("mixed");
    expect(k.breaks).toHaveLength(1);
    expect(k.breaks[0]).toMatchObject({ frame: 124, from: "on 3s", to: "on 1s" });
    expect(k.breaks[0].time).toBeCloseTo(124 / 24, 3);
  });

  it("flags a long hold after motion and the cadence that resumes", () => {
    const k = analyzeKoma(exposures([...repeat(2, 12), 24, ...repeat(1, 12)]), 24);
    expect(k.breaks.map((b) => `${b.from}>${b.to}`)).toEqual(["on 2s>hold", "on 2s>on 1s"]);
    expect(k.grid.holds).toBeCloseTo(24 / 60, 2);
  });

  it("ignores single-exposure blips", () => {
    const k = analyzeKoma(exposures([...repeat(2, 10), 1, ...repeat(2, 10)]), 24);
    expect(k.cadence).toBe("on 2s");
    expect(k.breaks).toEqual([]);
  });

  it("derives new-image flags from difference signals", () => {
    const mad = [9, 0.02, 3, 0.1, 0.1, 4];
    const changed = [1, 0, 0.2, 0, 0.01, 0.3];
    expect(movedFlags(mad, changed)).toEqual([true, false, true, false, true, true]);
    // The first frame of a sub-range always counts as new.
    expect(movedFlags(mad, changed, 3, 5)).toEqual([true, true]);
  });

  it("rolls shots up into a clip-level cadence", () => {
    const a = analyzeKoma(exposures(repeat(2, 24)), 24);
    const b = analyzeKoma(exposures(repeat(1, 12)), 24);
    const clip = aggregateKoma([
      { koma: a, frames: 48 },
      { koma: b, frames: 12 },
    ]);
    expect(clip.cadence).toBe("on 2s");
    expect(clip.grid.twos).toBeCloseTo(0.8, 2);
    expect(clip.grid.ones).toBeCloseTo(0.2, 2);
  });
});

describe("cut rhythm", () => {
  it("measures shot lengths and cut rate", () => {
    const r = analyzeCutRhythm(spans(repeat(2, 8)), 16);
    expect(r.shotCount).toBe(8);
    expect(r.cutCount).toBe(7);
    expect(r.cutsPerSecond).toBeCloseTo(7 / 16, 2);
    expect(r.averageShotLength).toBe(2);
    expect(r.variation).toBe(0);
    expect(r.cadence).toBe("fast, metronomic");
    expect(r.breaks).toEqual([]);
  });

  it("finds the cut beat and counts beats per shot", () => {
    const r = analyzeCutRhythm(spans([1.5, 3, 1.5, 1.5, 3, 4.5, 1.5, 3]), 19.5);
    expect(r.beat).not.toBeNull();
    expect(r.beat?.period).toBeCloseTo(1.5, 1);
    expect(r.beat?.bpm).toBeCloseTo(40, 0);
    expect(r.perShot[1].beats).toBeCloseTo(2, 1);
    expect(r.perShot.every((s) => s.onGrid)).toBe(true);
  });

  it("does not invent a beat from irregular or sparse cuts", () => {
    expect(estimateBeat([1.13, 2.71, 0.94, 3.37, 1.62, 2.23, 0.71])).toBeNull();
    expect(estimateBeat([2, 2, 2])).toBeNull();
  });

  it("marks a long shot among short ones as a hold", () => {
    const r = analyzeCutRhythm(spans([1, 1, 1, 4, 1, 1, 1]), 10);
    expect(r.breaks).toHaveLength(1);
    expect(r.breaks[0]).toMatchObject({ shotIndex: 3, kind: "hold", time: 3 });
    expect(r.perShot[3]).toMatchObject({ isBreak: true, breakKind: "hold", deviation: 4 });
  });

  it("marks a short shot among long ones as a burst", () => {
    const r = analyzeCutRhythm(spans([2, 2, 2, 0.5, 2, 2, 2]), 12.5);
    const burst = r.breaks.find((b) => b.kind === "burst");
    expect(burst?.shotIndex).toBe(3);
    expect(r.perShot[3].breakKind).toBe("burst");
  });

  it("handles a single take", () => {
    const r = analyzeCutRhythm(spans([12]), 12);
    expect(r.cutCount).toBe(0);
    expect(r.cutsPerSecond).toBe(0);
    expect(r.cadence).toBe("single take");
    expect(r.beat).toBeNull();
  });
});
