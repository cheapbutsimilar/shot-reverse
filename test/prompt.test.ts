import { describe, expect, it } from "vitest";
import {
  ACTION_PLACEHOLDER,
  SUBJECT_PLACEHOLDER,
  buildNegative,
  describeCamera,
  describeColor,
  describeLens,
  klingDuration,
  renderKlingPrompt,
  renderPromptSheet,
  renderSeedancePrompt,
  seedanceDuration,
} from "../src/prompt.js";
import { makeResult, makeShot } from "./fixtures.js";

const context = { aspectRatio: "16:9" };

describe("Seedance prompt", () => {
  it("emits every slot of the grammar, in order", () => {
    const prompt = renderSeedancePrompt(makeShot(), context);
    const labels = prompt.text.split("\n").map((line) => line.slice(0, line.indexOf(":")));
    expect(labels).toEqual(["Settings", "Subject/Action", "Camera", "Lens", "Lighting", "Color", "Duration", "Negative prompt"]);
    expect(prompt.text).toMatchInlineSnapshot(`
      "Settings: Seedance 2.5 · 16:9 · 6s
      Subject/Action: [SUBJECT] — [ACTION]; moderate subject motion toward frame right.
      Camera: medium shot, eye-level, slow pan right; rule of thirds (left third), balanced headroom.
      Lens: normal lens look (≈35–50mm), medium depth of field.
      Lighting: mid-key lighting, moderate contrast, warm cast, key light from frame left.
      Color: palette of orange (#c9763a), deep cyan (#0a3d4f), charcoal (#222222); rich saturation, warm grade, medium contrast.
      Duration: 6s, one continuous shot [0–6s]; reference shot runs 6s.
      Negative prompt: cuts or scene changes, camera shake, jitter, cold blue cast, on-screen text, subtitles, watermarks, logos, flicker, morphing, warped anatomy."
    `);
  });

  it("returns the slots as structured fields too", () => {
    const prompt = renderSeedancePrompt(makeShot(), context);
    expect(prompt).toMatchObject({
      target: "seedance",
      subject: SUBJECT_PLACEHOLDER,
      action: ACTION_PLACEHOLDER,
      duration: 6,
      sourceDuration: 6,
      aspectRatio: "16:9",
    });
    expect(prompt.text).toContain(prompt.camera);
    expect(prompt.text).toContain(prompt.lens);
    expect(prompt.text).toContain(prompt.negative);
  });

  it("fills subject and action from overrides, then from vision, then placeholders", () => {
    const shot = makeShot({ vision: { subject: "a red fox", action: "trots across fresh snow", setting: "pine forest at dawn" } });
    const fromVision = renderSeedancePrompt(shot, context);
    expect(fromVision.text).toContain("Subject/Action: a red fox — trots across fresh snow, pine forest at dawn;");
    const overridden = renderSeedancePrompt(shot, context, { subject: "a clay robot", action: "waves", style: "stop-motion claymation" });
    expect(overridden.subject).toBe("a clay robot");
    expect(overridden.text).toContain("a clay robot — waves, pine forest at dawn;");
    expect(overridden.text).toContain("Style: stop-motion claymation.");
    expect(overridden.text).not.toContain(SUBJECT_PLACEHOLDER);
  });

  it("clamps the generation length and says how to trim", () => {
    const short = renderSeedancePrompt(makeShot({ duration: 1.25, out: 1.25 }), context);
    expect(short.duration).toBe(4);
    expect(short.text).toContain("Settings: Seedance 2.5 · 16:9 · 4s");
    expect(short.text).toContain("reference shot runs 1.25s — trim the result to 1.25s");
    expect(seedanceDuration(45)).toBe(30);
    expect(seedanceDuration(7.4)).toBe(7);
  });

  it("describes animation timing when the shot is not on ones", () => {
    const twos = makeShot({ rhythm: { koma: { cadence: "on 2s", drawingsPerSecond: 12 } } });
    expect(renderSeedancePrompt(twos, context).text).toContain("animated on 2s (≈12 drawings per second)");
    const held = makeShot({ rhythm: { koma: { cadence: "held", drawingsPerSecond: 0 } } });
    expect(renderSeedancePrompt(held, context).text).toContain("near-still frame");
    expect(renderSeedancePrompt(makeShot(), context).text).not.toContain("animated on");
  });
});

