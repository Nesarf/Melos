// Round-trip check for the XM reader, built the same way as the MOD one: a module whose content is
// known by construction, written, read back, and compared against what went in.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { XM_MAGIC, sniffXm, parseXm } from "../lib/trackers/xm.mjs";

const failures = [];
const check = (label, ok, detail) => {
  if (ok) console.log(`  ok    ${label}${detail ? `  (${detail})` : ""}`);
  else { console.log(`  FAIL  ${label}${detail ? `  (${detail})` : ""}`); failures.push(label); }
};

const SCALE = [0, 2, 4, 5, 7, 9, 10]; // C Mixolydian
const CHANNELS = 4;
const ROWS = 64;
const TEMPO_ROW = 32;
const NEW_BPM = 150;

// The pattern data is packed: a flag byte says which of note/instrument/volume/effect/param follow.
// Every cell here carries a note and an instrument (3 bytes); the one cell that also sets tempo
// carries an effect and a param too (5 bytes).
function buildPatternData() {
  const cells = [];
  for (let row = 0; row < ROWS; row++) {
    for (let ch = 0; ch < CHANNELS; ch++) {
      const note = SCALE[(row + ch * 2) % 7] + 12 + 1; // XM note 1 is C-0
      const instrument = 1;
      if (row === TEMPO_ROW && ch === 0) {
        cells.push(0x80 | 0x01 | 0x02 | 0x08 | 0x10, note, instrument, 0x0f, NEW_BPM);
      } else {
        cells.push(0x80 | 0x01 | 0x02, note, instrument);
      }
    }
  }
  return Buffer.from(cells);
}

function buildXm() {
  const data = buildPatternData();
  const HEADER = 336; // 60 fixed + the usual 276
  const PATTERN_HEADER = 9;
  const buffer = Buffer.alloc(HEADER + PATTERN_HEADER + data.length);

  buffer.write(XM_MAGIC, 0, "latin1");
  buffer.write("melos xm test", 17, "latin1");
  buffer[37] = 0x1a;
  buffer.write("FastTracker v2.00 ", 38, "latin1");
  buffer.writeUInt16LE(0x0104, 58);
  buffer.writeInt32LE(276, 60);
  buffer.writeUInt16LE(1, 64);   // orders
  buffer.writeUInt16LE(0, 66);   // loop start
  buffer.writeUInt16LE(CHANNELS, 68);
  buffer.writeUInt16LE(1, 70);   // patterns
  buffer.writeUInt16LE(0, 72);   // instruments
  buffer.writeUInt16LE(1, 74);   // flags: linear frequency table
  buffer.writeUInt16LE(6, 76);   // speed
  buffer.writeUInt16LE(125, 78); // bpm
  buffer[80] = 0;                // order 0 plays pattern 0

  buffer.writeInt32LE(PATTERN_HEADER, HEADER);
  buffer[HEADER + 4] = 0;
  buffer.writeInt16LE(ROWS, HEADER + 5);
  buffer.writeUInt16LE(data.length, HEADER + 7);
  data.copy(buffer, HEADER + PATTERN_HEADER);

  return buffer;
}

console.log("xm round-trip");

const buffer = buildXm();

const head = sniffXm(buffer);
check("magic is recognised", head !== null);
check("version is read", head?.version === 0x0104, `0x${head?.version?.toString(16)}`);
check("a non-XM is not recognised", sniffXm(Buffer.alloc(200)) === null);

const xm = parseXm(buffer);
check("format names the version", /FastTracker II XM 1\.04/.test(xm.format), xm.format);
check("title is read", xm.title === "melos xm test", xm.title);
check("tracker name is read", xm.tracker === "FastTracker v2.00", xm.tracker);
check("channel count is read", xm.channels === CHANNELS, String(xm.channels));
check("order count is read", xm.orders === 1, String(xm.orders));
check("pattern count is read", xm.patterns === 1, String(xm.patterns));
check("row count is read", xm.patternRows[0] === ROWS, String(xm.patternRows[0]));
check("the linear-frequency flag is read", xm.linearFrequency === true);
check("every cell is unpacked", xm.pitchedNotes === ROWS * CHANNELS, String(xm.pitchedNotes));

// Timing: the same rule as MOD - speed ticks, each 2.5/BPM seconds.
check("the tempo change is recorded once", xm.tempo.changes.length === 1, String(xm.tempo.changes.length));
check("the change runs 125 to 150", xm.tempo.changes[0]?.from === 125 && xm.tempo.changes[0]?.to === 150,
  xm.tempo.changes[0] ? `${xm.tempo.changes[0].from} to ${xm.tempo.changes[0].to}` : "none");
check("final tempo is the changed one", xm.tempo.bpm === NEW_BPM, String(xm.tempo.bpm));
check("speed stays at six ticks per row", xm.tempo.speedTicksPerRow === 6, String(xm.tempo.speedTicksPerRow));

const expectedDuration = 32 * 0.12 + 32 * ((6 * 2.5) / NEW_BPM);
check("duration follows the tempo change", Math.abs(xm.duration - expectedDuration) < 1e-6,
  `${xm.duration} s against ${expectedDuration.toFixed(3)} s`);

// Harmony: only the seven scale degrees, and the histogram must account for every note.
const total = xm.pitchClassHistogram.reduce((a, b) => a + b, 0);
check("histogram counts every pitched note", total === xm.pitchedNotes, `${total} of ${xm.pitchedNotes}`);
const outside = xm.pitchClassHistogram
  .map((count, pc) => ({ pc, count }))
  .filter((x) => x.count > 0 && !SCALE.includes(x.pc));
check("no pitch class outside the scale appears", outside.length === 0,
  outside.length ? outside.map((x) => x.pc).join(",") : "none");

// Note naming: XM note 1 is C-0, so the first cell of the constructed scan must be C in octave 1
// (the scale is transposed up an octave from 0).
const first = xm.notes[0];
check("note names use the XM octave convention", first.name === "C" && first.octave === 1, `${first.name}-${first.octave}`);
check("instrument numbers are carried", first.instrument === 1, String(first.instrument));

// The reader states that it stopped before the sample data rather than silently pretending.
check("the unread sample data is declared", /not read/.test(xm.sampleData));

const tmp = path.join(os.tmpdir(), `melos-xm-${process.pid}.xm`);
fs.writeFileSync(tmp, buffer);
try {
  const fromDisk = parseXm(fs.readFileSync(tmp));
  check("a file on disk parses the same way", fromDisk.pitchedNotes === xm.pitchedNotes, String(fromDisk.pitchedNotes));
} finally {
  try { fs.unlinkSync(tmp); } catch { /* nothing to clean */ }
}

let refused = null;
try { parseXm(Buffer.alloc(400)); } catch (e) { refused = e; }
check("a non-XM is refused by name", refused !== null && /not an XM/.test(refused.message), refused?.message);

console.log("");
if (failures.length) {
  console.log(`${failures.length} check(s) failed: ${failures.join("; ")}`);
  process.exit(1);
}
console.log("all checks passed");
