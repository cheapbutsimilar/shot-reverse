# shot-reverse

Reverse-engineer reference video and animation shots into structured recipes for AI video generation.

Give it a reference clip (`mp4`, `mov`, `webm`). It splits the clip into shots, measures each one, and writes:

- **Seedance 2.5 prompts** (plus a Kling variant) — one per shot, in a fixed slot grammar: subject/action, camera move, lens, lighting, color, duration, negative prompt
- **`recipe.cozyclay.json`** — a `cozyclay.recipe.v1` shot recipe, validated against [`schema/cozyclay.recipe.v1.json`](schema/cozyclay.recipe.v1.json)
- **`shots.json`** — every measurement, unrounded context included
- **`report.md`** — a readable shot table, rhythm summary and color script

It runs as a CLI and as an MCP server over stdio.

Cut detection, motion vectors, framing, palette and rhythm are computed locally with ffmpeg and sharp — no network, no model. A vision model is only called to name the subject and action, and only when you have set an API key.

> Everything shot-reverse reports is a heuristic estimate from pixel statistics, not ground truth. See [Limitations](#limitations).

## What it measures

| Stage | How | Output |
|---|---|---|
| Cut detection | ffmpeg scene scores merged with a native-fps frame-difference spike detector (the fallback when scene detection misses) | in/out timecodes, frame numbers, confidence 0–1 per boundary |
| Camera motion | global shift search + block matching on downscaled grayscale frames, robust fit of translation and scale | pan, tilt, zoom, shake, subject motion, each normalised to -1..1, and a label: `static`, `handheld`, `pan-left/right`, `tilt-up/down`, `whip-pan-left/right`, `whip-tilt-up/down`, `zoom-in/out`, `dolly-in/out` |
| Lens and framing | edge-energy and saliency grids, focus spread, parallax between blocks, horizon row | focal class (`wide` / `normal` / `tele`), shot size (`ECU` `CU` `MS` `WS` `EWS`), angle (`eye-level` / `low` / `high`), depth of field, composition notes |
| Color | k-means in CIE Lab with a fixed seed, so results are reproducible | dominant palette with names and weights, saturation, temperature (and an approximate Kelvin), contrast, a color-script timeline |
| Rhythm | shot lengths, a cut-beat grid, and frame-hold cadence | cuts per second, average shot length, cadence, beat period when one fits, rhythm breaks, koma timing |

**Koma timing.** For animation, each shot is checked for how many frames every drawing is held at a 24 fps base: *on 1s* (a new image every frame), *on 2s*, *on 3s*, or *held*. Places where that cadence changes inside a shot are reported, which is where sakuga-style timing shifts show up. For live action this reads "on 1s" and can be ignored.

**Motion scale.** Pan and tilt of `1.0` mean roughly one frame width or height per second; zoom `1.0` means roughly 100 % scale change per second. Positive is right / up / in.

## Install

Requirements: Node.js 20 or newer, and `ffmpeg` with `ffprobe` on `PATH`.

```bash
# macOS
brew install ffmpeg

# Debian / Ubuntu
sudo apt-get install -y ffmpeg
```

Run it straight from GitHub:

```bash
npx github:cheapbutsimilar/shot-reverse analyze clip.mp4
```

Or install from a checkout, which puts `shot-reverse` on your `PATH`:

```bash
git clone https://github.com/cheapbutsimilar/shot-reverse.git
cd shot-reverse
npm install
npm run build
npm link
```

The examples below use `npx shot-reverse`, which resolves to the linked or locally installed binary.

If ffmpeg lives somewhere unusual, point `SHOT_REVERSE_FFMPEG` and `SHOT_REVERSE_FFPROBE` at the binaries.

## Usage

```text
shot-reverse analyze <video> [options]   Analyze and write out/<clip>/{shots.json,recipe.cozyclay.json,report.md,prompts/}
shot-reverse shots <video> [options]     Print the shot records as JSON on stdout
shot-reverse recipe <video> [options]    Print the cozyclay.recipe.v1 JSON on stdout
shot-reverse mcp                         Start the MCP server on stdio

Options:
  --out <dir>                Base output directory for "analyze" (default: out)
  --min-shot <seconds>       Merge shots shorter than this (default: 0.4)
  --max-shots <n>            Keep at most this many shots (default: 60)
  --prompt-target <target>   seedance | kling | both (default: both)
  --vision <mode>            off | auto (default: auto)
  -q, --quiet                No progress output on stderr
```

### analyze

The output below is real. The clip is the four-shot synthetic video the integration test builds with ffmpeg's `lavfi` sources: a test card, a flat color, color bars scrolled sideways, and a test card animated on 2s.

```console
$ npx shot-reverse analyze demo.mp4 --vision off
demo.mp4: 7.5s · 320x180 · 24 fps · 4 shots · 0.4 cuts/s · fast, metronomic
  #  in            out           dur    camera     size  lens    timing  palette                  conf
  1  00:00:00.000  00:00:02.000  2.00s  static     CU    normal  on 1s   #a308f9 #49f891 #fdf792  1.00
  2  00:00:02.000  00:00:03.500  1.50s  static     MS    normal  held    #1c6d89                  1.00
  3  00:00:03.500  00:00:05.500  2.00s  pan-right  MS    normal  on 1s   #7104ad #96c4c2 #13161f  1.00
  4  00:00:05.500  00:00:07.500  2.00s  static     CU    normal  on 2s   #c168f4 #a9f3f3 #649b10  1.00
wrote out/demo/shots.json
wrote out/demo/recipe.cozyclay.json
wrote out/demo/prompts/seedance.md
wrote out/demo/report.md
wrote out/demo/colorscript.svg
```

The cuts land on 2.0 s, 3.5 s and 5.5 s, the scrolled shot reads as a pan right, the flat color as held, and the 12 fps shot as on 2s. The shot size and angle columns show the other side of it: a test card has no subject, so `CU` and `low` there are the heuristics guessing.

Files written:

| File | Contents |
|---|---|
| `out/<clip>/shots.json` | source info, every shot record, clip rhythm, color script, warnings |
| `out/<clip>/recipe.cozyclay.json` | the `cozyclay.recipe.v1` recipe |
| `out/<clip>/prompts/seedance.md` | one Seedance 2.5 prompt per shot; with `--prompt-target both` each is followed by its Kling variant |
| `out/<clip>/prompts/kling.md` | written instead of `seedance.md` with `--prompt-target kling` |
| `out/<clip>/report.md` | shot table, per-shot notes, rhythm, color script |
| `out/<clip>/colorscript.svg` | the color script as a strip, linked from the report |

### A generated prompt

Shot 3 of the clip above, from `out/demo/prompts/seedance.md`:

```text
Settings: Seedance 2.5 · 16:9 · 4s
Subject/Action: [SUBJECT] — [ACTION]; gentle subject motion.
Camera: medium shot, low angle, slow pan right; centered subject, balanced headroom.
Lens: normal lens look (≈35–50mm), medium depth of field.
Lighting: mid-key lighting, hard and high-contrast, neutral white balance, key light from frame left.
Color: palette of vivid violet (#7104ad), light muted teal (#96c4c2), black (#13161f), vivid orange (#c37502); rich saturation, neutral grade, high contrast.
Duration: 4s, one continuous shot [0–4s]; reference shot runs 2s — trim the result to 2s.
Negative prompt: cuts or scene changes, camera shake, jitter, on-screen text, subtitles, watermarks, logos, flicker, morphing, warped anatomy.
```

And its Kling variant:

```text
Settings: Kling · 16:9 · 5s (reference shot runs 2s)
Prompt: [SUBJECT] — [ACTION]; gentle subject motion. Medium shot, low angle, slow pan right; centered subject, balanced headroom. Shot on a normal lens look (≈35–50mm), medium depth of field. Mid-key lighting, hard and high-contrast, neutral white balance, key light from frame left. Color palette of vivid violet (#7104ad), light muted teal (#96c4c2), black (#13161f), vivid orange (#c37502); rich saturation, neutral grade, high contrast.
Negative prompt: cuts or scene changes, camera shake, jitter, on-screen text, subtitles, watermarks, logos, flicker, morphing, warped anatomy.
```

How to read it:

- `[SUBJECT]` and `[ACTION]` are placeholders. Offline analysis cannot tell what is in the frame; fill them in yourself, or let a vision model do it (below).
- The `Settings` line holds generation settings (model, aspect ratio, duration), not prompt text.
- Seedance has no separate negative-prompt field, so paste the `Negative prompt` line as the closing exclusion sentence of the prompt. Kling has the field; paste it there.
- Each prompt asks for one camera move, the dominant one. Secondary moves are in `shots.json`.
- Durations are clamped to what the model generates (Seedance 4–30 s, Kling 5 or 10 s). When the reference shot is shorter, the prompt says how far to trim.

### shots and recipe

Both print JSON to stdout and write nothing, so they pipe cleanly:

```console
$ npx shot-reverse shots demo.mp4 --vision off | jq -c '.[] | [.id, .in, .out, .motion.label, .rhythm.koma.cadence]'
["s001",0,2,"static","on 1s"]
["s002",2,3.5,"static","held"]
["s003",3.5,5.5,"pan-right","on 1s"]
["s004",5.5,7.5,"static","on 2s"]

$ npx shot-reverse recipe demo.mp4 --prompt-target seedance > recipe.json
```

### Subject and action from a vision model

With `--vision auto` (the default), shot-reverse sends up to three small JPEG frames per shot to a vision model to fill in subject, action, setting and style, and to correct shot size and angle. It does this only when a key is present in the environment:

| Variable | Effect |
|---|---|
| `ANTHROPIC_API_KEY` | use Claude through the official SDK (preferred when both keys are set) |
| `OPENAI_API_KEY` | use an OpenAI-compatible `chat/completions` endpoint |
| `OPENAI_BASE_URL` | base URL for that endpoint, for self-hosted or third-party servers |
| `SHOT_REVERSE_VISION_MODEL` | override the model name (`OPENAI_MODEL` also works for the OpenAI adapter) |
| `SHOT_REVERSE_VISION_PROVIDER` | `openai` forces the OpenAI-compatible adapter when both keys are set |

With no key, or with `--vision off`, nothing leaves your machine. If a vision call fails, the shot keeps its heuristic values and a warning is printed; the run still succeeds. After three failures the remaining shots skip the vision pass.

### Errors

Errors go to stderr as `shot-reverse: error [CODE]: message` and set a distinct exit code:

| Exit | Code | Meaning |
|---|---|---|
| 0 | | success |
| 1 | `INTERNAL` | unexpected failure |
| 2 | `USAGE` | bad command or option |
| 3 | `INPUT_NOT_FOUND` | the video path does not exist |
| 4 | `FFMPEG_MISSING` | `ffmpeg` or `ffprobe` could not be run |
| 5 | `UNSUPPORTED_CODEC` | the file has no video stream ffmpeg can decode |
| 6 | `FFMPEG_FAILED` | ffmpeg failed mid-decode |
| 7 | `INVALID_RECIPE` | the generated recipe did not validate against the schema |
| 8 | `VISION_FAILED` | a vision adapter returned an unusable answer; `analyze` downgrades this to a warning, so you only see it when calling an adapter directly |

```console
$ npx shot-reverse shots nope.mp4
shot-reverse: error [INPUT_NOT_FOUND]: Input video not found: nope.mp4
$ echo $?
3

$ SHOT_REVERSE_FFMPEG=/nonexistent/ffmpeg npx shot-reverse shots demo.mp4
shot-reverse: error [FFMPEG_MISSING]: Could not run "/nonexistent/ffmpeg".
shot-reverse: Install ffmpeg (which ships ffprobe) and make sure it is on PATH, or point SHOT_REVERSE_FFMPEG / SHOT_REVERSE_FFPROBE at the binaries.
$ echo $?
4
```

## MCP server

`npx shot-reverse mcp` starts an MCP server on stdio. Add it to your MCP client's configuration (Claude Desktop, Claude Code's `.mcp.json`, Cursor and others use this shape):

