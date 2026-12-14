// Meter from the onset signal: how many beats a bar holds.
//
// The pulse is already known by the time this runs - tempo.mjs found the beat period from the same
// curve. A bar adds an accent that repeats less often than the beat: the downbeat is struck harder
// than the beats around it, so the onset signal is periodic at the bar as well. That makes the
// question answerable with the tool already in hand: compare the autocorrelation at the beat lag
// with the autocorrelation at each whole multiple of it, and the multiple where the accent lines up
// wins.
//
// What this reports is beats per bar, and deliberately not the note value underneath them. A
// denominator is not in the samples: 6/8 and 3/4 do differ in where the accent sits, but calling a
// slow 3/4 "3/8" is a notation convention rather than something measured. The denominator is
// inferred from the tempo by the caller, and the report says which of the two it is doing.
//
// The same caveat tempo.mjs carries applies here and is worth repeating: autocorrelation peaks at
// every multiple of a period, so a bar of four lines up at eight and at twelve. A multiple that
// scores about as well as its divisor is the same finding counted twice, which is why the ranked
// list is de-duplicated downward rather than read straight off the top.

/**
 * @param {number[]} flux       the onset curve the kernel measured
 * @param {number} hopSeconds   seconds per frame
 * @param {number} beatLag      beat period in frames, from estimateTempo's refinedLag
 * @returns {{beatsPerBar:number|null, barSeconds:number|null, beatLag:number|null,
 *            score:number, margin:number, alternatives:Array<{beats:number, lag:number, score:number, normalized:number}>,
 *            reason:string|null}}
 */
export function estimateMeter(flux, hopSeconds, beatLag, { maxBeats = 9 } = {}) {
  const empty = (reason) => ({ beatsPerBar: null, barSeconds: null, beatLag: null, score: 0, margin: 0, alternatives: [], reason });

  const n = flux.length;
  if (!Number.isFinite(beatLag) || beatLag < 2) return empty("no usable beat period");
  if (!Number.isFinite(hopSeconds) || hopSeconds <= 0) return empty("no frame duration");
  // Three bars of this tempo is the shortest signal where a bar-level accent can appear twice.
  if (n < beatLag * 4) return empty("shorter than three bars at this tempo");

  // The same detrend tempo.mjs does, for the same reason: a slow build-up or fade would otherwise
  // dominate the long lags this function reads.
  const win = Math.max(8, Math.round(0.5 / hopSeconds));
  const half = Math.floor(win / 2);
  const x = new Array(n);
  for (let i = 0; i < n; i++) {
    let sum = 0;
    let count = 0;
    for (let j = Math.max(0, i - half); j < Math.min(n, i + half); j++) { sum += flux[j]; count++; }
    x[i] = flux[i] - sum / count;
  }

  const acf = (lagFrames) => {
    const lag = Math.round(lagFrames);
    if (lag < 1 || lag >= n - 1) return 0;
    let sum = 0;
    for (let i = 0; i + lag < n; i++) sum += x[i] * x[i + lag];
    return sum / (n - lag);
  };

  const beatScore = acf(beatLag);
  if (!(beatScore > 0)) return empty("the beat period carries no accent to build a bar on");

  const scores = [];
  for (let beats = 2; beats <= maxBeats; beats++) {
    const lag = beats * beatLag;
    if (lag >= n - 1) break;
    scores.push({ beats, lag, score: acf(lag) });
  }
  if (scores.length === 0) return empty("too short for any bar longer than one beat");

  const best = Math.max(...scores.map((s) => s.score));
  const ranked = scores
    .map((s) => ({ ...s, normalized: best > 0 ? s.score / best : 0 }))
    .sort((a, b) => b.normalized - a.normalized);

  // Keep the smallest member of any divisor group, and that has to work in both directions. A
  // signal periodic every two beats is also periodic every four, and the four often scores higher
  // before the two is even read - so the first entry kept can be the larger number, and a smaller
  // one that divides it has to take its place. The 0.9 test asks whether the two findings are close
  // enough to be one: a four-beat bar really does score well at two, but not within ten percent.
  // Every multiple of the bar length is periodic at the bar length too, so a bar of two scores
  // almost as well at six - which is why the winner alone is not the answer.
  //
  // The difference that matters is divisibility. A divisor of the winner can be the same finding
  // counted twice: a bar of two explains a strong lag at six completely, and the smaller number is
  // the honest report. A non-divisor cannot: four does not divide five, so a bar of five that also
  // scores strongly at four is two competing readings, and the stronger one wins. Canc settled this
  // on real audio - five scored highest and four scored 0.91, and the first version of this rule
  // reported four because it looked for the smallest plausible candidate instead.
  const strongest = ranked[0];
  const divisors = ranked.filter((c) => strongest.beats % c.beats === 0 && c.normalized >= 0.9);
  const top = divisors.reduce((a, b) => (a.beats < b.beats ? a : b), strongest);

  // An alternative is a hypothesis that is not this finding expressed as a multiple. A half-bar of
  // two under a bar of four stays, because "two twos" is a different reading, not the same one.
  const others = ranked.filter((c) => c.beats % top.beats !== 0);
  const runnerUp = others[0] ?? null;
  const margin = runnerUp ? Math.round((top.normalized - runnerUp.normalized) * 1000) / 1000 : 1;

  return {
    beatsPerBar: top.beats,
    barSeconds: Math.round(top.lag * hopSeconds * 10000) / 10000,
    beatLag,
    score: Math.round(top.normalized * 1000) / 1000,
    margin,
    alternatives: others.slice(0, 4).map((c) => ({
      beats: c.beats,
      lag: Math.round(c.lag),
      score: Math.round(c.score * 10000) / 10000,
      normalized: Math.round(c.normalized * 1000) / 1000,
    })),
    reason: null,
  };
}

