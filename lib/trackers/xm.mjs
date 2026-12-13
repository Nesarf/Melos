// FastTracker II XM, read as notes.
//
// The layout facts come from ft2-clone (8bitbubsy, BSD 3-clause): the header field order is its
// xmHdr_t (src/ft2_replayer.h:98), the pattern header and the cell unpacking are its loadPatterns and
// unpackPattern (src/modloaders/ft2_load_xm.c:413 and :500). No code was copied.
//
// What this reader deliberately does not do is read the samples. An XM lays out header, patterns,
// instruments, then sample data in that order, and every note, every effect and the whole tempo map
// lives in the patterns. Instrument headers are 29 bytes plus 40 per sample plus the sample bytes
// themselves, which for a real module is most of the file - paying that to name notes would be work
// with no result. So this stops after the patterns and says so.
import { NOTE_NAMES } from "./names.mjs";

export const XM_MAGIC = "Extended Module: ";
const XM_MAGIC_END = 17;

export const XM_DEFAULT_SPEED = 6;
export const XM_DEFAULT_BPM = 125;

export function sniffXm(buffer) {
  if (buffer.length < 80) return null;
  if (buffer.subarray(0, XM_MAGIC_END).toString("latin1") !== XM_MAGIC) return null;
  return { version: buffer.readUInt16LE(58), magic: XM_MAGIC };
}

const C4 = (b) => b - 1; // cell values 1..96 name C-0..B-7; 0 means "no note"

/**
 * Parse an XM far enough to say what is in it musically.
 *
 * Returns the same shape as the MOD reader where the two agree, so a caller can treat tracker
 * results alike - the note list, the pitch-class histogram, the tempo map and a duration.
 */
