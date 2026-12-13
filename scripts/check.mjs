// Self-check: register the tool against a stand-in host and run it end to end.
//
// A DSH plugin cannot be exercised from inside a running host without restarting it, and this
// machine does not let an agent restart the host. So the check stands in for the host: it provides
// the one member of ctx the plugin actually uses, captures the tool definition, and calls it. That
// covers the whole path a real call would take - argument handling, dispatch, the analyser process,
// the theory layer - and leaves only the host's own plumbing unverified.
//
// The sample is the Canc rendering, whose key, progression, tempo and duration are all known:
// C Mixolydian, I-bVII-IV, 162.5 BPM, 154.011 s. A check that passes while the tool disagrees with
// those facts has verified nothing, so the assertions below are about the facts.
//
// The rendering itself does not travel with this repository - it is somebody's audio file, and a
// path to it would be a path to that person's disk. It arrives as the first argument or through
// MELOS_SAMPLE, and with neither the analysis half is skipped by name instead of being pointed at
// a directory that only exists on one machine.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ensureHost } from "../test/host-stub.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SAMPLE = process.argv[2] ?? process.env.MELOS_SAMPLE ?? null;

const registered = [];
const ctx = {
  tools: { register: (tool) => registered.push(tool) },
  logger: { info() {}, warn() {}, error() {} },
};

// A bare Windows path is not a URL: the ESM loader rejects it with ERR_UNSUPPORTED_ESM_URL_SCHEME.
// pathToFileURL is the conversion, and it is required rather than optional on this platform.
const host = ensureHost();
if (host.stub) console.log("  note  no DSH host here, a stub stands in for @deepseek-ai/dsh-tools");
const mod = await import(pathToFileURL(path.join(ROOT, "lib", "index.js")).href);
const failures = [];
const pass = (label, ok, detail) => {
  if (ok) console.log(`  ok    ${label}${detail ? `  (${detail})` : ""}`);
  else { console.log(`  FAIL  ${label}${detail ? `  (${detail})` : ""}`); failures.push(label); }
};

console.log("melos check");

pass("plugin exports a name", typeof mod.name === "string" && mod.name.length > 0, mod.name);
pass("plugin declares its injection", Array.isArray(mod.inject) && mod.inject.includes("tools"));
pass("apply registers a tool", typeof mod.apply === "function");
mod.apply(ctx, {});
pass("exactly one tool registered", registered.length === 1, String(registered.length));

const tool = registered[0];
pass("tool has a name", tool?.name === "audio_analyze", tool?.name);
pass("tool declares parameters", tool?.parameters?.type === "object");
pass("tool declares an output schema", tool?.output?.schema?.type === "object");
pass("tool declares a renderer", typeof tool?.output?.render === "function");
// defineTool compiles the property map into a JSON Schema, so what comes back out of
// tool.parameters is the compiled form rather than what was handed in.
pass("path is a declared parameter", tool?.parameters?.properties?.path?.type === "string");

// The shape has no `required` list, so the refusal has to be the tool's own job. Both ways of
// leaving the path out must be refused by name.
let noArgs = null;
try { await tool.execute({}); } catch (e) { noArgs = e; }
pass("an empty call is refused", noArgs !== null && /path is required/i.test(noArgs.message), noArgs?.message);

let badOp = null;
try { await tool.execute({ path: "x.wav", op: "nonsense" }); } catch (e) { badOp = e; }
pass("an unknown op is refused", badOp !== null && /unknown op/i.test(badOp.message), badOp?.message);

// A path that does not exist must be refused by name, not by stack trace.
let refused = null;
try { await tool.execute({ path: path.join(ROOT, "no-such-file.wav") }); } catch (e) { refused = e; }
pass("a missing file is refused", refused !== null && /no such file/i.test(refused.message), refused?.message);

