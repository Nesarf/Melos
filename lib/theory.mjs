// Music theory on top of a chroma vector: which root and which mode a piece is in.
//
// The division of labour the whole project rests on: melos-analyse reports what is present in the
// spectrum, and this file decides what that means musically. Nothing here looks at samples.
//
// Why the seven church modes and not "major or minor":
//
// A textbook key finder compares the observed pitch classes against two profiles, major and minor.
// Feed it a piece in C Mixolydian and it answers C major, because the two differ by a single note -
// the seventh - and a correlation over twelve numbers will not let one note overturn the other
// eleven. That answer is not merely imprecise: B flat is the note that makes the piece sound the
// way it does, and the tool would have silently discarded the one property a listener hears first.
//
// So each candidate is a (root, mode) pair, 12 x 7 = 84 of them, and the comparison happens over
// the seven scale degrees rather than over twelve pitch classes. A mode that is wrong about its
// seventh simply cannot reach the correlation of the one that is right, because its seventh is
// weighted as the leading tone while the music plays it as the flat seventh.
//
// The eight pitch classes outside the mode are not thrown away either: their total share becomes a
// penalty. A piece convincingly in C Mixolydian has almost nothing on C#, D#, F#, G# or B, and a
// candidate that leaves a lot of energy unaccounted for should lose to one that does not.

export const PITCH_CLASSES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

/** Scale degrees as semitone offsets from the root, plus what each mode is called. */
export const MODES = {
  ionian:     { label: "Ionian (major)",      zh: "伊奥尼亚（大调）", steps: [0, 2, 4, 5, 7, 9, 11] },
  dorian:     { label: "Dorian",              zh: "多利亚",           steps: [0, 2, 3, 5, 7, 9, 10] },
  phrygian:   { label: "Phrygian",            zh: "弗里吉亚",         steps: [0, 1, 3, 5, 7, 8, 10] },
  lydian:     { label: "Lydian",              zh: "利底亚",           steps: [0, 2, 4, 6, 7, 9, 11] },
  mixolydian: { label: "Mixolydian",          zh: "混合利底亚",       steps: [0, 2, 4, 5, 7, 9, 10] },
  aeolian:    { label: "Aeolian (minor)",     zh: "爱奥利亚（小调）", steps: [0, 2, 3, 5, 7, 8, 10] },
  locrian:    { label: "Locrian",             zh: "洛克里亚",         steps: [0, 1, 3, 5, 6, 8, 10] },
};

/** Krumhansl's major-key probe-tone profile, reduced to the seven scale degrees. */
const TONAL_WEIGHTS = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52];

function pearson(a, b) {
  const n = a.length;
  let ma = 0;
  let mb = 0;
  for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; }
  ma /= n; mb /= n;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i] - ma;
    const y = b[i] - mb;
    num += x * y;
    da += x * x;
    db += y * y;
  }
  if (da === 0 || db === 0) return 0;
  return num / Math.sqrt(da * db);
}

/** Sum a per-frame chroma into one vector. Equal weights unless a weight per frame is given. */
export function averageChroma(frames, weights = null) {
  const out = new Array(12).fill(0);
  for (let f = 0; f < frames.length; f++) {
    const w = weights ? weights[f] : 1;
    const row = frames[f];
    for (let i = 0; i < 12; i++) out[i] += row[i] * w;
  }
  const sum = out.reduce((a, b) => a + b, 0) || 1;
  return out.map((v) => v / sum);
}

/**
 * Score every (root, mode) candidate.
 *
 * The score is the correlation over the seven scale degrees minus the share of the file that sits
 * outside those degrees. Correlation alone would reward a candidate for fitting the shape of its
 * seven numbers even when half the music's energy lies elsewhere; the penalty makes "we accounted
 * for most of what is playing" part of winning rather than an afterthought.
 */
