// What chords the file actually plays, in what order.
//
// The check that matters: the Canc rendering cycles C - Bb - F - C. If the chord track shows those
// three major triads and nothing else of substance, the analysis is reading the harmony correctly
// and the mode question has a real answer instead of a percentage.
import fs from "node:fs";
import { detectChords, chordSummary, progression } from "../lib/chords.mjs";

const file = process.argv[2];
const windowSec = Number(process.argv[3] ?? 0.6);
const d = JSON.parse(fs.readFileSync(file, "utf8"));
const track = detectChords(d.chroma, d.hopSeconds, { windowSec });

const { totalSeconds, rows } = chordSummary(track);
const prog = progression(track, { minConfidence: 0.02 });

const pct = (v) => `${(v * 100).toFixed(1)}%`;

console.log(`file    ${file}`);
console.log(`window  ${windowSec.toFixed(2)} s  (${track.length} windows over ${d.durationSec.toFixed(1)} s)`);
console.log("");
console.log("chords held, by total time:");
for (const r of rows.slice(0, 12)) {
  const bar = "#".repeat(Math.max(1, Math.round(r.share * 100)));
  console.log(`  ${r.name.padEnd(6)} ${pct(r.share).padStart(6)}  ${r.seconds.toFixed(1).padStart(6)} s  ${r.windows} win  conf ${r.confidence.toFixed(3)}  ${bar}`);
}

console.log("");
console.log(`progression, ${prog.length} harmonic events (consecutive repeats folded):`);
const show = prog.slice(0, 28);
for (const ev of show) {
  console.log(`  ${ev.at.toFixed(2).padStart(7)} s  ${ev.name.padEnd(6)} ${ev.seconds.toFixed(2)} s`);
}
if (prog.length > show.length) console.log(`  ... ${prog.length - show.length} more`);

// Which roots the progression visits, and whether the flat-seven is one of them.
const roots = new Map();
for (const ev of prog) roots.set(ev.name, (roots.get(ev.name) ?? 0) + ev.seconds);
const totalProg = [...roots.values()].reduce((a, b) => a + b, 0) || 1;
console.log("");
console.log("share of progression time by chord:");
for (const [name, sec] of [...roots.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10)) {
  console.log(`  ${name.padEnd(6)} ${pct(sec / totalProg).padStart(6)}`);
}

// Repeated four-chord patterns are what "the progression" means in practice. Report the commonest
// cycle of length three and four so the loop can be read off directly.
const seq = prog.map((e) => e.name);
for (const len of [3, 4]) {
  const counts = new Map();
  for (let i = 0; i + len <= seq.length; i++) {
    const key = seq.slice(i, i + len).join(" ");
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3);
  console.log("");
  console.log(`commonest ${len}-chord cycle:`);
  for (const [k, n] of top) console.log(`  ${k.padEnd(26)} x${n}`);
}
