// Chord tracking on top of the chroma frames.
//
// Why this exists as its own layer rather than a note in the key finder:
//
// A key finder that only looks at a whole-file chroma average has one number per pitch class to
// work with, and must decide Ionian from Mixolydian on the strength of B against B flat. On a
// rendered mix those two come out within a percentage point of each other, because a bass note's
// fifteenth partial lands on B no matter what the harmony is doing. Measured on the Canc rendering:
// B 6.59%, A# 6.97% - a real difference and far too small to bet a twelve-way choice on.
//
// A chord track has more to say. Mixolydian is not defined by B flat being present in the average;
// it is defined by the flat-seven chord being a first-class member of the progression. If the
// analysis shows C major, B flat major, F major and C major in that order, the mode question is
// answered by the harmony, not by a percentage. The flat-seven chord cannot appear in Ionian without
// being borrowed, and a repeated borrowed chord is just the mode.
//
// The templates are deliberately few and plain. Seventh chords and suspensions are included because
// a mix that holds a pad will light up the seventh even where the bass does not play it; exotic
// colours are not, because a template that matches everything tells you nothing.

export const TEMPLATES = [
  { name: "maj",  label: "major",        intervals: [0, 4, 7] },
  { name: "min",  label: "minor",        intervals: [0, 3, 7] },
  { name: "dim",  label: "diminished",   intervals: [0, 3, 6] },
  { name: "aug",  label: "augmented",    intervals: [0, 4, 8] },
  { name: "7",    label: "dominant 7th", intervals: [0, 4, 7, 10] },
  { name: "maj7", label: "major 7th",    intervals: [0, 4, 7, 11] },
  { name: "min7", label: "minor 7th",    intervals: [0, 3, 7, 10] },
  { name: "sus4", label: "sus4",         intervals: [0, 5, 7] },
];

const PITCH_CLASSES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

function chordName(root, tpl) {
  const suffix = tpl.name === "maj" ? "" : tpl.name === "min" ? "m" : tpl.name === "dim" ? "dim"
    : tpl.name === "aug" ? "aug" : tpl.name === "7" ? "7" : tpl.name === "maj7" ? "maj7"
    : tpl.name === "min7" ? "m7" : "sus4";
  return `${PITCH_CLASSES[root]}${suffix}`;
}

/**
 * Score every (root, template) pair against one chroma vector.
 *
 * The score is the share of the window's energy sitting on the chord's own notes, minus a penalty
 * for the rest. Without the penalty a bare fifth (two notes out of three) loses to a full triad
 * only narrowly, and a window of noise can win by accident on a wide template.
 */
export function rankChords(chroma, penalty = 0.7) {
  const total = chroma.reduce((a, b) => a + b, 0) || 1;
  const norm = chroma.map((v) => v / total);
  const out = [];
  for (let root = 0; root < 12; root++) {
    for (const tpl of TEMPLATES) {
      const present = tpl.intervals.map((i) => norm[(root + i) % 12]);
      const inside = present.reduce((a, b) => a + b, 0);
      const outside = 1 - inside;
      // A template that names a note the window does not contain is not thereby a better match for
      // it. The plain share-based score says the opposite: a missing note lands inside rather than
      // outside, so every extra interval a template declares buys a little free score. On the
      // controlled Dorian signal that made Abmaj7 (Ab 3.23%, C 18.73%, Eb 13.61%, G 19.40%) beat Cm
      // (C, Eb, G - no fourth note to pay for), and the tonic then moved a major third up to G#.
      //
      // The charge has to be for a *missing* note, not for a quiet one. A geometric mean was tried
      // first and it was the wrong instrument: it ranks a template by how even its notes are, so a
      // four-note template always loses to the three-note one built from its own root, and on Canc
      // the held chords came back as A# C F - the right order, the right roots, every seventh gone
      // (Cmaj7 became C). What is being asked is whether each named note is present, and the scale
      // to ask it against is the even share, one twelfth. Anything below half of that is not played
      // by this window and costs the template 0.15; a major seventh at 5.80% is above it and is not
      // charged, so the seventh survives while Ab at 3.23% does not.
      const evenShare = 1 / 12;
      const missing = present.filter((v) => v < evenShare * 0.5).length;
      const rootShare = norm[root] / (Math.max(...norm) || 1);
      const score = inside - penalty * outside + 0.5 * rootShare - 0.15 * missing;
      out.push({
        root,
        rootName: PITCH_CLASSES[root],
        template: tpl.name,
        label: tpl.label,
        name: chordName(root, tpl),
        inside,
        outside,
        missing,
        rootShare,
        score,
      });
    }
  }
  out.sort((a, b) => b.score - a.score);
  return out;
}

/** One chord per window, plus the runner-up, so a weak window can be seen as weak. */
export function detectChords(frames, hopSeconds, { windowSec = 0.6, minWindow = 4096 } = {}) {
  const perWindow = Math.max(1, Math.round(windowSec / hopSeconds));
  const track = [];
  for (let start = 0; start + perWindow <= frames.length; start += perWindow) {
    const acc = new Array(12).fill(0);
    let energy = 0;
    for (let f = start; f < start + perWindow; f++) {
      const row = frames[f];
      for (let i = 0; i < 12; i++) {
        acc[i] += row[i];
        energy += row[i];
      }
    }
    if (energy < 1e-9) continue;
    const ranked = rankChords(acc);
    const [best, second] = ranked;
    track.push({
      index: track.length,
      at: start * hopSeconds,
      seconds: perWindow * hopSeconds,
      name: best.name,
      root: best.root,
      template: best.template,
      inside: best.inside,
      confidence: best.score - second.score,
      runnerUp: second.name,
    });
  }
  return track;
}

/**
 * How long each chord is held, and how many times the progression returns to it.
 *
 * Duration alone is misleading: one long tonic under a fade-out can outweigh a progression that
 * visits four chords evenly. So both are reported, and the caller decides which one it needs.
 */
export function chordSummary(track) {
  const byName = new Map();
  for (const c of track) {
    const cur = byName.get(c.name) ?? {
      name: c.name,
      root: c.root,
      template: c.template,
      seconds: 0,
      windows: 0,
      confidence: 0,
    };
    cur.seconds += c.seconds;
    cur.windows += 1;
    cur.confidence += c.confidence;
    byName.set(c.name, cur);
  }
  const total = track.reduce((a, c) => a + c.seconds, 0) || 1;
  const rows = [...byName.values()]
    .map((r) => ({ ...r, share: r.seconds / total, confidence: r.confidence / r.windows }))
    .sort((a, b) => b.seconds - a.seconds);
  return { totalSeconds: total, rows };
}

/**
 * The progression with consecutive repeats folded out.
 *
 * A chord held for eight windows is one harmonic event, not eight. Folding first and counting
 * second is what makes "the piece returns to this chord" a countable thing.
 */
export function progression(track, { minConfidence = 0 } = {}) {
  const out = [];
  for (const c of track) {
    if (c.confidence < minConfidence) continue;
    if (out.length && out[out.length - 1].name === c.name) {
      out[out.length - 1].seconds += c.seconds;
      out[out.length - 1].windows += 1;
      continue;
    }
    out.push({ name: c.name, root: c.root, template: c.template, at: c.at, seconds: c.seconds, windows: 1 });
  }
  return out;
}
