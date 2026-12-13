// audio_analyze - the one tool this plugin registers.
//
// This file is the host-facing shell and nothing else: it declares the tool, renders a result for a
// reader, and hands the work to lib/report.mjs. The analysis lives there because the batch command
// needs it too, and a second copy of the dispatch would drift from this one on the first change.
import { defineTool } from "@deepseek-ai/dsh-tools";
import { DEFAULTS } from "../dsp.js";
import { OPS, DEFAULT_OPTIONS, analyseFile } from "../report.mjs";

function renderXm(value) {
  const m = value.module;
  const lines = [];
  lines.push(`file   ${value.file}`);
  lines.push(`read   ${value.readAs} - ${value.note}`);
  lines.push("");
  lines.push(`module ${m.format}, ${m.channels} channels, ${m.instruments} instruments`);
  lines.push(`       "${m.title}" by ${m.tracker}, ${m.orders} orders, ${m.patterns} patterns, ${m.rows} rows`);
  lines.push(`       ${m.linearFrequency ? "linear" : "amiga"} frequency table`);
  lines.push(`tempo  ${value.tempo.bpm} BPM, ${value.tempo.speedTicksPerRow} ticks per row, ${value.tempo.secondsPerRow} s per row`);
  if (value.tempo.changes.length) {
    const shown = value.tempo.changes.slice(0, 6)
      .map((c) => `${c.at.toFixed(2)}s ${c.kind} ${c.from}->${c.to}`).join("  ");
    lines.push(`       changes at: ${shown}`);
  }
  lines.push(`length ${value.duration} s (sum of every row at the tempo in force)`);
  lines.push("");
  lines.push(`notes  ${value.notes.pitched} pitched notes`);
  const top = value.pitchClasses.filter((p) => p.count > 0).slice(0, 8);
  lines.push(`       ${top.map((p) => `${p.pitchClass} ${p.count}`).join("  ")}`);
  lines.push("");
  lines.push(`sample ${value.sampleData}`);
  return [{ type: "text", text: lines.join("\n") }];
}

function renderMidi(value) {
  const s = value.score;
  const lines = [];
  lines.push(`file   ${value.file}`);
  lines.push(`read   ${value.readAs} - ${value.note}`);
  lines.push("");
  lines.push(`score  format ${s.format} (${s.formatName}), ${s.declaredTracks} tracks, ${s.ppq ?? "SMPTE"} ticks per quarter`);
  if (s.title) lines.push(`       "${s.title}"`);
  lines.push(`       ${s.tracksWithNotes} track(s) with notes, ${s.emptyTracks} without, ${s.notes} notes, ${s.bars} bars`);
  lines.push(`tempo  ${value.tempo.bpm} BPM`);
  if (value.tempo.changes.length > 1) {
    const shown = value.tempo.changes.slice(0, 6)
      .map((c) => `${c.atSeconds.toFixed(2)}s ${c.bpm}bpm`).join("  ");
    lines.push(`       changes at: ${shown}`);
  }
  lines.push(`length ${value.duration} s (through every tempo in force, not one tempo for the whole file)`);
  lines.push("");
  const top = value.pitchClasses.filter((p) => p.count > 0).slice(0, 8);
  lines.push(`notes  ${top.map((p) => `${p.pitchClass} ${p.count}`).join("  ")}`);
  for (const t of value.tracks.slice(0, 8)) {
    lines.push(`track  ${t.name || "(unnamed)"}: ${t.notes} notes, ${t.lowest} to ${t.highest}`);
  }
  return [{ type: "text", text: lines.join("\n") }];
}

function renderMod(value) {
  const m = value.module;
  const lines = [];
  lines.push(`file   ${value.file}`);
  lines.push(`read   ${value.readAs} - ${value.note}`);
  lines.push("");
  lines.push(`module ${m.format}, signature ${m.signature}, ${m.channels} channels`);
  lines.push(`       "${m.title}", ${m.orders} orders, ${m.patterns} patterns, ${m.samples} samples, ${m.rows} rows`);
  lines.push(`tempo  ${value.tempo.bpm} BPM, ${value.tempo.speedTicksPerRow} ticks per row, ${value.tempo.secondsPerRow} s per row`);
  if (value.tempo.changes.length) {
    const shown = value.tempo.changes.slice(0, 6)
      .map((c) => `${c.at.toFixed(2)}s ${c.kind} ${c.from}->${c.to}`).join("  ");
    lines.push(`       changes at: ${shown}`);
  }
  lines.push(`length ${value.duration} s (sum of every row at the tempo in force)`);
  lines.push("");
  lines.push(`notes  ${value.notes.pitched} pitched notes`);
  const top = value.pitchClasses.filter((p) => p.count > 0).slice(0, 8);
  lines.push(`       ${top.map((p) => `${p.pitchClass} ${p.count}`).join("  ")}`);
  lines.push("");
  lines.push(`tuning ${value.tuning}`);
  return [{ type: "text", text: lines.join("\n") }];
}

