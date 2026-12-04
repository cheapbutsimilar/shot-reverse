/**
 * MCP server over stdio. Three tools, each with a JSON Schema for input and output:
 *
 *   analyze_video  full analysis, writes the artefacts to disk
 *   list_shots     shot records only, nothing written
 *   make_prompt    renders a Seedance / Kling prompt for one shot
 *
 * stdout carries the protocol, so nothing here may print to it.
 */
import { stat } from "node:fs/promises";
import path from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Ajv2020 } from "ajv/dist/2020.js";
import { ShotReverseError, toShotReverseError } from "./errors.js";
import { writeOutputs } from "./output.js";
import { analyzeVideo, DEFAULTS, type AnalyzeOptions } from "./pipeline.js";
import { renderPrompt, targetsFor, type PromptOverrides } from "./prompt.js";
import { packageVersion } from "./recipe.js";
import type { AnalysisResult, PromptTarget, ShotRecord, VisionMode } from "./types.js";
import type { VisionAdapter } from "./vision.js";

const analysisProperties = {
  video: { type: "string", description: "Path to the reference video (mp4, mov or webm)." },
  min_shot: {
    type: "number",
    minimum: 0,
    default: DEFAULTS.minShot,
    description: "Shots shorter than this many seconds are merged into a neighbour.",
  },
  max_shots: { type: "integer", minimum: 1, default: DEFAULTS.maxShots, description: "Upper bound on the number of shots." },
  vision: {
    type: "string",
    enum: ["off", "auto"],
    default: "auto",
    description: "auto describes subject and action with a vision model when an API key is configured; off stays fully offline.",
  },
} as const;

const promptTargetProperty = {
  type: "string",
  enum: ["seedance", "kling", "both"],
  default: "both",
  description: "Which prompt dialect to produce.",
} as const;

const shotSummarySchema = {
  type: "object",
  required: ["id", "in", "out", "duration", "camera", "shotSize", "confidence"],
  properties: {
    id: { type: "string" },
    in: { type: "number" },
    out: { type: "number" },
    duration: { type: "number" },
    camera: { type: "string" },
    shotSize: { type: "string" },
    lens: { type: "string" },
    palette: { type: "array", items: { type: "string" } },
    cadence: { type: "string" },
    confidence: { type: "number" },
  },
} as const;

