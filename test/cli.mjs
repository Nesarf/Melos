// The batch command: does it walk what it says it walks, count what it counted, and refuse an empty
// corpus instead of reporting a successful run over nothing.
//
// The WAV writer here is a second copy of what test/aiff.mjs already has, on purpose. That one is
// built on its own samples()/pcmBytes() pair and three constants, and lifting it out would mean a
// change to this test also edits a suite that judges the kernel's AIFF path. A duplicate that cannot
// break somebody else's judgement is cheaper than a shared helper that can.
//
// What is being judged is the command, not the analysis: the count, the exit code, the refusal, the
// shape of the JSON. That a 2-second WAV comes out with the right key is the kernel's business and
// is held by check.mjs against the real sample.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(ROOT, "cli", "melos.mjs");
const RATE = 44100;
const CHANNELS = 1;

/** A 16-bit mono WAV. A tone with a click every half second, so flux has something to autocorrelate. */
function writeWav(file, { seconds = 2, freq = 261.63 } = {}) {
  const frames = Math.round(seconds * RATE);
  const pcm = Buffer.alloc(frames * 2);
  for (let i = 0; i < frames; i++) {
    const t = i / RATE;
    let v = Math.sin(2 * Math.PI * freq * t) * 0.3;
    if (t % 0.5 < 0.02) v += 0.45;
    const s = Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
    pcm.writeInt16LE(s, i * 2);
  }
  const fmt = Buffer.alloc(16);
  fmt.writeUInt16LE(1, 0);                       // PCM
  fmt.writeUInt16LE(CHANNELS, 2);
  fmt.writeUInt32LE(RATE, 4);
  fmt.writeUInt32LE(RATE * CHANNELS * 2, 8);     // byte rate
  fmt.writeUInt16LE(CHANNELS * 2, 12);           // block align
  fmt.writeUInt16LE(16, 14);                     // bits
  const fmtChunk = Buffer.concat([Buffer.from("fmt ", "latin1"), Buffer.alloc(4), fmt]);
  fmtChunk.writeUInt32LE(16, 4);
  const dataChunk = Buffer.concat([Buffer.from("data", "latin1"), Buffer.alloc(4), pcm]);
  dataChunk.writeUInt32LE(pcm.length, 4);
  const body = Buffer.concat([Buffer.from("WAVE", "latin1"), fmtChunk, dataChunk]);
  const head = Buffer.concat([Buffer.from("RIFF", "latin1"), Buffer.alloc(4)]);
  head.writeUInt32LE(body.length, 4);
  fs.writeFileSync(file, Buffer.concat([head, body]));
}

function runCli(args, opts = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    cwd: ROOT,
    timeout: 120000,
    windowsHide: true,
    ...opts,
  });
  return { code: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", error: r.error };
}

let failed = 0;
function check(name, ok, detail) {
  if (ok) console.log(`  ok    ${name}${detail === undefined ? "" : `  (${detail})`}`);
  else { console.log(`  FAIL  ${name}${detail === undefined ? "" : `  (${detail})`}`); failed++; }
}

console.log("cli");

const work = fs.mkdtempSync(path.join(os.tmpdir(), "melos-cli-"));
const sub = path.join(work, "nested");
fs.mkdirSync(sub, { recursive: true });
const a = path.join(work, "a.wav");
const b = path.join(sub, "b.wav");
const junk = path.join(work, "notes.txt");
const broken = path.join(work, "broken.wav");

writeWav(a, { seconds: 2 });
writeWav(b, { seconds: 2, freq: 329.63 });
fs.writeFileSync(junk, "this is not audio\n");
// A WAV header that promises data it does not have, which is what a truncated download looks like.
fs.writeFileSync(broken, Buffer.concat([fs.readFileSync(a).subarray(0, 44), Buffer.alloc(0)]));

