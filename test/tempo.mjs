// What tempo the onset signal implies.
//
// The Canc rendering is 162.5 BPM in 5/4. Both the beat period (0.369 s) and the bar period
// (1.846 s) are real periodicities in the signal, and the bar is exactly five beats long, so a
// candidate list that shows 162.5 alongside 32.5 is showing the truth about the signal and the
// ambiguity of the question at once.
import fs from "node:fs";
import { estimateTempo, tempoRelations } from "../lib/tempo.mjs";

const file = process.argv[2];
const d = JSON.parse(fs.readFileSync(file, "utf8"));
const { candidates, hopSeconds } = estimateTempo(d.flux, d.hopSeconds, { minBpm: 40, maxBpm: 260 });
const withRel = tempoRelations(candidates);

console.log(`file   ${file}`);
console.log(`frames ${d.analysisFrames} at ${(hopSeconds * 1000).toFixed(2)} ms per frame`);
console.log("");
console.log("tempo candidates (autocorrelation of spectral flux, detrended):");

if (!candidates.length) {
  console.log("  none above the threshold");
} else {
  for (const c of withRel.slice(0, 8)) {
    const beatSec = 60 / c.bpm;
    const bar5 = beatSec * 5;
    const rel = c.related.length ? c.related.map((r) => `${r.kind} ${r.other.bpm.toFixed(2)}`).join("; ") : "-";
    const refined = c.refinedBpm ? `  refined ${c.refinedBpm.toFixed(3)} BPM` : "";
    console.log(
      `  ${c.bpm.toFixed(3).padStart(8)} BPM  lag ${String(c.lag).padStart(3)}  ` +
      `norm ${c.normalized.toFixed(3)}  beat ${beatSec.toFixed(4)} s  bar5 ${bar5.toFixed(4)} s  [${rel}]${refined}`,
    );
  }
}

// The check that matters for this file: a beat period whose fivefold lands on the measured bar.
const best = withRel[0];
if (best) {
  const beat = 60 / best.bpm;
  console.log("");
  console.log(`best candidate: ${best.bpm.toFixed(3)} BPM`);
  console.log(`  beat          ${beat.toFixed(4)} s`);
  console.log(`  5-beat bar    ${(beat * 5).toFixed(4)} s`);
  console.log(`  4-beat bar    ${(beat * 4).toFixed(4)} s`);
  console.log(`  file holds    ${(d.durationSec / (beat * 5)).toFixed(2)} such bars at 5/4`);
  console.log(`  expected      162.5 BPM, beat 0.36923 s, bar 1.84615 s, 81 bars (74.8 in body plus tail)`);
}

// A pulse is not much use if it does not line up with where the onsets actually are. Count how
// many flux peaks fall near a predicted beat, using the best candidate.
if (best) {
  const period = 60 / best.bpm / hopSeconds;
  const peaks = [];
  for (let i = 1; i < d.flux.length - 1; i++) {
    if (d.flux[i] > d.flux[i - 1] && d.flux[i] >= d.flux[i + 1] && d.flux[i] > 0) peaks.push(i);
  }
  let near = 0;
  for (const p of peaks) {
    const phase = (p % period) / period;
    if (phase < 0.12 || phase > 0.88) near++;
  }
  console.log("");
  console.log(`onset peaks ${peaks.length}, of which ${near} sit within 12% of a predicted beat (${((near / peaks.length) * 100).toFixed(1)}%)`);
}
