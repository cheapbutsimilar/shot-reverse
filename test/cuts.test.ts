import { describe, expect, it } from "vitest";
import { cutsToShots, detectDiffCuts, enforceMinShot, mergeCuts, sceneScoreToConfidence } from "../src/cuts.js";

const FPS = 24;

describe("frame-difference cut detection", () => {
  it("finds isolated spikes", () => {
    const diffs = new Array<number>(144).fill(0.6);
    diffs[48] = 60;
    diffs[96] = 35;
    const cuts = detectDiffCuts(diffs, FPS);
    expect(cuts.map((c) => c.frame)).toEqual([48, 96]);
    expect(cuts[0].time).toBe(2);
    expect(cuts[0].confidence).toBeGreaterThan(cuts[1].confidence);
    expect(cuts[0].confidence).toBeLessThanOrEqual(1);
  });

  it("does not read sustained fast motion as cuts", () => {
    const diffs = new Array<number>(120).fill(0).map((_, i) => 20 + (i % 3));
    expect(detectDiffCuts(diffs, FPS)).toEqual([]);
  });

  it("still finds a cut inside motion when it clearly stands out", () => {
    const diffs = new Array<number>(120).fill(6);
    diffs[60] = 70;
    expect(detectDiffCuts(diffs, FPS).map((c) => c.frame)).toEqual([60]);
  });

  it("ignores small changes and the first frame", () => {
    const diffs = new Array<number>(48).fill(0);
    diffs[0] = 90;
    diffs[20] = 4;
    expect(detectDiffCuts(diffs, FPS)).toEqual([]);
  });

  it("keeps only the stronger of two adjacent spikes", () => {
    const diffs = new Array<number>(72).fill(0.2);
    diffs[30] = 40;
    diffs[31] = 55;
    expect(detectDiffCuts(diffs, FPS).map((c) => c.frame)).toEqual([31]);
  });
});

