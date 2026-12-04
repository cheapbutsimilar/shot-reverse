/** Human-readable Markdown report and the colour-script SVG strip. */
import type { AnalysisResult, ShotRecord } from "./types.js";
import { formatClock, round } from "./util.js";

function signed(v: number): string {
  const r = round(v, 2);
  return r > 0 ? `+${r.toFixed(2)}` : r.toFixed(2);
}

function pct(v: number): string {
  return `${Math.round(v * 100)}%`;
}

function cell(text: string): string {
  return text.replace(/\|/g, "\\|");
}

function moveCell(shot: ShotRecord): string {
  const extra = shot.motion.secondary.length ? ` (+${shot.motion.secondary.join(", ")})` : "";
  return `${shot.motion.label}${extra}`;
}

/** An SVG strip with one band per colour-script sample and tick marks at the cuts. */
export function renderColorScriptSvg(result: AnalysisResult): string {
  const width = 960;
  const height = 96;
  const band = 72;
  const duration = Math.max(result.source.duration, 0.001);
  const entries = result.colorScript;
  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="Color script">`,
    `<rect width="${width}" height="${height}" fill="#111111"/>`,
  ];
  entries.forEach((entry, i) => {
    const shot = result.shots[entry.shotIndex];
    const prev = entries[i - 1];
    const next = entries[i + 1];
    const start = prev && prev.shotIndex === entry.shotIndex ? (prev.time + entry.time) / 2 : (shot?.in ?? 0);
    const end = next && next.shotIndex === entry.shotIndex ? (next.time + entry.time) / 2 : (shot?.out ?? duration);
    const x = (start / duration) * width;
    const w = Math.max(0.5, ((end - start) / duration) * width);
    parts.push(`<rect x="${round(x, 2)}" y="0" width="${round(w + 0.3, 2)}" height="${band}" fill="${entry.dominant}"/>`);
  });
  for (const shot of result.shots) {
    const x = round((shot.in / duration) * width, 2);
    if (shot.index > 0) parts.push(`<line x1="${x}" y1="0" x2="${x}" y2="${band + 6}" stroke="#ffffff" stroke-width="1"/>`);
    parts.push(
      `<text x="${round(x + 3, 2)}" y="${height - 6}" font-family="monospace" font-size="10" fill="#dddddd">${shot.index + 1}</text>`,
    );
  }
  parts.push("</svg>");
  return parts.join("\n") + "\n";
}

export function renderReport(result: AnalysisResult): string {
  const { source, shots, rhythm } = result;
  const lines: string[] = [];
  lines.push(`# Shot report — ${source.file}`, "");
  lines.push(
    `| | |`,
    `|---|---|`,
    `| Source | \`${source.file}\` · ${source.container} / ${source.codec} |`,
    `| Picture | ${source.width}x${source.height} (${source.aspectRatio}) · ${round(source.fps, 3)} fps · ${source.frameCount} frames |`,
    `| Duration | ${round(source.duration, 2)}s |`,
    `| Shots | ${rhythm.shotCount} (${rhythm.cutCount} cuts) |`,
    `| Subject description | ${result.vision.used ? `vision adapter \`${result.vision.adapter}\`` : "not analysed (heuristics only)"} |`,
    "",
  );

  lines.push("## Shots", "");
  lines.push(
    "| # | In | Out | Dur | Camera | Pan | Tilt | Zoom | Shake | Size | Angle | Lens | Palette | Timing | Cut conf. |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|",
  );
  for (const shot of shots) {
    const palette = shot.palette.colors
      .slice(0, 3)
      .map((c) => `\`${c.hex}\``)
      .join(" ");
    lines.push(
      [
        "",
        String(shot.index + 1),
        formatClock(shot.in),
        formatClock(shot.out),
        `${round(shot.duration, 2)}s`,
        cell(moveCell(shot)),
        signed(shot.motion.pan),
        signed(shot.motion.tilt),
        signed(shot.motion.zoom),
        round(shot.motion.shake, 2).toFixed(2),
        shot.framing.shotSize,
        shot.framing.angle,
        `${shot.framing.focalClass} · ${shot.framing.depthOfField} DoF`,
        palette,
        shot.rhythm.koma.cadence,
        round(shot.confidence, 2).toFixed(2),
        "",
      ].join(" | ").trim(),
    );
  }
  lines.push(
    "",
    "Pan / tilt / zoom are normalised to -1..1 (+ = right / up / in; 1.0 ≈ one frame per second). " +
      "Timing is the frame-hold cadence at a 24 fps base. Cut confidence is the weaker of the shot's two boundaries.",
    "",
  );

  lines.push("## Shot notes", "");
  for (const shot of shots) {
    const names = shot.palette.colors
      .slice(0, 4)
      .map((c) => `${c.name} ${c.hex} (${pct(c.weight)})`)
      .join(", ");
    lines.push(`### Shot ${shot.index + 1} · ${shot.inTimecode} → ${shot.outTimecode}`, "");
    if (shot.vision) {
      const setting = shot.vision.setting ? `, ${shot.vision.setting}` : "";
      lines.push(`- **Content:** ${shot.vision.subject} — ${shot.vision.action}${setting}`);
    }
    lines.push(
      `- **Camera:** ${moveCell(shot)}; subject motion ${round(shot.motion.subject, 2)}` +
        (shot.motion.subjectDirection !== "none" ? ` toward ${shot.motion.subjectDirection}` : "") +
        `; motion confidence ${round(shot.motion.confidence, 2)}`,
      `- **Framing:** ${shot.framing.shotSize}, ${shot.framing.angle}` +
        (shot.framing.composition.length ? `; ${shot.framing.composition.join(", ")}` : ""),
      `- **Lens:** ${shot.framing.focalClass} (≈${shot.framing.focalLengthMm[0]}–${shot.framing.focalLengthMm[1]}mm), ${shot.framing.depthOfField} depth of field`,
      `- **Light:** ${shot.lighting.description}`,
      `- **Color:** ${names}; saturation ${round(shot.palette.saturation, 2)}, temperature ${signed(shot.palette.temperature)} (${shot.palette.temperatureLabel}), contrast ${round(shot.palette.contrast, 2)}`,
      `- **Timing:** ${shot.rhythm.frames} frames, ${shot.rhythm.koma.cadence}` +
        (shot.rhythm.koma.drawingsPerSecond ? ` (${shot.rhythm.koma.drawingsPerSecond} new images/s)` : "") +
        (shot.rhythm.beats !== null ? `, ${shot.rhythm.beats} beats` : "") +
        (shot.rhythm.breakKind ? `, rhythm break: ${shot.rhythm.breakKind}` : ""),
    );
    for (const b of shot.rhythm.koma.breaks.slice(0, 6)) {
      lines.push(`  - timing change at ${formatClock(b.time)}: ${b.from} → ${b.to}`);
    }
    lines.push("");
  }

  lines.push("## Rhythm", "");
  lines.push(
    `- **Cadence:** ${rhythm.cadence}`,
    `- **Cuts:** ${rhythm.cutsPerSecond} per second (${rhythm.cutsPerMinute} per minute)`,
    `- **Shot length:** average ${rhythm.averageShotLength}s, median ${rhythm.medianShotLength}s, range ${rhythm.minShotLength}–${rhythm.maxShotLength}s`,
    rhythm.beat
      ? `- **Cut grid:** ${rhythm.beat.period}s beat (${rhythm.beat.bpm} BPM), fit ${rhythm.beat.fit}`
      : "- **Cut grid:** no regular beat found",
    `- **Koma timing:** ${rhythm.koma.cadence} — 1s ${pct(rhythm.koma.grid.ones)}, 2s ${pct(rhythm.koma.grid.twos)}, 3s ${pct(rhythm.koma.grid.threes)}, holds ${pct(rhythm.koma.grid.holds)}` +
      (rhythm.koma.drawingsPerSecond ? `; ${rhythm.koma.drawingsPerSecond} new images/s while moving` : ""),
    "",
  );
  if (rhythm.breaks.length) {
    lines.push("Rhythm breaks:", "");
    for (const b of rhythm.breaks) lines.push(`- Shot ${b.shotIndex + 1} at ${formatClock(b.time)} — ${b.kind}: ${b.note}`);
  } else {
    lines.push("No cut-rhythm breaks detected.");
  }
  lines.push("");

  lines.push("## Color script", "", "![Color script](colorscript.svg)", "");
  lines.push("| Time | Shot | Dominant | Brightness | Saturation | Temperature |", "|---|---|---|---|---|---|");
  for (const c of result.colorScript) {
    lines.push(
      `| ${formatClock(c.time)} | ${c.shotIndex + 1} | \`${c.dominant}\` | ${round(c.brightness, 2)} | ${round(c.saturation, 2)} | ${signed(c.temperature)} |`,
    );
  }
  lines.push("");

  if (result.warnings.length) {
    lines.push("## Warnings", "");
    for (const w of result.warnings) lines.push(`- ${w}`);
    lines.push("");
  }

  lines.push(
    "---",
    "",
    "Generated by shot-reverse. Every value above is a heuristic estimate from pixel statistics, not ground truth; " +
      "check it against the footage before relying on it.",
    "",
  );
  return lines.join("\n");
}
