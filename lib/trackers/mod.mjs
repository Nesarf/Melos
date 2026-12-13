// ProTracker MOD, read as notes rather than as audio.
//
// The format facts here come from pt2-clone (8bitbubsy, BSD 3-clause): the period table is its
// periodTable, finetune section 0, and the header offsets match what its 31-instrument loader reads.
// No code was copied - these are layout numbers and a published table.
//
// One point deserves to be stated before anything else, because it decides what this module may
// claim. A MOD stores note numbers, not frequencies. Note 0 means "play this sample at period 856",
// and 856 is 7093789.2/856 = 8287 Hz of playback rate. Whether that sounds like C or like F# depends
// entirely on what was recorded into the sample. Most trackers are used with samples in C, so the
// note column usually reads as a pitch name, and this module reports it as one - but it reports the
// pitch class as `pitchClass` (0..11) and the note as `note` (a name with an assumed C tuning), and
// says so in `tuningNote`. A harmony analysis over the relative pitch classes is sound either way;
// an absolute-key claim is not.
import { NOTE_NAMES } from "./names.mjs";

/** pt2-clone periodTable, finetune 0: 36 notes from C-1 to B-3, then a 0 sentinel. */
export const PERIOD_TABLE = [
  856, 808, 762, 720, 678, 640, 604, 570, 538, 508, 480, 453,
  428, 404, 381, 360, 339, 320, 302, 285, 269, 254, 240, 226,
  214, 202, 190, 180, 170, 160, 151, 143, 135, 127, 120, 113,
];

/** Amiga PAL clock (WinUAE: CHIPSET_CLOCK_PAL 3546895, doubled for DMA). Stated, not guessed. */
export const AMIGA_PAL_CLOCK = 7093789.2;

export const TEMPO_DEFAULT_BPM = 125;
export const SPEED_DEFAULT_TICKS = 6;

/** Signatures that announce a 4-channel ProTracker-compatible module, and how to read channel counts. */
const FIXED_FOUR = ["M.K.", "M!K!", "NSMS", "LARD", "PATT", "M&K!", "FEST", "FLT4", "N.T."];

/**
 * Whether four bytes at offset 1080 announce a 31-instrument module.
 *
 * Exported because a dispatcher has to answer this from the four bytes alone, without reading the
 * whole file: a MOD has no magic at offset 0, so the signature sits a kilobyte in and the extension
 * is the only other hint.
 */
export function isModSignature(id) {
  return FIXED_FOUR.includes(id)
    || /^\dCHN$/.test(id)
    || /^\d\dCH$/.test(id)
    || /^\dCH$/.test(id);
}

export function sniffMod(buffer) {
  if (buffer.length < 1084) return null;
  const id = buffer.subarray(1080, 1084).toString("latin1");
  if (!isModSignature(id)) return null;
  if (FIXED_FOUR.includes(id)) return { signature: id, channels: 4 };
  const m = /^(\d)CHN$/.exec(id);
  if (m) return { signature: id, channels: Number(m[1]) };
  const m2 = /^(\d\d)CH$/.exec(id);
  if (m2) return { signature: id, channels: Number(m2[1]) };
  const m3 = /^(\d)CH$/.exec(id);
  if (m3) return { signature: id, channels: Number(m3[1]) };
  return null;
}

/**
 * Which of the 36 notes a period names, or null when it is outside the table's range.
 *
 * The refusal is about the span, not about distance. The table runs from C-1 (856) to B-3 (113), and
 * inside that span every integer period sits within a semitone of some entry - the widest gap between
 * neighbours is 48, down at the bottom. So "nearest entry" is always a real answer there, and a
 * distance threshold would be a threshold measured in the wrong units: it would let a threshold 28
 * accept every value in the range and reject only values no file contains anyway.
 */
export function noteFromPeriod(period) {
  if (period <= 0) return null;
  const lowest = PERIOD_TABLE[0];
  const highest = PERIOD_TABLE[PERIOD_TABLE.length - 1];
  if (period > lowest || period < highest) return null;
  let best = 0;
  let bestDelta = Infinity;
  for (let i = 0; i < PERIOD_TABLE.length; i++) {
    const delta = Math.abs(PERIOD_TABLE[i] - period);
    if (delta < bestDelta) { bestDelta = delta; best = i; }
  }
  return best;
}

const hex = (b) => `0x${b.toString(16).toUpperCase().padStart(2, "0")}`;

/**
 * Parse a 31-instrument MOD.
 *
 * Effects that change timing are tracked, because they are the only honest source of a tempo for
 * this kind of file: Fxx with a value below 0x20 sets ticks-per-row, at or above 0x20 sets BPM.
 * Everything else is kept as a recorded effect but does not move the clock.
 */