```json
{
  "mcpServers": {
    "shot-reverse": {
      "command": "npx",
      "args": ["-y", "github:cheapbutsimilar/shot-reverse", "mcp"],
      "env": {
        "ANTHROPIC_API_KEY": "optional — only for subject/action descriptions"
      }
    }
  }
}
```

If you installed with `npm link`, use `"command": "shot-reverse", "args": ["mcp"]` instead. Leave `env` out to stay offline.

| Tool | Input | Returns |
|---|---|---|
| `analyze_video` | `video` (required), `out_dir`, `min_shot`, `max_shots`, `prompt_target`, `vision` | writes the same files as `analyze`; returns their paths, a clip summary and a one-line summary per shot |
| `list_shots` | `video` (required), `min_shot`, `max_shots`, `vision` | full shot records, nothing written |
| `make_prompt` | `shot` (a record from `list_shots`), or `video` + `shot_index`; optional `target`, `subject`, `action`, `setting`, `style`, `aspect_ratio` | the rendered Seedance and/or Kling prompt for that shot, with your subject and action filled in |

Every tool declares a JSON Schema for its input and its output, and returns both `structuredContent` and a text rendering. Failures come back as tool errors whose text starts with the same `[CODE]` used by the CLI. Analyses are cached per video for the life of the server, so `list_shots` followed by `make_prompt` decodes the file once.