/**
 * Beats per bar, from the strength of the beats the tracker already placed.
 *
 * The frame-level comparison above failed on a measured example: on a three-four signal the whole
 * onset curve correlates more strongly at four beats (38228) than at three (15404), so the rule
 * reported four. That is not the meter being hard, it is the statistic being wrong - a frame-level
 * autocorrelation is averaged over thousands of samples and divided by (n - lag), so the longer lags
 * get fewer terms and more variance, and a 3-beat signal can look strongest at 4.
 *
 * Once the beats are placed, the question is one number per beat: is this beat accented? On the same
 * three signals the autocorrelation of those strengths picks 3, 4 and 5 with no competition at all -
 * the correct lag scores 1.000 where the runners-up are negative (three-four: lag 3 = 314457,
 * lag 2 = -190998, lag 4 = -89880). The series is 30-60 samples, so a difference between lag 3 and
 * lag 4 is a real difference rather than noise.
 *
 * @param {number[]} flux    the onset curve
 * @param {number[]} beats   frame positions of the tracked beats, from chooseBeat
 * @returns {{beatsPerBar:number, period:number, score:number, margin:number, strengths:number,
 *            alternatives:Array<{beats:number, normalized:number}>}|null}
 */
export function meterFromBeats(flux, beats, { hopSeconds = null, maxBeats = 9 } = {}) {
  if (!Array.isArray(beats) || beats.length < 8) return null;

  // The beat period comes from the path itself, so this does not need to be told one and cannot
  // disagree with the tracker about it.
  const gaps = [];
  for (let i = 1; i < beats.length; i++) gaps.push(beats[i] - beats[i - 1]);
  gaps.sort((a, b) => a - b);
  const period = gaps[Math.floor(gaps.length / 2)] ?? 0;
  if (!(period >= 2)) return null;

  // A quarter of a beat either side is the window the accent is read in: wide enough that a beat
  // whose onset lands a frame or two off still counts, narrow enough that the neighbouring beats
  // cannot contribute to this one.
  const half = Math.max(1, Math.round(period / 4));
  const strengths = beats.map((frame) => {
    const a = Math.max(0, Math.round(frame) - half);
    const b = Math.min(flux.length - 1, Math.round(frame) + half);
    let top = 0;
    for (let i = a; i <= b; i++) if (flux[i] > top) top = flux[i];
    return top;
  });

  const mean = strengths.reduce((s, v) => s + v, 0) / strengths.length;
  const y = strengths.map((v) => v - mean);
  let energy = 0;
  for (const v of y) energy += v * v;
  if (!(energy > 0)) return null;

  const scores = [];
  for (let k = 2; k <= maxBeats && k < y.length; k++) {
    let sum = 0;
    for (let i = 0; i + k < y.length; i++) sum += y[i] * y[i + k];
    scores.push({ beats: k, score: sum / (y.length - k) });
  }
  if (!scores.length) return null;

  const best = scores.reduce((a, b) => (b.score > a.score ? b : a));
  if (!(best.score > 0)) return null;

  // Same de-duplication as above and for the same reason: a bar of four is periodic at eight, so a
  // small divisor that scores within ten percent is the same finding counted twice.
  const divisors = scores.filter((s) => best.beats % s.beats === 0 && s.score >= best.score * 0.9);
  const top = divisors.reduce((a, b) => (a.beats < b.beats ? a : b), best);

  const others = scores
    .filter((s) => s.beats % top.beats !== 0)
    .sort((a, b) => b.score - a.score);
  const runnerUp = others[0] ?? null;

  return {
    beatsPerBar: top.beats,
    period,
    // The bar length in seconds is the beat period times how many beats were found in it, and the
    // period came from the tracked path rather than from a lag grid - so this number cannot be the
    // "wrong beat lag" that the old comments blamed for the wrong bar length.
    barSeconds:
      Number.isFinite(hopSeconds) && hopSeconds > 0
        ? Math.round(top.beats * period * hopSeconds * 10000) / 10000
        : null,
    score: Math.round((top.score / best.score) * 1000) / 1000,
    margin: runnerUp ? Math.round(((top.score - runnerUp.score) / best.score) * 1000) / 1000 : 1,
    strengths: strengths.length,
    alternatives: others.slice(0, 4).map((s) => ({
      beats: s.beats,
      normalized: Math.round((s.score / best.score) * 1000) / 1000,
    })),
  };
}

/**
 * The note value under the beat, from the tempo alone.
 *
 * This is inference and is labelled as such wherever it is shown. Above 76 BPM a bar of counts is
 * read in quarters by convention; below it the same written bar is usually counted in eighths,
 * which is why a slow piece and a fast one can carry the same denominator in the score and a
 * different one in the ear. Nothing in the samples settles it.
 */
export function inferDenominator(beatsPerBar, bpm) {
  if (!beatsPerBar || !Number.isFinite(bpm) || bpm <= 0) return null;
  const compound = beatsPerBar === 6 || beatsPerBar === 9 || beatsPerBar === 12;
  const slow = bpm < 76;
  if (compound && slow) return { denominator: 8, inferred: true, why: "a slow six, nine or twelve is counted in eighths" };
  if (compound) return { denominator: 8, inferred: true, why: "six, nine and twelve are compound counts in eighths" };
  return { denominator: 4, inferred: true, why: slow ? "slow but simple: quarters still fit" : "simple counts are read in quarters" };
}
