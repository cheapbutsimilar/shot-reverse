/** Library entry point. */
export { analyzeVideo, DEFAULTS, type AnalyzeOptions } from "./pipeline.js";
export { writeOutputs, clipName, type WrittenOutputs } from "./output.js";
export { buildRecipe, validateRecipe, assertValidRecipe, loadRecipeSchema, RECIPE_VERSION, type Recipe } from "./recipe.js";
export { renderReport, renderColorScriptSvg } from "./report.js";
export {
  renderSeedancePrompt,
  renderKlingPrompt,
  renderPrompt,
  renderPromptSheet,
  buildNegative,
  describeCamera,
  describeLens,
  describeColor,
  type PromptOverrides,
  type PromptContext,
} from "./prompt.js";
export { detectDiffCuts, mergeCuts, enforceMinShot, cutsToShots, sceneScoreToConfidence } from "./cuts.js";
export { analyzeKoma, analyzeCutRhythm, estimateBeat, aggregateKoma, movedFlags } from "./rhythm.js";
export { kmeansLab, extractPalette, colorStats, colorName, rgbToLab, labToHex } from "./color.js";
export { estimatePairMotion, summarizeShotMotion, labelMove } from "./motion.js";
export { analyzeFraming } from "./framing.js";
export {
  resolveVisionAdapter,
  AnthropicVisionAdapter,
  OpenAICompatibleVisionAdapter,
  parseVisionDescription,
  type VisionAdapter,
  type VisionRequest,
} from "./vision.js";
export { createServer, runMcpServer, TOOLS } from "./mcp.js";
export { ShotReverseError, EXIT_CODES, type ErrorCode } from "./errors.js";
export type * from "./types.js";