## Recipe schema

`recipe.cozyclay.json` follows [`schema/cozyclay.recipe.v1.json`](schema/cozyclay.recipe.v1.json) (JSON Schema draft 2020-12). The CLI validates every recipe before writing it.

| Field | Required | Contents |
|---|---|---|
| `version` | yes | always `"cozyclay.recipe.v1"` |
| `source` | yes | `file`, `width`, `height`, `aspectRatio`, `frameCount`; optional `container`, `codec`, `hasAudio` |
| `fps` | yes | source frame rate |
| `duration` | yes | clip length in seconds |
| `shots[]` | yes | one entry per shot, see below |
| `generator` | no | tool name and version, and which vision adapter ran (`null` for heuristics only) |
| `rhythm` | no | `shotCount`, `cutsPerSecond`, `averageShotLength`, `cadence`, `beat`, `koma`, `breaks[]` |
| `colorScript[]` | no | sampled timeline of `time`, `shot`, `color`, `brightness`, `saturation`, `temperature` |

Each shot:

| Field | Contents |
|---|---|
| `id` | `s001`, `s002`, … |
| `timing` | `in`, `out`, `duration` in seconds; `inFrame`, `outFrame`; `inTimecode`, `outTimecode`; cut `confidence`; `beats` and `rhythmBreak` when a cut grid was found |
| `camera` | `move` label, `secondary[]`, `pan`, `tilt`, `zoom`, `shake` (-1..1), `shotSize`, `angle`, `composition[]`, `confidence` |
| `lens` | `class`, `focalLengthMm` range, `depthOfField`, `confidence` |
| `motion` | `subject` amount and `direction`, `energy`, `parallax`, koma `cadence`, `drawingsPerSecond` |
| `palette` | `colors[]` of `hex`, `name`, `weight`; `saturation`, `temperature`, `kelvin`, `contrast`, `brightness`, `lighting` |
| `prompt` | `seedance` and/or `kling`, each with the full `text` and its slots: `subject`, `action`, `camera`, `lens`, `lighting`, `color`, `duration`, `negative` |