describe("prompt building blocks", () => {
  it("phrases camera moves by type and speed", () => {
    expect(describeCamera(makeShot({ motion: { label: "static" }, framing: { composition: [] } }))).toBe(
      "medium shot, eye-level, locked-off static camera",
    );
    expect(describeCamera(makeShot({ motion: { label: "dolly-in", zoom: 0.2 }, framing: { shotSize: "CU", angle: "low" } }))).toContain(
      "close-up, low angle, steady dolly in (push in)",
    );
    expect(describeCamera(makeShot({ motion: { label: "whip-pan-left", pan: -1 } }))).toContain("whip pan left");
    expect(describeCamera(makeShot({ motion: { label: "zoom-out", zoom: -0.6 } }))).toContain("fast zoom out");
    expect(describeCamera(makeShot({ motion: { label: "tilt-up", tilt: 0.3, secondary: ["pan-right", "handheld"] } }))).toContain(
      "steady tilt up, with a secondary slow pan right, handheld texture",
    );
    expect(describeCamera(makeShot({ motion: { label: "handheld", shake: 0.8 } }))).toContain("heavy shake");
  });

  it("describes the lens class", () => {
    expect(describeLens(makeShot({ framing: { focalClass: "tele", focalLengthMm: [85, 135], depthOfField: "shallow" } }))).toBe(
      "telephoto lens look, compressed perspective (≈85–135mm), shallow depth of field",
    );
    expect(describeLens(makeShot({ framing: { focalClass: "wide", focalLengthMm: [16, 28], depthOfField: "deep" } }))).toContain(
      "wide-angle lens look (≈16–28mm), deep depth of field",
    );
  });

  it("describes colour with names, hex codes and grade", () => {
    const text = describeColor(makeShot({ palette: { saturation: 0.05, temperatureLabel: "cool", contrast: 0.9 } }));
    expect(text).toContain("orange (#c9763a)");
    expect(text).toContain("muted saturation, cool grade, high contrast");
  });

  it("targets the negative prompt at what the shot is not", () => {
    const still = buildNegative(makeShot({ motion: { label: "static" } }));
    expect(still).toContain("camera movement, zoom, camera shake");
    const handheld = buildNegative(makeShot({ motion: { label: "handheld" } }));
    expect(handheld).not.toContain("camera shake");
    const moody = buildNegative(
      makeShot({
        palette: { saturation: 0.05, temperatureLabel: "cool" },
        lighting: { key: "low-key" },
        framing: { depthOfField: "shallow" },
      }),
    );
    expect(moody).toContain("oversaturated colors");
    expect(moody).toContain("warm orange cast");
    expect(moody).toContain("flat overexposed lighting");
    expect(moody).toContain("deep-focus background");
    expect(moody.startsWith("cuts or scene changes")).toBe(true);
  });
});

describe("Kling variant", () => {
  it("folds the slots into one paragraph with a separate negative prompt", () => {
    const prompt = renderKlingPrompt(makeShot(), context, { subject: "a paper boat", action: "drifts downstream" });
    const lines = prompt.text.split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe("Settings: Kling · 16:9 · 5s (reference shot runs 6s)");
    expect(lines[1]).toMatch(/^Prompt: a paper boat — drifts downstream; .*Medium shot, eye-level, slow pan right/);
    expect(lines[1]).toContain("Shot on a normal lens look");
    expect(lines[2]).toMatch(/^Negative prompt: cuts or scene changes/);
    expect(prompt.target).toBe("kling");
  });

  it("snaps the length to 5 or 10 seconds", () => {
    expect(klingDuration(2)).toBe(5);
    expect(klingDuration(7.5)).toBe(5);
    expect(klingDuration(7.6)).toBe(10);
    expect(klingDuration(40)).toBe(10);
  });
});

describe("prompt sheet", () => {
  const shots = [makeShot(), makeShot({ id: "s002", index: 1, in: 6, out: 8, duration: 2, motion: { label: "static" } })];
  const result = makeResult(shots);

  it("has one Seedance prompt per shot plus a Kling variant", () => {
    const sheet = renderPromptSheet(result.shots, result.source, "seedance", { withKlingVariant: true });
    expect(sheet).toContain("# Seedance 2.5 prompts — fixture.mp4");
    expect(sheet.match(/^## Shot \d+/gm)).toHaveLength(2);
    expect(sheet.match(/Settings: Seedance 2\.5/g)).toHaveLength(2);
    expect(sheet.match(/\*\*Kling variant\*\*/g)).toHaveLength(2);
    expect(sheet).toContain("## Shot 02 — 00:00:06.000 → 00:00:08.000 (2s) · static");
    expect(sheet).toContain(`Replace \`${SUBJECT_PLACEHOLDER}\``);
  });

  it("omits the Kling variant and the placeholder note when not needed", () => {
    const sheet = renderPromptSheet(result.shots, result.source, "seedance", { visionUsed: true });
    expect(sheet).not.toContain("Kling");
    expect(sheet).not.toContain("Replace `[SUBJECT]`");
    const kling = renderPromptSheet(result.shots, result.source, "kling");
    expect(kling).toContain("# Kling prompts — fixture.mp4");
    expect(kling.match(/Settings: Kling/g)).toHaveLength(2);
    expect(kling).not.toContain("Seedance 2.5 ·");
  });
});
