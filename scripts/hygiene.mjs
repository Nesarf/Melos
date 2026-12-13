// Repository hygiene: the rules that are about the repository rather than about the code.
//
// Each rule here exists because a real mistake got through once, and each one is written down where
// it caught it rather than only in a review comment:
//
//   drive letters     check.mjs defaulted its sample to a path under D:/, so a public repository
//                     carried one machine's directory layout
//   large files       git add picked up 11.3 MB of analysis dumps that the tests regenerate
//   forgotten dirs    vendor/ holds reference clones whose licences are not this repository's
//   credential names  a file called .env or id_rsa is never committed on purpose
//
// A rule that is not run is a rule nobody keeps, so this runs in CI as well as by hand. It reads
// only what git tracks: a file that is ignored is not this script's business, which is what makes
// vendor/ and bin/ a one-line rule instead of an exception list.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MAX_BYTES = 1024 * 1024;

const failures = [];
const pass = (label, ok, detail) => {
  if (ok) console.log(`  ok    ${label}${detail ? `  (${detail})` : ""}`);
  else { console.log(`  FAIL  ${label}${detail ? `  (${detail})` : ""}`); failures.push(label); }
};

// -z because a path may contain a newline and a newline-separated listing would split it.
const listing = spawnSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
if (listing.status !== 0) {
  console.error("melos hygiene: git ls-files failed - this check needs a git checkout");
  process.exit(2);
}
const tracked = listing.stdout.split("\0").filter(Boolean);

console.log("melos hygiene\n");
console.log(`  note  ${tracked.length} tracked files`);

// A drive letter is two conditions away from a false positive, and both were found by running this
// on the repository rather than by reasoning about it:
//
//   1. it must not continue a word, so the `s:/` inside `https://` is a URL scheme rather than a
//      drive;
//   2. it must be followed by something that looks like the start of a path, because a document
//      has to be able to quote `s:/` on its own - the earlier form of this rule flagged the very
//      README line that explains it.
//
// Both conditions make the rule narrower than the careless version, not wider: `D:/music` matches
// on both, and a rule that only ever cries wolf is a rule that gets switched off.
const DRIVE = /(?<![\w])[A-Za-z]:[\\/]\w/;
const TEXTUAL = /\.(mjs|js|json|md|yml|yaml|c|h|txt|patch)$/i;

const offenders = [];
for (const relative of tracked) {
  if (!TEXTUAL.test(relative)) continue;
  const text = fs.readFileSync(path.join(ROOT, relative), "utf8");
  text.split(/\r?\n/).forEach((line, index) => {
    if (DRIVE.test(line)) offenders.push(`${relative}:${index + 1}`);
  });
}
pass("no tracked file names an absolute path on someone's disk", offenders.length === 0, offenders.slice(0, 5).join(", "));

// These are ignored in .gitignore as well. Checking the tracked set catches the one case the ignore
// file cannot: a file that was added before the rule existed, or added with -f.
const FORGOTTEN = ["vendor/", "bin/", "node_modules/"];
const forgotten = tracked.filter((relative) => FORGOTTEN.some((prefix) => relative.startsWith(prefix)));
pass("no reference clone, build product or dependency tree is tracked", forgotten.length === 0, forgotten.slice(0, 5).join(", "));

const tooBig = [];
for (const relative of tracked) {
  const stat = fs.statSync(path.join(ROOT, relative));
  if (stat.size > MAX_BYTES) tooBig.push(`${relative} (${Math.round(stat.size / 1024)} KiB)`);
}
pass(`no tracked file is over ${MAX_BYTES / 1024} KiB`, tooBig.length === 0, tooBig.slice(0, 5).join(", "));

const CREDENTIAL = /(^|\/)(\.env(\..*)?|id_rsa|id_ed25519|\.npmrc|\.netrc|.*\.(pem|pfx|p12|keystore))$/i;
const credential = tracked.filter((relative) => CREDENTIAL.test(relative));
pass("no credential-shaped file is tracked", credential.length === 0, credential.slice(0, 5).join(", "));

console.log("");
if (failures.length) {
  console.log(`${failures.length} hygiene rule(s) failed: ${failures.join("; ")}`);
  process.exit(1);
}
console.log("hygiene clean");
