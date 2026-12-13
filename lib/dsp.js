// Calling the C kernel.
//
// The analyser is a separate process, never a library loaded into the host: the same discipline the
// rest of this machine follows for VST2 hosts. A crash or a hang in a decoder costs one tool call
// and a timeout message, not the session that asked for it.
//
// The kernel writes its result to a temporary file rather than stdout because a ten-minute piece is
// a megabyte and a half of JSON, and a pipe of that size is a worse thing to have between two
// processes than a file is.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** What the analyser stops at, and why the band stops at 1500 Hz, is documented in native/melos.c. */
export const DEFAULTS = Object.freeze({
  // 16384, and this has to agree with the kernel's own default or the one here wins silently: the
  // argument is always passed, so a difference between the two files is not a discrepancy, it is
  // this number. The arithmetic behind it is in native/melos.c - at 4096 a semitone near C3 is
  // narrower than one bin, so a pure tone's own main lobe lands on the neighbouring pitch classes.
  fftSize: 16384,
  hop: 512,
  fmin: 65.41,
  fmax: 1500,
  // The onset curve gets its own, much shorter window - see native/melos.c. Passing it explicitly
  // keeps the two numbers in one place instead of splitting the decision across two languages.
  fluxFft: 1024,
});

export function analyserPath() {
  return path.join(PLUGIN_ROOT, "bin", process.platform === "win32" ? "melos-analyse.exe" : "melos-analyse");
}

export function buildCommand() {
  const exe = path.join(PLUGIN_ROOT, "bin", process.platform === "win32" ? "melos-analyse.exe" : "melos-analyse");
  return {
    exe,
    command: process.platform === "win32"
      ? `gcc -O2 -std=c11 -o "${exe}" native/melos.c -lm`
      : `gcc -O2 -std=c11 -o "${exe}" native/melos.c -lm`,
    cwd: PLUGIN_ROOT,
  };
}

/**
 * Run the analyser over one WAV and return its parsed result.
 *
 * The temporary file is removed on both the success and the failure path. A leftover file is
 * harmless, but a tool that leaks a megabyte per call is a tool nobody leaves running.
 */
export function analyse(wavPath, options = {}) {
  const settings = { ...DEFAULTS, ...options };
  const exe = analyserPath();
  if (!fs.existsSync(exe)) {
    throw new Error(`the analyser is not built: ${exe} is missing (run: node scripts/build.mjs)`);
  }
  const out = path.join(os.tmpdir(), `melos-${process.pid}-${Date.now()}.json`);
  const args = [
    wavPath,
    out,
    "--fft", String(settings.fftSize),
    "--hop", String(settings.hop),
    "--fmin", String(settings.fmin),
    "--fmax", String(settings.fmax),
    "--flux-fft", String(settings.fluxFft),
  ];
  const result = spawnSync(exe, args, { encoding: "utf8", timeout: 300000, windowsHide: true });
  if (result.error) throw new Error(`the analyser could not be started: ${result.error.message}`);
  if (result.status !== 0) {
    const lines = String(result.stderr || result.stdout || "").trim().split(/\r?\n/).filter(Boolean);
    throw new Error(`the analyser refused this file: ${lines[lines.length - 1] ?? `exit ${result.status}`}`);
  }
  try {
    return JSON.parse(fs.readFileSync(out, "utf8"));
  } finally {
    try { fs.unlinkSync(out); } catch { /* a temp file that will not delete is not a failed analysis */ }
  }
}