function renderReport(args, value) {
  // The discriminator is `readAs`, the same field the result carries: a tracker result has no
  // `signal` at all, so the audio renderer must never be reached for one.
  if (value.readAs === "mod") return renderMod(value);
  if (value.readAs === "xm") return renderXm(value);
  if (value.readAs === "midi") return renderMidi(value);
  const lines = [];
  lines.push(`file   ${value.file}`);
  lines.push(`read   ${value.readAs} - ${value.note}`);
  if (value.error) {
    lines.push("");
    lines.push(value.error);
    return [{ type: "text", text: lines.join("\n") }];
  }
  const s = value.signal;
  lines.push(`signal ${s.durationSec} s, ${s.sampleRate} Hz, ${s.channels} ch, ${s.analysisFrames} frames of ${s.fftSize} (band ${s.bandHz[0]}..${s.bandHz[1]} Hz)`);

  if (value.key) {
    const k = value.key;
    lines.push("");
    lines.push(`key    ${k.answer}   (${k.method}; scale covers ${(k.coverage * 100).toFixed(1)}% of held chord time, tonic strength ${k.tonicStrength.toFixed(3)})`);
    lines.push(`       runner-up ${k.runnerUp}, margin ${k.margin}`);
    lines.push(`       seventh of the root: major ${(k.seventh.majorSeventh * 100).toFixed(2)}%, flat ${(k.seventh.minorSeventh * 100).toFixed(2)}% - the chroma prefers the ${k.seventh.prefers}`);
    lines.push(`       cross-check by whole-file chroma: ${k.crossCheck.answer}${k.crossCheck.agrees ? "" : " (disagrees, and the chord method is the one that read the harmony)"}`);
  }
  if (value.chords) {
    lines.push("");
    lines.push(`chords ${value.chords.windowSec} s windows, held longest:`);
    for (const c of value.chords.held.slice(0, 6)) {
      lines.push(`       ${c.chord.padEnd(8)} ${(c.share * 100).toFixed(1).padStart(5)}%  ${c.seconds} s  conf ${c.confidence}`);
    }
    const cycles = value.chords.cycles.length4.length ? value.chords.cycles.length4 : value.chords.cycles.length3;
    if (cycles.length) {
      lines.push(`       commonest cycle: ${cycles[0].cycle} (x${cycles[0].times})`);
    }
  }
  if (value.tempo && value.tempo.bpm != null) {
    lines.push("");
    lines.push(`tempo  ${value.tempo.bpm} BPM (beat ${value.tempo.beatSeconds} s, strength ${value.tempo.confidence})`);
    const others = value.tempo.candidates.slice(1, 4).map((c) => c.bpm).join(", ");
    if (others) lines.push(`       also present: ${others}`);
  }
  if (value.meter && value.meter.beatsPerBar) {
    lines.push(`meter  ${value.meter.timeSignature} (${value.meter.beatsPerBar} beats of ${value.meter.barSeconds} s per bar, strength ${value.meter.confidence})`);
  }
  if (value.structure) {
    lines.push("");
    lines.push(`sections ${value.structure.boundaries.length} boundaries over ${value.structure.blocks} blocks of ${value.structure.blockSec} s`);
    const head = value.structure.boundaries.slice(0, 12).map((b) => `${b.at}s`).join("  ");
    if (head) lines.push(`       at ${head}`);
  }
  if (value.chroma) {
    lines.push("");
    lines.push(`chroma ${value.chroma.ranked.slice(0, 6).map((r) => `${r.pitchClass} ${(r.share * 100).toFixed(1)}%`).join("  ")}`);
  }
  return [{ type: "text", text: lines.join("\n") }];
}

export function create(ctx, settings) {
  const defaults = {
    ...DEFAULT_OPTIONS,
    ...(settings.analysis && typeof settings.analysis === "object" ? settings.analysis : {}),
  };

  return defineTool({
    name: "audio_analyze",
    description:
      "Analyse a piece of music: what key and mode it is in, which chords it plays in what order, its tempo, its time signature, and where its sections begin. Reads PCM WAV directly and anything else through ffmpeg, plus Standard MIDI, ProTracker MOD and FastTracker XM as notes. The key is decided from the chord roots rather than from a whole-file chroma average, because a chroma average cannot separate a mode by its seventh.",
    // A property map, not a JSON Schema. The host compiles each entry into one field, so a top-level
    // `type` here would be read as a field literally named "type" whose value is the string "object" -
    // which is exactly the error this file produced first. For the same reason there is no enum slot
    // and no required list: the choices go in the description and the check goes in execute().
    parameters: {
      path: { type: "string", description: "Absolute path to the audio file to analyse (required)." },
      op: { type: "string", description: `Which part of the analysis to return: ${OPS.join(" | ")}. Default: report.` },
      chordWindowSec: { type: "number", description: "Window length for chord matching, in seconds (default 0.6)." },
      windowSec: { type: "number", description: "Block length for section detection, in seconds (default 2)." },
      threshold: { type: "number", description: "Novelty threshold for a section boundary, relative to the curve's own peak (default 0.3)." },
      minGapSec: { type: "number", description: "Minimum spacing between reported boundaries, in seconds (default 6)." },
      fftSize: { type: "number", description: `Analysis frame size, a power of two (default ${DEFAULTS.fftSize}).` },
      hop: { type: "number", description: `Analysis hop, smaller means finer timing (default ${DEFAULTS.hop}).` },
      fmax: { type: "number", description: `Upper edge of the analysed band in Hz (default ${DEFAULTS.fmax}).` },
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: renderReport,
    },
    async execute(args) {
      if (!args || typeof args.path !== "string" || args.path.length === 0) {
        throw new Error("path is required: give the audio file to analyse");
      }
      const options = {
        chordWindowSec: args.chordWindowSec ?? defaults.chordWindowSec,
        windowSec: args.windowSec ?? defaults.windowSec,
        threshold: args.threshold ?? defaults.threshold,
        minGapSec: args.minGapSec ?? defaults.minGapSec,
      };
      return analyseFile(args.path, {
        op: args.op ?? "report",
        options,
        kernel: {
          fftSize: args.fftSize ?? DEFAULTS.fftSize,
          hop: args.hop ?? DEFAULTS.hop,
          fmax: args.fmax ?? DEFAULTS.fmax,
        },
      });
    },
  });
}
