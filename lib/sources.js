// Deciding what a file is before deciding what to do with it.
//
// The extension is not the answer. A `.wav` that is really an mp3, a `.mp3` that is really a FLAC -
// both happen, and the analysis will fail in a confusing place if the dispatcher trusts the name.
// So the first twelve bytes decide, and the extension is only a tie-breaker when the header says
// nothing useful.
//
// Formats that are not PCM RIFF WAVE go through ffmpeg into a temporary mono 16-bit WAV. That is a
// deliberate dependency: writing a decoder for mp3, AAC, FLAC, Ogg and Musepack inside the C kernel
// would cost far more than it buys, and ffmpeg is already on this machine. What it costs is a
// statement of honesty - the analysis then describes the decoded PCM, not the original file.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isModSignature } from "./trackers/mod.mjs";
import { XM_MAGIC } from "./trackers/xm.mjs";

const TRACKER_EXTS = new Set([".xm", ".mod", ".s3m", ".it", ".stm", ".stk", ".bem", ".digi", ".mtm", ".669"]);
const MIDI_EXTS = new Set([".mid", ".midi", ".rmi", ".smf"]);

function head(file, count = 12) {
  // "r", not "rb": the b is a C stdio convention, and Node's fs rejects it outright.
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(count);
    const read = fs.readSync(fd, buf, 0, count, 0);
    return buf.subarray(0, read);
  } finally {
    fs.closeSync(fd);
  }
}

/** What the bytes say this file is. Never throws: an unknown header is a result, not an error. */
export function sniff(file) {
  const h = head(file, 16);
  const ascii = (start, len) => h.subarray(start, start + len).toString("latin1");
  if (h.length >= 12 && ascii(0, 4) === "RIFF" && ascii(8, 4) === "WAVE") return "wav";
  if (h.length >= 12 && ascii(0, 4) === "FORM" && (ascii(8, 4) === "AIFF" || ascii(8, 4) === "AIFC")) return "aiff";
  if (h.length >= 4 && ascii(0, 4) === "fLaC") return "flac";
  if (h.length >= 3 && ascii(0, 3) === "ID3") return "mp3";
  if (h.length >= 2 && h[0] === 0xff && (h[1] & 0xe0) === 0xe0) return "mpeg-audio";
  if (h.length >= 4 && ascii(0, 4) === "OggS") return "ogg";
  if (h.length >= 12 && ascii(0, 4) === "MThd") return "midi";
  if (h.length >= 17 && ascii(0, 17) === "Extended Module: ") return "xm";
  if (h.length >= 4 && (ascii(0, 4) === "IMPM" || ascii(0, 4) === "SCRM" || ascii(0, 4) === "MMD0")) return "mod";
  if (h.length >= 4 && ascii(0, 4) === "SCRM") return "s3m";
  if (h.length >= 4 && ascii(0, 4) === "IMPM") return "it";
  return "unknown";
}

export function ffmpegPath() {
  const fromPath = process.env.MELOS_FFMPEG;
  if (fromPath && fs.existsSync(fromPath)) return fromPath;
  const probe = spawnSync(process.platform === "win32" ? "where" : "which", ["ffmpeg"], { encoding: "utf8" });
  const found = String(probe.stdout || "").trim().split(/\r?\n/)[0];
  if (probe.status === 0 && found) return found;
  return null;
}

function transcode(input, ffmpeg) {
  const out = path.join(os.tmpdir(), `melos-src-${process.pid}-${Date.now()}.wav`);
  const args = [
    "-hide_banner", "-loglevel", "error", "-y",
    "-i", input,
    "-ac", "1", "-ar", "44100", "-c:a", "pcm_s16le",
    out,
  ];
  const result = spawnSync(ffmpeg, args, { encoding: "utf8", timeout: 600000, windowsHide: true });
  if (result.error) throw new Error(`ffmpeg could not be started: ${result.error.message}`);
  if (result.status !== 0) {
    const detail = String(result.stderr || "").trim().split(/\r?\n/).filter(Boolean).pop() ?? `exit ${result.status}`;
    try { fs.unlinkSync(out); } catch { /* nothing was written */ }
    throw new Error(`ffmpeg could not decode this file: ${detail}`);
  }
  return out;
}

