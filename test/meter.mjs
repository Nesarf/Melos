// Meter from a synthetic onset curve, so the algorithm is judged on what it claims to measure.
//
// The real benchmark is Canc, which is 5/4 - but a single real file cannot say where an algorithm
// is wrong, only that it is. These signals are built from a known bar length with a weaker accent
// on every other beat, which is the one fact estimateMeter is allowed to rely on.
import { estimateMeter, inferDenominator } from "../lib/meter.mjs";

const HOP = 1 / 86;       // the kernel's frame rate
const BEAT_LAG = 31.8;    // 162.5 BPM at 86 frames per second, as tempo.mjs reports it

const failures = [];
const check = (label, ok, detail) => {
  if (ok) console.log(`  ok    ${label}${detail ? `  (${detail})` : ""}`);
  else { console.log(`  FAIL  ${label}${detail ? `  (${detail})` : ""}`); failures.push(label); }
};

// A fixed linear congruential seed, so a failure reproduces. Noise that drifts between runs would
// turn a real regression into one that cannot be reproduced and therefore cannot be fixed.
function lcg(seed) {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
}

function syntheticFlux(beatsPerBar, { bars = 12, seed = 7 } = {}) {
  const rand = lcg(seed);
  const beats = beatsPerBar * bars;
  const n = Math.ceil(beats * BEAT_LAG) + 8;
  const flux = new Array(n);
  for (let i = 0; i < n; i++) flux[i] = rand() * 0.04;
  for (let b = 0; b < beats; b++) {
    const at = Math.round(b * BEAT_LAG);
    const downbeat = b % beatsPerBar === 0;
    const height = downbeat ? 1 : 0.3;
    for (let d = -1; d <= 1; d++) {
      const i = at + d;
      if (i < 0 || i >= n) continue;
      flux[i] += height * (d === 0 ? 1 : 0.45);
    }
  }
  return flux;
}

console.log("meter from the onset signal");

// A bar of two and a bar of four are the pair this has to keep apart: four is two twos, so the
// de-duplication rule must not collapse them into each other.
for (const beats of [2, 3, 4, 5, 7]) {
  const meter = estimateMeter(syntheticFlux(beats), HOP, BEAT_LAG);
  check(`a bar of ${beats} reads as ${beats}`, meter.beatsPerBar === beats,
    `got ${meter.beatsPerBar}, score ${meter.score}, margin ${meter.margin}`);
}

const five = estimateMeter(syntheticFlux(5), HOP, BEAT_LAG);
check("the bar length follows from the beat period", Math.abs(five.barSeconds - 5 * BEAT_LAG * HOP) < 0.01,
  `${five.barSeconds} s against ${(5 * BEAT_LAG * HOP).toFixed(4)} s`);

// Canc's own numbers, as tempo.mjs states them in its header: a 5/4 bar at 162.5 BPM is 1.846 s.
check("that matches the bar tempo.mjs documents", Math.abs(five.barSeconds - 1.8461538) < 0.01,
  `${five.barSeconds} s against 1.8461538 s`);

check("the alternatives are ordered by score",
  five.alternatives.every((a, i, all) => i === 0 || all[i - 1].normalized >= a.normalized),
  five.alternatives.map((a) => `${a.beats}:${a.normalized}`).join(" "));

check("a signal shorter than three bars is refused by name", (() => {
  const meter = estimateMeter(syntheticFlux(4).slice(0, 40), HOP, BEAT_LAG);
  return meter.beatsPerBar === null && /shorter than three bars/.test(meter.reason ?? "");
})(), estimateMeter(syntheticFlux(4).slice(0, 40), HOP, BEAT_LAG).reason);

check("a missing beat period is refused by name", (() => {
  const meter = estimateMeter(syntheticFlux(4), HOP, null);
  return meter.beatsPerBar === null && /no usable beat period/.test(meter.reason ?? "");
})());

check("a flat signal carries no bar to find", (() => {
  const meter = estimateMeter(new Array(2000).fill(0.5), HOP, BEAT_LAG);
  return meter.beatsPerBar === null && /carries no accent/.test(meter.reason ?? "");
})(), estimateMeter(new Array(2000).fill(0.5), HOP, BEAT_LAG).reason);

// The denominator is inference and is labelled as such, so these check the rule being applied and
// not a measurement being claimed.
const fastFive = inferDenominator(5, 162.5);
check("five fast beats are read in quarters", fastFive.denominator === 4 && fastFive.inferred === true, `${fastFive.denominator}`);
const slowSix = inferDenominator(6, 60);
check("six slow beats are read in eighths", slowSix.denominator === 8, `${slowSix.denominator}`);
check("a missing bar has no denominator", inferDenominator(null, 120) === null);

console.log("");
if (failures.length) {
  console.log(`${failures.length} check(s) failed: ${failures.join("; ")}`);
  process.exit(1);
}
console.log("all checks passed");
