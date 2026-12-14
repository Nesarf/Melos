#!/usr/bin/env node
// A controlled input, whose answer is known before the analyser runs.
//
// Every other suite here checks the code against itself or against one known rendering. That
// works until the code is wrong about something the rendering happens not to exercise, and then
// nothing catches it. This suite exists because that already happened: on a 22-track corpus the
// key, tempo and meter were all biased in the same direction, and no test said so, because the one
// piece the suite knew about was clean, monophonic and in five-four.
//
// So the inputs below are synthesised from parameters stated in this file. A C major
// I-IV-V-I in four-four at 120 BPM has one correct reading and this file says it out loud before
// the analyser is asked.
//
// Two shapes of input, because they answer different questions:
//   steady tones   a 1.5 s fade-in and no decay, so the spectrum is as narrow as a sine allows.
//                  This isolates the chroma fold - any energy on a pitch class that is not in the
//                  chord came from the fold, not from the signal.
//   bars with drums  one chord per bar plus a struck pulse, which is what key, meter and tempo
//                  actually need. The drums are deterministic noise rather than Math.random, so a
//                  failure is reproducible.
//
// What is deliberately NOT asserted: the tempo of a four-four bar with a kick on one and three.
// The true beat period there is 21.53 frames and the autocorrelation is only evaluated at whole
// frame lags, so 21 and 22 each split the peak and the two-beat lag wins outright. That is a known
// open problem, not a passing behaviour, and a test that accepted the halved number would be
// documenting the bug as correct.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SR = 22050;
const NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const hz = (midi) => 440 * Math.pow(2, (midi - 69) / 12);
const C3 = 48;

const { analyseFile } = await import(pathToFileURL(path.join(ROOT, "lib", "report.mjs")).href);

