/**
 * Pluggable vision adapters. The offline pipeline never needs one: cut
 * detection, motion, palette and rhythm are computed locally. An adapter only
 * fills in what pixels alone cannot tell us — what the subject is and what it is
 * doing — and may correct shot size and angle.
 *
 * Adapters are resolved from the environment only in `auto` mode and only when
 * a key is present. Nothing in this file runs, and no SDK is loaded, otherwise.
 */
import { ShotReverseError } from "./errors.js";
import type { CameraAngle, ShotSize, VisionDescription, VisionMode } from "./types.js";

export interface VisionFrame {
  /** JPEG bytes. */
  jpeg: Buffer;
  /** Position in the source clip, seconds. */
  time: number;
}

export interface VisionRequest {
  frames: VisionFrame[];
  shotIndex: number;
  duration: number;
  /** Heuristic readings passed along as context for the model. */
  hints: { cameraMove: string; shotSize: ShotSize; angle: CameraAngle };
}

export interface VisionAdapter {
  readonly name: string;
  describeShot(request: VisionRequest): Promise<VisionDescription>;
}

export const DEFAULT_ANTHROPIC_MODEL = "claude-opus-5-5";
export const DEFAULT_OPENAI_MODEL = "gpt-4o-mini";

const SHOT_SIZES: ShotSize[] = ["ECU", "CU", "MS", "WS", "EWS"];
const ANGLES: CameraAngle[] = ["eye-level", "low", "high"];

/** JSON Schema for the structured answer every adapter must produce. */
export const VISION_SCHEMA = {
  type: "object",
  properties: {
    subject: { type: "string", description: "Who or what the shot is about, as a short noun phrase." },
    action: { type: "string", description: "What the subject does during the shot, as a short verb phrase." },
    setting: { type: "string", description: "Where it happens." },
    lighting: { type: "string", description: "Light sources and mood, in a few words." },
    style: { type: "string", description: "Medium and look, e.g. '2D cel animation' or 'handheld documentary'." },
    mood: { type: "string" },
    shotSize: { type: "string", enum: SHOT_SIZES },
    angle: { type: "string", enum: ANGLES },
  },
  required: ["subject", "action", "setting", "lighting", "style", "mood", "shotSize", "angle"],
  additionalProperties: false,
} as const;

const SYSTEM_PROMPT =
  "You describe single film or animation shots for a cinematography breakdown. " +
  "You are given a few frames from one continuous shot, in time order. " +
  "Describe only what is visible. Do not name real people, brands or copyrighted characters; " +
  "describe them generically instead. Keep every field brief and concrete.";

function userPrompt(request: VisionRequest): string {
  return (
    `These ${request.frames.length} frames are from shot ${request.shotIndex + 1}, which runs ${request.duration.toFixed(2)}s. ` +
    `Motion analysis measured the camera move as "${request.hints.cameraMove}" and guessed the framing as ` +
    `${request.hints.shotSize} at a ${request.hints.angle} angle; correct shotSize and angle if the frames show otherwise. ` +
    "Shot sizes: ECU (extreme close-up), CU (close-up), MS (medium shot), WS (wide shot), EWS (extreme wide shot). " +
    "Reply with the JSON object only."
  );
}

/** Validates and trims a model answer into a VisionDescription. */
export function parseVisionDescription(raw: unknown): VisionDescription {
  let value: unknown = raw;
  if (typeof value === "string") {
    const text = value.trim();
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start < 0 || end <= start) throw new ShotReverseError("VISION_FAILED", "Vision model did not return a JSON object.");
    try {
      value = JSON.parse(text.slice(start, end + 1));
    } catch (err) {
      throw new ShotReverseError("VISION_FAILED", "Vision model returned malformed JSON.", { cause: err });
    }
  }
  if (!value || typeof value !== "object") throw new ShotReverseError("VISION_FAILED", "Vision model returned no description.");
  const obj = value as Record<string, unknown>;
  const text = (key: string): string | undefined => {
    const v = obj[key];
    return typeof v === "string" && v.trim() ? v.trim().slice(0, 240) : undefined;
  };
  const subject = text("subject");
  const action = text("action");
  if (!subject || !action) throw new ShotReverseError("VISION_FAILED", "Vision description is missing subject or action.");
  const description: VisionDescription = { subject, action };
  for (const key of ["setting", "lighting", "style", "mood"] as const) {
    const v = text(key);
    if (v) description[key] = v;
  }
  const size = text("shotSize")?.toUpperCase();
  if (size && (SHOT_SIZES as string[]).includes(size)) description.shotSize = size as ShotSize;
  const angle = text("angle")?.toLowerCase();
  if (angle && (ANGLES as string[]).includes(angle)) description.angle = angle as CameraAngle;
  return description;
}

export interface AnthropicAdapterOptions {
  model?: string;
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
}

/**
 * Claude via the official Anthropic SDK. The SDK is imported lazily so the
 * offline path never loads it, and it resolves credentials from the environment.
 */
export class AnthropicVisionAdapter implements VisionAdapter {
  readonly name: string;
  private readonly model: string;
  private readonly effort: NonNullable<AnthropicAdapterOptions["effort"]>;

