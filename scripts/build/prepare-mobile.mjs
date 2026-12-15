#!/usr/bin/env node

import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { execa } from "execa"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..")

// Reuse the frontend resource producers from prebuild. Native sidecars, browser
// binaries and desktop plugin staging are not consumed by Capacitor, so the
// plugin artifact set is staged as `MOBILE_STAGING`: without its desktop
// section or mobile-blocked built-ins, exactly as the wrapped compiler later
// re-stages it. Frontend workspace packages resolve to source through
// tsconfig paths.
export async function prepareMobile(
  run = (command, args) => execa(command, args, { cwd: root, stdio: "inherit" })
) {
  for (const [script, ...args] of [
    // A live Web watcher owns shared public/ and generated catalogs. Fail
    // before changing even the workflow embed, then use a separate checkout.
    ["stage-plugin-artifacts.mjs", "--mobile"],
    ["gen-module-registry.mjs"],
    ["build-workflow-app-embed.mjs"],
    ["download-cubism-core.mjs"],
    ["copy-monaco-assets.mjs"],
    ["build-artifact-runtime.mjs"],
    ["copy-ocr-assets.mjs"],
    ["build-builtin-skills.mjs"],
    ["build-support-docs.mjs"],
    // Serwist is off for Capacitor and writes no worker, so a `public/sw.js`
    // here is a web build's, naming chunks this export will not have. The
    // export copies `public/` verbatim; drop it first.
    ["sw-precache-policy.mjs", "prune", "public"],
  ]) {
    await run(process.execPath, [`scripts/build/${script}`, ...args])
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  prepareMobile().catch((error) => {
    console.error(`[mobile:prepare] ${error.message}`)
    process.exitCode = 1
  })
}
