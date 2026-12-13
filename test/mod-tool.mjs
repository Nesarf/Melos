// The MOD path through the tool interface, not through the parser directly.
//
// The parser test proves the format is read correctly. This one proves the tool reaches it: the
// dispatcher has to recognise a MOD from four bytes a kilobyte into the file, and the renderer has to
// produce a readable report from a result that has no `signal` at all.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { PERIOD_TABLE } from "../lib/trackers/mod.mjs";
import { ensureHost } from "./host-stub.mjs";

const SCALE = [0, 2, 4, 5, 7, 9, 10];

function buildMod() {
  const buffer = Buffer.alloc(1084 + 64 * 4 * 4);
  buffer.write("melos tool test", 0, "latin1");
  buffer[950] = 1;
  buffer[951] = 0x7f;
  buffer[952] = 0;
  buffer.write("M.K.", 1080, "latin1");
  for (let row = 0; row < 64; row++) {
    for (let ch = 0; ch < 4; ch++) {
      const o = 1084 + (row * 4 + ch) * 4;
      const period = PERIOD_TABLE[SCALE[(row * 3 + ch) % 7] + 12];
      buffer[o] = (period >> 8) & 0x0f;
      buffer[o + 1] = period & 0xff;
    }
  }
  return buffer;
}

const failures = [];
const check = (label, ok, detail) => {
  if (ok) console.log(`  ok    ${label}${detail ? `  (${detail})` : ""}`);
  else { console.log(`  FAIL  ${label}${detail ? `  (${detail})` : ""}`); failures.push(label); }
};

console.log("mod through the tool");

const host = ensureHost();
if (host.stub) console.log("  note  no DSH host here, a stub stands in for @deepseek-ai/dsh-tools");

const registered = [];
const ctx = { tools: { register: (t) => registered.push(t) }, logger: { info() {}, warn() {}, error() {} } };
// A Windows absolute path is not a URL; import() needs the file: form.
const mod = await import(pathToFileURL(path.resolve("lib/index.js")).href);
mod.apply(ctx, {});
const tool = registered[0];

const tmp = path.join(os.tmpdir(), `melos-tool-${process.pid}.mod`);
fs.writeFileSync(tmp, buildMod());
try {
  const report = await tool.execute({ path: tmp });
  check("the tool recognises the file as a MOD", report.readAs === "mod", report.readAs);
  check("the module header is reported", report.module.channels === 4 && report.module.orders === 1,
    `${report.module.channels} channels, ${report.module.orders} orders`);
  check("the title survives the round trip", report.module.title === "melos tool test", report.module.title);
  check("notes are counted", report.notes.pitched === 256, String(report.notes.pitched));
  check("tempo is the module's own, not estimated", report.tempo.bpm === 125, String(report.tempo.bpm));
  check("the tuning caveat is carried through", /not frequencies/.test(report.tuning));
  check("an audio-only op still answers", (await tool.execute({ path: tmp, op: "chroma" })).module !== undefined);

  const rendered = tool.output.render({ path: tmp }, report);
  const text = rendered[0].text;
  check("the rendered report names the format", /ProTracker MOD/.test(text));
  check("the rendered report gives a tempo", /125 BPM/.test(text));
  check("the rendered report carries the caveat", /tuning/.test(text));
} finally {
  try { fs.unlinkSync(tmp); } catch { /* nothing to clean */ }
}

console.log("");
if (failures.length) {
  console.log(`${failures.length} check(s) failed: ${failures.join("; ")}`);
  process.exit(1);
}
console.log("all checks passed");
