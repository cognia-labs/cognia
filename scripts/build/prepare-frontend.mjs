#!/usr/bin/env node

import { execa } from "execa"

// Each producer writes its own public/ subtree, generated catalog or bundle.
// Keep the mobile lease and staging order in prepare-mobile.mjs.
export const frontendAssets = [
  "build-workflow-app-embed.mjs",
  "download-cubism-core.mjs",
  "copy-monaco-assets.mjs",
  "build-artifact-runtime.mjs",
  "copy-ocr-assets.mjs",
  "copy-transformers-assets.mjs",
  "build-builtin-skills.mjs",
  "build-support-docs.mjs",
]

export async function prepareDev(
  run = (script) => execa(process.execPath, [`scripts/build/${script}`], { stdio: "inherit" })
) {
  await run("gen-module-registry.mjs")
  // Drain siblings even on failure so no producer races a subsequent retry.
  const results = await Promise.allSettled(frontendAssets.map((script) => run(script)))
  for (const result of results) {
    if (result.status === "rejected") throw result.reason
  }
}

if (import.meta.main) await prepareDev()
