// AIFF support, checked the only way that proves anything: the same signal in two containers.
//
// A WAV and an AIFF carrying identical samples differ in byte order and in how the sample rate is
// written, and nothing else. So the analyser must return identical numbers for both. If the kernel
// read big-endian PCM as little-endian, every sample would be wrong and the chroma would land
// somewhere else entirely - a silent failure that no "does it parse" check would catch.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { analyse } from "../lib/dsp.js";
import { sniff, resolveInput } from "../lib/sources.js";

const failures = [];
const check = (label, ok, detail) => {
  if (ok) console.log(`  ok    ${label}${detail ? `  (${detail})` : ""}`);
  else { console.log(`  FAIL  ${label}${detail ? `  (${detail})` : ""}`); failures.push(label); }
};

const RATE = 44100;
const SECONDS = 2;
const FRAMES = RATE * SECONDS;
const CHANNELS = 1;

// A signal with real harmonic content: three partials a fifth and an octave apart, so the chroma has
// something to disagree about if the byte order is wrong.
function samples() {
  const out = new Int16Array(FRAMES);
  for (let i = 0; i < FRAMES; i++) {
    const t = i / RATE;
    const v = 0.4 * Math.sin(2 * Math.PI * 261.63 * t)
            + 0.25 * Math.sin(2 * Math.PI * 392.00 * t)
            + 0.15 * Math.sin(2 * Math.PI * 523.25 * t);
    out[i] = Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
  }
  return out;
}

function chunk(id, body) {
  // Both RIFF and FORM pad every chunk to an even length.
  const pad = body.length & 1 ? Buffer.from([0]) : Buffer.alloc(0);
  const head = Buffer.alloc(8);
  head.write(id, 0, "latin1");
  head.writeUInt32LE(body.length + pad.length, 4); // patched per container below
  return Buffer.concat([head, body, pad]);
}

// The sample values stay as numbers; each container writes them in its own byte order, so the only
// difference between the two files is the thing this test is about.
function pcmBytes(values, littleEndian) {
  const buf = Buffer.alloc(values.length * 2);
  for (let i = 0; i < values.length; i++) {
    if (littleEndian) buf.writeInt16LE(values[i], i * 2);
    else buf.writeInt16BE(values[i], i * 2);
  }
  return buf;
}

function buildWav(values) {
  const pcm = pcmBytes(values, true);
  const fmt = Buffer.alloc(16);
  fmt.writeUInt16LE(1, 0);          // PCM
  fmt.writeUInt16LE(CHANNELS, 2);
  fmt.writeUInt32LE(RATE, 4);
  fmt.writeUInt32LE(RATE * CHANNELS * 2, 8);
  fmt.writeUInt16LE(CHANNELS * 2, 12);
  fmt.writeUInt16LE(16, 14);

  const fmtChunk = Buffer.alloc(8 + 16);
  fmtChunk.write("fmt ", 0, "latin1");
  fmtChunk.writeUInt32LE(16, 4);
  fmt.copy(fmtChunk, 8);

  const dataChunk = Buffer.alloc(8 + pcm.length);
  dataChunk.write("data", 0, "latin1");
  dataChunk.writeUInt32LE(pcm.length, 4);
  pcm.copy(dataChunk, 8);

  const body = Buffer.concat([Buffer.from("WAVE", "latin1"), fmtChunk, dataChunk]);
  const head = Buffer.alloc(8);
  head.write("RIFF", 0, "latin1");
  head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body]);
}

// An 80-bit IEEE extended float, which is how AIFF writes a sample rate. 44100 comes out as
// 40 0E AC 44 00 00 00 00 00 00, and getting this wrong shifts the whole analysis band.
function ext80(value) {
  const buf = Buffer.alloc(10);
  let v = BigInt(Math.round(value));
  let exp = 0;
  while (v < (1n << 63n)) { v <<= 1n; exp -= 1; }      // normalise into [2^63, 2^64)
  while (v >= (1n << 64n)) { v >>= 1n; exp += 1; }
  buf.writeUInt16BE(16383 + 63 + exp, 0);
  buf.writeBigUInt64BE(v, 2);
  return buf;
}

function beChunk(id, body) {
  const pad = body.length & 1 ? Buffer.from([0]) : Buffer.alloc(0);
  const head = Buffer.alloc(8);
  head.write(id, 0, "latin1");
  head.writeUInt32BE(body.length, 4);
  return Buffer.concat([head, body, pad]);
}

