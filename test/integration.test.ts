/**
 * End-to-end test on a clip generated at test time with ffmpeg's lavfi sources.
 * Needs ffmpeg and ffprobe on PATH; needs no network.
 *
 * The clip is four shots, 24 fps, 320x180:
 *   0.0–2.0s  testsrc        locked-off test card with a running counter
 *   2.0–3.5s  flat colour    #1f6f8b, nothing moves
 *   3.5–5.5s  smptebars      scrolled sideways: content drifts left = camera pans right
 *   5.5–7.5s  testsrc @12fps every image shown twice = animated on 2s
 */
import { execFile, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { analyzeVideo } from "../src/pipeline.js";
import { writeOutputs } from "../src/output.js";
import { createServer } from "../src/mcp.js";
import { validateRecipe } from "../src/recipe.js";
import type { AnalysisResult, ShotRecord } from "../src/types.js";
import type { VisionAdapter } from "../src/vision.js";

const exec = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "dist", "cli.js");

let dir: string;
let video: string;
let result: AnalysisResult;

/** Runs the built CLI and resolves with its exit code and output instead of throwing. */
function runCli(args: string[], env: NodeJS.ProcessEnv = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], { cwd: dir, env: { ...process.env, ...env } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "shot-reverse-"));
  video = path.join(dir, "synthetic.mp4");
  await exec("ffmpeg", [
    "-v", "error", "-y",
    "-f", "lavfi", "-i", "testsrc=s=320x180:r=24:d=2",
    "-f", "lavfi", "-i", "color=c=0x1f6f8b:s=320x180:r=24:d=1.5",
    "-f", "lavfi", "-i", "smptebars=s=320x180:r=24:d=2,scroll=h=0.004",
    "-f", "lavfi", "-i", "testsrc=s=320x180:r=12:d=2,hue=h=120,fps=24",
    "-filter_complex", "[0:v][1:v][2:v][3:v]concat=n=4:v=1:a=0,format=yuv420p[v]",
    "-map", "[v]", "-c:v", "libx264", "-preset", "veryfast", "-crf", "16", "-g", "12",
    video,
  ]);
  result = await analyzeVideo(video, { vision: "off" });
});

afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe("pipeline on a synthetic clip", () => {
  it("reads the source metadata", () => {
    expect(result.source).toMatchObject({ file: "synthetic.mp4", width: 320, height: 180, fps: 24, aspectRatio: "16:9", frameCount: 180 });
    expect(result.source.duration).toBeCloseTo(7.5, 3);
    expect(result.vision).toEqual({ used: false, adapter: null });
  });

  it("finds the three cuts frame-accurately, with confidence", () => {
    expect(result.shots.map((s) => [s.inFrame, s.outFrame])).toEqual([
      [0, 48],
      [48, 84],
      [84, 132],
      [132, 180],
    ]);
    expect(result.shots.map((s) => s.in)).toEqual([0, 2, 3.5, 5.5]);
    expect(result.shots.map((s) => s.inTimecode)).toEqual(["00:00:00:00", "00:00:02:00", "00:00:03:12", "00:00:05:12"]);
    for (const shot of result.shots) {
      expect(shot.confidence).toBeGreaterThan(0.6);
      expect(shot.confidence).toBeLessThanOrEqual(1);
    }
    expect(result.shots[0].inConfidence).toBe(1);
    expect(result.shots[1].cutSources).toEqual(["scene", "diff"]);
  });

  it("estimates camera motion per shot", () => {
    const [card, flat, pan] = result.shots;
    expect(card.motion.label).toBe("static");
    expect(card.motion.subject).toBeGreaterThan(0);
    expect(flat.motion).toMatchObject({ label: "static", pan: 0, tilt: 0, zoom: 0, subject: 0 });
    expect(pan.motion.label).toBe("pan-right");
    // scroll=h=0.004 moves 0.004 frame widths per frame = 0.096 widths per second.
    expect(pan.motion.pan).toBeGreaterThan(0.06);
    expect(pan.motion.pan).toBeLessThan(0.13);
    expect(Math.abs(pan.motion.tilt)).toBeLessThan(0.02);
    for (const shot of result.shots) {
      for (const v of [shot.motion.pan, shot.motion.tilt, shot.motion.zoom]) expect(Math.abs(v)).toBeLessThanOrEqual(1);
    }
  });

  it("extracts palettes and a colour script", () => {
    const flat = result.shots[1];
    expect(flat.palette.colors).toHaveLength(1);
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(flat.palette.colors[0].hex.slice(i, i + 2), 16));
    expect(Math.abs(r - 0x1f)).toBeLessThanOrEqual(8);
    expect(Math.abs(g - 0x6f)).toBeLessThanOrEqual(8);
    expect(Math.abs(b - 0x8b)).toBeLessThanOrEqual(8);
    expect(flat.palette.temperatureLabel).toBe("cool");
    expect(result.shots[2].palette.colors.length).toBeGreaterThanOrEqual(3);
    expect(result.colorScript.length).toBeGreaterThanOrEqual(result.shots.length);
    expect(new Set(result.colorScript.map((c) => c.shotIndex))).toEqual(new Set([0, 1, 2, 3]));
    const times = result.colorScript.map((c) => c.time);
    expect(times).toEqual([...times].sort((x, y) => x - y));
  });

  it("reports framing and lens classes from the allowed vocabularies", () => {
    for (const shot of result.shots) {
      expect(["ECU", "CU", "MS", "WS", "EWS"]).toContain(shot.framing.shotSize);
      expect(["eye-level", "low", "high"]).toContain(shot.framing.angle);
      expect(["wide", "normal", "tele"]).toContain(shot.framing.focalClass);
      expect(shot.framing.source).toBe("heuristic");
    }
    expect(result.shots[1].framing.composition).toEqual(["no distinct subject region"]);
  });

  it("measures cut rhythm and koma timing", () => {
    expect(result.rhythm).toMatchObject({ shotCount: 4, cutCount: 3, cutsPerSecond: 0.4, shotLengths: [2, 1.5, 2, 2] });
    expect(result.rhythm.averageShotLength).toBeCloseTo(1.875, 3);
    const cadences = result.shots.map((s) => s.rhythm.koma.cadence);
    expect(cadences).toEqual(["on 1s", "held", "on 1s", "on 2s"]);
    expect(result.shots[3].rhythm.koma.drawingsPerSecond).toBeCloseTo(12, 0);
    expect(result.shots[0].rhythm.frames).toBe(48);
  });

  it("merges short shots and caps the shot count on request", async () => {
    const merged = await analyzeVideo(video, { vision: "off", minShot: 1.8 });
    expect(merged.shots.length).toBeLessThan(4);
    for (const shot of merged.shots) expect(shot.duration).toBeGreaterThanOrEqual(1.8);
    const capped = await analyzeVideo(video, { vision: "off", maxShots: 2 });
    expect(capped.shots).toHaveLength(2);
    expect(capped.shots[0].in).toBe(0);
    expect(capped.shots[1].out).toBe(7.5);
  });

  it("uses an injected vision adapter and survives its failures", async () => {
    const seen: number[] = [];
    const adapter: VisionAdapter = {
      name: "fake",
      async describeShot(request) {
        seen.push(request.shotIndex);
        expect(request.frames.length).toBeGreaterThan(0);
        expect(request.frames[0].jpeg.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
        if (request.shotIndex === 1) throw new Error("model unavailable");
        return { subject: "a test card", action: "counts up", shotSize: "WS", angle: "high" };
      },
    };
    const described = await analyzeVideo(video, { visionAdapter: adapter });
    expect(seen.sort()).toEqual([0, 1, 2, 3]);
    expect(described.vision).toEqual({ used: true, adapter: "fake" });
    expect(described.shots[0].vision).toMatchObject({ subject: "a test card", action: "counts up" });
    expect(described.shots[0].framing).toMatchObject({ shotSize: "WS", angle: "high", source: "vision" });
    expect(described.shots[1].vision).toBeUndefined();
    expect(described.shots[1].framing.source).toBe("heuristic");
    expect(described.warnings.join("\n")).toContain("Vision skipped for shot 2: model unavailable");
  });
});