export function parseXm(buffer) {
  const head = sniffXm(buffer);
  if (!head) throw new Error("not an XM: the file does not begin with \"Extended Module: \"");

  const version = head.version;
  if (version < 0x0102 || version > 0x0104) {
    throw new Error(`unsupported XM version 0x${version.toString(16)}: this reader knows 0x0102 to 0x0104`);
  }

  const title = buffer.subarray(17, 37).toString("latin1").replace(/\0.*$/s, "").trim();
  const tracker = buffer.subarray(38, 58).toString("latin1").replace(/\0.*$/s, "").trim();
  const headerSize = buffer.readInt32LE(60);
  const numOrders = buffer.readUInt16LE(64);
  const songLoopStart = buffer.readUInt16LE(66);
  const numChannels = buffer.readUInt16LE(68);
  const numPatterns = buffer.readUInt16LE(70);
  const numInstr = buffer.readUInt16LE(72);
  const flags = buffer.readUInt16LE(74);
  const initialSpeed = buffer.readUInt16LE(76);
  const initialBpm = buffer.readUInt16LE(78);

  if (numChannels === 0) throw new Error("this XM declares zero channels");
  if (numOrders > 256) throw new Error(`this XM declares ${numOrders} orders; the format allows 256`);

  const orders = Array.from(buffer.subarray(80, 80 + 256)).slice(0, numOrders);

  // The patterns sit at 60 + headerSize, whatever the header grew to.
  let pos = 60 + headerSize;
  if (pos > buffer.length) throw new Error(`the header claims ${headerSize} bytes, past the end of a ${buffer.length}-byte file`);

  const patterns = [];
  for (let p = 0; p < numPatterns; p++) {
    if (pos + 9 > buffer.length) throw new Error(`pattern ${p} starts past the end of the file`);
    const patternHeaderSize = buffer.readInt32LE(pos);
    const type = buffer[pos + 4];

    let numRows;
    let dataSizeOffset;
    if (version === 0x0102) {
      // v1.02 stores rows as a byte holding rows-1, so 8 bytes of header rather than 9.
      numRows = buffer[pos + 5] + 1;
      dataSizeOffset = pos + 6;
    } else {
      numRows = buffer.readInt16LE(pos + 5);
      dataSizeOffset = pos + 7;
    }
    const dataSize = buffer.readUInt16LE(dataSizeOffset);
    const dataStart = pos + patternHeaderSize;

    if (dataStart + dataSize > buffer.length) {
      throw new Error(`pattern ${p} claims ${dataSize} bytes at ${dataStart}, past the end of a ${buffer.length}-byte file`);
    }

    const cells = [];
    let src = dataStart;
    const total = numRows * numChannels;
    for (let i = 0; i < total; i++) {
      if (src >= dataStart + dataSize) break;
      const flag = buffer[src++];
      const cell = { note: 0, instr: 0, vol: 0, effect: 0, param: 0 };
      if (flag & 0x80) {
        // Packed: the low bits say which of the five fields follow, in this fixed order.
        if (flag & 0x01) cell.note = buffer[src++];
        if (flag & 0x02) cell.instr = buffer[src++];
        if (flag & 0x04) cell.vol = buffer[src++];
        if (flag & 0x08) cell.effect = buffer[src++];
        if (flag & 0x10) cell.param = buffer[src++];
      } else {
        cell.note = flag;
        cell.instr = buffer[src++];
        cell.vol = buffer[src++];
        cell.effect = buffer[src++];
        cell.param = buffer[src++];
      }
      cells.push(cell);
    }

    patterns.push({ index: p, type, rows: numRows, dataSize, cells });
    pos = dataStart + dataSize;
  }

  // Walk the orders once, the same way the MOD reader does, so the two can be compared directly.
  const notes = [];
  const timing = [];
  let bpm = initialBpm;
  let speed = initialSpeed;
  let time = 0;
  let rowsPlayed = 0;

  for (let order = 0; order < numOrders; order++) {
    const patternIndex = orders[order];
    const pattern = patterns[patternIndex];
    if (!pattern) continue;
    for (let row = 0; row < pattern.rows; row++) {
      for (let ch = 0; ch < numChannels; ch++) {
        const cell = pattern.cells[row * numChannels + ch];
        if (!cell) continue;

        // Effect F: below 0x20 sets ticks per row, at or above sets BPM. Same split as the MOD reader.
        if (cell.effect === 0x0f && cell.param > 0) {
          if (cell.param < 0x20) {
            if (cell.param !== speed) { timing.push({ at: time, row: rowsPlayed, kind: "speed", from: speed, to: cell.param }); speed = cell.param; }
          } else if (cell.param !== bpm) {
            timing.push({ at: time, row: rowsPlayed, kind: "tempo", from: bpm, to: cell.param }); bpm = cell.param;
          }
        }

        if (cell.note >= 1 && cell.note <= 96) {
          const index = C4(cell.note);
          notes.push({
            order,
            pattern: patternIndex,
            row,
            channel: ch,
            time,
            note: index,
            pitchClass: index % 12,
            name: NOTE_NAMES[index % 12],
            octave: Math.floor(index / 12),
            instrument: cell.instr,
            volume: cell.vol,
            effect: cell.effect ? `0x${cell.effect.toString(16).toUpperCase().padStart(2, "0")}` : null,
          });
        }
      }
      time += (speed * 2.5) / bpm;
      rowsPlayed += 1;
    }
  }

  const pitchClassHistogram = new Array(12).fill(0);
  for (const n of notes) pitchClassHistogram[n.pitchClass] += 1;

  return {
    format: `FastTracker II XM ${(version >> 8) & 0xf}.${String(version & 0xff).padStart(2, "0")}`,
    title,
    tracker,
    version: `0x${version.toString(16)}`,
    linearFrequency: !!(flags & 1),
    channels: numChannels,
    orders: numOrders,
    songLoopStart,
    patterns: patterns.length,
    instruments: numInstr,
    patternRows: patterns.map((p) => p.rows),
    notes,
    pitchedNotes: notes.length,
    pitchClassHistogram,
    tempo: {
      bpm,
      speedTicksPerRow: speed,
      secondsPerRow: Math.round(((speed * 2.5) / bpm) * 1e6) / 1e6,
      changes: timing,
    },
    duration: Math.round(time * 1000) / 1000,
    rows: rowsPlayed,
    sampleData: "not read: instrument and sample data sit after the patterns and carry no note information",
  };
}
