// Tempo from the onset signal.
//
// The C kernel already reports a spectral-flux curve - how much new spectral energy appeared in
// each frame. That curve is a decent proxy for "something was struck here", and a struck pulse is
// periodic, so autocorrelation finds the period.
//
// Two things make this harder than it sounds and both are handled explicitly.
//
// First, autocorrelation peaks at every multiple of the true period. A piece at 162.5 BPM will show
// a peak at 31.8 frames, another at 63.6 frames (81.25 BPM), another at 95.4 (54 BPM). The stronger
// of the first two is not always the true tempo; what distinguishes them is how well the pitch
// content lines up with the beat, which is why the caller gets the whole candidate list rather than
// one number.
//
// Second, a metrical accent every bar means the pulse is not strictly even. A 5/4 bar at 162.5 BPM
// puts beats at 0, 0.369, 0.738, 1.108, 1.477 seconds and then a longer gap. Autocorrelation of the
// frame signal still finds the beat period, but the bar period shows up too, and the two must not be
// confused - the bar is 1.846 s, which is 5 beats, and reporting 32.5 BPM for the bar would be
// technically true and useless.

import { chooseBeat } from "./beat.mjs";

/**
 * The onset curve with its slow drift removed, and its sign kept.
 *
 * The running-mean window is half a second. That is a real choice and it has a cost: a fast piece at
 * 140 BPM has a beat period of 0.43 s, so the window is close to the period it is meant to preserve
 * and the subtraction removes some of the pulse along with the drift. Measured on a controlled
 * input, the same 120 BPM signal scored 0.656 at its beat lag after this subtraction. It is kept
 * because without it a fade-in dominates every long lag, and the loss is one of the reasons the
 * folding score below exists.
 *
 * The sign is kept here, and that is deliberate: autocorrelation asks how two copies of a curve
 * co-vary, which is a question negative values answer fine. The folding score asks how much onset
 * energy lands on a phase, which a negative value cannot express, so it clamps. Two consumers of one
 * preprocessing step with two different sign policies is confusing enough to be worth stating.
 */
function detrended(flux, hopSeconds) {
  const n = flux.length;
  const win = Math.max(8, Math.round(0.5 / hopSeconds));
  const half = Math.floor(win / 2);
  const x = new Array(n);
  for (let i = 0; i < n; i++) {
    let sum = 0;
    let count = 0;
    for (let j = Math.max(0, i - half); j < Math.min(n, i + half); j++) { sum += flux[j]; count++; }
    x[i] = flux[i] - sum / count;
  }
  return x;
}

function centred(flux) {
  const mean = flux.reduce((a, b) => a + b, 0) / flux.length;
  return flux.map((v) => v - mean);
}

/** The onset curve as non-negative "onset energy per frame", which is what folding needs. */
export function onsetCurve(flux, hopSeconds) {
  return detrended(flux, hopSeconds).map((v) => (v > 0 ? v : 0));
}

/**
 * How tightly the onset curve lines up on a grid of `lag` frames, folded onto a phase circle.
 *
 * Autocorrelation cannot separate a beat from its half when the accent pattern repeats every two
 * beats - which a four-four drum pattern does, because the kick and the snare differ in spectrum
 * and therefore contribute different amounts of flux. The autocorrelation peak then sits at two
 * beats and reporting half the tempo is the honest reading of that peak. What it is not is the beat
 * a listener follows: that grid has the onsets on it.
 *
 * The score is the busiest phase bin divided by the mean bin. A grid at the true beat collects the
 * kick, the snare and the hats on their own phases and repeats that arrangement every bar, so a few
 * bins hold most of the energy. A grid at twice the beat wraps two bars' worth of pattern onto one
 * turn and the same energy spreads out. Because it is a ratio, loudness and length cancel.
 *
 * Measured on a controlled input where the answer is known: 120 BPM in four-four scored 17.03 at its
 * beat lag against 10.05 at the double. The same signal with every beat identical scored 16.80
 * against 9.82. With one hit per bar - no beat in the signal to find - it scored 8.51 at the beat
 * lag, 12.53 at the double and 15.07 at the bar, which is the correct shape for that input: the
 * indicator does not invent a beat that is not there.
 *
 * Fractional lags work as they are, because the phase is i/lag rather than i modulo a rounded lag.
 * That matters: at 86 frames per second a beat of 21.53 frames would otherwise smear across 21 and
 * 22 and the peak would be lost.
 */
