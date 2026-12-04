#!/usr/bin/env node
/**
 * shot-reverse command line.
 *
 *   shot-reverse analyze <video> [options]   write shots.json, recipe, prompts and report
 *   shot-reverse shots <video> [options]     print shot records as JSON
 *   shot-reverse recipe <video> [options]    print the cozyclay.recipe.v1 JSON
 *   shot-reverse mcp                         run the MCP server on stdio
 */
import path from "node:path";
import { parseArgs } from "node:util";
import { ShotReverseError, toShotReverseError } from "./errors.js";
import { writeOutputs } from "./output.js";
import { analyzeVideo, DEFAULTS, type AnalyzeOptions } from "./pipeline.js";
import { assertValidRecipe, buildRecipe, packageVersion } from "./recipe.js";
import type { AnalysisResult, PromptTarget, VisionMode } from "./types.js";
import { formatClock, round } from "./util.js";

const HELP = `shot-reverse ${packageVersion()}
Reverse-engineer reference video shots into recipes for AI video generation.

Usage:
  shot-reverse analyze <video> [options]   Analyze and write out/<clip>/{shots.json,recipe.cozyclay.json,report.md,prompts/}
  shot-reverse shots <video> [options]     Print the shot records as JSON on stdout
  shot-reverse recipe <video> [options]    Print the cozyclay.recipe.v1 JSON on stdout
  shot-reverse mcp                         Start the MCP server on stdio

Options:
  --out <dir>                Base output directory for "analyze" (default: out)
  --min-shot <seconds>       Merge shots shorter than this (default: ${DEFAULTS.minShot})
  --max-shots <n>            Keep at most this many shots (default: ${DEFAULTS.maxShots})
  --prompt-target <target>   seedance | kling | both (default: both)
  --vision <mode>            off | auto (default: auto). auto calls a vision model only when
                             ANTHROPIC_API_KEY or OPENAI_API_KEY is set; everything else is offline.
  -q, --quiet                No progress output on stderr
  -h, --help                 Show this help
  -v, --version              Show the version

Exit codes:
  0 ok · 1 internal error · 2 usage · 3 INPUT_NOT_FOUND · 4 FFMPEG_MISSING
  5 UNSUPPORTED_CODEC · 6 FFMPEG_FAILED · 7 INVALID_RECIPE · 8 VISION_FAILED
`;

interface Parsed {
  command: string | undefined;
  video: string | undefined;
  out: string;
  promptTarget: PromptTarget;
  quiet: boolean;
  help: boolean;
  version: boolean;
  analyze: AnalyzeOptions;
}

function usage(message: string): ShotReverseError {
  return new ShotReverseError("USAGE", message, { hint: 'Run "shot-reverse --help" for usage.' });
}

function parse(argv: string[]): Parsed {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        out: { type: "string" },
        "min-shot": { type: "string" },
        "max-shots": { type: "string" },
        "prompt-target": { type: "string" },
        vision: { type: "string" },
        quiet: { type: "boolean", short: "q" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
      },
    });
  } catch (err) {
    throw usage((err as Error).message);
  }
  const { values, positionals } = parsed;

  const minShot = values["min-shot"] === undefined ? DEFAULTS.minShot : Number(values["min-shot"]);
  if (!Number.isFinite(minShot) || minShot < 0) throw usage(`--min-shot expects a non-negative number, got "${values["min-shot"]}".`);
  const maxShots = values["max-shots"] === undefined ? DEFAULTS.maxShots : Number(values["max-shots"]);
  if (!Number.isInteger(maxShots) || maxShots < 1) throw usage(`--max-shots expects a positive integer, got "${values["max-shots"]}".`);
  const promptTarget = (values["prompt-target"] ?? "both") as PromptTarget;
  if (!["seedance", "kling", "both"].includes(promptTarget)) {
    throw usage(`--prompt-target expects seedance, kling or both, got "${values["prompt-target"]}".`);
  }
  const vision = (values.vision ?? "auto") as VisionMode;
  if (!["off", "auto"].includes(vision)) throw usage(`--vision expects off or auto, got "${values.vision}".`);

  if (positionals.length > 2) throw usage(`Unexpected argument "${positionals[2]}".`);
  return {
    command: positionals[0],
    video: positionals[1],
    out: values.out ?? "out",
    promptTarget,
    quiet: values.quiet ?? false,
    help: values.help ?? false,
    version: values.version ?? false,
    analyze: { minShot, maxShots, vision },
  };
}