export function parseMod(buffer) {
  const head = sniffMod(buffer);
  if (!head) throw new Error("not a 31-instrument MOD: no recognised signature at offset 1080");

  const title = buffer.subarray(0, 20).toString("latin1").replace(/\0.*$/s, "").trim();
  const samples = [];
  for (let i = 0; i < 31; i++) {
    const base = 20 + i * 30;
    const name = buffer.subarray(base, base + 22).toString("latin1").replace(/\0.*$/s, "").trim();
    const length = ((buffer[base + 22] << 8) | buffer[base + 23]) * 2;
    const fineTune = buffer[base + 24] & 0x0f;
    const volume = buffer[base + 25];
    const loopStart = ((buffer[base + 26] << 8) | buffer[base + 27]) * 2;
    const loopLength = ((buffer[base + 28] << 8) | buffer[base + 29]) * 2;
    samples.push({ index: i + 1, name, length, fineTune, volume, loopStart, loopLength });
  }

  const songLength = buffer[950];
  if (songLength === 0 || songLength > 128) throw new Error(`song length ${songLength} is not a valid order count`);
  const patternTable = Array.from(buffer.subarray(952, 1080));

  let patternCount = 0;
  for (const p of patternTable) if (p > patternCount) patternCount = p;
  patternCount += 1;

  const cells = head.channels * 64;
  const patternBytes = patternCount * cells * 4;
  if (buffer.length < 1084 + patternBytes) {
    throw new Error(`the file is short: ${patternCount} patterns need ${patternBytes} bytes after offset 1084, got ${buffer.length - 1084}`);
  }

  // Walk the order list once. Rows are laid out per pattern, so the clock advances row by row, and
  // every speed/tempo change applies from the row that carries it.
  const notes = [];
  const timing = [];
  let bpm = TEMPO_DEFAULT_BPM;
  let speed = SPEED_DEFAULT_TICKS;
  let time = 0;
  let rowsPlayed = 0;

  for (let order = 0; order < songLength; order++) {
    const pattern = patternTable[order];
    const patternBase = 1084 + pattern * cells * 4;
    for (let row = 0; row < 64; row++) {
      const rowStart = patternBase + row * head.channels * 4;
      for (let ch = 0; ch < head.channels; ch++) {
        const o = rowStart + ch * 4;
        const b0 = buffer[o];
        const b1 = buffer[o + 1];
        const b2 = buffer[o + 2];
        const b3 = buffer[o + 3];
        const period = ((b0 & 0x0f) << 8) | b1;
        const sample = (b0 & 0xf0) | (b2 >> 4);
        const effect = b2 & 0x0f;
        const param = b3;
        if (period === 0 && sample === 0 && effect === 0 && param === 0) continue;

        if (effect === 0xf) {
          if (param === 0) { /* F00 stops the song; not modelled */ }
          else if (param < 0x20) {
            if (param !== speed) { timing.push({ at: time, row: rowsPlayed, kind: "speed", from: speed, to: param }); speed = param; }
          } else if (param !== bpm) {
            timing.push({ at: time, row: rowsPlayed, kind: "tempo", from: bpm, to: param }); bpm = param;
          }
        }

        if (period > 0 && effect !== 0x3 && effect !== 0x5) {
          // 3xx (tone portamento) and 5xx slide into the next note rather than stating one.
          const idx = noteFromPeriod(period);
          if (idx !== null) {
            notes.push({
              order,
              pattern,
              row,
              channel: ch,
              time,
              note: idx,
              pitchClass: idx % 12,
              name: NOTE_NAMES[idx % 12],
              octave: Math.floor(idx / 12) + 1,
              sample,
              period,
              finetune: sample > 0 ? samples[sample - 1].fineTune : 0,
            });
          }
        } else if (period > 0) {
          notes.push({ order, pattern, row, channel: ch, time, note: null, pitchClass: null, name: null, octave: null, sample, period, slide: hex(effect), slideParam: param });
        }
      }
      // A row lasts speed ticks; a tick is 2.5/BPM seconds. At 125 BPM and 6 ticks that is 0.12 s,
      // which is the sixteenth note of 125 BPM - the convention ProTracker's defaults encode.
      time += (speed * 2.5) / bpm;
      rowsPlayed += 1;
    }
  }

  const pitched = notes.filter((n) => n.note !== null);
  const pitchClassHistogram = new Array(12).fill(0);
  for (const n of pitched) pitchClassHistogram[n.pitchClass] += 1;

  return {
    format: "ProTracker MOD (31 instrument)",
    signature: head.signature,
    title,
    channels: head.channels,
    songLength,
    patternCount,
    samples,
    notes,
    pitchedNotes: pitched.length,
    pitchClassHistogram,
    tempo: {
      bpm,
      speedTicksPerRow: speed,
      secondsPerRow: Math.round(((speed * 2.5) / bpm) * 1e6) / 1e6,
      changes: timing,
    },
    duration: Math.round(time * 1000) / 1000,
    rows: rowsPlayed,
    tuningNote:
      "A MOD stores note numbers, not frequencies. The names assume samples recorded in C. Harmony over the relative pitch classes holds regardless; an absolute key claim would not.",
    palClockHz: AMIGA_PAL_CLOCK,
  };
}