An abridged shot from the run above:

```json
{
  "id": "s003",
  "timing": { "in": 3.5, "out": 5.5, "duration": 2, "inFrame": 84, "outFrame": 132, "inTimecode": "00:00:03:12", "outTimecode": "00:00:05:12", "confidence": 1 },
  "camera": { "move": "pan-right", "pan": 0.094, "tilt": 0, "zoom": 0, "shake": 0.277, "shotSize": "MS", "angle": "low", "confidence": 0.926 },
  "lens": { "class": "normal", "focalLengthMm": [35, 50], "depthOfField": "medium", "confidence": 0.43 },
  "motion": { "subject": 0.075, "direction": "none", "energy": 0.114, "parallax": 0.01, "cadence": "on 1s", "drawingsPerSecond": 24 },
  "palette": {
    "colors": [
      { "hex": "#7104ad", "name": "vivid violet", "weight": 0.259 },
      { "hex": "#96c4c2", "name": "light muted teal", "weight": 0.257 }
    ],
    "saturation": 0.48, "temperature": 0.089, "kelvin": 7900, "contrast": 0.776, "brightness": 0.461
  },
  "prompt": { "seedance": { "text": "Settings: Seedance 2.5 · 16:9 · 4s\n…", "duration": 4, "negative": "cuts or scene changes, …" } }
}
```

