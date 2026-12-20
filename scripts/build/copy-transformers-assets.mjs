#!/usr/bin/env node
// Stage the same ONNX build that Transformers.js imports. Desktop CSP allows
// first-party workers and WASM, and the runtime must work offline after setup.
import { constants, copyFileSync, mkdirSync } from "node:fs"
import { createRequire } from "node:module"

const requireRuntime = createRequire(
  new URL("../../packages/transformers-runtime/package.json", import.meta.url)
)
const requireTransformers = createRequire(requireRuntime.resolve("@huggingface/transformers"))
const output = new URL("../../public/transformers/", import.meta.url)
mkdirSync(output, { recursive: true })

// Transformers.js chooses the non-asyncify pair for older Safari without WebGPU.
for (const variant of ["", ".asyncify"]) {
  for (const extension of ["mjs", "wasm"]) {
    const name = `ort-wasm-simd-threaded${variant}.${extension}`
    copyFileSync(
      requireTransformers.resolve(`onnxruntime-web/${name}`),
      new URL(name, output),
      constants.COPYFILE_FICLONE
    )
  }
}
