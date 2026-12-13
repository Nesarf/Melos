// Round-trip check for the MIDI reader.
//
// The interesting part is not the note list but the clock: a tempo change in the middle of a file has
// to move every note before it by the tempo that was in force then, and a reader that keeps one tempo
// value reports a duration that is wrong in a way nothing else reveals. So the constructed file has a
// tempo change exactly halfway through and the expected seconds are worked out by hand below.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sniffMidi, parseMidi, midiVlq, midiNoteName } from "../lib/trackers/midi.mjs";

const failures = [];
const check = (label, ok, detail) => {
  if (ok) console.log(`  ok    ${label}${detail ? `  (${detail})` : ""}`);
  else { console.log(`  FAIL  ${label}${detail ? `  (${detail})` : ""}`); failures.push(label); }
};

const PPQ = 480;
const CHANGE_TICK = 1920;          // two whole notes in
const SLOW_US = 500000;            // 120 BPM
const FAST_US = 400000;            // 150 BPM
const SCALE = [0, 2, 4, 5, 7, 9, 10]; // C Mixolydian, root C-4 = 60
const QUARTERS = 8;

function vlq(n) {
  const bytes = [n & 0x7f];
  n >>= 7;
  while (n > 0) { bytes.unshift((n & 0x7f) | 0x80); n >>= 7; }
  return bytes;
}

function chunk(id, data) {
  const head = Buffer.alloc(8);
  head.write(id, 0, "latin1");
  head.writeUInt32BE(data.length, 4);
  return Buffer.concat([head, data]);
}

function buildMidi() {
  const header = Buffer.alloc(6);
  header.writeUInt16BE(1, 0);        // format 1
  header.writeUInt16BE(2, 2);        // two tracks
  header.writeUInt16BE(PPQ, 4);
  const mthd = chunk("MThd", header);

  // Conductor track: tempo at 0, tempo again at CHANGE_TICK, then end of track.
  const conductor = Buffer.concat([
    Buffer.from([0x00, 0xff, 0x51, 0x03, (SLOW_US >> 16) & 0xff, (SLOW_US >> 8) & 0xff, SLOW_US & 0xff]),
    Buffer.from([...vlq(CHANGE_TICK), 0xff, 0x51, 0x03, (FAST_US >> 16) & 0xff, (FAST_US >> 8) & 0xff, FAST_US & 0xff]),
    Buffer.from([0x00, 0xff, 0x2f, 0x00]),
  ]);
  const mtrk1 = chunk("MTrk", conductor);

  // Note track: one quarter note per scale degree, note-on then note-off 480 ticks later.
  const events = [];
  // The size in a meta event counts its data bytes exactly. "melody" is six, not eight - a wrong
  // length here does not fail loudly, it shifts every event after it and the track silently goes empty.
  const trackName = Buffer.from("melody", "latin1");
  events.push(0x00, 0xff, 0x03, trackName.length, ...trackName);
  for (let i = 0; i < QUARTERS; i++) {
    const key = 60 + SCALE[i % SCALE.length];
    // No gap is added between notes: the previous note-off already advanced the clock by a quarter,
    // so this note-on lands exactly where the last one ended. Adding a gap as well would make each
    // note occupy two quarters and put the last note-off at 7200 ticks instead of 3840.
    events.push(0x00);
    events.push(0x90, key, 100);
    events.push(...vlq(PPQ), 0x80, key, 0);
  }
  events.push(0x00, 0xff, 0x2f, 0x00);
  const mtrk2 = chunk("MTrk", Buffer.from(events));

  return Buffer.concat([mthd, mtrk1, mtrk2]);
}

console.log("midi round-trip");

// Helpers first: a VLQ that does not survive its own encoder would make every other number suspect.
let vlqOk = true;
for (const n of [0, 1, 127, 128, 255, 1920, 16383, 16384, 2097151]) {
  const encoded = Buffer.from(vlq(n));
  const decoded = midiVlq(encoded, 0);
  if (decoded.value !== n || decoded.at !== encoded.length) vlqOk = false;
}
check("variable-length quantities round-trip", vlqOk);
check("note names use the MIDI octave convention", midiNoteName(60) === "C4" && midiNoteName(0) === "C-1",
  `${midiNoteName(60)}, ${midiNoteName(0)}`);

const buffer = buildMidi();

const head = sniffMidi(buffer);
check("MThd is recognised", head !== null);
check("format is read", head?.format === 1, String(head?.format));
check("track count is read", head?.tracks === 2, String(head?.tracks));
check("division is read", head?.division === PPQ, String(head?.division));
check("a file without MThd is not recognised", sniffMidi(Buffer.alloc(40)) === null);

const midi = parseMidi(buffer);
// `tracks` lists the tracks that carry notes; the conductor track has none and is listed separately.
// That split is what lets a caller tell "this track is silent" from "there is no such track".
check("the note track is listed", midi.tracks.length === 1, String(midi.tracks.length));
check("the conductor track is reported as empty", midi.emptyTracks.length === 1, JSON.stringify(midi.emptyTracks));
check("the track name becomes the title", midi.title === "melody", midi.title);
check("note count is eight", midi.notes === QUARTERS, String(midi.notes));