function printSummary(result: AnalysisResult): void {
  const { source, rhythm } = result;
  const out: string[] = [];
  out.push(
    `${source.file}: ${round(source.duration, 2)}s · ${source.width}x${source.height} · ${round(source.fps, 3)} fps · ` +
      `${rhythm.shotCount} shot${rhythm.shotCount === 1 ? "" : "s"} · ${rhythm.cutsPerSecond} cuts/s · ${rhythm.cadence}`,
  );
  const rows = result.shots.map((s) => [
    String(s.index + 1),
    formatClock(s.in),
    formatClock(s.out),
    `${round(s.duration, 2).toFixed(2)}s`,
    s.motion.label,
    s.framing.shotSize,
    s.framing.focalClass,
    s.rhythm.koma.cadence,
    s.palette.colors
      .slice(0, 3)
      .map((c) => c.hex)
      .join(" "),
    round(s.confidence, 2).toFixed(2),
  ]);
  const header = ["#", "in", "out", "dur", "camera", "size", "lens", "timing", "palette", "conf"];
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (cols: string[]) => "  " + cols.map((c, i) => c.padEnd(widths[i])).join("  ").trimEnd();
  out.push(line(header), ...rows.map(line));
  process.stdout.write(out.join("\n") + "\n");
}

async function main(argv: string[]): Promise<number> {
  const args = parse(argv);
  if (args.version) {
    process.stdout.write(`${packageVersion()}\n`);
    return 0;
  }
  if (args.help || !args.command) {
    process.stdout.write(HELP);
    return args.command || args.help ? 0 : 2;
  }

  if (args.command === "mcp") {
    const { runMcpServer } = await import("./mcp.js");
    await runMcpServer();
    return 0;
  }

  if (!["analyze", "shots", "recipe"].includes(args.command)) throw usage(`Unknown command "${args.command}".`);
  if (!args.video) throw usage(`"${args.command}" needs a video file.`);

  const progress = args.quiet || !process.stderr.isTTY ? undefined : (m: string) => process.stderr.write(`shot-reverse: ${m}…\n`);
  const result = await analyzeVideo(args.video, { ...args.analyze, onProgress: progress });
  for (const warning of result.warnings) process.stderr.write(`shot-reverse: warning: ${warning}\n`);

  if (args.command === "shots") {
    process.stdout.write(JSON.stringify(result.shots, null, 2) + "\n");
    return 0;
  }
  if (args.command === "recipe") {
    const recipe = buildRecipe(result, args.promptTarget);
    assertValidRecipe(recipe);
    process.stdout.write(JSON.stringify(recipe, null, 2) + "\n");
    return 0;
  }

  const written = await writeOutputs(result, args.out, args.promptTarget);
  printSummary(result);
  const rel = (p: string) => {
    const r = path.relative(process.cwd(), p);
    return r && !r.startsWith("..") && !path.isAbsolute(r) ? r : p;
  };
  for (const file of [written.shots, written.recipe, ...written.prompts, written.report, written.colorScript]) {
    process.stdout.write(`wrote ${rel(file)}\n`);
  }
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    const e = toShotReverseError(err);
    process.stderr.write(`shot-reverse: error [${e.code}]: ${e.message}\n`);
    if (e.hint) process.stderr.write(`shot-reverse: ${e.hint}\n`);
    process.exitCode = e.exitCode;
  },
);
