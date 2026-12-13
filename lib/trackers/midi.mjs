// Standard MIDI File, read as notes.
//
// This is KID's readMidiScore brought over rather than imported. The reason is not taste: that
// function lives in a 4933-line module whose top level does work on import, so pulling one function
// out of it would drag the whole engine into a plugin that has to stand on its own. The parsing
// decisions below are KID's, kept deliberately - a note-off is note-on with velocity 0 as well as
// 0x8n; a same-pitch retrigger while the previous note still sounds is normal in a sustained part, so
// every pitch keeps a stack; sysex and the fixed-width channel messages are skipped by their real
// sizes, because a reader that desyncs does not fail loudly, it reports invented notes.
//
// One thing is added, and it is the reason this file is not a copy. KID's reader keeps a single
// `tempo`, overwritten by each set-tempo meta event, which is right for showing a waterfall and wrong
// for a piece whose tempo changes: every note before the change would be timed by the tempo that
// comes after it. So the meta events are collected into a map here and ticks are converted through
// it, which is what makes `duration` and each note's `at` mean anything.
import fs from "node:fs";
import { NOTE_NAMES } from "./names.mjs";

const MIDI_NOTE_NAMES = NOTE_NAMES;

export function midiNoteName(key) {
  return `${MIDI_NOTE_NAMES[((key % 12) + 12) % 12]}${Math.floor(key / 12) - 1}`;
}

export function midiVlq(buf, at) {
  let value = 0;
  for (;;) {
    if (at >= buf.length) throw new Error("truncated variable-length quantity");
    const b = buf[at++];
    value = (value << 7) | (b & 0x7f);
    if (!(b & 0x80)) break;
  }
  return { value, at };
}

export function sniffMidi(buffer) {
  if (buffer.length < 14) return null;
  if (buffer.toString("latin1", 0, 4) !== "MThd") return null;
  return {
    headerLength: buffer.readUInt32BE(4),
    format: buffer.readUInt16BE(8),
    tracks: buffer.readUInt16BE(10),
    division: buffer.readUInt16BE(12),
  };
}

const DEFAULT_US_PER_QUARTER = 500000; // 120 BPM, the value a file without a tempo event implies

/**
 * Read every track, then time it.
 *
 * Timing is done in two passes on purpose. The first collects the set-tempo events from all tracks
 * into one tick-ordered map, because in format 1 the tempo lives in a separate conductor track and a
 * reader that times notes as it walks them will have the wrong tempo for everything before it.
 */