export function phaseFocus(x, lag, bins = 24) {
  if (!(lag > 0) || x.length === 0) return 0;
  const sum = new Array(bins).fill(0);
  const count = new Array(bins).fill(0);
  for (let i = 0; i < x.length; i++) {
    const cycles = i / lag;
    const phase = cycles - Math.floor(cycles);
    const b = Math.min(bins - 1, Math.floor(phase * bins));
    sum[b] += x[i];
    count[b]++;
  }
  let total = 0;
  let peak = 0;
  let used = 0;
  for (let b = 0; b < bins; b++) {
    if (count[b] === 0) continue;
    const mean = sum[b] / count[b];
    total += mean;
    used++;
    if (mean > peak) peak = mean;
  }
  if (used === 0) return 0;
  const average = total / used;
  return average > 0 ? peak / average : 0;
}

/**
 * Autocorrelation of the onset signal over a plausible tempo range.
 * @returns {{ candidates: Array<{bpm:number, lag:number, score:number, normalized:number}>, hopSeconds:number }}
 */
export function estimateTempo(flux, hopSeconds, { minBpm = 50, maxBpm = 240, detrend = true } = {}) {
  const n = flux.length;
  if (n < 64) return { candidates: [], hopSeconds };

  // A slow drift in the flux baseline (a build-up, a fade) would otherwise dominate the
  // autocorrelation at long lags. Subtracting a running mean removes the drift and leaves the pulse.
  const x = detrend ? detrended(flux, hopSeconds) : centred(flux);

  const minLag = Math.max(2, Math.floor(60 / maxBpm / hopSeconds));
  const maxLag = Math.min(Math.floor(60 / minBpm / hopSeconds), Math.floor(n / 2));
  if (maxLag <= minLag) return { candidates: [], hopSeconds };

  const raw = [];
  for (let lag = minLag; lag <= maxLag; lag++) {
    let sum = 0;
    for (let i = 0; i + lag < n; i++) sum += x[i] * x[i + lag];
    // Divide by the overlap count so long lags are not penalised for having fewer terms.
    raw.push({ lag, bpm: 60 / (lag * hopSeconds), score: sum / (n - lag) });
  }

  // A lag is an integer count of frames, and at 86 frames per second one whole frame is about five
  // BPM near 160. Fitting a parabola through the peak and its two neighbours recovers the sub-frame
  // position: the true period is almost never a whole number of hops. Measured on the Canc
  // rendering, this is the difference between reporting 161.5 and reporting 162.5.
  for (let i = 1; i < raw.length - 1; i++) {
    const y0 = raw[i - 1].score;
    const y1 = raw[i].score;
    const y2 = raw[i + 1].score;
    const denom = y0 - 2 * y1 + y2;
    const delta = denom === 0 ? 0 : 0.5 * (y0 - y2) / denom;
    const refinedLag = raw[i].lag + Math.max(-0.5, Math.min(0.5, delta));
    raw[i].refinedLag = refinedLag;
    raw[i].refinedBpm = 60 / (refinedLag * hopSeconds);
  }

  const best = Math.max(...raw.map((r) => r.score));
  // `all` is the complete lag list, strongest first. It is returned because a decision that needs
  // to compare a peak with its double cannot work from the filtered list: the filter below exists
  // so a report shows distinct hypotheses, and a candidate at exactly twice the winning tempo is
  // routinely far weaker than 0.35 and would never be seen. Callers that resolve the octave take
  // `all`; callers that display a short list take `candidates`.
  const all = raw
    .map((r) => ({ ...r, normalized: best > 0 ? r.score / best : 0 }))
    .sort((a, b) => b.normalized - a.normalized);
  const candidates = all
    .filter((r) => r.normalized > 0.35);

  // Keep one candidate per near-duplicate tempo, so the list reads as distinct hypotheses.
  const distinct = [];
  for (const c of candidates) {
    if (distinct.some((d) => Math.abs(d.bpm - c.bpm) / c.bpm < 0.02)) continue;
    distinct.push(c);
    if (distinct.length >= 8) break;
  }
  return { candidates: distinct, hopSeconds, all };
}