describe("written outputs", () => {
  it("writes shots.json, the recipe, prompts and the report", async () => {
    const out = await writeOutputs(result, path.join(dir, "out"), "both");
    expect(out.dir).toBe(path.join(dir, "out", "synthetic"));

    const shots = JSON.parse(await readFile(out.shots, "utf8")) as ShotRecord[];
    expect(shots).toHaveLength(4);
    expect(Object.keys(shots[0])).toEqual(expect.arrayContaining(["in", "out", "inTimecode", "confidence", "motion", "framing", "palette", "rhythm"]));

    const recipe = JSON.parse(await readFile(out.recipe, "utf8"));
    expect(validateRecipe(recipe)).toEqual([]);
    expect(recipe).toMatchObject({ version: "cozyclay.recipe.v1", fps: 24, duration: 7.5 });
    expect(recipe.shots.map((s: any) => s.camera.move)).toEqual(["static", "static", "pan-right", "static"]);

    expect(out.prompts).toEqual([path.join(out.dir, "prompts", "seedance.md")]);
    const sheet = await readFile(out.prompts[0], "utf8");
    expect(sheet.match(/Settings: Seedance 2\.5/g)).toHaveLength(4);
    expect(sheet.match(/\*\*Kling variant\*\*/g)).toHaveLength(4);
    expect(sheet).toContain("slow pan right");
    expect(sheet).toContain("animated on 2s");

    const report = await readFile(out.report, "utf8");
    expect(report).toContain("| 3 | 00:00:03.500 | 00:00:05.500 | 2s | pan-right |");
    expect((await readFile(out.colorScript, "utf8")).startsWith("<svg")).toBe(true);
  });

  it("writes kling.md when only Kling is requested", async () => {
    const out = await writeOutputs(result, path.join(dir, "out-kling"), "kling");
    expect(out.prompts).toEqual([path.join(out.dir, "prompts", "kling.md")]);
    const recipe = JSON.parse(await readFile(out.recipe, "utf8"));
    expect(Object.keys(recipe.shots[0].prompt)).toEqual(["kling"]);
  });
});

describe("CLI", () => {
  it("analyze writes the output tree and prints a summary", async () => {
    const run = await runCli(["analyze", video, "--out", "cli-out", "--vision", "off", "--prompt-target", "seedance"]);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain("synthetic.mp4: 7.5s · 320x180 · 24 fps · 4 shots");
    expect(run.stdout).toContain(`wrote ${path.join("cli-out", "synthetic", "shots.json")}`);
    const sheet = await readFile(path.join(dir, "cli-out", "synthetic", "prompts", "seedance.md"), "utf8");
    expect(sheet).not.toContain("Kling variant");
    const recipe = JSON.parse(await readFile(path.join(dir, "cli-out", "synthetic", "recipe.cozyclay.json"), "utf8"));
    expect(validateRecipe(recipe)).toEqual([]);
  });

  it("shots prints JSON on stdout and nothing else", async () => {
    const run = await runCli(["shots", video, "--vision", "off", "--min-shot", "0.4", "--max-shots", "60"]);
    expect(run.code).toBe(0);
    const shots = JSON.parse(run.stdout) as ShotRecord[];
    expect(shots.map((s) => s.id)).toEqual(["s001", "s002", "s003", "s004"]);
    expect(shots[2].motion.label).toBe("pan-right");
  });

  it("recipe prints a valid recipe on stdout", async () => {
    const run = await runCli(["recipe", video, "--vision", "off"]);
    expect(run.code).toBe(0);
    const recipe = JSON.parse(run.stdout);
    expect(validateRecipe(recipe)).toEqual([]);
    expect(recipe.shots).toHaveLength(4);
  });

  it("exits with distinct codes for each failure", async () => {
    const missing = await runCli(["analyze", path.join(dir, "nope.mp4"), "--vision", "off"]);
    expect(missing.code).toBe(3);
    expect(missing.stderr).toContain("error [INPUT_NOT_FOUND]");

    const garbage = path.join(dir, "garbage.mp4");
    await writeFile(garbage, "this is not a video file\n".repeat(200));
    const unsupported = await runCli(["shots", garbage, "--vision", "off"]);
    expect(unsupported.code).toBe(5);
    expect(unsupported.stderr).toContain("error [UNSUPPORTED_CODEC]");
    expect(unsupported.stdout).toBe("");

    const noFfmpeg = await runCli(["shots", video, "--vision", "off"], {
      SHOT_REVERSE_FFMPEG: path.join(dir, "no-such-ffmpeg"),
      SHOT_REVERSE_FFPROBE: path.join(dir, "no-such-ffprobe"),
    });
    expect(noFfmpeg.code).toBe(4);
    expect(noFfmpeg.stderr).toContain("error [FFMPEG_MISSING]");

    const usage = await runCli(["analyze", video, "--prompt-target", "sora"]);
    expect(usage.code).toBe(2);
    expect(usage.stderr).toContain("error [USAGE]");
    expect((await runCli(["frobnicate", video])).code).toBe(2);
    expect((await runCli(["--help"])).code).toBe(0);
  });
});