export function parseMidi(buffer, { path = null } = {}) {
  const head = sniffMidi(buffer);
  if (!head) throw new Error("not a Standard MIDI File (no MThd header)");
  if (head.format > 2) throw new Error(`unknown MIDI format ${head.format}`);
  const ppq = head.division & 0x8000 ? null : head.division; // SMPTE division is reported, not guessed at

  const tracks = [];
  const tempoAtTick = new Map();
  let title = "";
  let at = 8 + head.headerLength;

  while (at + 8 <= buffer.length && tracks.length < head.tracks) {
    if (buffer.toString("latin1", at, at + 4) !== "MTrk") break;
    const length = buffer.readUInt32BE(at + 4);
    const end = Math.min(at + 8 + length, buffer.length);
    let p = at + 8;
    let tick = 0;
    let status = 0;
    let name = "";
    const notes = [];
    const open = new Map(); // "channel:key" -> stack of { tick, velocity }

    while (p < end) {
      const delta = midiVlq(buffer, p);
      p = delta.at;
      tick += delta.value;
      let b = buffer[p];
      if (b & 0x80) { status = b; p++; } else { b = status; }

      if (b === 0xff) {
        const meta = buffer[p++];
        const size = midiVlq(buffer, p);
        p = size.at;
        const data = buffer.subarray(p, Math.min(p + size.value, end));
        p += size.value;
        if (meta === 0x51 && data.length >= 3) {
          const us = (data[0] << 16) | (data[1] << 8) | data[2];
          if (!tempoAtTick.has(tick)) tempoAtTick.set(tick, us);
        } else if (meta === 0x03 && !name) name = data.toString("latin1");
        else if (meta === 0x2f) break;
        continue;
      }
      if (b === 0xf0 || b === 0xf7) {
        const size = midiVlq(buffer, p);
        p = size.at + size.value;
        continue;
      }

      const type = b & 0xf0;
      const channel = b & 0x0f;
      if (type === 0x90 || type === 0x80) {
        const key = buffer[p++];
        const velocity = buffer[p++];
        const slot = `${channel}:${key}`;
        if (type === 0x90 && velocity > 0) {
          const stack = open.get(slot) || [];
          stack.push({ tick, velocity });
          open.set(slot, stack);
        } else {
          const stack = open.get(slot);
          if (stack && stack.length) {
            const started = stack.pop();
            notes.push({
              tick: started.tick, note: key, ticks: Math.max(1, tick - started.tick),
              velocity: started.velocity, channel, pitch: midiNoteName(key),
            });
            if (!stack.length) open.delete(slot);
          }
        }
        continue;
      }
      p += type === 0xc0 || type === 0xd0 ? 1 : 2;
    }

    // A note left hanging still happened - the file ended without its note-off, and dropping it would
    // silently remove whatever was sounding at the end.
    for (const [slot, stack] of open) {
      const key = Number(slot.split(":")[1]);
      const channel = Number(slot.split(":")[0]);
      for (const started of stack) {
        notes.push({
          tick: started.tick, note: key, ticks: Math.max(1, tick - started.tick),
          velocity: started.velocity, channel, pitch: midiNoteName(key),
        });
      }
    }
    notes.sort((a, z) => a.tick - z.tick || a.note - z.note);

    const keys = notes.map((n) => n.note);
    tracks.push({
      name, notes, noteCount: notes.length,
      lowest: keys.length ? midiNoteName(Math.min(...keys)) : null,
      highest: keys.length ? midiNoteName(Math.max(...keys)) : null,
    });
    if (!title && name) title = name;
    at = end;
  }

  // A tick-ordered tempo map, then a piecewise conversion from ticks to seconds.
  const changeTicks = [...tempoAtTick.keys()].sort((a, z) => a - z);
  const tempoChanges = [];
  const segments = [];
  let previousTick = 0;
  let usPerQuarter = DEFAULT_US_PER_QUARTER;
  let elapsed = 0;
  for (const changeTick of changeTicks) {
    // Accumulate the elapsed time of the span that just ended using the tempo that was in force
    // across it, then switch tempo - in that order. Pushing the segment before reading the new tempo
    // would label every span after a change with the tempo of the one before it.
    if (changeTick > previousTick && ppq) {
      elapsed += ((changeTick - previousTick) * usPerQuarter) / 1e6 / ppq;
    }
    usPerQuarter = tempoAtTick.get(changeTick);
    segments.push({ fromTick: changeTick, atSeconds: elapsed, usPerQuarter });
    tempoChanges.push({
      tick: changeTick,
      atSeconds: Math.round(elapsed * 1000) / 1000,
      bpm: Math.round(60000000 / usPerQuarter),
      usPerQuarter,
    });
    previousTick = changeTick;
  }
  // Re-walk with each segment's own tempo, so the reported seconds are cumulative and correct.
  const timedSegments = [];
  let acc = 0;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const next = i + 1 < segments.length ? segments[i + 1].fromTick : Infinity;
    timedSegments.push({ fromTick: seg.fromTick, toTick: next, startSeconds: acc, usPerQuarter: seg.usPerQuarter });
    if (Number.isFinite(next) && ppq) acc += ((next - seg.fromTick) * seg.usPerQuarter) / 1e6 / ppq;
  }
  if (!timedSegments.length) {
    timedSegments.push({ fromTick: 0, toTick: Infinity, startSeconds: 0, usPerQuarter: DEFAULT_US_PER_QUARTER });
  }

  const initialUs = timedSegments[0].usPerQuarter;
  const tickToSeconds = (tick) => {
    if (!ppq) return null;
    let seg = timedSegments[0];
    for (const s of timedSegments) {
      if (tick >= s.fromTick) seg = s;
      else break;
    }
    return seg.startSeconds + ((tick - seg.fromTick) * seg.usPerQuarter) / 1e6 / ppq;
  };

  const flat = [];
  for (const track of tracks) for (const n of track.notes) flat.push(n);
  flat.sort((a, z) => a.tick - z.tick || a.note - z.note);

  const lastTick = flat.reduce((m, n) => Math.max(m, n.tick + n.ticks), 0);
  const duration = ppq ? Math.round(tickToSeconds(lastTick) * 1000) / 1000 : null;

  const pitchClassHistogram = new Array(12).fill(0);
  const heldSeconds = new Array(12).fill(0);
  for (const n of flat) {
    pitchClassHistogram[((n.note % 12) + 12) % 12] += 1;
    if (ppq) {
      const span = tickToSeconds(n.tick + n.ticks) - tickToSeconds(n.tick);
      heldSeconds[((n.note % 12) + 12) % 12] += span;
    }
  }

  return {
    path,
    format: head.format,
    formatName: head.format === 0 ? "single track" : head.format === 1 ? "simultaneous tracks" : "independent sequences",
    ppq,
    title,
    declaredTracks: head.tracks,
    tracks: tracks.filter((t) => t.noteCount),
    emptyTracks: tracks.filter((t) => !t.noteCount).map((t) => t.name),
    notes: flat.length,
    detail: flat.slice(0, 64).map((n) => ({
      at: ppq ? Math.round(tickToSeconds(n.tick) * 1000) / 1000 : null,
      tick: n.tick,
      pitch: n.pitch,
      pitchClass: ((n.note % 12) + 12) % 12,
      octave: Math.floor(n.note / 12) - 1,
      ticks: n.ticks,
      velocity: n.velocity,
      channel: n.channel,
    })),
    pitchClassHistogram,
    heldSeconds: heldSeconds.map((s) => Math.round(s * 1000) / 1000),
    lastTick,
    bars: ppq ? Math.round((lastTick / (ppq * 4)) * 100) / 100 : null,
    duration,
    tempo: {
      bpm: Math.round(60000000 / initialUs),
      usPerQuarter: initialUs,
      changes: tempoChanges,
      note: ppq ? null : "SMPTE division: ticks do not convert to seconds through a quarter note, so no tempo is reported",
    },
  };
}

export function readMidiFile(file) {
  return parseMidi(fs.readFileSync(file), { path: file });
}