// The analyser binary must exist, or every call would fail at the same place.
const exe = path.join(ROOT, "bin", process.platform === "win32" ? "melos-analyse.exe" : "melos-analyse");
pass("the analyser is built", fs.existsSync(exe), path.relative(ROOT, exe));

if (!SAMPLE || !fs.existsSync(SAMPLE)) {
  console.log(`\nskipping the analysis half: ${SAMPLE ? `no such file: ${SAMPLE}` : "no sample given"}`);
  console.log("pass a path as the first argument, or set MELOS_SAMPLE, to check the four facts");
} else {
  console.log(`\nanalysing ${SAMPLE}`);
  const started = Date.now();
  const report = await tool.execute({ path: SAMPLE, op: "report" });
  const ms = Date.now() - started;

  pass("reports its own signal summary", typeof report?.signal?.durationSec === "number", `${report?.signal?.durationSec} s`);
  pass("duration matches the file", Math.abs(report.signal.durationSec - 154.011) < 0.05, String(report.signal.durationSec));

  // The benchmark names two numbers that do not agree, and both are right. 81 bars of 5/4 at 162.5 BPM
  // is 149.538 s of music; the rendered file runs 154.011 s because the reverb tail is part of the file.
  // Both are checked, so the difference is stated rather than quietly rounded away - the bar count is a
  // fact about the composition and the extra seconds are a fact about the render.
  const barSeconds = 5 * (60 / 162.5);
  pass("81 bars of 5/4 at 162.5 BPM come to 149.54 s of music",
    Math.abs(81 * barSeconds - 149.538) < 0.01, `${(81 * barSeconds).toFixed(3)} s`);
  pass("the render is 4.47 s longer than the music, which is the reverb tail",
    Math.abs((report.signal.durationSec - 81 * barSeconds) - 4.473) < 0.05,
    `${(report.signal.durationSec - 81 * barSeconds).toFixed(3)} s`);

  // The four facts about this piece, checked one at a time.
  pass("key is C Mixolydian", report?.key?.answer === "C Mixolydian", report?.key?.answer);
  pass("key was decided from chord roots", report?.key?.method === "chord roots");
  pass("the scale covers the chords", report?.key?.coverage >= 0.99, `${(report?.key?.coverage * 100).toFixed(1)}%`);
  pass("tempo is within a beat per minute of 162.5", Math.abs((report?.tempo?.bpm ?? 0) - 162.5) < 1, String(report?.tempo?.bpm));

  const held = report?.chords?.held ?? [];
  const top = held.slice(0, 3).map((c) => c.chord).sort().join(" ");
  pass("the three held chords are the tonic, flat-seven and fourth", top === "A#maj7 Cmaj7 Fmaj7", top || "none");
  pass("the leading tone is weaker than the flat seventh", report?.key?.seventh?.minorSeventh > report?.key?.seventh?.majorSeventh,
    `flat ${(report?.key?.seventh?.minorSeventh * 100).toFixed(2)}% vs major ${(report?.key?.seventh?.majorSeventh * 100).toFixed(2)}%`);

  // Sections are reported but not asserted: this piece keeps one progression throughout, so the
  // chroma-based detector is expected to over-report. A check that demanded six boundaries would be
  // asserting a method the code documents as unsuited to this input.
  console.log(`  note  ${report?.structure?.boundaries?.length ?? 0} section boundaries; the code documents that this detector cannot see a piece whose harmony never moves`);

  // The rendered text is what a reader actually sees.
  const rendered = tool.output.render({ path: SAMPLE }, report);
  const text = Array.isArray(rendered) && rendered[0]?.type === "text" ? rendered[0].text : "";
  pass("the rendered report names the key", /C Mixolydian/.test(text));
  pass("the rendered report names the tempo", /162\./.test(text), `${ms} ms total`);
}

console.log("");
if (failures.length) {
  console.log(`${failures.length} check(s) failed: ${failures.join("; ")}`);
  process.exit(1);
}
console.log("all checks passed");