export const TOOLS = [
  {
    name: "analyze_video",
    title: "Analyze video",
    description:
      "Segment a reference video into shots and reverse-engineer each one (camera move, lens and framing, palette, rhythm). " +
      "Writes shots.json, recipe.cozyclay.json, report.md and prompts/ under <out_dir>/<clip>/ and returns a summary with the file paths.",
    inputSchema: {
      type: "object",
      properties: {
        ...analysisProperties,
        out_dir: { type: "string", default: "out", description: "Base output directory; files go to <out_dir>/<clip>/." },
        prompt_target: promptTargetProperty,
      },
      required: ["video"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      required: ["clip", "outputs", "summary", "shots", "warnings"],
      properties: {
        clip: { type: "string" },
        outputs: {
          type: "object",
          required: ["dir", "shots", "recipe", "report", "prompts"],
          properties: {
            dir: { type: "string" },
            shots: { type: "string" },
            recipe: { type: "string" },
            report: { type: "string" },
            colorScript: { type: "string" },
            prompts: { type: "array", items: { type: "string" } },
          },
        },
        summary: {
          type: "object",
          required: ["duration", "fps", "shotCount", "cutsPerSecond", "averageShotLength", "cadence"],
          properties: {
            duration: { type: "number" },
            fps: { type: "number" },
            width: { type: "integer" },
            height: { type: "integer" },
            shotCount: { type: "integer" },
            cutsPerSecond: { type: "number" },
            averageShotLength: { type: "number" },
            cadence: { type: "string" },
            koma: { type: "string" },
            vision: { type: ["string", "null"] },
          },
        },
        shots: { type: "array", items: shotSummarySchema },
        warnings: { type: "array", items: { type: "string" } },
      },
    },
  },
  {
    name: "list_shots",
    title: "List shots",
    description:
      "Return the full shot records for a video (timecodes with confidence, motion vectors, framing, palette, rhythm) without writing any files.",
    inputSchema: {
      type: "object",
      properties: { ...analysisProperties },
      required: ["video"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      required: ["source", "shots"],
      properties: {
        source: {
          type: "object",
          required: ["file", "fps", "duration"],
          properties: {
            file: { type: "string" },
            fps: { type: "number" },
            duration: { type: "number" },
            width: { type: "integer" },
            height: { type: "integer" },
            aspectRatio: { type: "string" },
          },
        },
        shots: {
          type: "array",
          items: {
            type: "object",
            required: ["id", "index", "in", "out", "duration", "confidence", "motion", "framing", "palette", "rhythm"],
            properties: {
              id: { type: "string" },
              index: { type: "integer" },
              in: { type: "number" },
              out: { type: "number" },
              duration: { type: "number" },
              confidence: { type: "number" },
              motion: { type: "object" },
              framing: { type: "object" },
              palette: { type: "object" },
              lighting: { type: "object" },
              rhythm: { type: "object" },
            },
          },
        },
        warnings: { type: "array", items: { type: "string" } },
      },
    },
  },
  {
    name: "make_prompt",
    title: "Make prompt",
    description:
      "Render a Seedance 2.5 and/or Kling prompt for one shot. Pass a shot record from list_shots, or a video path plus shot_index. " +
      "subject / action / setting / style replace the placeholders the offline analysis leaves open.",
    inputSchema: {
      type: "object",
      properties: {
        shot: { type: "object", description: "A shot record exactly as returned by list_shots." },
        video: { type: "string", description: "Path to the video; used with shot_index when no shot record is given." },
        shot_index: { type: "integer", minimum: 0, description: "Zero-based shot index within the video." },
        target: promptTargetProperty,
        subject: { type: "string", description: "Who or what is in the shot." },
        action: { type: "string", description: "What the subject does." },
        setting: { type: "string", description: "Where the shot takes place." },
        style: { type: "string", description: "Medium / look, e.g. '2D cel animation'." },
        aspect_ratio: { type: "string", description: "Aspect ratio label such as 16:9; defaults to the source video's, else 16:9." },
        min_shot: analysisProperties.min_shot,
        max_shots: analysisProperties.max_shots,
        vision: analysisProperties.vision,
      },
      anyOf: [{ required: ["shot"] }, { required: ["video", "shot_index"] }],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      required: ["shotId", "prompts"],
      properties: {
        shotId: { type: "string" },
        prompts: {
          type: "array",
          items: {
            type: "object",
            required: ["target", "text", "duration", "negative"],
            properties: {
              target: { type: "string", enum: ["seedance", "kling"] },
              text: { type: "string" },
              subject: { type: "string" },
              action: { type: "string" },
              camera: { type: "string" },
              lens: { type: "string" },
              lighting: { type: "string" },
              color: { type: "string" },
              duration: { type: "integer" },
              sourceDuration: { type: "number" },
              aspectRatio: { type: "string" },
              negative: { type: "string" },
            },
          },
        },
      },
    },
  },
] as const;

type ToolName = (typeof TOOLS)[number]["name"];

export interface McpServerOptions {
  /** Inject a vision adapter (or null to force offline) instead of reading the environment. */
  visionAdapter?: VisionAdapter | null;
}

function ok(structured: Record<string, unknown>): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(structured, null, 2) }], structuredContent: structured };
}

function fail(err: unknown): CallToolResult {
  const e = toShotReverseError(err);
  const hint = e.hint ? `\n${e.hint}` : "";
  return { content: [{ type: "text", text: `[${e.code}] ${e.message}${hint}` }], isError: true };
}

