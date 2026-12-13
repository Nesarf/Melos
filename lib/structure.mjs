// Where the piece changes.
//
// The method is self-similarity: cut the file into blocks a couple of seconds long, measure how
// alike every pair of blocks is by their chroma, and then look along the diagonal for places where
// what-is-playing-now stops resembling what-came-before. A section change shows up as a dip in that
// resemblance exactly at the seam.
//
// Two design choices are worth naming, because naive versions of this produce a boundary at every
// drum fill.
//
// The similarity is measured on chroma alone. Loudness and timbre do change at a section boundary,
// but they also change at every chorus entrance, every filter sweep and every cymbal. Chroma moves
// only when the harmony moves, which is closer to what a listener calls a section.
//
// The novelty score compares a block against a window of blocks before it and a window after it,
// rather than against its immediate neighbour. Adjacent blocks are always similar; the question is
// whether the material either side of a point resembles itself. That is why the window is a
// parameter and why a boundary from a single frame would be noise.

/** Cut the chroma frames into blocks of roughly `windowSec` and return one chroma vector each. */
export function blocks(frames, hopSeconds, { windowSec = 2 } = {}) {
  const per = Math.max(1, Math.round(windowSec / hopSeconds));
  const out = [];
  for (let start = 0; start + per <= frames.length; start += per) {
    const acc = new Array(12).fill(0);
    let energy = 0;
    for (let f = start; f < start + per; f++) {
      for (let i = 0; i < 12; i++) { acc[i] += frames[f][i]; energy += frames[f][i]; }
    }
    if (energy < 1e-9) continue;
    const sum = acc.reduce((a, b) => a + b, 0) || 1;
    out.push({
      index: out.length,
      at: start * hopSeconds,
      seconds: per * hopSeconds,
      chroma: acc.map((v) => v / sum),
    });
  }
  return out;
}

/** Cosine similarity of two normalised chroma vectors, in [0, 1]. */
export function similarity(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < 12; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / Math.sqrt(na * nb);
}

/** The full pairwise matrix, kept as rows so a caller can slice a band out of it. */
export function selfSimilarityMatrix(bs) {
  const n = bs.length;
  const m = Array.from({ length: n }, () => new Float32Array(n));
  for (let i = 0; i < n; i++) {
    m[i][i] = 1;
    for (let j = i + 1; j < n; j++) {
      const s = similarity(bs[i].chroma, bs[j].chroma);
      m[i][j] = s;
      m[j][i] = s;
    }
  }
  return m;
}

/**
 * Novelty at each block: how much less the block resembles what precedes it than it resembles what
 * follows it. Symmetric on purpose - a one-sided comparison would fire at the start of a loud
 * section whether or not the harmony changed.
 */
export function noveltyCurve(bs, matrix, { kernel = 4 } = {}) {
  const n = bs.length;
  const out = [];
  for (let i = 0; i < n; i++) {
    const before = [];
    const after = [];
    for (let k = 1; k <= kernel; k++) {
      if (i - k >= 0) before.push(matrix[i][i - k]);
      if (i + k < n) after.push(matrix[i][i + k]);
    }
    if (!before.length || !after.length) { out.push({ ...bs[i], novelty: 0 }); continue; }
    // Compare the block with the two sides: high when it belongs to one side and not the other.
    const meanBefore = before.reduce((a, b) => a + b, 0) / before.length;
    const meanAfter = after.reduce((a, b) => a + b, 0) / after.length;
    const self = (meanBefore + meanAfter) / 2;
    // The cross term is what a boundary breaks: how much the two sides resemble each other.
    let cross = 0;
    let count = 0;
    for (let k = 1; k <= kernel; k++) {
      for (let l = 1; l <= kernel; l++) {
        if (i - k >= 0 && i + l < n) { cross += matrix[i - k][i + l]; count++; }
      }
    }
    cross = count ? cross / count : 0;
    out.push({ ...bs[i], novelty: self - cross });
  }
  return out;
}

/**
 * Pick the boundaries out of a novelty curve.
 *
 * `minGapSec` exists because a section change usually produces a ridge two or three blocks wide;
 * without it the same seam is reported three times. `threshold` is relative to the curve's own
 * maximum, so a piece with a single strong change still yields exactly one boundary.
 */
export function findBoundaries(curve, { threshold = 0.35, minGapSec = 8 } = {}) {
  const max = Math.max(...curve.map((c) => c.novelty), 0);
  if (max <= 0) return [];
  const picks = [];
  for (let i = 1; i < curve.length - 1; i++) {
    const c = curve[i];
    if (c.novelty < threshold * max) continue;
    if (c.novelty < curve[i - 1].novelty || c.novelty < curve[i + 1].novelty) continue;
    picks.push({ at: c.at, novelty: c.novelty, normalized: c.novelty / max });
  }
  picks.sort((a, b) => b.novelty - a.novelty);
  const kept = [];
  for (const p of picks) {
    if (kept.some((k) => Math.abs(k.at - p.at) < minGapSec)) continue;
    kept.push(p);
  }
  kept.sort((a, b) => a.at - b.at);
  return kept;
}

/** Turn boundaries into labelled sections, each with the chroma it was built on. */
export function sections(curve, bounds, totalSeconds) {
  const edges = [0, ...bounds.map((b) => b.at), totalSeconds];
  const out = [];
  for (let i = 0; i + 1 < edges.length; i++) {
    const start = edges[i];
    const end = edges[i + 1];
    const inside = curve.filter((c) => c.at >= start && c.at < end);
    if (!inside.length) continue;
    const acc = new Array(12).fill(0);
    for (const c of inside) for (let j = 0; j < 12; j++) acc[j] += c.chroma[j];
    const sum = acc.reduce((a, b) => a + b, 0) || 1;
    out.push({
      index: out.length,
      start,
      end,
      seconds: end - start,
      blocks: inside.length,
      chroma: acc.map((v) => v / sum),
    });
  }
  return out;
}

/** Which section each of two others most resembles - how a listener hears "this returns". */
export function sectionSimilarity(secs) {
  const n = secs.length;
  const out = [];
  for (let i = 0; i < n; i++) {
    let best = null;
    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      const s = similarity(secs[i].chroma, secs[j].chroma);
      if (!best || s > best.similarity) best = { index: j, similarity: s };
    }
    out.push({ index: i, closest: best });
  }
  return out;
}