  constructor(options: AnthropicAdapterOptions = {}) {
    this.model = options.model ?? DEFAULT_ANTHROPIC_MODEL;
    this.effort = options.effort ?? "low";
    this.name = `anthropic:${this.model}`;
  }

  async describeShot(request: VisionRequest): Promise<VisionDescription> {
    const { default: Anthropic } = await import("@anthropic-ai/sdk");
    const client = new Anthropic();
    try {
      const response = await client.beta.messages.create({
        model: this.model,
        max_tokens: 16000,
        system: SYSTEM_PROMPT,
        // A policy decline is retried server-side on the model's default fallback.
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        output_config: { effort: this.effort, format: { type: "json_schema", schema: VISION_SCHEMA } },
        messages: [
          {
            role: "user",
            content: [
              ...request.frames.map((frame) => ({
                type: "image" as const,
                source: { type: "base64" as const, media_type: "image/jpeg" as const, data: frame.jpeg.toString("base64") },
              })),
              { type: "text" as const, text: userPrompt(request) },
            ],
          },
        ],
      });
      if (response.stop_reason === "refusal") {
        throw new ShotReverseError("VISION_FAILED", `Vision model declined to describe shot ${request.shotIndex + 1}.`);
      }
      const text = response.content
        .map((block) => (block.type === "text" ? block.text : ""))
        .join("")
        .trim();
      return parseVisionDescription(text);
    } catch (err) {
      if (err instanceof ShotReverseError) throw err;
      if (err instanceof Anthropic.AuthenticationError) {
        throw new ShotReverseError("VISION_FAILED", "Anthropic rejected the API key.", { cause: err });
      }
      if (err instanceof Anthropic.RateLimitError) {
        throw new ShotReverseError("VISION_FAILED", "Anthropic rate limit reached.", { cause: err });
      }
      if (err instanceof Anthropic.APIError) {
        throw new ShotReverseError("VISION_FAILED", `Anthropic API error ${err.status ?? ""}: ${err.message}`.trim(), { cause: err });
      }
      throw new ShotReverseError("VISION_FAILED", `Vision request failed: ${(err as Error)?.message ?? err}`, { cause: err });
    }
  }
}

export interface OpenAICompatibleOptions {
  apiKey: string;
  baseUrl?: string;
  model?: string;
  fetchImpl?: typeof fetch;
}

/** Any server that speaks the OpenAI chat-completions format with image input. */
export class OpenAICompatibleVisionAdapter implements VisionAdapter {
  readonly name: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: OpenAICompatibleOptions) {
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
    this.model = options.model ?? DEFAULT_OPENAI_MODEL;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.name = `openai-compatible:${this.model}`;
  }

  async describeShot(request: VisionRequest): Promise<VisionDescription> {
    const schemaHint =
      "Return a JSON object with string fields subject, action, setting, lighting, style, mood, " +
      `shotSize (one of ${SHOT_SIZES.join(", ")}) and angle (one of ${ANGLES.join(", ")}).`;
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify({
          model: this.model,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: `${SYSTEM_PROMPT} ${schemaHint}` },
            {
              role: "user",
              content: [
                { type: "text", text: userPrompt(request) },
                ...request.frames.map((frame) => ({
                  type: "image_url",
                  image_url: { url: `data:image/jpeg;base64,${frame.jpeg.toString("base64")}` },
                })),
              ],
            },
          ],
        }),
      });
    } catch (err) {
      throw new ShotReverseError("VISION_FAILED", `Vision request failed: ${(err as Error)?.message ?? err}`, { cause: err });
    }
    if (!response.ok) {
      throw new ShotReverseError("VISION_FAILED", `Vision endpoint returned HTTP ${response.status}.`);
    }
    const body = (await response.json()) as { choices?: Array<{ message?: { content?: unknown } }> };
    const content = body.choices?.[0]?.message?.content;
    if (typeof content !== "string") throw new ShotReverseError("VISION_FAILED", "Vision endpoint returned no message content.");
    return parseVisionDescription(content);
  }
}

/**
 * Picks an adapter from the environment, or null when vision is off or no key
 * is set. Anthropic wins when both providers are configured; set
 * SHOT_REVERSE_VISION_PROVIDER=openai to force the other.
 */
export function resolveVisionAdapter(mode: VisionMode, env: NodeJS.ProcessEnv = process.env): VisionAdapter | null {
  if (mode !== "auto") return null;
  const provider = env.SHOT_REVERSE_VISION_PROVIDER?.toLowerCase();
  const anthropicKey = env.ANTHROPIC_API_KEY?.trim();
  const openaiKey = env.OPENAI_API_KEY?.trim();
  const useOpenAI = () =>
    new OpenAICompatibleVisionAdapter({
      apiKey: openaiKey as string,
      baseUrl: env.OPENAI_BASE_URL?.trim() || undefined,
      model: env.SHOT_REVERSE_VISION_MODEL?.trim() || env.OPENAI_MODEL?.trim() || undefined,
    });
  if (provider === "openai") return openaiKey ? useOpenAI() : null;
  if (anthropicKey && provider !== "openai") {
    return new AnthropicVisionAdapter({ model: env.SHOT_REVERSE_VISION_MODEL?.trim() || undefined });
  }
  if (provider === "anthropic") return null;
  return openaiKey ? useOpenAI() : null;
}