/**
 * Pick one tempo out of the candidate list, and resolve the octave question by asking what path the
 * period implies rather than how strong its peak is.
 *
 * The estimator above answers "how often does the onset curve repeat". That is not the same question
 * as "where are the beats", and the gap between them is exactly the octave: a four-four drum pattern
 * repeats every two beats, so the strongest peak sits at half the tempo while every beat is struck.
 * Two attempts to close that gap with a per-lag score were measured and withdrawn (see phaseFocus
 * and design/PLAN.json); what closes it is a path, in lib/beat.mjs, where a half-tempo reading has to
 * skip half the onsets and loses by the energy it fails to collect.
 *
 * Without the onset curve there is nothing to track over, so the strongest peak stands and the
 * `method` says which answer was given. That path is kept because the batch callers that only want a
 * number should not pay for a dynamic program they cannot use.
 *
 * @param {Array<{bpm:number, lag:number, normalized:number, refinedLag?:number}>} candidates  strongest first, as estimateTempo returns them
 * @param {{flux?:number[], hopSeconds?:number, minBpm?:number, maxBpm?:number}} opts  flux and hopSeconds enable tracking
 * @returns {null | { bpm:number, period:number|null, chosen:object, strongest:object, method:string, beat?:object }}
 */
export function chooseTempo(candidates, { flux, hopSeconds, minBpm = 40, maxBpm = 260 } = {}) {
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  const top = candidates[0];
  const fallback = { bpm: top.bpm, period: null, chosen: top, strongest: top, method: "strongest" };

  if (!Array.isArray(flux) || !(hopSeconds > 0) || flux.length < 64) return fallback;

  const x = onsetCurve(flux, hopSeconds);
  const tracked = chooseBeat(x, candidates, { hopSeconds, minBpm, maxBpm });
  if (!tracked) return fallback;

  // `chosen` keeps the shape a caller already reads (`refinedLag`, `normalized`), so the report can
  // stay unaware of whether the period came from a peak or from a tracked path.
  const near = candidates.reduce((best, c) => {
    const d = Math.abs((c.refinedLag ?? c.lag) - tracked.period);
    return !best || d < best.d ? { c, d } : best;
  }, null);

  // Two readings exist and they disagree in two different ways, so the disagreement itself is the
  // evidence. A whole-ratio move - a factor of two, three, or a third - is exactly the ambiguity this
  // function exists to resolve: on the controlled four-four the peak sits on the half bar (60) and the
  // tracked path corrects it to 120.099. A move that is no ratio at all is drift: on Canc the path
  // reports 154.267 against a peak-derived 162.325, a factor of 0.950, because reverb tails and legato
  // lines leave the DP several plausible paths. So a whole-ratio correction is taken and anything else
  // keeps the peak, with the disagreement reported rather than swallowed. The controlled signals agree
  // to within 0.5%, so they never reach either branch. `refinedBpm` is the sub-frame refinement of the
  // peak; `bpm` is the whole-frame one, and on Canc they differ by 1.1% (161.499 against 162.325).
  const target = top.refinedBpm ?? top.bpm;
  const ratio = tracked.bpm / target;
  const wholeRatio = [0.5, 2, 3, 1 / 3].some((k) => Math.abs(ratio - k) / k < 0.05);

  if (!wholeRatio) {
    return {
      bpm: target,
      period: top.refinedLag ?? top.lag,
      chosen: near ? near.c : top,
      strongest: top,
      method: "strongest",
      beat: tracked,
      beatDisagreed: {
        bpm: Math.round(tracked.bpm * 1000) / 1000,
        ratio: Math.round(ratio * 1000) / 1000,
      },
    };
  }

  return {
    bpm: tracked.bpm,
    period: tracked.period,
    chosen: near ? near.c : top,
    strongest: top,
    method: "beat",
    beat: tracked,
  };
}

/**
 * Which of the candidates behave like a tempo rather than a sub-multiple of one.
 *
 * A candidate at half the tempo of a stronger one, with about the same score, is usually the same
 * pulse counted every other beat. This reports the relation rather than silently picking a winner,
 * because a 5/4 bar makes the distinction genuinely ambiguous and the caller should see both.
 */
export function tempoRelations(candidates) {
  const out = [];
  for (const c of candidates) {
    const related = candidates.filter((o) => o !== c).map((o) => {
      const ratio = c.bpm / o.bpm;
      let kind = null;
      if (Math.abs(ratio - 2) < 0.04) kind = "half of";
      else if (Math.abs(ratio - 0.5) < 0.02) kind = "double";
      else if (Math.abs(ratio - 1.5) < 0.05) kind = "three-against-two of";
      else if (Math.abs(ratio - 1.25) < 0.04) kind = "five-against-four of";
      return kind ? { kind, other: o, ratio } : null;
    }).filter(Boolean);
    out.push({ ...c, related });
  }
  return out;
}
