import { describe, expect, it } from "vitest";
import { assertValidRecipe, buildRecipe, loadRecipeSchema, validateRecipe } from "../src/recipe.js";
import { renderColorScriptSvg, renderReport } from "../src/report.js";
import { ShotReverseError } from "../src/errors.js";
import { makeResult, makeShot } from "./fixtures.js";

const result = makeResult([
  makeShot(),
  makeShot({ id: "s002", index: 1, in: 6, out: 8, duration: 2, motion: { label: "static", pan: 0 } }),
]);

describe("cozyclay.recipe.v1", () => {
  it("ships a schema with the documented top-level fields", () => {
    const schema = loadRecipeSchema() as { title: string; required: string[] };
    expect(schema.title).toBe("cozyclay.recipe.v1");
    expect(schema.required).toEqual(["version", "source", "fps", "duration", "shots"]);
  });

  it("builds a recipe that validates", () => {
    const recipe = buildRecipe(result, "both");
    expect(validateRecipe(recipe)).toEqual([]);
    expect(recipe.version).toBe("cozyclay.recipe.v1");
    expect(recipe.fps).toBe(24);
    expect(recipe.duration).toBe(8);
    expect(recipe.shots).toHaveLength(2);
    const shot = recipe.shots[0] as any;
    expect(Object.keys(shot)).toEqual(["id", "timing", "camera", "lens", "motion", "palette", "prompt"]);
    expect(shot.timing).toMatchObject({ in: 0, out: 6, inFrame: 0, outFrame: 144 });
    expect(shot.camera).toMatchObject({ move: "pan-right", shotSize: "MS", angle: "eye-level" });
    expect(shot.lens).toMatchObject({ class: "normal", focalLengthMm: [35, 50] });
    expect(shot.palette.colors[0]).toEqual({ hex: "#c9763a", name: "orange", weight: 0.5 });
    expect(shot.prompt.seedance.text).toContain("Settings: Seedance 2.5");
    expect(shot.prompt.kling.text).toContain("Settings: Kling");
  });

  it("includes only the requested prompt target", () => {
    const seedance = buildRecipe(result, "seedance");
    expect(Object.keys(seedance.shots[0].prompt)).toEqual(["seedance"]);
    expect(validateRecipe(seedance)).toEqual([]);
    const kling = buildRecipe(result, "kling");
    expect(Object.keys(kling.shots[0].prompt)).toEqual(["kling"]);
    expect(validateRecipe(kling)).toEqual([]);
  });

  it("rejects documents that break the schema", () => {
    const recipe = buildRecipe(result, "both") as any;
    expect(validateRecipe({ ...recipe, version: "cozyclay.recipe.v2" })).not.toEqual([]);
    const badCamera = structuredClone(recipe);
    badCamera.shots[0].camera.pan = 3;
    expect(validateRecipe(badCamera).join(" ")).toContain("/shots/0/camera/pan");
    const badHex = structuredClone(recipe);
    badHex.shots[0].palette.colors[0].hex = "orange";
    expect(validateRecipe(badHex)).not.toEqual([]);
    const { shots: _shots, ...noShots } = recipe;
    expect(validateRecipe(noShots)).not.toEqual([]);
    expect(() => assertValidRecipe(noShots)).toThrowError(ShotReverseError);
    try {
      assertValidRecipe(noShots);
    } catch (err) {
      expect((err as ShotReverseError).code).toBe("INVALID_RECIPE");
      expect((err as ShotReverseError).exitCode).toBe(7);
    }
  });
});

describe("report", () => {
  it("renders a shot table with one row per shot", () => {
    const report = renderReport(result);
    expect(report).toContain("# Shot report — fixture.mp4");
    expect(report).toContain("| # | In | Out | Dur | Camera |");
    expect(report).toContain("| 1 | 00:00:00.000 | 00:00:06.000 | 6s | pan-right | +0.08 |");
    expect(report).toContain("| 2 | 00:00:06.000 | 00:00:08.000 | 2s | static | 0.00 |");
    expect(report).toContain("## Rhythm");
    expect(report).toContain("## Color script");
    expect(report).toContain("not ground truth");
  });

  it("renders the colour script as SVG", () => {
    const svg = renderColorScriptSvg(result);
    expect(svg.startsWith("<svg")).toBe(true);
    expect(svg).toContain('fill="#c9763a"');
    expect(svg.match(/<line /g)).toHaveLength(1);
  });
});
