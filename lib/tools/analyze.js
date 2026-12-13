// audio_analyze - the one tool this plugin registers.
//
// The tool takes a path and returns what the music is doing. The split inside is deliberate and
// visible in the shape of the result: everything under `signal` came from the C kernel measuring
// samples, everything under `key`, `chords`, `tempo` and `structure` is a decision made on top of
// those measurements. When a result looks wrong, that split says where to look.
import { defineTool } from "@deepseek-ai/dsh-tools";
import fs from "node:fs";
import { analyse, DEFAULTS } from "../dsp.js";
import { resolveInput } from "../sources.js";
import { PITCH_CLASSES, averageChroma, keyProfile, keyFromChordTrack, seventhEvidence } from "../theory.mjs";
import { detectChords, chordSummary, progression } from "../chords.mjs";
import { estimateTempo } from "../tempo.mjs";
import { estimateMeter, inferDenominator } from "../meter.mjs";
import { blocks, selfSimilarityMatrix, noveltyCurve, findBoundaries, sections } from "../structure.mjs";
import { parseMod } from "../trackers/mod.mjs";
import { parseXm } from "../trackers/xm.mjs";
import { parseMidi } from "../trackers/midi.mjs";

const OPS = ["report", "key", "chords", "tempo", "meter", "structure", "chroma"];

const pct = (v) => Math.round(v * 10000) / 10000;

/** The mean chroma, which says which pitch classes the piece leans on. */
function chromaSummary(frames) {
  const mean = averageChroma(frames);
  const ranked = mean
    .map((v, i) => ({ pitchClass: PITCH_CLASSES[i], share: pct(v) }))
    .sort((a, b) => b.share - a.share);
  return { mean: mean.map(pct), ranked };
}

/** Keep the progression readable: a ten-minute piece has hundreds of harmonic events. */
function trimProgression(events, limit = 48) {
  if (events.length <= limit) return { total: events.length, events: events.map(fmtEvent) };
  const head = events.slice(0, limit).map(fmtEvent);
  return { total: events.length, events: head, truncated: events.length - limit };
}

const fmtEvent = (e) => ({
  at: Math.round(e.at * 100) / 100,
  chord: e.name,
  seconds: Math.round(e.seconds * 100) / 100,
});

/** The commonest cycle of a given length, which is usually the progression as a listener hears it. */
function commonCycles(events, len) {
  const seq = events.map((e) => e.name);
  const counts = new Map();
  for (let i = 0; i + len <= seq.length; i++) {
    const key = seq.slice(i, i + len).join(" ");
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([cycle, times]) => ({ cycle, times }));
}