try {
  // 1. One file, on stdout.
  const one = runCli([a]);
  let parsed = null;
  try { parsed = JSON.parse(one.stdout); } catch { /* reported below */ }
  check("one file exits 0", one.code === 0, `exit ${one.code}`);
  check("the result is JSON", parsed !== null, one.stdout.slice(0, 80));
  check("the payload names the tool and its version", parsed?.tool === "melos" && parsed?.version === 1,
    `${parsed?.tool} v${parsed?.version}`);
  check("one file is counted once", parsed?.files === 1 && parsed?.ok === 1 && parsed?.failed === 0,
    `files ${parsed?.files}, ok ${parsed?.ok}, failed ${parsed?.failed}`);
  check("the analysis is in the result", parsed?.results?.[0]?.readAs === "wav" && parsed?.results?.[0]?.signal?.sampleRate === RATE,
    `${parsed?.results?.[0]?.readAs}, ${parsed?.results?.[0]?.signal?.sampleRate} Hz`);
  check("the file is timed", typeof parsed?.results?.[0]?.ms === "number" && parsed.results[0].ms >= 0,
    `${parsed?.results?.[0]?.ms} ms`);

  // 2. A directory, walked recursively, with the non-audio file left alone.
  const dir = runCli([work]);
  const dirJson = JSON.parse(dir.stdout);
  const names = dirJson.results.map((r) => path.basename(r.file)).sort();
  check("a directory is walked into its subdirectories", names.includes("a.wav") && names.includes("b.wav"),
    names.join(" "));
  check("a .txt beside the audio is not analysed", !names.includes("notes.txt"), names.join(" "));
  check("the broken file is counted as a failure, not dropped", dirJson.failed === 1,
    `${dirJson.ok} ok, ${dirJson.failed} failed`);
  check("a partial failure still exits 0", dir.code === 0, `exit ${dir.code}`);

  // 3. The extension filter is named in the refusal, because a silent empty run is the failure mode.
  const empty = runCli([work, "--ext", ".nothing"]);
  check("an empty corpus exits non-zero", empty.code === 1, `exit ${empty.code}`);
  check("the refusal names the extension it looked for", empty.stderr.includes(".nothing"), empty.stderr.trim());

  // 4. --limit stops at the count asked for.
  const limited = runCli([work, "--limit", "1"]);
  const limitedJson = JSON.parse(limited.stdout);
  check("--limit 1 analyses one file", limitedJson.files === 1, `${limitedJson.files} file(s)`);

  // 5. --op returns that part and the file facts, not the whole report.
  const key = runCli([a, "--op", "key"]);
  const keyJson = JSON.parse(key.stdout);
  const r0 = keyJson.results[0];
  check("--op key carries a key and no chords block", r0.key !== undefined && r0.chords === undefined,
    `key ${r0.key?.answer}, chords ${r0.chords === undefined ? "absent" : "present"}`);
  check("--op is recorded in the payload", keyJson.op === "key", keyJson.op);

  // 6. An unknown op is a usage error, not an analysis that quietly does nothing.
  const badOp = runCli([a, "--op", "nonsense"]);
  check("an unknown op exits 2", badOp.code === 2, `exit ${badOp.code}`);
  check("the unknown op names the valid ones", badOp.stderr.includes("report") && badOp.stderr.includes("meter"),
    badOp.stderr.trim().split("\n")[0]);

  // 7. --out writes the same payload to a file and says so on stderr.
  const outFile = path.join(work, "out", "results.json");
  const toFile = runCli([a, "--out", outFile, "--quiet"]);
  check("--out exits 0", toFile.code === 0, `exit ${toFile.code}`);
  check("--out creates the directory and writes the file", fs.existsSync(outFile), outFile);
  let fromFile = null;
  try { fromFile = JSON.parse(fs.readFileSync(outFile, "utf8")); } catch { /* reported below */ }
  check("the written file is the same payload", fromFile?.files === 1 && fromFile?.ok === 1,
    `files ${fromFile?.files}`);

  // 8. A path that does not exist is an error rather than an empty result.
  const missing = runCli([path.join(work, "no-such-file.wav")]);
  check("a missing path exits 1", missing.code === 1, `exit ${missing.code}`);
  check("the missing path is named", missing.stderr.includes("no-such-file.wav"), missing.stderr.trim());

  // 9. Everything refused is a failed run, not a result with zero rows.
  const allBad = runCli([broken]);
  check("one unreadable file exits 1", allBad.code === 1, `exit ${allBad.code}`);
  const badJson = JSON.parse(allBad.stdout);
  check("the refusal is recorded with its message", badJson.failed === 1 && typeof badJson.results[0].error === "string",
    badJson.results[0].error?.slice(0, 60));
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}

if (failed > 0) {
  console.log(`\n${failed} check(s) failed`);
  process.exit(1);
}
console.log("\nall checks passed");
