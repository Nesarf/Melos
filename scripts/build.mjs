// Compile the analyser.
//
// The kernel is C and the host is Node, so the build step is one gcc invocation and nothing else:
// no node-gyp, no N-API, no prebuilt binaries per platform. If the compiler is missing the script
// says which one it looked for rather than failing with a bare exit code.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { analyserPath } from "../lib/dsp.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SOURCE = path.join(ROOT, "native", "melos.c");
const OUT = analyserPath();

const COMPILERS = process.platform === "win32"
  ? ["gcc", "clang", "cc"]
  : ["gcc", "clang", "cc"];

function firstOnPath(names) {
  for (const name of names) {
    const probe = spawnSync(process.platform === "win32" ? "where" : "which", [name], { encoding: "utf8" });
    const found = String(probe.stdout || "").trim().split(/\r?\n/)[0];
    if (probe.status === 0 && found) return { name, path: found };
  }
  return null;
}

const compiler = firstOnPath(COMPILERS);
if (!compiler) {
  console.error("melos: no C compiler found (looked for gcc, clang, cc on PATH)");
  process.exit(1);
}
if (!fs.existsSync(SOURCE)) {
  console.error(`melos: the kernel source is missing: ${SOURCE}`);
  process.exit(1);
}
fs.mkdirSync(path.dirname(OUT), { recursive: true });

// -O2 because the transform is the whole cost of an analysis; -std=c11 because the code says so;
// -lm because the maths library is not linked by default on every toolchain.
const args = ["-O2", "-std=c11", "-Wall", "-Wextra", "-o", OUT, SOURCE, "-lm"];
const result = spawnSync(compiler.path, args, { cwd: ROOT, encoding: "utf8" });
if (result.stdout) process.stdout.write(result.stdout);
if (result.stderr) process.stderr.write(result.stderr);
if (result.status !== 0) {
  console.error(`melos: ${compiler.name} failed with exit ${result.status}`);
  process.exit(result.status ?? 1);
}
const size = fs.statSync(OUT).size;
console.log(`melos: built ${path.relative(ROOT, OUT)} with ${compiler.name} (${size} bytes)`);