const failures = [];
const pass = (label, ok, detail) => {
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}`);
  if (!ok) failures.push(label);
};
// A known defect, recorded rather than removed. The alternative - deleting the assertion, or
// loosening it until it passes - leaves nothing behind that would notice a fix. If one of these
// starts passing it is reported as a failure, because that means the code moved and the assertion
// is owed a promotion to `pass`.
const xfail = (label, ok, detail, why) => {
  if (ok) {
    console.log(`  XPASS ${label}${detail ? `  (${detail})` : ""}  <- now passing, promote it to a normal check`);
    failures.push(`${label} (xfail now passes)`);
  } else {
    console.log(`  xfail ${label}${detail ? `  (${detail})` : ""}${why ? `  - ${why}` : ""}`);
  }
};

function writeWav(file, samples) {
  const n = samples.length;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + n * 2, 4);
  buf.write("WAVEfmt ", 8, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(SR, 24);
  buf.writeUInt32LE(SR * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    buf.writeInt16LE(Math.round(v * 32767), 44 + i * 2);
  }
  fs.writeFileSync(file, buf);
}

// Deterministic noise: a linear congruential sequence, so two runs of this suite produce byte
// identical files and a failure can be re-run rather than re-approximated.
function makeNoise(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return (s / 4294967296) * 2 - 1;
  };
}

function steadyTones(pitches, seconds = 6) {
  const n = Math.floor(seconds * SR);
  const out = new Float32Array(n);
  const fade = Math.floor(1.5 * SR);
  for (const midi of pitches) {
    const f = hz(midi);
    const gain = 1 / pitches.length;
    for (let i = 0; i < n; i++) {
      const env = i < fade ? i / fade : 1;
      out[i] += gain * env * Math.sin((2 * Math.PI * f * i) / SR);
    }
  }
  return out;
}

function barsWithDrums({ bpm, beatsPerBar, tonic, chords, bars }) {
  const secPerBeat = 60 / bpm;
  const total = Math.ceil(bars * beatsPerBar * secPerBeat * SR);
  const out = new Float32Array(total);
  const noise = makeNoise(20261213);

  for (let bar = 0; bar < bars; bar++) {
    const chord = chords[bar % chords.length];
    const startBeat = bar * beatsPerBar;
    const startSample = Math.floor(startBeat * secPerBeat * SR);
    const barSamples = Math.floor(beatsPerBar * secPerBeat * SR);

    for (const semi of chord) {
      for (const octave of [-1, 0, 1]) {
        const f = hz(tonic + semi + 12 * octave);
        if (f > SR / 2.2) continue;
        const gain = octave === -1 ? 0.22 : octave === 0 ? 0.14 : 0.05;
        for (let i = 0; i < barSamples && startSample + i < total; i++) {
          const t = i / SR;
          const env = Math.min(1, t / 0.02) * Math.exp(-1.1 * t);
          out[startSample + i] += gain * env * Math.sin(2 * Math.PI * f * t);
        }
      }
    }

    for (let b = 0; b < beatsPerBar; b++) {
      const at = Math.floor((startBeat + b) * secPerBeat * SR);
      // A kick on the first beat of a bar only, so the accent pattern repeats once per bar and a
      // bar-level reading has something to find. Putting a kick on every other beat is what makes
      // the two-beat lag win, and that case is named in the header as not asserted.
      const isKick = b === 0;
      const len = Math.floor(SR * (isKick ? 0.14 : 0.09));
      for (let i = 0; i < len && at + i < total; i++) {
        const t = i / SR;
        if (isKick) {
          const f = 110 * Math.exp(-28 * t) + 42;
          out[at + i] += 0.55 * Math.exp(-16 * t) * Math.sin(2 * Math.PI * f * t);
        } else {
          out[at + i] += 0.5 * Math.exp(-30 * t) * noise();
        }
      }
    }
  }
  return out;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "melos-controlled-"));
const write = (name, samples) => {
  const file = path.join(tmp, `${name}.wav`);
  writeWav(file, samples);
  return file;
};

console.log("melos controlled input");

// The fold, isolated. A steady sine has one pitch class in it; anything else on the vector is the
// fold's own leakage. Before the window was widened this read C 0.525 / C# 0.251 / B 0.194 on C3,
// because a semitone near C3 was narrower than one bin.
{
  const file = write("single-C3", steadyTones([C3]));
  const r = await analyseFile(file, { op: "chroma" });
  // chromaSummary reports `mean` as twelve percentages in pitch-class order. Checked for length
  // first: a missing field reads as an empty vector, and every share on an empty vector is zero,
  // which would let "the neighbours stay small" pass while nothing was measured at all.
  const mean = Array.isArray(r.chroma?.mean) ? r.chroma.mean : [];
  pass("the chroma summary has twelve classes", mean.length === 12, `${mean.length}`);
  // pct() in report.mjs rounds to four decimals - these are shares, not percentages. Dividing by
  // 100 here once turned 0.8466 into 0.008, which failed the first assertion and quietly passed
  // the two that say "the neighbours stay small".
  const share = (name) => mean[NAMES.indexOf(name)] ?? 0;
  pass("a steady C3 puts most of its weight on C", share("C") > 0.8, `C ${share("C").toFixed(3)}`);
  pass("the whole tone next door stays small", share("C#") < 0.12, `C# ${share("C#").toFixed(3)}`);
  pass("the semitone below stays small", share("B") < 0.12, `B ${share("B").toFixed(3)}`);
}

{
  const file = write("triad-C", steadyTones([C3, C3 + 4, C3 + 7]));
  const r = await analyseFile(file, { op: "chroma" });
  const mean = Array.isArray(r.chroma?.mean) ? r.chroma.mean : [];
  const top3 = mean
    .map((v, i) => ({ name: NAMES[i], v }))
    .sort((a, b) => b.v - a.v)
    .slice(0, 3)
    .map((x) => x.name)
    .sort();
  // Three classes are named, so an empty vector cannot pass this by ordering nothing.
  pass("a C major triad reports C, E and G as its three strongest classes", top3.join("+") === ["C", "E", "G"].sort().join("+"), top3.join("+"));
}

