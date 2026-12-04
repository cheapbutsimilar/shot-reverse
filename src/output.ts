/** Writes the analysis artefacts for one clip to disk. */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { renderPromptSheet } from "./prompt.js";
import { assertValidRecipe, buildRecipe } from "./recipe.js";
import { renderColorScriptSvg, renderReport } from "./report.js";
import type { AnalysisResult, PromptTarget } from "./types.js";

export interface WrittenOutputs {
  dir: string;
  shots: string;
  recipe: string;
  report: string;
  colorScript: string;
  prompts: string[];
}

/** Directory-safe clip name derived from the source file name. */
export function clipName(file: string): string {
  const base = path.basename(file, path.extname(file));
  const safe = base.replace(/[^\p{L}\p{N}._-]+/gu, "_").replace(/^[._]+/, "");
  return safe || "clip";
}

export async function writeOutputs(
  result: AnalysisResult,
  outDir: string,
  promptTarget: PromptTarget = "both",
): Promise<WrittenOutputs> {
  const dir = path.resolve(outDir, clipName(result.source.file));
  const promptsDir = path.join(dir, "prompts");
  await mkdir(promptsDir, { recursive: true });

  const recipe = buildRecipe(result, promptTarget);
  assertValidRecipe(recipe);

  const written: WrittenOutputs = {
    dir,
    shots: path.join(dir, "shots.json"),
    recipe: path.join(dir, "recipe.cozyclay.json"),
    report: path.join(dir, "report.md"),
    colorScript: path.join(dir, "colorscript.svg"),
    prompts: [],
  };
  const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
  const visionUsed = result.vision.used;
  const jobs: Array<Promise<void>> = [
    writeFile(written.shots, json(result.shots)),
    writeFile(written.recipe, json(recipe)),
    writeFile(written.report, renderReport(result)),
    writeFile(written.colorScript, renderColorScriptSvg(result)),
  ];
  if (promptTarget === "seedance" || promptTarget === "both") {
    const file = path.join(promptsDir, "seedance.md");
    written.prompts.push(file);
    jobs.push(
      writeFile(
        file,
        renderPromptSheet(result.shots, result.source, "seedance", { withKlingVariant: promptTarget === "both", visionUsed }),
      ),
    );
  }
  if (promptTarget === "kling") {
    const file = path.join(promptsDir, "kling.md");
    written.prompts.push(file);
    jobs.push(writeFile(file, renderPromptSheet(result.shots, result.source, "kling", { visionUsed })));
  }
  await Promise.all(jobs);
  return written;
}