export function keyProfile(chroma) {
  const total = chroma.reduce((a, b) => a + b, 0) || 1;
  const norm = chroma.map((v) => v / total);
  const candidates = [];

  for (let root = 0; root < 12; root++) {
    for (const [mode, def] of Object.entries(MODES)) {
      const inside = def.steps.map((s) => norm[(root + s) % 12]);
      const corr = pearson(inside, TONAL_WEIGHTS);
      const insideEnergy = inside.reduce((a, b) => a + b, 0);
      const outsideEnergy = 1 - insideEnergy;
      candidates.push({
        root,
        rootName: PITCH_CLASSES[root],
        mode,
        label: def.label,
        zh: def.zh,
        name: `${PITCH_CLASSES[root]} ${def.label}`,
        corr,
        insideEnergy,
        outsideEnergy,
        score: corr - 0.9 * outsideEnergy,
      });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  const [best, second] = candidates;
  return {
    best,
    second,
    margin: best.score - second.score,
    ranked: candidates,
  };
}

/** The same measurement restricted to one mode, for reporting all seven roots of it side by side. */
export function byMode(chroma, mode) {
  const { ranked } = keyProfile(chroma);
  return ranked.filter((c) => c.mode === mode).sort((a, b) => b.score - a.score);
}

/**
 * Decide the key from the chord roots rather than from the chroma average.
 *
 * This is the method that works, and the reason is worth stating plainly, because it looks like a
 * shortcut and is not one.
 *
 * A chroma average collapses an entire piece into twelve numbers, and the seventh degree then has
 * to be read off a fraction of a percent - B 6.59% against A# 6.97% on the Canc rendering. A chord
 * track keeps the harmony's own structure: the analysis says C major 45%, B flat major 23%, F major
 * 21%, and the question "which seven-note scale contains all of those" has one answer. C Mixolydian
 * contains C, Bb and F. C Lydian contains F# instead of F, so it cannot hold the F chord at all, and
 * C Ionian has B instead of Bb, so it cannot hold the B flat chord.
 *
 * The score is the share of held chord time whose root falls inside the candidate's scale, minus a
 * penalty for the rest, plus a bonus when the candidate's tonic is also the piece's most-held root.
 * The bonus is what stops a mode with a wide scale from winning by covering everything: a scale
 * that explains the chords but names the wrong tonic has not answered the question.
 */
export function keyFromChordTrack(track, { thirdWeight = 0.25 } = {}) {
  const total = track.reduce((a, c) => a + c.seconds, 0) || 1;
  const byRoot = new Array(12).fill(0);
  // A root histogram cannot tell Ionian from Dorian. Both contain C, F and G, so a track of
  // Cm - F - Gm - Cm scores identically under either name and only the enumeration order of MODES
  // decided which one was reported. That order put Ionian first, so the controlled Dorian case was
  // reported as C Ionian while Eb held 13.61% of its chroma and E held 3.20%. What separates the two
  // is the third of the tonic chord, which the histogram throws away. So keep it: for every root,
  // the third of the heaviest chord built on it, as an interval (3 for minor, 4 for major) or null
  // when the chord has no third to trust.
  const thirdOf = new Array(12).fill(null);
  const heaviest = new Array(12).fill(0);
  for (const c of track) {
    byRoot[c.root] += c.seconds;
    if (c.seconds > heaviest[c.root]) {
      heaviest[c.root] = c.seconds;
      thirdOf[c.root] =
        c.template === "min" || c.template === "min7" || c.template === "dim" ? 3
        : c.template === "maj" || c.template === "maj7" || c.template === "7" ? 4
        : null;
    }
  }

  const maxRoot = Math.max(...byRoot) || 1;
  const candidates = [];
  for (let root = 0; root < 12; root++) {
    for (const [mode, def] of Object.entries(MODES)) {
      const inside = def.steps.reduce((a, s) => a + byRoot[(root + s) % 12], 0) / total;
      const outside = 1 - inside;
      const tonicStrength = byRoot[root] / maxRoot;
      // The candidate's own third is def.steps[2]: 4 for the major modes, 3 for the minor ones. The
      // weight is 0.25 each way, so a disagreement costs half the gap between the two candidates and
      // settles a decision the other three terms leave tied. It is small on purpose: on Canc the
      // tonic chord is C major and Mixolydian also has a major third, so this term agrees with the
      // existing answer rather than overruling it.
      const thirdAgrees = thirdOf[root] === null ? null : def.steps[2] === thirdOf[root];
      // thirdWeight is a dial for one experiment, not a tuning knob: 0.25 is the answer this term
      // was written to give and the default, while 0 turns it off so the same dumps can be read
      // without it. It exists because on 24 commercial tracks the decided key moved in 22 of them
      // while the mode stayed dominated by Lydian - a mode that needs a sharp fourth and that no one
      // would claim for that repertoire. This term can only sort the modes into two groups, major
      // third and minor third, so the suspicion is that it shifts a whole group rather than settling
      // individual ties; turning it off is the one-variable test of that. The default must not move,
      // because Canc's answer depends on the rest of the score and three of its four facts are
      // checked without this dial.
      const thirdTerm = thirdAgrees === null ? 0 : thirdAgrees ? thirdWeight : -thirdWeight;
      candidates.push({
        root,
        rootName: PITCH_CLASSES[root],
        mode,
        label: def.label,
        zh: def.zh,
        name: `${PITCH_CLASSES[root]} ${def.label}`,
        inside,
        outside,
        tonicStrength,
        thirdAgrees,
        score: inside - 0.8 * outside + 0.3 * tonicStrength + thirdTerm,
      });
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  const [best, second] = candidates;
  return { best, second, margin: best.score - second.score, ranked: candidates, byRoot };
}

/**
 * How much of the file the best key leaves unexplained, and how much of the seventh degree the
 * music actually uses. The second number is what separates Mixolydian from Ionian on paper: an
 * Ionian reading needs B, a Mixolydian reading needs B flat, and the chroma says which is there.
 */
export function seventhEvidence(chroma, root) {
  const total = chroma.reduce((a, b) => a + b, 0) || 1;
  const at = (pc) => chroma[((pc % 12) + 12) % 12] / total;
  const major7 = at(root + 11);
  const minor7 = at(root + 10);
  return {
    majorSeventh: major7,
    minorSeventh: minor7,
    prefers: minor7 > major7 ? "flat seventh (Mixolydian / Dorian)" : "leading tone (Ionian / Lydian)",
    ratio: major7 > 0 ? minor7 / major7 : Infinity,
  };
}