describe("MCP server", () => {
  async function connect() {
    const server = createServer({ visionAdapter: null });
    const client = new Client({ name: "test", version: "0.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    return { client, close: () => Promise.all([client.close(), server.close()]) };
  }

  it("lists three tools with input and output schemas", async () => {
    const { client, close } = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["analyze_video", "list_shots", "make_prompt"]);
    for (const tool of tools) {
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.outputSchema?.type).toBe("object");
      expect(tool.description?.length).toBeGreaterThan(20);
    }
    expect(tools[0].inputSchema.required).toEqual(["video"]);
    await close();
  });

  it("list_shots returns shot records", async () => {
    const { client, close } = await connect();
    const res = await client.callTool({ name: "list_shots", arguments: { video, vision: "off" } });
    expect(res.isError).toBeFalsy();
    const data = res.structuredContent as { source: { duration: number }; shots: ShotRecord[] };
    expect(data.source.duration).toBe(7.5);
    expect(data.shots.map((s) => s.motion.label)).toEqual(["static", "static", "pan-right", "static"]);
    await close();
  });

  it("make_prompt renders from a video index or a shot record", async () => {
    const { client, close } = await connect();
    const byIndex = await client.callTool({
      name: "make_prompt",
      arguments: { video, shot_index: 2, target: "seedance", subject: "a paper boat", action: "drifts downstream", vision: "off" },
    });
    const first = byIndex.structuredContent as { shotId: string; prompts: Array<{ target: string; text: string }> };
    expect(first.shotId).toBe("s003");
    expect(first.prompts).toHaveLength(1);
    expect(first.prompts[0].text).toContain("Subject/Action: a paper boat — drifts downstream");
    expect(first.prompts[0].text).toContain("pan right");

    const byRecord = await client.callTool({ name: "make_prompt", arguments: { shot: result.shots[0], target: "both", aspect_ratio: "9:16" } });
    const second = byRecord.structuredContent as { prompts: Array<{ target: string; text: string }> };
    expect(second.prompts.map((p) => p.target)).toEqual(["seedance", "kling"]);
    expect(second.prompts[0].text).toContain("Seedance 2.5 · 9:16");
    await close();
  });

  it("analyze_video writes files and returns their paths", async () => {
    const { client, close } = await connect();
    const outDir = path.join(dir, "mcp-out");
    const res = await client.callTool({ name: "analyze_video", arguments: { video, out_dir: outDir, vision: "off", prompt_target: "both" } });
    expect(res.isError).toBeFalsy();
    const data = res.structuredContent as { outputs: { recipe: string; prompts: string[] }; summary: { shotCount: number }; shots: unknown[] };
    expect(data.summary.shotCount).toBe(4);
    expect(data.shots).toHaveLength(4);
    expect(data.outputs.recipe).toBe(path.join(outDir, "synthetic", "recipe.cozyclay.json"));
    expect(validateRecipe(JSON.parse(await readFile(data.outputs.recipe, "utf8")))).toEqual([]);
    await close();
  });

  it("reports errors with their code instead of throwing", async () => {
    const { client, close } = await connect();
    const missing = await client.callTool({ name: "list_shots", arguments: { video: path.join(dir, "nope.mp4") } });
    expect(missing.isError).toBe(true);
    expect((missing.content as Array<{ text: string }>)[0].text).toContain("[INPUT_NOT_FOUND]");
    const invalid = await client.callTool({ name: "make_prompt", arguments: { target: "seedance" } });
    expect(invalid.isError).toBe(true);
    expect((invalid.content as Array<{ text: string }>)[0].text).toContain("[USAGE]");
    const range = await client.callTool({ name: "make_prompt", arguments: { video, shot_index: 99, vision: "off" } });
    expect((range.content as Array<{ text: string }>)[0].text).toContain("out of range");
    await close();
  });

  it("speaks MCP over stdio via the CLI", async () => {
    const client = new Client({ name: "stdio-test", version: "0.0.0" });
    const transport = new StdioClientTransport({ command: process.execPath, args: [cli, "mcp"], cwd: dir, stderr: "pipe" });
    await client.connect(transport);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["analyze_video", "list_shots", "make_prompt"]);
    const res = await client.callTool({ name: "make_prompt", arguments: { shot: result.shots[2], target: "kling" } });
    expect((res.structuredContent as { prompts: Array<{ text: string }> }).prompts[0].text).toContain("Settings: Kling");
    await client.close();
  });
});