// Tempo. The list holds every set-tempo event in tick order, so the opening 120 is entry zero and the
// change to 150 is entry one - a reader that keeps only the last value seen would report 120 here.
check("the opening tempo is reported", midi.tempo.bpm === 120, String(midi.tempo.bpm));
check("both set-tempo events are recorded", midi.tempo.changes.length === 2, String(midi.tempo.changes.length));
check("the first event is the opening tempo", midi.tempo.changes[0]?.bpm === 120, String(midi.tempo.changes[0]?.bpm));
check("the change lands at the right tick", midi.tempo.changes[1]?.tick === CHANGE_TICK, String(midi.tempo.changes[1]?.tick));
check("the change reports 150 BPM", midi.tempo.changes[1]?.bpm === 150, String(midi.tempo.changes[1]?.bpm));
check("the change reports its own time", Math.abs(midi.tempo.changes[1]?.atSeconds - 2) < 1e-9,
  `${midi.tempo.changes[1]?.atSeconds} s`);

// Duration, by hand: CHANGE_TICK ticks at 500000 us/quarter is 2 s, then the rest at 400000 us.
// The last note-off is at 8 quarters = 3840 ticks, so 1920 more ticks at the faster tempo is 1.6 s.
const expectedDuration = (CHANGE_TICK * SLOW_US) / 1e6 / PPQ
  + ((QUARTERS * PPQ - CHANGE_TICK) * FAST_US) / 1e6 / PPQ;
check("duration follows the tempo change", Math.abs(midi.duration - expectedDuration) < 1e-6,
  `${midi.duration} s against ${expectedDuration.toFixed(3)} s`);

// A tempo-blind reader would time all 3840 ticks at one tempo and report 4 s or 3.2 s; neither is 3.6.
check("the duration is not the tempo-blind answer", Math.abs(midi.duration - 4) > 0.01 && Math.abs(midi.duration - 3.2) > 0.01,
  String(midi.duration));

// Notes and harmony.
const total = midi.pitchClassHistogram.reduce((a, b) => a + b, 0);
check("histogram counts every note", total === midi.notes, `${total} of ${midi.notes}`);
const outside = midi.pitchClassHistogram
  .map((count, pc) => ({ pc, count }))
  .filter((x) => x.count > 0 && !SCALE.includes(x.pc));
check("no pitch class outside the scale appears", outside.length === 0,
  outside.length ? outside.map((x) => x.pc).join(",") : "none");
check("held time is accumulated per pitch class", midi.heldSeconds.some((s) => s > 0),
  midi.heldSeconds.filter((s) => s > 0).length + " classes");

// The timing of individual notes: the first sounds at 0, the fifth begins at one whole note in.
check("the first note starts at zero", midi.detail[0].at === 0, String(midi.detail[0].at));
check("the fifth note starts at two seconds", Math.abs(midi.detail.find((n, i) => i === 4)?.at - 2) < 1e-9,
  `${midi.detail.find((n, i) => i === 4)?.at} s`);

// Retriggering the same pitch before it releases is normal in a sustained part; a reader that
// overwrites the open note inside loses one of them. Two overlapping C4s must leave two entries.
const overlap = Buffer.concat([
  chunk("MThd", (() => { const h = Buffer.alloc(6); h.writeUInt16BE(0, 0); h.writeUInt16BE(1, 2); h.writeUInt16BE(PPQ, 4); return h; })()),
  chunk("MTrk", Buffer.from([0x00, 0x90, 60, 100, 0x00, 0x90, 60, 100, 0x00, 0x80, 60, 0, 0x00, 0x80, 60, 0, 0x00, 0xff, 0x2f, 0x00])),
]);
const overlapped = parseMidi(overlap);
check("overlapping notes on one pitch are both kept", overlapped.notes === 2, String(overlapped.notes));

// SMPTE division has no quarter note to convert through, so no tempo is claimed for it.
const smpte = Buffer.concat([
  chunk("MThd", (() => { const h = Buffer.alloc(6); h.writeUInt16BE(0, 0); h.writeUInt16BE(1, 2); h.writeUInt16BE(0xe728, 4); return h; })()),
  chunk("MTrk", Buffer.from([0x00, 0xff, 0x2f, 0x00])),
]);
const smpteRead = parseMidi(smpte);
check("SMPTE division reports no quarter-note tempo", smpteRead.ppq === null && /SMPTE/.test(smpteRead.tempo.note ?? ""),
  String(smpteRead.ppq));

const tmp = path.join(os.tmpdir(), `melos-midi-${process.pid}.mid`);
fs.writeFileSync(tmp, buffer);
try {
  const fromDisk = parseMidi(fs.readFileSync(tmp));
  check("a file on disk parses the same way", Math.abs(fromDisk.duration - midi.duration) < 1e-9, String(fromDisk.duration));
} finally {
  try { fs.unlinkSync(tmp); } catch { /* nothing to clean */ }
}

let refused = null;
try { parseMidi(Buffer.alloc(60)); } catch (e) { refused = e; }
check("a non-MIDI is refused by name", refused !== null && /not a Standard MIDI File/.test(refused.message), refused?.message);

console.log("");
if (failures.length) {
  console.log(`${failures.length} check(s) failed: ${failures.join("; ")}`);
  process.exit(1);
}
console.log("all checks passed");