function buildReport(d, source, op, options) {
  const out = {
    file: source.source,
    readAs: source.kind,
    note: source.note,
  };

  if (source.kind === "midi" || source.kind === "tracker") {
    out.error = source.kind === "midi"
      ? "Standard MIDI is read as notes rather than as audio, and that path is not wired up yet: the tool currently analyses audio only."
      : "Tracker modules are read as pattern data rather than as audio, and that path is not wired up yet: the tool currently analyses audio only.";
    out.signal = null;
    return out;
  }

  out.signal = {
    sampleRate: d.sampleRate,
    channels: d.channels,
    bits: d.bits,
    float: d.float,
    durationSec: Math.round(d.durationSec * 1000) / 1000,
    analysisFrames: d.analysisFrames,
    fftSize: d.fftSize,
    hop: d.hop,
    hopSeconds: Math.round(d.hopSeconds * 1e6) / 1e6,
    bandHz: [d.fmin, d.fmax],
  };

  if (op === "chroma" || op === "report") {
    out.chroma = chromaSummary(d.chroma);
  }
  if (op === "key" || op === "report") {
    const avg = averageChroma(d.chroma);
    const fromChroma = keyProfile(avg);
    const chordTrack = detectChords(d.chroma, d.hopSeconds, { windowSec: options.chordWindowSec });
    const fromChords = keyFromChordTrack(chordTrack);
    out.key = {
      answer: fromChords.best.name,
      method: "chord roots",
      coverage: pct(fromChords.best.inside),
      tonicStrength: pct(fromChords.best.tonicStrength),
      score: Math.round(fromChords.best.score * 10000) / 10000,
      runnerUp: fromChords.second.name,
      margin: Math.round(fromChords.margin * 10000) / 10000,
      seventh: seventhEvidence(avg, fromChords.best.root),
      crossCheck: {
        method: "whole-file chroma",
        answer: fromChroma.best.name,
        agrees: fromChroma.best.name === fromChords.best.name,
        note: "A chroma average collapses the piece into twelve numbers, so it cannot separate a mode by its seventh when that seventh is a fraction of a percent. Reported for comparison, not as a second opinion of equal weight.",
      },
    };
    // The chord track is the evidence for the key, so it is produced in the same pass and reused.
    out._chordTrack = chordTrack;
  }
  if (op === "chords" || op === "report") {
    const track = out._chordTrack ?? detectChords(d.chroma, d.hopSeconds, { windowSec: options.chordWindowSec });
    const summary = chordSummary(track);
    const prog = progression(track, { minConfidence: 0.02 });
    out.chords = {
      windowSec: options.chordWindowSec,
      held: summary.rows.slice(0, 12).map((r) => ({
        chord: r.name,
        share: pct(r.share),
        seconds: Math.round(r.seconds * 100) / 100,
        windows: r.windows,
        confidence: Math.round(r.confidence * 1000) / 1000,
      })),
      progression: trimProgression(prog),
      cycles: {
        length3: commonCycles(prog, 3),
        length4: commonCycles(prog, 4),
      },
    };
    delete out._chordTrack;
  }
  let beatLag = null;
  let beatBpm = null;
  if (op === "tempo" || op === "meter" || op === "report") {
    const { candidates } = estimateTempo(d.flux, d.hopSeconds, { minBpm: 40, maxBpm: 260 });
    const best = candidates[0];
    if (best) {
      beatLag = best.refinedLag ?? best.lag;
      beatBpm = best.refinedBpm ?? best.bpm;
    }
    if (op !== "meter") {
      out.tempo = best
        ? {
            bpm: Math.round((best.refinedBpm ?? best.bpm) * 1000) / 1000,
            beatSeconds: Math.round((60 / (best.refinedBpm ?? best.bpm)) * 10000) / 10000,
            confidence: Math.round(best.normalized * 1000) / 1000,
            candidates: candidates.slice(0, 6).map((c) => ({
              bpm: Math.round((c.refinedBpm ?? c.bpm) * 1000) / 1000,
              strength: Math.round(c.normalized * 1000) / 1000,
            })),
            note: "Autocorrelation of spectral flux with a sub-frame parabolic refinement. Peaks at multiples of the true period are normal and are reported rather than suppressed.",
          }
        : { bpm: null, note: "no tempo candidate stood out" };
    }
  }
  if ((op === "tempo" || op === "meter" || op === "report") && beatLag) {
    const measured = estimateMeter(d.flux, d.hopSeconds, beatLag);
    const under = measured.beatsPerBar ? inferDenominator(measured.beatsPerBar, beatBpm) : null;
    out.meter = measured.beatsPerBar
      ? {
          beatsPerBar: measured.beatsPerBar,
          barSeconds: measured.barSeconds,
          timeSignature: `${measured.beatsPerBar}/${under?.denominator ?? 4}`,
          confidence: measured.score,
          margin: measured.margin,
          alternatives: measured.alternatives.map((a) => ({ beats: a.beats, strength: a.normalized })),
          note: "Beats per bar is measured from where the accent repeats. The denominator is inferred from the tempo alone, not measured: a slow three and a fast three differ in the ear, not in the samples.",
        }
      : { beatsPerBar: null, note: measured.reason };
  }
  if (op === "structure" || op === "report") {
    const bs = blocks(d.chroma, d.hopSeconds, { windowSec: options.windowSec });
    const matrix = selfSimilarityMatrix(bs);
    const curve = noveltyCurve(bs, matrix, { kernel: 4 });
    const bounds = findBoundaries(curve, { threshold: options.threshold, minGapSec: options.minGapSec });
    const secs = sections(curve, bounds, d.durationSec);
    out.structure = {
      blockSec: options.windowSec,
      blocks: bs.length,
      boundaries: bounds.map((b) => ({
        at: Math.round(b.at * 100) / 100,
        strength: Math.round(b.normalized * 1000) / 1000,
      })),
      sections: secs.map((s) => ({
        start: Math.round(s.start * 100) / 100,
        end: Math.round(s.end * 100) / 100,
        seconds: Math.round(s.seconds * 100) / 100,
        top: s.chroma
          .map((v, i) => ({ pitchClass: PITCH_CLASSES[i], share: v }))
          .sort((a, b) => b.share - a.share)
          .slice(0, 3)
          .map((t) => t.pitchClass),
      })),
      note: "Self-similarity over chroma alone. A piece that keeps one progression throughout and changes only its instrumentation will not show sections here, because its harmony does not move.",
    };
  }
  return out;
}

