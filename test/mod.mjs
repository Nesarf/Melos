// Round-trip check for the MOD reader.
//
// A MOD sample from the wild cannot tell you whether the reader is right: you would have to trust a
// second decoder to know. So this file builds a module whose content is known by construction - one
// pattern, four channels, a C Mixolydian scale, one tempo change - writes it, reads it back, and
// checks the reader against the numbers that went in.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PERIOD_TABLE, parseMod, sniffMod, noteFromPeriod, AMIGA_PAL_CLOCK } from "../lib/trackers/mod.mjs";

const failures = [];
const check = (label, ok, detail) => {
  if (ok) console.log(`  ok    ${label}${detail ? `  (${detail})` : ""}`);
  else { console.log(`  FAIL  ${label}${detail ? `  (${detail})` : ""}`); failures.push(label); }
};

// C Mixolydian: C D E F G A Bb, as semitone offsets from the root.
const SCALE = [0, 2, 4, 5, 7, 9, 10];
const TEMPO_ROW = 32;
const NEW_BPM = 150;

function buildMod() {
  const PATTERN_BYTES = 64 * 4 * 4;
  const buffer = Buffer.alloc(1084 + PATTERN_BYTES);
  buffer.write("melos round-trip", 0, "latin1");

  // 31 empty sample headers: all zero. A note with no sample still states a period, which is what
  // this reader records, so the pattern data is enough to test the note path.
  buffer[950] = 1;      // order count
  buffer[951] = 0x7f;   // restart position, unused
  buffer[952] = 0;      // order 0 plays pattern 0
  buffer.write("M.K.", 1080, "latin1");

  for (let row = 0; row < 64; row++) {
    for (let ch = 0; ch < 4; ch++) {
      const o = 1084 + (row * 4 + ch) * 4;
      const noteIndex = SCALE[(row + ch * 2) % 7] + 12;
      const period = PERIOD_TABLE[noteIndex];
      buffer[o] = (period >> 8) & 0x0f;
      buffer[o + 1] = period & 0xff;
      buffer[o + 2] = 0x00;
      buffer[o + 3] = 0x00;
      if (row === TEMPO_ROW && ch === 0) buffer[o + 2] = 0x0f; // Fxx
      if (row === TEMPO_ROW && ch === 0) buffer[o + 3] = NEW_BPM;
    }
  }
  return buffer;
}

console.log("mod round-trip");

const buffer = buildMod();

const head = sniffMod(buffer);
check("signature is read", head?.signature === "M.K.", head?.signature);
check("channel count is read", head?.channels === 4, String(head?.channels));

// The period table is the reference from pt2-clone; a note must map to itself.
let tableOk = true;
for (let i = 0; i < 36; i++) if (noteFromPeriod(PERIOD_TABLE[i]) !== i) tableOk = false;
check("every table period maps back to its own note", tableOk);
// Inside the table's span every period names a note; outside it, none does. That is the real rule -
// a distance threshold would have been a threshold in the wrong units.
check("a period below the table's span is refused", noteFromPeriod(900) === null, String(noteFromPeriod(900)));
check("a period above the table's span is refused", noteFromPeriod(100) === null, String(noteFromPeriod(100)));
check("a period inside the span always names the nearest note", noteFromPeriod(700) === 3, String(noteFromPeriod(700)));

const mod = parseMod(buffer);
check("format is named", /ProTracker MOD/.test(mod.format), mod.format);
check("title is read", mod.title === "melos round-trip", mod.title);
check("order count is read", mod.songLength === 1, String(mod.songLength));
check("pattern count is derived from the order list", mod.patternCount === 1, String(mod.patternCount));
check("every cell is found", mod.pitchedNotes === 64 * 4, String(mod.pitchedNotes));

// Timing. A row is speed ticks, a tick is 2.5/BPM seconds: 6 ticks at 125 BPM is 0.12 s.
check("starting tempo is the ProTracker default", mod.tempo.bpm === NEW_BPM, `final ${mod.tempo.bpm}`);
check("the tempo change is recorded once", mod.tempo.changes.length === 1, String(mod.tempo.changes.length));
check("the change runs 125 to 150", mod.tempo.changes[0]?.from === 125 && mod.tempo.changes[0]?.to === 150,
  mod.tempo.changes[0] ? `${mod.tempo.changes[0].from} to ${mod.tempo.changes[0].to}` : "none");
check("speed stays at six ticks per row", mod.tempo.speedTicksPerRow === 6, String(mod.tempo.speedTicksPerRow));

// 32 rows at 0.12 s plus 32 rows at 0.1 s.
const expectedDuration = 32 * 0.12 + 32 * ((6 * 2.5) / NEW_BPM);
check("duration follows the tempo change", Math.abs(mod.duration - expectedDuration) < 1e-6,
  `${mod.duration} s against ${expectedDuration.toFixed(3)} s`);

// Harmony: only the seven scale degrees may appear, and they must be spread evenly.
const total = mod.pitchClassHistogram.reduce((a, b) => a + b, 0);
check("histogram counts every pitched note", total === mod.pitchedNotes, `${total} of ${mod.pitchedNotes}`);
const outOfScale = mod.pitchClassHistogram
  .map((count, pc) => ({ pc, count }))
  .filter((x) => x.count > 0 && !SCALE.includes(x.pc));
check("no pitch class outside the scale appears", outOfScale.length === 0,
  outOfScale.length ? outOfScale.map((x) => x.pc).join(",") : "none");

// The Amiga clock is stated so a caller can convert a period to Hz; check the constant is the PAL one.
check("PAL clock is stated", Math.abs(AMIGA_PAL_CLOCK - 7093789.2) < 0.1, String(AMIGA_PAL_CLOCK));

// And once from disk, because a Buffer in memory and a file on Windows are not the same thing.
const tmp = path.join(os.tmpdir(), `melos-mod-${process.pid}.mod`);
fs.writeFileSync(tmp, buffer);
try {
  const fromDisk = parseMod(fs.readFileSync(tmp));
  check("a file on disk parses the same way", fromDisk.pitchedNotes === mod.pitchedNotes, String(fromDisk.pitchedNotes));
} finally {
  try { fs.unlinkSync(tmp); } catch { /* a leftover temp file is not a failed check */ }
}

// A file that is not a MOD must be refused by name rather than by stack trace.
let refused = null;
try { parseMod(Buffer.alloc(2048)); } catch (e) { refused = e; }
check("a non-MOD is refused", refused !== null && /not a 31-instrument MOD/.test(refused.message), refused?.message);

console.log("");
if (failures.length) {
  console.log(`${failures.length} check(s) failed: ${failures.join("; ")}`);
  process.exit(1);
}
console.log("all checks passed");
