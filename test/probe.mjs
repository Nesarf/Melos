// Read a melos-analyse dump and report what the chroma actually says, before any theory layer.
//
// This is the check that has to pass before key detection is worth writing: if the average chroma
// of a piece in C Mixolydian does not put C, E, G and Bb at the top, then the fault is in the
// transform or the fold, and no template matching on top of it can be trusted.
import fs from "node:fs";

const NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const file = process.argv[2];
const d = JSON.parse(fs.readFileSync(file, "utf8"));

const total = new Array(12).fill(0);
for (const row of d.chroma) for (let i = 0; i < 12; i++) total[i] += row[i];
const sum = total.reduce((a, b) => a + b, 0) || 1;

const ranked = total
  .map((v, i) => ({ name: NAMES[i], share: v / sum }))
  .sort((a, b) => b.share - a.share);

console.log(`file      ${file}`);
console.log(`format    ${d.sampleRate} Hz, ${d.channels} ch, ${d.bits} bit, ${d.durationSec.toFixed(3)} s`);
console.log(`frames    ${d.analysisFrames} of ${d.fftSize} (hop ${d.hop}, ${(d.hopSeconds * 1000).toFixed(1)} ms)`);
console.log(`coverage  ${d.fmin} .. ${d.fmax} Hz`);
console.log("");
console.log("pitch-class share over the whole file:");
for (const r of ranked) {
  const bar = "#".repeat(Math.max(1, Math.round(r.share * 120)));
  console.log(`  ${r.name.padEnd(3)} ${(r.share * 100).toFixed(2).padStart(6)}%  ${bar}`);
}

// The four tones of C7 sit in the harmony for the whole piece, so a correct transform must lift
// exactly those; the leading tone B is the one a C major reading would expect and this file does
// not play.
const idx = (n) => NAMES.indexOf(n);
const at = (n) => total[idx(n)] / sum;
const chord = ["C", "E", "G", "A#"].map((n) => ({ n, s: at(n) }));
const rest = NAMES.filter((n) => !["C", "E", "G", "A#"].includes(n)).map((n) => ({ n, s: at(n) }));
const chordAvg = chord.reduce((a, b) => a + b.s, 0) / chord.length;
const restAvg = rest.reduce((a, b) => a + b.s, 0) / rest.length;

console.log("");
console.log(`mean share of C7 tones (C E G A#) : ${(chordAvg * 100).toFixed(2)}%`);
console.log(`mean share of the other eight      : ${(restAvg * 100).toFixed(2)}%`);
console.log(`ratio                              : ${(chordAvg / restAvg).toFixed(2)}x`);
console.log(`B (leading tone, absent here)      : ${(at("B") * 100).toFixed(2)}%`);
console.log(`A# (the Mixolydian seventh)        : ${(at("A#") * 100).toFixed(2)}%`);

// Per-window peaks: a piece whose harmony is I-bVII-IV-I should not look flat over time.
const win = Math.max(1, Math.floor(d.chroma.length / 8));
const windows = [];
for (let w = 0; w + win <= d.chroma.length; w += win) {
  const acc = new Array(12).fill(0);
  for (let f = w; f < w + win; f++) for (let i = 0; i < 12; i++) acc[i] += d.chroma[f][i];
  const s = acc.reduce((a, b) => a + b, 0) || 1;
  const top = acc.map((v, i) => ({ n: NAMES[i], s: v / s })).sort((a, b) => b.s - a.s).slice(0, 3);
  windows.push({ at: (w / d.chroma.length) * d.durationSec, top });
}
console.log("");
console.log("top three pitch classes per eighth of the file:");
for (const w of windows) {
  console.log(`  ${w.at.toFixed(1).padStart(6)} s  ${w.top.map((t) => `${t.n} ${(t.s * 100).toFixed(1)}%`).join("   ")}`);
}