describe("cut merge", () => {
  const base = { duration: 10, minShot: 0.4, maxShots: 60 };

  it("fuses detections that agree and raises the confidence", () => {
    const cuts = mergeCuts([{ time: 2, score: 0.45 }], [{ frame: 48, time: 2, confidence: 0.7 }], base);
    expect(cuts).toHaveLength(1);
    expect(cuts[0].time).toBe(2);
    expect(cuts[0].sources).toEqual(["scene", "diff"]);
    expect(cuts[0].confidence).toBeGreaterThan(0.9);
    expect(cuts[0].confidence).toBeGreaterThan(sceneScoreToConfidence(0.45));
  });

  it("matches within the tolerance and prefers the scene timestamp", () => {
    const cuts = mergeCuts([{ time: 2.0, score: 0.6 }], [{ frame: 49, time: 2.0417, confidence: 0.6 }], base);
    expect(cuts).toHaveLength(1);
    expect(cuts[0].time).toBe(2.0);
  });

  it("keeps detections that are further apart than the tolerance separate", () => {
    const cuts = mergeCuts([{ time: 2, score: 0.6 }], [{ frame: 72, time: 3, confidence: 0.8 }], base);
    expect(cuts.map((c) => c.time)).toEqual([2, 3]);
    expect(cuts[0].sources).toEqual(["scene"]);
    expect(cuts[1].sources).toEqual(["diff"]);
  });

  it("drops weak scene scores unless the diff detector agrees", () => {
    expect(mergeCuts([{ time: 4, score: 0.18 }], [], base)).toEqual([]);
    const confirmed = mergeCuts([{ time: 4, score: 0.18 }], [{ frame: 96, time: 4, confidence: 0.6 }], base);
    expect(confirmed).toHaveLength(1);
    expect(confirmed[0].sources).toEqual(["scene", "diff"]);
  });

  it("discounts single-source cuts", () => {
    const [sceneOnly] = mergeCuts([{ time: 3, score: 0.5 }], [], base);
    const [diffOnly] = mergeCuts([], [{ frame: 72, time: 3, confidence: 1 }], base);
    expect(sceneOnly.confidence).toBeCloseTo(0.9, 5);
    expect(diffOnly.confidence).toBeCloseTo(0.85, 5);
  });

  it("collapses a run of scene hits onto the strongest frame", () => {
    const cuts = mergeCuts(
      [
        { time: 5.0, score: 0.35 },
        { time: 5.0417, score: 0.8 },
        { time: 5.0833, score: 0.4 },
      ],
      [],
      base,
    );
    expect(cuts).toHaveLength(1);
    expect(cuts[0].time).toBe(5.0417);
  });

  it("removes the weaker boundary of a shot shorter than min-shot", () => {
    const scene = [
      { time: 2.0, score: 0.9 },
      { time: 2.2, score: 0.35 },
      { time: 6.0, score: 0.9 },
    ];
    const cuts = mergeCuts(scene, [], base);
    expect(cuts.map((c) => c.time)).toEqual([2.0, 6.0]);
    // With a smaller minimum the short shot survives.
    expect(mergeCuts(scene, [], { ...base, minShot: 0.1 }).map((c) => c.time)).toEqual([2.0, 2.2, 6.0]);
  });

  it("merges short shots at the clip edges into their only neighbour", () => {
    const cuts = mergeCuts(
      [
        { time: 0.2, score: 0.9 },
        { time: 5, score: 0.9 },
        { time: 9.9, score: 0.9 },
      ],
      [],
      base,
    );
    expect(cuts.map((c) => c.time)).toEqual([5]);
  });

  it("resolves chains of short shots without leaving a short one behind", () => {
    const cuts = [1.0, 1.2, 1.4, 1.6, 5].map((time, i) => ({ time, confidence: 0.5 + i * 0.05, sources: ["scene" as const] }));
    const kept = enforceMinShot(cuts, 10, 0.4);
    const edges = [0, ...kept.map((c) => c.time), 10];
    for (let i = 1; i < edges.length; i++) expect(edges[i] - edges[i - 1]).toBeGreaterThanOrEqual(0.4 - 1e-9);
    expect(kept.map((c) => c.time)).toContain(5);
  });

  it("keeps the most confident cuts when max-shots is exceeded", () => {
    const scene = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((time, i) => ({ time, score: 0.3 + i * 0.02 }));
    const cuts = mergeCuts(scene, [], { ...base, maxShots: 4 });
    expect(cuts).toHaveLength(3);
    expect(cuts.map((c) => c.time)).toEqual([7, 8, 9]);
    expect(mergeCuts(scene, [], { ...base, maxShots: 1 })).toEqual([]);
  });

  it("discards cuts outside the clip", () => {
    expect(mergeCuts([{ time: 0, score: 0.9 }, { time: 10, score: 0.9 }, { time: 12, score: 0.9 }], [], base)).toEqual([]);
  });
});

describe("cuts to shots", () => {
  it("covers the whole clip with frame-snapped spans", () => {
    const shots = cutsToShots(
      [
        { time: 2.01, confidence: 0.8, sources: ["scene"] },
        { time: 3.5, confidence: 0.6, sources: ["diff"] },
      ],
      180,
      FPS,
    );
    expect(shots.map((s) => [s.inFrame, s.outFrame])).toEqual([
      [0, 48],
      [48, 84],
      [84, 180],
    ]);
    expect(shots[0]).toMatchObject({ in: 0, out: 2, inConfidence: 1, outConfidence: 0.8, sources: [] });
    expect(shots[1]).toMatchObject({ in: 2, out: 3.5, inConfidence: 0.8, outConfidence: 0.6, sources: ["scene"] });
    expect(shots[2]).toMatchObject({ out: 7.5, inConfidence: 0.6, outConfidence: 1, sources: ["diff"] });
  });

  it("returns one shot when there are no cuts", () => {
    const shots = cutsToShots([], 240, FPS);
    expect(shots).toHaveLength(1);
    expect(shots[0]).toMatchObject({ inFrame: 0, outFrame: 240, in: 0, out: 10 });
  });
});