/**
 * A tracker module is read as notes, not as samples, so there is no chroma here: the pitch content
 * comes straight from the pattern data. That makes this path exact where the audio path is
 * statistical, and it is worth saying which one the caller is looking at.
 */
function buildModReport(mod, source) {
  const ranked = mod.pitchClassHistogram
    .map((count, pc) => ({ pitchClass: PITCH_CLASSES[pc], count }))
    .sort((a, b) => b.count - a.count);
  return {
    file: source.source,
    readAs: "mod",
    note: source.note,
    module: {
      format: mod.format,
      signature: mod.signature,
      title: mod.title,
      channels: mod.channels,
      orders: mod.songLength,
      patterns: mod.patternCount,
      samples: mod.samples.filter((s) => s.length > 0).length,
      rows: mod.rows,
    },
    notes: {
      pitched: mod.pitchedNotes,
      detail: mod.notes.filter((n) => n.note !== null).slice(0, 64).map((n) => ({
        at: Math.round(n.time * 1000) / 1000,
        order: n.order,
        row: n.row,
        channel: n.channel,
        name: n.name,
        octave: n.octave,
        pitchClass: n.pitchClass,
        period: n.period,
        sample: n.sample,
      })),
    },
    pitchClasses: ranked,
    tempo: {
      bpm: mod.tempo.bpm,
      speedTicksPerRow: mod.tempo.speedTicksPerRow,
      secondsPerRow: mod.tempo.secondsPerRow,
      changes: mod.tempo.changes,
    },
    duration: mod.duration,
    tuning: mod.tuningNote,
    palClockHz: mod.palClockHz,
  };
}

function buildXmReport(xm, source) {
  const ranked = xm.pitchClassHistogram
    .map((count, pc) => ({ pitchClass: PITCH_CLASSES[pc], count }))
    .sort((a, b) => b.count - a.count);
  return {
    file: source.source,
    readAs: "xm",
    note: source.note,
    module: {
      format: xm.format,
      version: xm.version,
      title: xm.title,
      tracker: xm.tracker,
      channels: xm.channels,
      orders: xm.orders,
      patterns: xm.patterns,
      instruments: xm.instruments,
      rows: xm.rows,
      linearFrequency: xm.linearFrequency,
    },
    notes: {
      pitched: xm.pitchedNotes,
      detail: xm.notes.slice(0, 64).map((n) => ({
        at: Math.round(n.time * 1000) / 1000,
        order: n.order,
        row: n.row,
        channel: n.channel,
        name: n.name,
        octave: n.octave,
        pitchClass: n.pitchClass,
        instrument: n.instrument,
        volume: n.volume,
      })),
    },
    pitchClasses: ranked,
    tempo: {
      bpm: xm.tempo.bpm,
      speedTicksPerRow: xm.tempo.speedTicksPerRow,
      secondsPerRow: xm.tempo.secondsPerRow,
      changes: xm.tempo.changes,
    },
    duration: xm.duration,
    sampleData: xm.sampleData,
  };
}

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

