// melos - music-theory analysis for DeepSeek Harness.
//
// One tool, because one question is being asked: what is this piece made of. The answer is assembled
// from two layers that stay separate on purpose - a C kernel that measures samples, and this package
// that decides what the measurements mean. See native/melos.c for the first and lib/theory.mjs for
// why the second cannot be a chroma average.
import { create as createAnalyze } from "./tools/analyze.js";

const name = "melos";

// The tool registers into the host's tool table and needs nothing else from it.
const inject = ["tools"];

function apply(ctx, config) {
  const settings = config && typeof config === "object" ? config : {};
  ctx.tools.register(createAnalyze(ctx, settings));
}

export { name, inject, apply };