export function createServer(options: McpServerOptions = {}): Server {
  const server = new Server({ name: "shot-reverse", version: packageVersion() }, { capabilities: { tools: {} } });
  const ajv = new Ajv2020({ allErrors: true, strict: false, useDefaults: true });
  const validators = new Map<string, ReturnType<typeof ajv.compile>>();
  for (const tool of TOOLS) validators.set(tool.name, ajv.compile(tool.inputSchema));

  const cache = new Map<string, Promise<AnalysisResult>>();
  async function analyze(args: Record<string, unknown>): Promise<AnalysisResult> {
    const video = path.resolve(String(args.video));
    const analyzeOptions: AnalyzeOptions = {
      minShot: args.min_shot as number | undefined,
      maxShots: args.max_shots as number | undefined,
      vision: (args.vision as VisionMode | undefined) ?? "auto",
    };
    if (options.visionAdapter !== undefined) {
      analyzeOptions.visionAdapter = analyzeOptions.vision === "off" ? null : options.visionAdapter;
    }
    let stamp = "missing";
    try {
      const st = await stat(video);
      stamp = `${st.mtimeMs}:${st.size}`;
    } catch {
      // analyzeVideo reports INPUT_NOT_FOUND
    }
    const key = JSON.stringify([video, stamp, analyzeOptions.minShot, analyzeOptions.maxShots, analyzeOptions.vision]);
    let pending = cache.get(key);
    if (!pending) {
      pending = analyzeVideo(video, analyzeOptions);
      cache.set(key, pending);
      pending.catch(() => cache.delete(key));
      if (cache.size > 8) cache.delete(cache.keys().next().value as string);
    }
    return pending;
  }

  const handlers: Record<ToolName, (args: Record<string, unknown>) => Promise<Record<string, unknown>>> = {
    async analyze_video(args) {
      const result = await analyze(args);
      const target = (args.prompt_target as PromptTarget | undefined) ?? "both";
      const outputs = await writeOutputs(result, String(args.out_dir ?? "out"), target);
      return {
        clip: path.basename(outputs.dir),
        outputs: { ...outputs },
        summary: {
          duration: result.source.duration,
          fps: result.source.fps,
          width: result.source.width,
          height: result.source.height,
          shotCount: result.rhythm.shotCount,
          cutsPerSecond: result.rhythm.cutsPerSecond,
          averageShotLength: result.rhythm.averageShotLength,
          cadence: result.rhythm.cadence,
          koma: result.rhythm.koma.cadence,
          vision: result.vision.used ? result.vision.adapter : null,
        },
        shots: result.shots.map((s) => ({
          id: s.id,
          in: s.in,
          out: s.out,
          duration: s.duration,
          camera: s.motion.label,
          shotSize: s.framing.shotSize,
          lens: s.framing.focalClass,
          palette: s.palette.colors.slice(0, 3).map((c) => c.hex),
          cadence: s.rhythm.koma.cadence,
          confidence: s.confidence,
        })),
        warnings: result.warnings,
      };
    },

    async list_shots(args) {
      const result = await analyze(args);
      return {
        source: {
          file: result.source.file,
          fps: result.source.fps,
          duration: result.source.duration,
          width: result.source.width,
          height: result.source.height,
          aspectRatio: result.source.aspectRatio,
        },
        shots: result.shots,
        warnings: result.warnings,
      };
    },

    async make_prompt(args) {
      let shot: ShotRecord;
      let aspectRatio = typeof args.aspect_ratio === "string" && args.aspect_ratio.trim() ? args.aspect_ratio.trim() : "";
      if (args.shot && typeof args.shot === "object") {
        shot = args.shot as ShotRecord;
        if (!shot.motion || !shot.framing || !shot.palette || !shot.lighting || !shot.rhythm?.koma) {
          throw new ShotReverseError("USAGE", "shot must be a complete shot record as returned by list_shots.");
        }
      } else {
        const result = await analyze(args);
        const index = Number(args.shot_index);
        const found = result.shots[index];
        if (!found) {
          throw new ShotReverseError("USAGE", `shot_index ${index} is out of range; the video has ${result.shots.length} shots.`);
        }
        shot = found;
        aspectRatio ||= result.source.aspectRatio;
      }
      const overrides: PromptOverrides = {
        subject: args.subject as string | undefined,
        action: args.action as string | undefined,
        setting: args.setting as string | undefined,
        style: args.style as string | undefined,
      };
      const target = (args.target as PromptTarget | undefined) ?? "both";
      const context = { aspectRatio: aspectRatio || "16:9" };
      return {
        shotId: String(shot.id ?? `s${String((shot.index ?? 0) + 1).padStart(3, "0")}`),
        prompts: targetsFor(target).map((t) => ({ ...renderPrompt(t, shot, context, overrides) })),
      };
    },
  };

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS.map((t) => ({ ...t })) }));

  server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
    const name = request.params.name as ToolName;
    const handler = handlers[name];
    const validate = validators.get(name);
    if (!handler || !validate) return fail(new ShotReverseError("USAGE", `Unknown tool: ${request.params.name}`));
    const args = structuredClone(request.params.arguments ?? {}) as Record<string, unknown>;
    if (!validate(args)) {
      const detail = (validate.errors ?? []).map((e) => `${e.instancePath || "arguments"} ${e.message}`).join("; ");
      return fail(new ShotReverseError("USAGE", `Invalid arguments for ${name}: ${detail}`));
    }
    try {
      return ok(await handler(args));
    } catch (err) {
      return fail(err);
    }
  });

  return server;
}

/** Runs the server on stdio until the client disconnects. */
export async function runMcpServer(): Promise<void> {
  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  await new Promise<void>((resolve) => {
    transport.onclose = () => resolve();
    process.stdin.on("end", () => resolve());
  });
  await server.close().catch(() => undefined);
}
