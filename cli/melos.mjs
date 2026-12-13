#!/usr/bin/env node
// melos analyze - the batch entry point, for a caller that is not the host.
//
// The registered tool is right for a question about one file. It is wrong for a directory: a tool
// call goes through the host, comes back as text for a reader, and has no place to put a thousand
// results. This command takes the same analysis and writes JSON, so a learner can hold a corpus in
// its hands instead of one piece at a time.
//
// Three decisions worth stating, because each one could quietly be the other way:
//
// 1. What to walk is decided by extension, what a file *is* is still decided by its bytes. A
//    directory has to be filtered by something, and a name is the only cheap thing on offer; but
//    dispatch stays on sniff(), so a renamed .xm is still read as an XM and a .wav that is really a
//    MIDI is still read as MIDI. The two answers are allowed to disagree, and the report says which.
//
// 2. There is no --jobs. The kernel is single-threaded C and dsp.js starts it with spawnSync, so
//    running two at once on one machine trades a clear number for a contended one. A 154-second
//    piece costs about 3 s here, which is 2 % of real time; a hundred pieces is five minutes. That
//    is a cost a caller can plan around, and planning around it is better than a flag that makes
//    the per-file timings mean something different depending on what else was running.
//
// 3. A directory that matches nothing is an error, not an empty success. The wrong-directory failure
//    has no symptom: the run finishes, the count is zero, and nobody reads it. So the ext filter is
//    named in the message, and the exit code is non-zero.
//
// Usage:
//   node cli/melos.mjs <path> [more paths ...] [--op report] [--ext .wav,.flac] [--limit 200]
//                      [--out results.json]
import fs from "node:fs";
import path from "node:path";
import { analyseFile, DEFAULT_OPTIONS, OPS } from "../lib/report.mjs";

const DEFAULT_EXT = [
  ".wav", ".wave", ".aif", ".aiff", ".aifc", ".flac", ".mp3", ".ogg", ".opus", ".m4a", ".aac",
  ".mod", ".xm", ".it", ".s3m", ".mid", ".midi",
];

const USAGE = `melos analyze - analyse a file, or every file under a directory.

  node cli/melos.mjs <path> [more paths ...]

  --op <name>       which part of the analysis to write (${OPS.join(", ")}). Default: report
  --ext <.a,.b>     extensions to walk when a path is a directory. Default: ${DEFAULT_EXT.join(" ")}
  --limit <n>       stop after n files (default: no limit)
  --out <file>      write the JSON here instead of stdout
  --chord <sec>     chord window (default 0.6)
  --section <sec>   section block (default 2)
  --threshold <n>   section novelty threshold (default 0.3)
  --quiet           do not print the per-file progress line to stderr
  --help            this text
`;

function parseArgs(argv) {
  const args = { paths: [], op: "report", ext: null, limit: Infinity, out: null, quiet: false, options: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === "--help" || a === "-h") { args.help = true; continue; }
    if (a === "--op") { args.op = next(); continue; }
    if (a === "--ext") {
      args.ext = next().split(",").map((e) => (e.startsWith(".") ? e : `.${e}`).toLowerCase()).filter(Boolean);
      continue;
    }
    if (a === "--limit") {
      const n = Number(next());
      if (!Number.isFinite(n) || n < 1) throw new Error("--limit needs a positive number");
      args.limit = Math.floor(n);
      continue;
    }
    if (a === "--out") { args.out = next(); continue; }
    if (a === "--chord") { args.options.chordWindowSec = Number(next()); continue; }
    if (a === "--section") { args.options.windowSec = Number(next()); continue; }
    if (a === "--threshold") { args.options.threshold = Number(next()); continue; }
    if (a === "--quiet") { args.quiet = true; continue; }
    if (a.startsWith("-")) throw new Error(`unknown flag ${a}`);
    args.paths.push(a);
  }
  return args;
}

/** Every regular file under a directory, sorted so two runs of the same corpus agree. */
function walk(dir, exts, limit, found = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    throw new Error(`cannot read directory ${dir}: ${err.message}`);
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const e of entries) {
    if (found.length >= limit) return found;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      walk(full, exts, limit, found);
    } else if (e.isFile() && exts.includes(path.extname(e.name).toLowerCase())) {
      found.push(full);
    }
  }
  return found;
}

function collect(paths, exts, limit) {
  const files = [];
  for (const p of paths) {
    let st;
    try {
      st = fs.statSync(p);
    } catch {
      throw new Error(`no such path: ${p}`);
    }
    if (st.isDirectory()) {
      const before = files.length;
      walk(p, exts, limit - files.length, files);
      if (files.length === before) {
        throw new Error(
          `nothing under ${p} matches ${exts.join(" ")}, so this run would have measured an empty corpus.` +
          ` Pass --ext to widen it if the files are there under other extensions.`,
        );
      }
    } else {
      files.push(p);
    }
    if (files.length >= limit) break;
  }
  if (files.length === 0) throw new Error("no files to analyse");
  return files.slice(0, limit);
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err.message}\n\n${USAGE}`);
    return 2;
  }
  if (args.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (!OPS.includes(args.op)) {
    process.stderr.write(`unknown op "${args.op}": expected one of ${OPS.join(", ")}\n`);
    return 2;
  }
  if (args.paths.length === 0) {
    process.stderr.write(`no path given\n\n${USAGE}`);
    return 2;
  }

  let files;
  try {
    files = collect(args.paths, args.ext ?? DEFAULT_EXT, args.limit);
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    return 1;
  }

  const startedAt = new Date().toISOString();
  const t0 = process.hrtime.bigint();
  const results = [];
  let ok = 0;
  let failed = 0;

  for (const file of files) {
    const each = process.hrtime.bigint();
    try {
      const report = analyseFile(file, { op: args.op, options: args.options });
      const ms = Number(process.hrtime.bigint() - each) / 1e6;
      results.push({ file, ok: true, ms: Math.round(ms), ...report });
      ok++;
      if (!args.quiet) process.stderr.write(`ok   ${file} (${Math.round(ms)} ms)\n`);
    } catch (err) {
      const ms = Number(process.hrtime.bigint() - each) / 1e6;
      results.push({ file, ok: false, ms: Math.round(ms), error: err.message });
      failed++;
      // A refusal is data. One unreadable file in a folder of four hundred must not end the run,
      // and it must not be dropped from the count either.
      if (!args.quiet) process.stderr.write(`fail ${file}: ${err.message}\n`);
    }
  }

  const totalMs = Math.round(Number(process.hrtime.bigint() - t0) / 1e6);
  const payload = {
    tool: "melos",
    version: 1,
    op: args.op,
    startedAt,
    ms: totalMs,
    files: results.length,
    ok,
    failed,
    settings: { ...DEFAULT_OPTIONS, ...args.options },
    results,
  };
  const text = `${JSON.stringify(payload, null, 2)}\n`;

  if (args.out) {
    fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
    fs.writeFileSync(args.out, text);
    process.stderr.write(`${results.length} file(s), ${ok} ok, ${failed} failed, ${totalMs} ms -> ${args.out}\n`);
  } else {
    process.stdout.write(text);
  }
  // A run where everything was refused is a failure of the run, not a result with zero rows.
  return ok === 0 ? 1 : 0;
}

process.exitCode = main();
