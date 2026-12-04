/**
 * Turns shot records into generation prompts.
 *
 * Seedance 2.5 prompts follow a fixed slot grammar — subject/action, camera
 * move, lens, lighting, colour, duration, negative prompt — one slot per line,
 * so each can be edited on its own. The Kling variant folds the same slots into
 * one paragraph plus a separate negative prompt.
 *
 * Without a vision adapter the tool cannot know what is in frame, so subject and
 * action are emitted as `[SUBJECT]` / `[ACTION]` placeholders, annotated with
 * what the heuristics do know (placement, direction, energy).
 */
import type { MotionRecord, PromptTarget, ShotPrompt, ShotRecord, ShotSize, SourceInfo } from "./types.js";
import { formatClock, round } from "./util.js";

export const SUBJECT_PLACEHOLDER = "[SUBJECT]";
export const ACTION_PLACEHOLDER = "[ACTION]";

/** Generation-length limits, in whole seconds. */
export const DURATION_LIMITS = {
  seedance: { min: 4, max: 30 },
  kling: { options: [5, 10] },
} as const;

export interface PromptOverrides {
  subject?: string;
  action?: string;
  setting?: string;
  style?: string;
}

export interface PromptContext {
  aspectRatio: string;
}

const SHOT_SIZE_NAMES: Record<ShotSize, string> = {
  ECU: "extreme close-up",
  CU: "close-up",
  MS: "medium shot",
  WS: "wide shot",
  EWS: "extreme wide shot",
};

function speedWord(magnitude: number): string {
  return magnitude < 0.12 ? "slow" : magnitude < 0.4 ? "steady" : "fast";
}

function movePhrase(label: string, motion: MotionRecord): string {
  const pan = Math.abs(motion.pan);
  const tilt = Math.abs(motion.tilt);
  const zoom = Math.abs(motion.zoom);
  switch (label) {
    case "static":
      return "locked-off static camera";
    case "handheld":
      return `handheld camera holding position with ${motion.shake >= 0.7 ? "heavy" : "subtle"} shake`;
    case "pan-left":
      return `${speedWord(pan)} pan left`;
    case "pan-right":
      return `${speedWord(pan)} pan right`;
    case "whip-pan-left":
      return "whip pan left";
    case "whip-pan-right":
      return "whip pan right";
    case "tilt-up":
      return `${speedWord(tilt)} tilt up`;
    case "tilt-down":
      return `${speedWord(tilt)} tilt down`;
    case "whip-tilt-up":
      return "whip tilt up";
    case "whip-tilt-down":
      return "whip tilt down";
    case "zoom-in":
      return zoom >= 0.95 ? "crash zoom in" : `${speedWord(zoom)} zoom in`;
    case "zoom-out":
      return zoom >= 0.95 ? "crash zoom out" : `${speedWord(zoom)} zoom out`;
    case "dolly-in":
      return `${speedWord(zoom)} dolly in (push in)`;
    case "dolly-out":
      return `${speedWord(zoom)} dolly out (pull back)`;
    default:
      return label.replace(/-/g, " ");
  }
}

export function describeCamera(shot: ShotRecord): string {
  const angle = shot.framing.angle === "eye-level" ? "eye-level" : `${shot.framing.angle} angle`;
  const parts = [`${SHOT_SIZE_NAMES[shot.framing.shotSize]}, ${angle}, ${movePhrase(shot.motion.label, shot.motion)}`];
  const extras = shot.motion.secondary
    .filter((s) => s !== "handheld")
    .slice(0, 1)
    .map((s) => movePhrase(s, shot.motion));
  if (extras.length) parts.push(`with a secondary ${extras[0]}`);
  if (shot.motion.secondary.includes("handheld")) parts.push("handheld texture");
  const composition = shot.framing.composition.filter((c) => c !== "no distinct subject region").slice(0, 2);
  let text = parts.join(", ");
  if (composition.length) text += `; ${composition.join(", ")}`;
  return text;
}

export function describeLens(shot: ShotRecord): string {
  const { focalClass, focalLengthMm, depthOfField } = shot.framing;
  const [lo, hi] = focalLengthMm;
  const look =
    focalClass === "wide"
      ? "wide-angle lens look"
      : focalClass === "tele"
        ? "telephoto lens look, compressed perspective"
        : "normal lens look";
  return `${look} (≈${lo}–${hi}mm), ${depthOfField} depth of field`;
}

export function describeColor(shot: ShotRecord): string {
  const { palette } = shot;
  const colours = palette.colors
    .slice(0, 4)
    .map((c) => `${c.name} (${c.hex})`)
    .join(", ");
  const saturation =
    palette.saturation < 0.12 ? "muted" : palette.saturation < 0.3 ? "moderate" : palette.saturation < 0.55 ? "rich" : "vivid";
  const contrast = palette.contrast < 0.4 ? "low" : palette.contrast < 0.7 ? "medium" : "high";
  const grade =
    palette.temperatureLabel === "neutral" ? "neutral grade" : `${palette.temperatureLabel} grade`;
  return `palette of ${colours || "neutral tones"}; ${saturation} saturation, ${grade}, ${contrast} contrast`;
}

