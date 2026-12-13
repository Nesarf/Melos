// The DSH host package is not a dependency of this repository: the host supplies it at run time,
// and node_modules is not committed. A checkout with no host - CI - cannot resolve it, so the first
// import of lib/index.js fails before a single check runs. That is what the second CI job did, with
// ERR_MODULE_NOT_FOUND as the whole story.
//
// A stub is created only when the package is genuinely absent from this checkout's node_modules.
// The stub returns the tool definition unchanged, which is enough for the dispatcher and the
// renderer - the parts of Melos these tests are about - but it is NOT evidence that the real
// defineTool accepts the schema. That verdict belongs to the host, and a run with the host present
// keeps using the real package rather than the stub.
import fs from "node:fs";
import path from "node:path";

const PACKAGE = path.join("node_modules", "@deepseek-ai", "dsh-tools");

export function ensureHost() {
  const target = path.resolve(PACKAGE);
  if (fs.existsSync(target)) return { stub: false };

  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(
    path.join(target, "package.json"),
    `${JSON.stringify({
      name: "@deepseek-ai/dsh-tools",
      version: "0.0.0-melos-test-stub",
      type: "module",
      main: "index.js",
    }, null, 2)}\n`,
  );
  fs.writeFileSync(
    path.join(target, "index.js"),
    "// Stand-in for the host package. It accepts everything and validates nothing.\n" +
      "export const defineTool = (definition) => definition;\n",
  );
  return { stub: true };
}