The schema is exported from the package as `shot-reverse/schema/cozyclay.recipe.v1.json`.

## Library use

```ts
import { analyzeVideo, buildRecipe, validateRecipe } from "shot-reverse";

const result = await analyzeVideo("clip.mp4", { vision: "off", minShot: 0.4 });
const recipe = buildRecipe(result, "seedance");
console.log(validateRecipe(recipe).valid, result.shots.map((s) => s.motion.label));
```

To use another model, implement the `VisionAdapter` interface and pass it as `visionAdapter`.

## Limitations

These are heuristics, not ground truth. Treat every value as a starting point and check it against the footage.

- **Cuts.** Hard cuts are found reliably. Dissolves, fades and wipes are usually missed or placed mid-transition. Flashes, strobes and very fast whip-pans can read as cuts; `--min-shot` merges the shortest false positives.
- **Camera versus subject.** Motion is estimated in 2D from downscaled frames. A subject that fills the frame is indistinguishable from a camera move. `dolly` is separated from `zoom` only by parallax between blocks, which needs visible depth. Roll is not measured.
- **Lens.** Focal class and depth of field are inferred from parallax and how sharpness is distributed. There is no metadata or calibration behind them; the `focalLengthMm` range is a look, not a measurement. Confidence for these fields is deliberately low.
- **Shot size and angle.** Without a vision model, the "subject" is the largest salient region. On abstract footage, crowds, text or graphics the result is close to arbitrary.
- **Color.** Palettes are measured on decoded 8-bit frames treated as sRGB. HDR and log footage is not tone-mapped. Kelvin is the nearest black-body match to the average color, which is only meaningful for roughly neutral scenes. Lighting direction is a brightness-gradient guess.
- **Rhythm.** A beat grid is reported only when at least five shot lengths fit one period. Koma detection assumes a 24 fps animation base and is thrown off by heavy compression, film grain and panning held drawings.
- **Timing.** Timecodes are non-drop-frame and derived from the nominal frame rate. Variable-frame-rate sources are analysed but can drift by a frame or two.
- **Long clips.** Analysis samples at most 12 frames per second and thins out further on long inputs, so very brief motion can be missed.
- **Prompts.** Prompts describe what was measured. They do not guarantee a model reproduces it. The Seedance 2.5 conventions used here (takes of 4–30 s, no separate negative-prompt field, one camera move per shot) follow public prompting guides and may change; the limits live in `src/prompt.ts`.
- **Audio** is ignored.

## Development

```bash
npm install
npm run build
npm test
```

`npm test` builds first, then runs the unit tests (rhythm, palette, cut merge, prompt rendering, motion, recipe, vision adapters) and an integration test that generates a short synthetic video with ffmpeg `lavfi` sources and analyzes it end to end through the library, the CLI and the MCP server. No test touches the network. The integration test needs `ffmpeg` on `PATH`.

## License

[MIT](LICENSE)