function describeSubjectLine(shot: ShotRecord, overrides: PromptOverrides): { subject: string; action: string; line: string } {
  const subject = overrides.subject?.trim() || shot.vision?.subject?.trim() || SUBJECT_PLACEHOLDER;
  const action = overrides.action?.trim() || shot.vision?.action?.trim() || ACTION_PLACEHOLDER;
  const setting = overrides.setting?.trim() || shot.vision?.setting?.trim();
  const notes: string[] = [];
  const motion = shot.motion;
  if (motion.subject < 0.05) notes.push("subject holds nearly still");
  else {
    const energy = motion.subject < 0.25 ? "gentle" : motion.subject < 0.6 ? "moderate" : "vigorous";
    notes.push(
      motion.subjectDirection === "none"
        ? `${energy} subject motion`
        : `${energy} subject motion toward frame ${motion.subjectDirection === "up" ? "top" : motion.subjectDirection === "down" ? "bottom" : motion.subjectDirection}`,
    );
  }
  let line = `${subject} — ${action}`;
  if (setting) line += `, ${setting}`;
  line += `; ${notes.join(", ")}`;
  return { subject, action, line };
}

function komaNote(shot: ShotRecord): string | null {
  const { cadence, drawingsPerSecond } = shot.rhythm.koma;
  if (cadence === "on 2s" || cadence === "on 3s") {
    return `animated ${cadence} (≈${round(drawingsPerSecond, 0)} drawings per second)`;
  }
  if (cadence === "mixed") return "mixed animation timing on 1s, 2s and 3s";
  if (cadence === "held") return "near-still frame, minimal internal motion";
  return null;
}

/** Targeted exclusions for what the reference shot is not, rather than a generic list. */
export function buildNegative(shot: ShotRecord): string {
  const items: string[] = ["cuts or scene changes"];
  const label = shot.motion.label;
  if (label === "static") items.push("camera movement, zoom, camera shake");
  else if (label !== "handheld" && !shot.motion.secondary.includes("handheld")) items.push("camera shake, jitter");
  if (shot.palette.saturation < 0.12) items.push("oversaturated colors");
  else if (shot.palette.saturation >= 0.55) items.push("washed-out colors");
  if (shot.palette.temperatureLabel === "warm") items.push("cold blue cast");
  else if (shot.palette.temperatureLabel === "cool") items.push("warm orange cast");
  if (shot.lighting.key === "low-key") items.push("flat overexposed lighting");
  else if (shot.lighting.key === "high-key") items.push("crushed shadows");
  if (shot.framing.depthOfField === "shallow") items.push("deep-focus background");
  else if (shot.framing.depthOfField === "deep") items.push("heavy background blur");
  items.push("on-screen text, subtitles, watermarks, logos", "flicker, morphing, warped anatomy");
  return items.join(", ");
}

export function seedanceDuration(sourceDuration: number): number {
  const { min, max } = DURATION_LIMITS.seedance;
  return Math.min(max, Math.max(min, Math.round(sourceDuration)));
}

export function klingDuration(sourceDuration: number): number {
  const [short, long] = DURATION_LIMITS.kling.options;
  return sourceDuration <= (short + long) / 2 ? short : long;
}

function styleSuffix(shot: ShotRecord, overrides: PromptOverrides): string {
  const style = overrides.style?.trim() || shot.vision?.style?.trim();
  return style ? ` Style: ${style}.` : "";
}

/** One Seedance 2.5 prompt in slot grammar. */
export function renderSeedancePrompt(shot: ShotRecord, context: PromptContext, overrides: PromptOverrides = {}): ShotPrompt {
  const who = describeSubjectLine(shot, overrides);
  const camera = describeCamera(shot);
  const lens = describeLens(shot);
  const lighting = shot.vision?.lighting ? `${shot.vision.lighting}; ${shot.lighting.description}` : shot.lighting.description;
  const color = describeColor(shot);
  const duration = seedanceDuration(shot.duration);
  const negative = buildNegative(shot);

  const timing: string[] = [`${duration}s, one continuous shot [0–${duration}s]`];
  const source = round(shot.duration, 2);
  timing.push(
    source < duration ? `reference shot runs ${source}s — trim the result to ${source}s` : `reference shot runs ${source}s`,
  );
  const koma = komaNote(shot);
  if (koma) timing.push(koma);

  const text = [
    `Settings: Seedance 2.5 · ${context.aspectRatio} · ${duration}s`,
    `Subject/Action: ${who.line}.${styleSuffix(shot, overrides)}`,
    `Camera: ${camera}.`,
    `Lens: ${lens}.`,
    `Lighting: ${lighting}.`,
    `Color: ${color}.`,
    `Duration: ${timing.join("; ")}.`,
    `Negative prompt: ${negative}.`,
  ].join("\n");

  return {
    target: "seedance",
    subject: who.subject,
    action: who.action,
    camera,
    lens,
    lighting,
    color,
    duration,
    sourceDuration: source,
    aspectRatio: context.aspectRatio,
    negative,
    text,
  };
}

