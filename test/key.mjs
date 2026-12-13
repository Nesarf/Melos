// Report what key and mode the chroma implies, and how strongly.
//
// This is the first place where a measurement can be compared against a fact rather than against a
// feeling: the Canc rendering is in C Mixolydian, and either the tool says so or it does not.
import fs from "node:fs";
import { PITCH_CLASSES, MODES, averageChroma, keyProfile, seventhEvidence, byMode, keyFromChordTrack } from "../lib/theory.mjs";
import { detectChords } from "../lib/chords.mjs";

const file = process.argv[2];
const d = JSON.parse(fs.readFileSync(file, "utf8"));
const avg = averageChroma(d.chroma);
const { best, second, margin, ranked } = keyProfile(avg);

const pct = (v) => `${(v * 100).toFixed(2)}%`;

console.log(`file   ${file}`);
console.log(`frames ${d.analysisFrames}, ${d.durationSec.toFixed(3)} s, band ${d.fmin}..${d.fmax} Hz`);
console.log("");
console.log("pitch-class share:");
for (let i = 0; i < 12; i++) {
  const bar = "#".repeat(Math.max(1, Math.round(avg[i] * 140)));
  console.log(`  ${PITCH_CLASSES[i].padEnd(3)} ${pct(avg[i]).padStart(7)}  ${bar}`);
}

console.log("");
console.log(`key    ${best.name}   (score ${best.score.toFixed(4)})`);
console.log(`       correlation ${best.corr.toFixed(4)}, inside-mode energy ${pct(best.insideEnergy)}, outside ${pct(best.outsideEnergy)}`);
console.log(`next   ${second.name}   (score ${second.score.toFixed(4)}, margin ${margin.toFixed(4)})`);

const seventh = seventhEvidence(avg, best.root);
console.log("");
console.log(`seventh of the reported root (${best.rootName}):`);
console.log(`  major seventh (leading tone) ${pct(seventh.majorSeventh)}`);
console.log(`  minor seventh (flat seven)   ${pct(seventh.minorSeventh)}`);
console.log(`  the chroma prefers the ${seventh.prefers}`);

console.log("");
console.log("top six candidates:");
for (const c of ranked.slice(0, 6)) {
  console.log(`  ${c.name.padEnd(24)} score ${c.score.toFixed(4)}  corr ${c.corr.toFixed(4)}  outside ${pct(c.outsideEnergy)}`);
}

console.log("");
console.log("best root for each of the seven modes:");
for (const mode of Object.keys(MODES)) {
  const top = byMode(avg, mode)[0];
  console.log(`  ${MODES[mode].label.padEnd(18)} ${top.name.padEnd(24)} score ${top.score.toFixed(4)}`);
}

// A second window over the middle of the file, to see whether one key holds all the way through
// or whether the answer above is an average of two different keys.
const mid = Math.floor(d.chroma.length / 2);
const span = Math.min(2000, Math.floor(d.chroma.length / 4));
const middle = averageChroma(d.chroma.slice(mid - span / 2, mid + span / 2));
const middleKey = keyProfile(middle);
console.log("");
console.log(`mid-file window (${span} frames around ${(mid * d.hopSeconds).toFixed(1)} s): ${middleKey.best.name}`);

// The chord-root method. Reported after the chroma method on purpose: when the two disagree, the
// chord one is the one that saw the harmony.
const chordTrack = detectChords(d.chroma, d.hopSeconds, { windowSec: 0.6 });
const chordKey = keyFromChordTrack(chordTrack);
console.log("");
console.log("--- from the chord roots ---");
console.log(`key    ${chordKey.best.name}   (score ${chordKey.best.score.toFixed(4)})`);
console.log(`       scale covers ${pct(chordKey.best.inside)} of held chord time, tonic strength ${chordKey.best.tonicStrength.toFixed(3)}`);
console.log(`next   ${chordKey.second.name}   (score ${chordKey.second.score.toFixed(4)}, margin ${chordKey.margin.toFixed(4)})`);
console.log("");
console.log("top six candidates by chord root:");
for (const c of chordKey.ranked.slice(0, 6)) {
  console.log(`  ${c.name.padEnd(24)} score ${c.score.toFixed(4)}  covers ${pct(c.inside).padStart(6)}  tonic ${c.tonicStrength.toFixed(3)}`);
}
console.log("");
console.log("agreement:");
console.log(`  chroma method : ${best.name}`);
console.log(`  chord method  : ${chordKey.best.name}`);
console.log(`  ${best.name === chordKey.best.name ? "the two agree" : "the two disagree - the chord method read the harmony"}`);
