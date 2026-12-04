/**
 * Builds the cozyclay.recipe.v1 document and validates it against the bundled
 * JSON Schema (schema/cozyclay.recipe.v1.json).
 */
import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { ShotReverseError } from "./errors.js";
import { renderPrompt, targetsFor, type PromptContext } from "./prompt.js";
import type { AnalysisResult, PromptTarget, ShotPrompt } from "./types.js";

export const RECIPE_VERSION = "cozyclay.recipe.v1";

const SCHEMA_URL = new URL("../schema/cozyclay.recipe.v1.json", import.meta.url);
const PACKAGE_URL = new URL("../package.json", import.meta.url);

let schemaCache: Record<string, unknown> | null = null;
export function loadRecipeSchema(): Record<string, unknown> {
  if (!schemaCache) schemaCache = JSON.parse(readFileSync(SCHEMA_URL, "utf8")) as Record<string, unknown>;
  return schemaCache;
}

let versionCache: string | null = null;
export function packageVersion(): string {
  if (versionCache === null) {
    try {
      versionCache = String((JSON.parse(readFileSync(PACKAGE_URL, "utf8")) as { version?: string }).version ?? "0.0.0");
    } catch {
      versionCache = "0.0.0";
    }
  }
  return versionCache;
}

export interface RecipePrompt {
  text: string;
  subject: string;
  action: string;
  camera: string;
  lens: string;
  lighting: string;
  color: string;
  duration: number;
  negative: string;
}

export interface Recipe {
  version: typeof RECIPE_VERSION;
  generator: { name: string; version: string; vision: string | null };
  source: {
    file: string;
    container: string;
    codec: string;
    width: number;
    height: number;
    aspectRatio: string;
    frameCount: number;
    hasAudio: boolean;
  };
  fps: number;
  duration: number;
  rhythm: Record<string, unknown>;
  colorScript: Array<Record<string, unknown>>;
  shots: Array<Record<string, unknown> & { id: string; prompt: { seedance?: RecipePrompt; kling?: RecipePrompt } }>;
}

function toRecipePrompt(p: ShotPrompt): RecipePrompt {
  return {
    text: p.text,
    subject: p.subject,
    action: p.action,
    camera: p.camera,
    lens: p.lens,
    lighting: p.lighting,
    color: p.color,
    duration: p.duration,
    negative: p.negative,
  };
}

export function buildRecipe(result: AnalysisResult, target: PromptTarget = "both"): Recipe {
  const context: PromptContext = { aspectRatio: result.source.aspectRatio };
  const targets = targetsFor(target);
  const idOf = (index: number) => result.shots[index]?.id ?? `s${String(index + 1).padStart(3, "0")}`;
  return {
    version: RECIPE_VERSION,
    generator: {
      name: "shot-reverse",
      version: packageVersion(),
      vision: result.vision.used ? result.vision.adapter : null,
    },
    source: {
      file: result.source.file,
      container: result.source.container,
      codec: result.source.codec,
      width: result.source.width,
      height: result.source.height,
      aspectRatio: result.source.aspectRatio,
      frameCount: result.source.frameCount,
      hasAudio: result.source.hasAudio,
    },
    fps: result.source.fps,
    duration: result.source.duration,
    rhythm: {
      shotCount: result.rhythm.shotCount,
      cutsPerSecond: result.rhythm.cutsPerSecond,
      averageShotLength: result.rhythm.averageShotLength,
      cadence: result.rhythm.cadence,
      beat: result.rhythm.beat,
      koma: result.rhythm.koma.cadence,
      breaks: result.rhythm.breaks.map((b) => ({ shot: idOf(b.shotIndex), time: b.time, kind: b.kind, note: b.note })),
    },
    colorScript: result.colorScript.map((c) => ({
      time: c.time,
      shot: idOf(c.shotIndex),
      color: c.dominant,
      brightness: c.brightness,
      saturation: c.saturation,
      temperature: c.temperature,
    })),
    shots: result.shots.map((shot) => {
      const prompt: { seedance?: RecipePrompt; kling?: RecipePrompt } = {};
      for (const t of targets) prompt[t] = toRecipePrompt(renderPrompt(t, shot, context));
      return {
        id: shot.id,
        timing: {
          in: shot.in,
          out: shot.out,
          duration: shot.duration,
          inFrame: shot.inFrame,
          outFrame: shot.outFrame,
          inTimecode: shot.inTimecode,
          outTimecode: shot.outTimecode,
          confidence: shot.confidence,
          beats: shot.rhythm.beats,
          rhythmBreak: shot.rhythm.breakKind,
        },
        camera: {
          move: shot.motion.label,
          secondary: shot.motion.secondary,
          pan: shot.motion.pan,
          tilt: shot.motion.tilt,
          zoom: shot.motion.zoom,
          shake: shot.motion.shake,
          shotSize: shot.framing.shotSize,
          angle: shot.framing.angle,
          composition: shot.framing.composition,
          confidence: shot.motion.confidence,
        },
        lens: {
          class: shot.framing.focalClass,
          focalLengthMm: shot.framing.focalLengthMm,
          depthOfField: shot.framing.depthOfField,
          confidence: shot.framing.confidence.focal,
        },
        motion: {
          subject: shot.motion.subject,
          direction: shot.motion.subjectDirection,
          energy: shot.motion.energy,
          parallax: shot.motion.parallax,
          cadence: shot.rhythm.koma.cadence,
          drawingsPerSecond: shot.rhythm.koma.drawingsPerSecond,
        },
        palette: {
          colors: shot.palette.colors.map((c) => ({ hex: c.hex, name: c.name, weight: c.weight })),
          saturation: shot.palette.saturation,
          temperature: shot.palette.temperature,
          kelvin: shot.palette.kelvin,
          contrast: shot.palette.contrast,
          brightness: shot.palette.brightness,
          lighting: shot.lighting.description,
        },
        prompt,
      };
    }),
  };
}

let validatorCache: ReturnType<Ajv2020["compile"]> | null = null;

/** Returns a list of human-readable schema violations; empty when the recipe is valid. */
export function validateRecipe(recipe: unknown): string[] {
  if (!validatorCache) {
    const ajv = new Ajv2020({ allErrors: true, strict: true });
    validatorCache = ajv.compile(loadRecipeSchema());
  }
  if (validatorCache(recipe)) return [];
  return (validatorCache.errors ?? []).map((e) => `${e.instancePath || "/"} ${e.message ?? "is invalid"}`);
}

/** Throws INVALID_RECIPE when the recipe does not match the schema. */
export function assertValidRecipe(recipe: unknown): void {
  const errors = validateRecipe(recipe);
  if (errors.length) {
    throw new ShotReverseError("INVALID_RECIPE", `Recipe failed cozyclay.recipe.v1 validation: ${errors.slice(0, 5).join("; ")}`);
  }
}