function buildMidiReport(midi, source) {
  const ranked = midi.pitchClassHistogram
    .map((count, pc) => ({ pitchClass: PITCH_CLASSES[pc], count, heldSeconds: midi.heldSeconds[pc] }))
    // Held time offered as the tie-breaker: a pitch played once and held is more structural than one
    // struck eight times in passing, and the two orderings disagree often enough to be worth both.
    .sort((a, b) => b.count - a.count || b.heldSeconds - a.heldSeconds);
  return {
    file: source.source,
    readAs: "midi",
    note: source.note,
    score: {
      format: midi.format,
      formatName: midi.formatName,
      ppq: midi.ppq,
      title: midi.title,
      declaredTracks: midi.declaredTracks,
      tracksWithNotes: midi.tracks.length,
      emptyTracks: midi.emptyTracks.length,
      notes: midi.notes,
      lastTick: midi.lastTick,
      bars: midi.bars,
    },
    tracks: midi.tracks.map((t) => ({ name: t.name, notes: t.noteCount, lowest: t.lowest, highest: t.highest })),
    notes: { pitched: midi.notes, detail: midi.detail },
    pitchClasses: ranked,
    tempo: midi.tempo,
    duration: midi.duration,
  };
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
    chordWindowSec: 0.6,
    windowSec: 2,
    threshold: 0.3,
    minGapSec: 6,
    ...(settings.analysis && typeof settings.analysis === "object" ? settings.analysis : {}),
  };

  return defineTool({
    name: "audio_analyze",
    description:
      "Analyse a piece of music: what key and mode it is in, which chords it plays in what order, its tempo, and where its sections begin. Reads PCM WAV directly and anything else through ffmpeg. The key is decided from the chord roots rather than from a whole-file chroma average, because a chroma average cannot separate a mode by its seventh. Standard MIDI and tracker modules are recognised and refused with an explanation rather than analysed as audio.",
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
      const op = args.op ?? "report";
      if (!OPS.includes(op)) {
        throw new Error(`unknown op "${op}": expected one of ${OPS.join(", ")}`);
      }
      const options = {
        chordWindowSec: args.chordWindowSec ?? defaults.chordWindowSec,
        windowSec: args.windowSec ?? defaults.windowSec,
        threshold: args.threshold ?? defaults.threshold,
        minGapSec: args.minGapSec ?? defaults.minGapSec,
      };
      const source = resolveInput(args.path);
      try {
        // A tracker module carries its own notes, so it bypasses the analyser process entirely.
        if (source.kind === "mod") {
          return buildModReport(parseMod(fs.readFileSync(source.source)), source);
        }
        if (source.kind === "xm") {
          return buildXmReport(parseXm(fs.readFileSync(source.source)), source);
        }
        if (source.kind === "midi") {
          return buildMidiReport(parseMidi(fs.readFileSync(source.source), { path: source.source }), source);
        }
        if (source.kind === "tracker") {
          return buildReport(null, source, op, options);
        }
        const d = analyse(source.wav, {
          fftSize: args.fftSize ?? DEFAULTS.fftSize,
          hop: args.hop ?? DEFAULTS.hop,
          fmax: args.fmax ?? DEFAULTS.fmax,
        });
        return buildReport(d, source, op, options);
      } finally {
        if (source.cleanup) source.cleanup();
      }
    },
  });
}