function buildAiff(values) {
  const pcm = pcmBytes(values, false);
  const comm = Buffer.alloc(18);
  comm.writeUInt16BE(CHANNELS, 0);
  comm.writeUInt32BE(FRAMES, 2);
  comm.writeUInt16BE(16, 6);           // bits per sample
  ext80(RATE).copy(comm, 8);

  const ssndBody = Buffer.alloc(8 + pcm.length);
  ssndBody.writeUInt32BE(0, 0);        // offset
  ssndBody.writeUInt32BE(0, 4);        // block size
  pcm.copy(ssndBody, 8);

  const body = Buffer.concat([
    Buffer.from("AIFF", "latin1"),
    beChunk("COMM", comm),
    beChunk("SSND", ssndBody),
  ]);
  const head = Buffer.alloc(8);
  head.write("FORM", 0, "latin1");
  head.writeUInt32BE(body.length, 4);
  return Buffer.concat([head, body]);
}

console.log("aiff");

const pcm = samples();
const tmpDir = os.tmpdir();
const wavPath = path.join(tmpDir, `melos-aiff-${process.pid}.wav`);
const aiffPath = path.join(tmpDir, `melos-aiff-${process.pid}.aiff`);
fs.writeFileSync(wavPath, buildWav(pcm));
fs.writeFileSync(aiffPath, buildAiff(pcm));

try {
  // The dispatcher has to see an AIFF as PCM it can read itself, not as something for ffmpeg.
  check("the dispatcher recognises an AIFF", sniff(aiffPath) === "aiff", sniff(aiffPath));
  const resolved = resolveInput(aiffPath);
  check("an AIFF is read directly", resolved.kind === "aiff" && resolved.transcoded === false,
    `${resolved.kind}, transcoded ${resolved.transcoded}`);
  check("a WAV is still read directly", resolveInput(wavPath).kind === "wav");

  const fromWav = analyse(wavPath, {});
  let fromAiff = null;
  let aiffError = null;
  try { fromAiff = analyse(aiffPath, {}); } catch (e) { aiffError = e; }
  check("the kernel reads an AIFF at all", fromAiff !== null, aiffError?.message);

  if (fromAiff) {
    // The header facts first: a misread sample rate would put the band in the wrong place, and a
    // misread frame count would shorten the file.
    check("sample rate survives the 80-bit field", fromAiff.sampleRate === RATE, String(fromAiff.sampleRate));
    check("channel count is read", fromAiff.channels === CHANNELS, String(fromAiff.channels));
    check("duration matches the WAV", Math.abs(fromAiff.durationSec - fromWav.durationSec) < 1e-9,
      `${fromAiff.durationSec} s against ${fromWav.durationSec} s`);
    check("frame count matches the WAV", fromAiff.analysisFrames === fromWav.analysisFrames,
      `${fromAiff.analysisFrames} against ${fromWav.analysisFrames}`);

    // The real test: the measurements themselves. Byte order is not a parsing detail here - it is
    // every sample, so a wrong read shows up as a completely different spectrum.
    let maxChromaDelta = 0;
    let maxRmsDelta = 0;
    for (let f = 0; f < fromWav.analysisFrames; f++) {
      maxRmsDelta = Math.max(maxRmsDelta, Math.abs(fromWav.rms[f] - fromAiff.rms[f]));
      for (let pc = 0; pc < 12; pc++) {
        maxChromaDelta = Math.max(maxChromaDelta, Math.abs(fromWav.chroma[f][pc] - fromAiff.chroma[f][pc]));
      }
    }
    check("every RMS frame is identical", maxRmsDelta < 1e-12, `max delta ${maxRmsDelta}`);
    check("every chroma value is identical", maxChromaDelta < 1e-12, `max delta ${maxChromaDelta}`);

    // And the analysis is not trivially zero on both sides, which would make the comparison above
    // pass for the wrong reason.
    const energy = fromAiff.rms.reduce((a, b) => a + b, 0);
    check("the AIFF analysis has real energy", energy > 0.01, energy.toFixed(4));
    const chromaTotal = fromAiff.chroma.reduce((a, row) => a + row.reduce((x, y) => x + y, 0), 0);
    check("the AIFF chroma is not empty", chromaTotal > 0, chromaTotal.toFixed(3));
  } else {
    failures.push("the kernel reads an AIFF at all");
  }

  // A file that is not PCM must still be refused by the kernel rather than read as silence.
  const junk = path.join(tmpDir, `melos-aiff-${process.pid}.bin`);
  fs.writeFileSync(junk, Buffer.from("not audio at all, really not"));
  let refused = null;
  try { analyse(junk, {}); } catch (e) { refused = e; }
  check("a non-PCM file is refused by the kernel", refused !== null && /not a PCM file/.test(refused.message),
    refused?.message?.slice(0, 80));
  try { fs.unlinkSync(junk); } catch { /* nothing to clean */ }
} finally {
  try { fs.unlinkSync(wavPath); } catch { /* nothing to clean */ }
  try { fs.unlinkSync(aiffPath); } catch { /* nothing to clean */ }
}

console.log("");
if (failures.length) {
  console.log(`${failures.length} check(s) failed: ${failures.join("; ")}`);
  process.exit(1);
}
console.log("all checks passed");
