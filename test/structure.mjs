// Where the piece is built from - the section boundaries.
//
// The Canc rendering was written with a known shape: intro 8 bars, A 16, A' 16, chorus 16,
// interlude 5, chorus reprise 12, outro 8, at 1.84615 s per bar. Those are the numbers to check
// against, and they are printed below so the comparison is direct.
import fs from "node:fs";
import { blocks, selfSimilarityMatrix, noveltyCurve, findBoundaries, sections, sectionSimilarity } from "../lib/structure.mjs";

const file = process.argv[2];
const windowSec = Number(process.argv[3] ?? 2);
const d = JSON.parse(fs.readFileSync(file, "utf8"));

const bs = blocks(d.chroma, d.hopSeconds, { windowSec });
const matrix = selfSimilarityMatrix(bs);
const curve = noveltyCurve(bs, matrix, { kernel: 4 });
const bounds = findBoundaries(curve, { threshold: 0.30, minGapSec: 6 });
const secs = sections(curve, bounds, d.durationSec);

console.log(`file    ${file}`);
console.log(`blocks  ${bs.length} of ${windowSec.toFixed(1)} s over ${d.durationSec.toFixed(1)} s`);
console.log("");
console.log(`boundaries found: ${bounds.length}`);
for (const b of bounds) {
  const bar = (b.at / 1.8461538).toFixed(1);
  console.log(`  ${b.at.toFixed(2).padStart(7)} s  bar ${bar.padStart(6)}  novelty ${b.novelty.toFixed(4)}  (${(b.normalized * 100).toFixed(0)}% of peak)`);
}

console.log("");
console.log("sections:");
for (const s of secs) {
  const top = s.chroma.map((v, i) => ({ i, v })).sort((a, b) => b.v - a.v).slice(0, 3);
  const names = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
  console.log(
    `  ${String(s.index).padStart(2)}  ${s.start.toFixed(2).padStart(7)} .. ${s.end.toFixed(2).padStart(7)} s  ` +
    `${s.seconds.toFixed(2).padStart(6)} s  ${String(s.blocks).padStart(3)} blk  top ${top.map((t) => names[t.i]).join(" ")}`,
  );
}

const sim = sectionSimilarity(secs);
console.log("");
console.log("each section's nearest other section (a reprise reads as high similarity):");
for (const s of sim) {
  if (!s.closest) continue;
  console.log(`  ${String(s.index).padStart(2)} -> ${String(s.closest.index).padStart(2)}  ${s.closest.similarity.toFixed(3)}`);
}

// The comparison that matters.
const expectedBars = [8, 24, 40, 56, 61, 73];
const barSec = 1.8461538;
console.log("");
console.log("expected section boundaries from the score (bars 8/24/40/56/61/73):");
for (const b of expectedBars) {
  const t = b * barSec;
  const near = bounds.reduce((best, x) => (Math.abs(x.at - t) < Math.abs(best.at - t) ? x : best), { at: Infinity });
  const delta = near.at === Infinity ? NaN : near.at - t;
  console.log(`  bar ${String(b).padStart(3)}  ${t.toFixed(2).padStart(7)} s  nearest found ${Number.isFinite(delta) ? near.at.toFixed(2).padStart(7) : "    none"}  delta ${Number.isFinite(delta) ? (delta >= 0 ? "+" : "") + delta.toFixed(2) : "-"}`);
}