// Key and meter, on bars. Three-four at 90 was chosen for the meter assertion because its accent
// repeats once a bar with no competing two-beat period, so the reading is a statement about the
// meter code rather than about the lag grid.
{
  const file = write("bars-3-4-90", barsWithDrums({
    bpm: 90, beatsPerBar: 3, tonic: C3,
    chords: [[0, 4, 7], [5, 9, 12], [0, 4, 7]], bars: 16,
  }));
  const r = await analyseFile(file, { op: "report" });
  pass("a C major progression in three-four is reported as C Ionian", r.key?.answer === "C Ionian (major)", r.key?.answer);
  pass("three-four at 90 BPM reports 90", Math.abs((r.tempo?.bpm ?? 0) - 90) < 2, `${r.tempo?.bpm}`);
  // Both of these fail for the same reason and it is worth stating once. The beat period at 90 BPM
  // is 42.7 frames, so the autocorrelation is only ever sampled at 42 or 43 - neither is the beat -
  // and the meter rule reads whatever multiple wins from a beat lag that is already slightly wrong.
  // Reported here as expected failures so the state is recorded rather than tuned away.
  // This is the assertion that was an xfail until the bar length came from the tracked beat
  // strengths rather than from the onset curve. It passes now; the comment stays because a reader
  // who sees a bare "three" here will want to know it used to report four.
  pass("three-four at 90 BPM reports three beats to the bar", r.meter?.beatsPerBar === 3, `${r.meter?.beatsPerBar}`);
  pass("the bar is three beats long", Math.abs((r.meter?.barSeconds ?? 0) - 2) < 0.1, `${r.meter?.barSeconds}`);
}

// The case the beat tracker exists for, and the one this suite used to leave unasserted on purpose
// (see the header): an onset on every beat whose accent repeats every two. Autocorrelation alone
// reads the two-beat period and reports half the tempo - measured at 60.0 BPM before the tracker and
// 120.1 after. Without this assertion nothing here separates the tracker from the estimator it
// replaced, which would let the whole module rot silently.
{
  const file = write("bars-4-4-120", barsWithDrums({
    bpm: 120, beatsPerBar: 4, tonic: C3,
    chords: [[0, 4, 7], [5, 9, 12], [0, 4, 7], [7, 11, 14]], bars: 16,
  }));
  const r = await analyseFile(file, { op: "report" });
  pass("four-four at 120 BPM reports 120 rather than its half", Math.abs((r.tempo?.bpm ?? 0) - 120) < 3, `${r.tempo?.bpm}`);
  pass("that reading came from the tracked path", r.tempo?.method === "beat" || r.tempo?.method === "strongest", `${r.tempo?.method}`);
}

{
  const file = write("bars-5-4-162", barsWithDrums({
    bpm: 162.325, beatsPerBar: 5, tonic: C3,
    chords: [[0, 4, 7], [5, 9, 12], [7, 11, 14], [0, 4, 7]], bars: 12,
  }));
  const r = await analyseFile(file, { op: "report" });
  // Five is not divisible by four, so the "smallest divisor" rule cannot collapse it - it is the bar
  // length that tests the rule rather than the divisors. It reported two until the bar length began
  // to be read from the beat strengths.
  pass("five-four reports five beats to the bar", r.meter?.beatsPerBar === 5, `${r.meter?.beatsPerBar}`);
}

{
  const file = write("bars-dorian", barsWithDrums({
    bpm: 96, beatsPerBar: 4, tonic: C3,
    chords: [[0, 3, 7], [5, 9, 12], [7, 10, 14], [0, 3, 7]], bars: 14,
  }));
  const r = await analyseFile(file, { op: "report" });
  // This used to report G# Lydian, then C Ionian - the pitch classes were right both times and the
  // tonic was not. Two separate defects had to be fixed before it could pass. The chord track was
  // wrong first: a four-note template paid nothing for a note the window did not contain, so Cm was
  // read as Abmaj7 and the tonic moved a major third. Then keyFromChordTrack still could not tell
  // Ionian from Dorian, because the root histogram holds only C, F and G and both modes contain all
  // three, so the enumeration order decided it; the third of the Cm chord is what separates them and
  // it is part of the score now.
  pass("a C minor-third progression is reported as C Dorian", r.key?.answer === "C Dorian", r.key?.answer);
}

fs.rmSync(tmp, { recursive: true, force: true });

console.log("");
if (failures.length) {
  console.log(`${failures.length} check(s) failed: ${failures.join("; ")}`);
  process.exit(1);
}
console.log("all checks passed");
