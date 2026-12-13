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

/**
 * Autocorrelation of the onset signal over a plausible tempo range.
 * @returns {{ candidates: Array<{bpm:number, lag:number, score:number, normalized:number}>, hopSeconds:number }}
 */
export function estimateTempo(flux, hopSeconds, { minBpm = 50, maxBpm = 240, detrend = true } = {}) {
  const n = flux.length;
  if (n < 64) return { candidates: [], hopSeconds };

  // A slow drift in the flux baseline (a build-up, a fade) would otherwise dominate the
  // autocorrelation at long lags. Subtracting a running mean removes the drift and leaves the pulse.
  let x;
  if (detrend) {
    const win = Math.max(8, Math.round(0.5 / hopSeconds));
    const half = Math.floor(win / 2);
    x = new Array(n);
    for (let i = 0; i < n; i++) {
      let sum = 0;
      let count = 0;
      for (let j = Math.max(0, i - half); j < Math.min(n, i + half); j++) { sum += flux[j]; count++; }
      x[i] = flux[i] - sum / count;
    }
  } else {
    const mean = flux.reduce((a, b) => a + b, 0) / n;
    x = flux.map((v) => v - mean);
  }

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
 * Pick one tempo out of the candidate list, and resolve the octave ambiguity on the way.
 *
 * Autocorrelation answers "how often does something repeat", not "how fast is the beat", and those
 * come apart whenever the accent pattern has a two-beat period. A four-beat bar with a kick on one
 * and three and a snare on two and four puts an onset on every beat, but the *pattern* repeats
 * every two - so the strongest peak sits at twice the beat period and the honest reading of it is
 * half the tempo. Measured on a controlled input: 120 BPM rendered with that drum pattern came back
 * as 60.0, 96 as 48.0, 140 as 70.0 and 128 as 64.0, each an exact half; the same 90 BPM rendered in
 * three-four came back correct, because there the kick falls once a bar and nothing repeats at two.
 *
 * The rule is therefore one-directional. If the winner has a candidate at twice its frequency that
 * still scores at least `doubleFloor` of it, the winner is the two-beat pulse and the doubling is
 * the beat: an onset pattern that is loud on the half-bar would not leave a peak at the whole bar
 * unless there really were events there. The other direction is deliberately not applied - a slow
 * piece at 60 BPM shows no peak at 120, because the middle of its beat is empty, so nothing gets
 * halved. At most one doubling is taken: a pattern cannot be two beats per beat twice over.
 *
 * @param {Array<{bpm:number, normalized:number}>} candidates  strongest first, as estimateTempo returns them
 * @returns {null | { bpm:number, chosen:object, doubledFrom:null|object }}
 */
export function chooseTempo(candidates, { maxBpm = 260, doubleFloor = 0.45 } = {}) {
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  const top = candidates[0];
  const doubled = candidates.find((c) => {
    const ratio = c.bpm / top.bpm;
    return Math.abs(ratio - 2) < 0.04 && c.normalized >= doubleFloor && c.bpm <= maxBpm;
  });
  if (doubled) return { bpm: doubled.bpm, chosen: doubled, doubledFrom: top };
  return { bpm: top.bpm, chosen: top, doubledFrom: null };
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