/** The same shot as a single-paragraph Kling prompt with a separate negative prompt. */
export function renderKlingPrompt(shot: ShotRecord, context: PromptContext, overrides: PromptOverrides = {}): ShotPrompt {
  const who = describeSubjectLine(shot, overrides);
  const camera = describeCamera(shot);
  const lens = describeLens(shot);
  const lighting = shot.lighting.description;
  const color = describeColor(shot);
  const duration = klingDuration(shot.duration);
  const negative = buildNegative(shot);
  const source = round(shot.duration, 2);

  const sentences = [
    `${who.line}.`,
    `${camera.charAt(0).toUpperCase()}${camera.slice(1)}.`,
    `Shot on a ${lens}.`,
    `${lighting.charAt(0).toUpperCase()}${lighting.slice(1)}.`,
    `Color ${color}.`,
  ];
  const koma = komaNote(shot);
  if (koma) sentences.push(`${koma.charAt(0).toUpperCase()}${koma.slice(1)}.`);
  const style = styleSuffix(shot, overrides).trim();
  if (style) sentences.push(style);

  const text = [
    `Settings: Kling · ${context.aspectRatio} · ${duration}s (reference shot runs ${source}s)`,
    `Prompt: ${sentences.join(" ")}`,
    `Negative prompt: ${negative}.`,
  ].join("\n");

  return {
    target: "kling",
    subject: who.subject,
    action: who.action,
    camera,
    lens,
    lighting,
    color,
    duration,
    sourceDuration: source,
    aspectRatio: context.aspectRatio,
    negative,
    text,
  };
}

export function renderPrompt(
  target: "seedance" | "kling",
  shot: ShotRecord,
  context: PromptContext,
  overrides: PromptOverrides = {},
): ShotPrompt {
  return target === "kling" ? renderKlingPrompt(shot, context, overrides) : renderSeedancePrompt(shot, context, overrides);
}

function shotHeading(shot: ShotRecord): string {
  const number = String(shot.index + 1).padStart(2, "0");
  return `## Shot ${number} — ${formatClock(shot.in)} → ${formatClock(shot.out)} (${round(shot.duration, 2)}s) · ${shot.motion.label}`;
}

/**
 * Markdown prompt sheet for one target. With `withKlingVariant`, each Seedance
 * prompt is followed by its Kling counterpart.
 */
export function renderPromptSheet(
  shots: ShotRecord[],
  source: SourceInfo,
  target: "seedance" | "kling",
  options: { withKlingVariant?: boolean; visionUsed?: boolean } = {},
): string {
  const context: PromptContext = { aspectRatio: source.aspectRatio };
  const title = target === "seedance" ? "Seedance 2.5 prompts" : "Kling prompts";
  const lines: string[] = [`# ${title} — ${source.file}`, ""];
  lines.push(
    `One prompt per shot, reverse-engineered from \`${source.file}\` ` +
      `(${round(source.duration, 2)}s, ${source.width}x${source.height}, ${round(source.fps, 3)} fps).`,
  );
  if (!options.visionUsed) {
    lines.push(
      "",
      `Subject and action were not analysed (no vision adapter ran). Replace \`${SUBJECT_PLACEHOLDER}\` and ` +
        `\`${ACTION_PLACEHOLDER}\` with your own content; camera, lens, lighting, color and timing come from the reference.`,
    );
  }
  if (target === "seedance") {
    lines.push(
      "",
      "Duration and aspect ratio on the `Settings` line are generation settings, not prompt text. " +
        "Seedance has no separate negative-prompt field, so keep the `Negative prompt` line as an exclusion sentence at the end of the prompt.",
    );
  }
  for (const shot of shots) {
    lines.push("", shotHeading(shot), "", "```text", renderPrompt(target, shot, context).text, "```");
    if (target === "seedance" && options.withKlingVariant) {
      lines.push("", "**Kling variant**", "", "```text", renderKlingPrompt(shot, context).text, "```");
    }
  }
  lines.push("");
  return lines.join("\n");
}

export function targetsFor(target: PromptTarget): Array<"seedance" | "kling"> {
  return target === "both" ? ["seedance", "kling"] : [target];
}
