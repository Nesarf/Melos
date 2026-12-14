// Load the dump a reader test was pointed at, or say why it is not being run.
//
// Five of the thirteen suites in test/ read a melos-analyse dump from their argument, and dumps are
// not committed, so on a fresh clone they have nothing to read. Until this file existed all five
// called readFileSync(undefined) at that point and died inside node:fs - measured, all five on the
// same throw, node:fs:482 getValidatedPath. A stack trace is worse than not running: it reads as a
// broken suite rather than as a suite nobody handed its input, and the first question it invites is
// "what broke", which is the wrong question. scripts/check.mjs already answers the same situation by
// naming the skipped half and exiting zero, and the convention written down for it is exactly that a
// skipped half is not a pass.
//
// So this says which half was skipped and why. What it deliberately does not do is go looking for a
// dump: a test that quietly substituted some other file's dump would report on the wrong music while
// still claiming to have checked something, which is the failure mode the whole suite exists for.
import fs from "node:fs";

export function loadDump(what) {
  const file = process.argv[2];
  if (!file) {
    console.log(`skipping ${what}: no dump given`);
    console.log("pass a melos-analyse dump as the first argument to read it");
    process.exit(0);
  }
  if (!fs.existsSync(file)) {
    console.log(`skipping ${what}: no such file: ${file}`);
    process.exit(0);
  }
  return { file, dump: JSON.parse(fs.readFileSync(file, "utf8")) };
}
