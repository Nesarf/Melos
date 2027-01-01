// Compile the analyser.
//
// The kernel is C and the host is Node, so the build step is one clang invocation and nothing else:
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

// 2026-12-31: gcc is no longer looked for. clang is the compiler; MELOS_CC overrides it.
// On Windows the standalone LLVM install's clang is also accepted, and the target is
// x86_64-w64-windows-gnu (this machine has MinGW's C runtime and headers, but no MSVC ones).
const programFiles = process.env.ProgramFiles
  || (process.env.SystemDrive ? path.join(process.env.SystemDrive, "Program Files") : null);
const COMPILERS = [
  process.env.MELOS_CC,
  "clang",
  process.platform === "win32" && programFiles
    ? path.join(programFiles, "LLVM", "bin", "clang.exe")
    : null,
].filter(Boolean);

function firstOnPath(names) {
  for (const name of names) {
    if (path.isAbsolute(name)) {
      if (fs.existsSync(name)) return { name: path.basename(name), path: name };
      continue;
    }
    const probe = spawnSync(process.platform === "win32" ? "where" : "which", [name], { encoding: "utf8" });
    const found = String(probe.stdout || "").trim().split(/\r?\n/)[0];
    if (probe.status === 0 && found) return { name, path: found };
  }
  return null;
}

const compiler = firstOnPath(COMPILERS);
if (!compiler) {
  console.error("melos: no C compiler found (looked for clang on PATH and in Program Files; MELOS_CC overrides)");
  process.exit(1);
}
if (!fs.existsSync(SOURCE)) {
  console.error(`melos: the kernel source is missing: ${SOURCE}`);
  process.exit(1);
}
fs.mkdirSync(path.dirname(OUT), { recursive: true });

// -O2 because the transform is the whole cost of an analysis; -std=c11 because the code says so;
// -lm because the maths library is not linked by default on every toolchain.
const target = process.platform === "win32" && /clang/i.test(path.basename(compiler.path))
  ? ["--target=x86_64-w64-windows-gnu"]
  : [];
const args = [...target, "-O2", "-std=c11", "-Wall", "-Wextra", "-o", OUT, SOURCE, "-lm"];
const result = spawnSync(compiler.path, args, { cwd: ROOT, encoding: "utf8" });
if (result.stdout) process.stdout.write(result.stdout);
if (result.stderr) process.stderr.write(result.stderr);
if (result.status !== 0) {
  console.error(`melos: ${compiler.name} failed with exit ${result.status}`);
  process.exit(result.status ?? 1);
}
const size = fs.statSync(OUT).size;
console.log(`melos: built ${path.relative(ROOT, OUT)} with ${compiler.name} (${size} bytes)`);
