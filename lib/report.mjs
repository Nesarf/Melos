// Turning a measurement into a report, with no host in the way.
//
// Everything here is plain: it reads a file, decides what the music is doing, and returns an object.
// The registered tool and the batch command both go through analyseFile(), so there is exactly one
// dispatch and exactly one result shape. Keeping a second copy of that dispatch inside the CLI would
// mean the two drift apart on the first change, and the drift would show up as a batch result that
// disagrees with the interactive one for no reason anybody could point at.
import fs from "node:fs";
import { analyse, DEFAULTS } from "./dsp.js";
import { resolveInput } from "./sources.js";
import { PITCH_CLASSES, averageChroma, keyProfile, keyFromChordTrack, seventhEvidence } from "./theory.mjs";
import { detectChords, chordSummary, progression } from "./chords.mjs";
import { estimateTempo, chooseTempo } from "./tempo.mjs";
import { estimateMeter, meterFromBeats, inferDenominator } from "./meter.mjs";
import { blocks, selfSimilarityMatrix, noveltyCurve, findBoundaries, sections } from "./structure.mjs";
import { parseMod } from "./trackers/mod.mjs";
import { parseXm } from "./trackers/xm.mjs";
import { parseMidi } from "./trackers/midi.mjs";

export const OPS = ["report", "key", "chords", "tempo", "meter", "structure", "chroma"];

/** The knobs every caller shares, so a batch run and a single call decide on the same settings. */
export const DEFAULT_OPTIONS = Object.freeze({
  chordWindowSec: 0.6,
  windowSec: 2,
  threshold: 0.3,
  minGapSec: 6,
});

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

export function buildReport(d, source, op, options) {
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
  // The tracked beat positions, carried out of the tempo block because the bar length is read from
  // their strengths rather than from the onset curve.
  let trackedBeats = null;
  if (op === "tempo" || op === "meter" || op === "report") {
    const { candidates, all } = estimateTempo(d.flux, d.hopSeconds, { minBpm: 40, maxBpm: 260 });
    // The strongest peak is not always the beat: an accent pattern with a two-beat period puts its
    // strongest autocorrelation at twice the beat. chooseTempo resolves that, and only that - the
    // reasoning and the measurements behind it are in tempo.mjs. It reads `all` rather than
    // `candidates`, because the doubling it looks for is routinely weaker than the display filter.
    const picked = chooseTempo(all, { flux: d.flux, hopSeconds: d.hopSeconds });
    const best = picked?.chosen ?? null;
    if (best) {
      // The tracked period is what the meter step measures against, because it is the grid the beats
      // were placed on. That is a different number from the autocorrelation peak whenever the two
      // disagree, and the whole point of tracking is that they can.
      beatLag = picked.period ?? (best.refinedLag ?? best.lag);
      beatBpm = picked.bpm;
      trackedBeats = picked.beat?.beats ?? null;
    }
    if (op !== "meter") {
      out.tempo = best
        ? {
            bpm: Math.round(picked.bpm * 1000) / 1000,
            beatSeconds: Math.round((60 / picked.bpm) * 10000) / 10000,
            confidence: Math.round(best.normalized * 1000) / 1000,
            method: picked.method,
            beats: picked.beat
              ? {
                  period: Math.round(picked.beat.period * 1000) / 1000,
                  density: Math.round(picked.beat.density * 1000) / 1000,
                  count: picked.beat.beats.length,
                }
              : null,
            candidates: candidates.slice(0, 6).map((c) => ({
              bpm: Math.round((c.refinedBpm ?? c.bpm) * 1000) / 1000,
              strength: Math.round(c.normalized * 1000) / 1000,
            })),
            note: "Autocorrelation of spectral flux with a sub-frame parabolic refinement. Peaks at multiples of the true period are normal: a four-four bar whose accent repeats every two beats reports half its tempo, because that is what the onset curve says, and nothing here corrects it.",
          }
        : { bpm: null, note: "no tempo candidate stood out" };
    }
  }
  if ((op === "tempo" || op === "meter" || op === "report") && beatLag) {
    // Beats first: the bar is a statement about which beats are accented, so the series to ask is one
    // number per beat. meter.mjs records the measurement that made this replace the frame-level
    // comparison; the old path stays as the fallback for a file whose beats were never tracked.
    const measured =
      (trackedBeats ? meterFromBeats(d.flux, trackedBeats, { hopSeconds: d.hopSeconds }) : null) ??
      estimateMeter(d.flux, d.hopSeconds, beatLag);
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
export function buildModReport(mod, source) {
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

export function buildXmReport(xm, source) {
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

export function buildMidiReport(midi, source) {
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

/**
 * Read one file and say what the music is doing, whichever format it is in.
 *
 * This is the whole dispatch, and it is the only one. A tracker module carries its own notes and so
 * skips the analyser process entirely; anything else is decoded and measured. The temporary file
 * that a transcode produces is removed on the failure path too, because a batch run over a directory
 * is exactly the caller that leaks ten thousand of them.
 */
export function analyseFile(inputPath, { op = "report", options = {}, kernel = {} } = {}) {
  if (typeof inputPath !== "string" || inputPath.length === 0) {
    throw new Error("path is required: give the file to analyse");
  }
  if (!OPS.includes(op)) {
    throw new Error(`unknown op "${op}": expected one of ${OPS.join(", ")}`);
  }
  const settings = { ...DEFAULT_OPTIONS, ...options };
  const source = resolveInput(inputPath);
  try {
    if (source.kind === "mod") return buildModReport(parseMod(fs.readFileSync(source.source)), source);
    if (source.kind === "xm") return buildXmReport(parseXm(fs.readFileSync(source.source)), source);
    if (source.kind === "midi") {
      return buildMidiReport(parseMidi(fs.readFileSync(source.source), { path: source.source }), source);
    }
    if (source.kind === "tracker") return buildReport(null, source, op, settings);

    const d = analyse(source.wav, {
      fftSize: kernel.fftSize ?? DEFAULTS.fftSize,
      hop: kernel.hop ?? DEFAULTS.hop,
      fmax: kernel.fmax ?? DEFAULTS.fmax,
    });
    return buildReport(d, source, op, settings);
  } finally {
    if (source.cleanup) source.cleanup();
  }
}