/**
 * A 31-instrument MOD has no magic at offset 0 - its signature sits at offset 1080 - so this reads
 * exactly four bytes at that offset instead of loading a file that may be megabytes long.
 */
function hasModSignature(file) {
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(4);
    const read = fs.readSync(fd, buf, 0, 4, 1080);
    return read === 4 && isModSignature(buf.toString("latin1"));
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * An XM does have a magic at offset 0, so this reads only its length rather than the whole file.
 */
function hasXmMagic(file) {
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(XM_MAGIC.length);
    const read = fs.readSync(fd, buf, 0, XM_MAGIC.length, 0);
    return read === XM_MAGIC.length && buf.toString("latin1") === XM_MAGIC;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Resolve a path into something the analyser can read, or explain why it cannot.
 *
 * `cleanup` is returned for the caller to run in a finally block. A transcoded file is the caller's
 * to delete; a file that was already a WAV is not, and `cleanup` is null so nobody deletes the
 * user's own recording by accident.
 */
export function resolveInput(input, { ffmpeg = ffmpegPath() } = {}) {
  const abs = path.resolve(input);
  if (!fs.existsSync(abs)) throw new Error(`no such file: ${abs}`);
  const stat = fs.statSync(abs);
  if (stat.isDirectory()) throw new Error(`that is a directory, not a file: ${abs}`);

  const kind = sniff(abs);
  const ext = path.extname(abs).toLowerCase();

  // Checked before the generic tracker branch, because a MOD is the one tracker format whose
  // signature is not at the start of the file.
  if (kind === "wav") {
    return { kind: "wav", source: abs, wav: abs, cleanup: null, transcoded: false, note: "PCM RIFF WAVE read directly" };
  }
  if (kind === "aiff") {
    // The C kernel reads AIFF/AIFC itself now, so this does not go through ffmpeg: the PCM is already
    // there, and the only difference from WAV is byte order and the 80-bit sample-rate field.
    return { kind: "aiff", source: abs, wav: abs, cleanup: null, transcoded: false, note: "PCM AIFF/AIFC read directly" };
  }
  if (hasModSignature(abs)) {
    return { kind: "mod", source: abs, wav: null, cleanup: null, transcoded: false, note: "ProTracker MOD - read as pattern data, not as audio" };
  }
  if (hasXmMagic(abs)) {
    return { kind: "xm", source: abs, wav: null, cleanup: null, transcoded: false, note: "FastTracker II XM - read as pattern data, not as audio" };
  }
  if (kind === "midi" || MIDI_EXTS.has(ext)) {
    return { kind: "midi", source: abs, wav: null, cleanup: null, transcoded: false, note: "Standard MIDI File - read as notes, not as audio" };
  }
  if (TRACKER_EXTS.has(ext) || kind === "xm" || kind === "mod" || kind === "it" || kind === "s3m") {
    return { kind: "tracker", source: abs, wav: null, cleanup: null, transcoded: false, note: "tracker module - read as pattern data, not as audio" };
  }
  if (!ffmpeg) {
    throw new Error(`this file is ${kind}, and ffmpeg was not found: set MELOS_FFMPEG or put ffmpeg on PATH`);
  }
  const wav = transcode(abs, ffmpeg);
  return {
    kind: "audio",
    source: abs,
    wav,
    cleanup: () => { try { fs.unlinkSync(wav); } catch { /* the temp file can stay */ } },
    transcoded: true,
    note: `${kind} decoded by ffmpeg to 44100 Hz mono 16-bit WAV for analysis`,
  };
}
