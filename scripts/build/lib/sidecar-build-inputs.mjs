import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"

/**
 * The generated sidecar file the CLI bundle is made from. It is not committed, so a
 * clean checkout has to produce it before esbuild can resolve the entry.
 */
export const WEBCLONE_RUNNER = "sidecar/webclone/dist/runner.js"
const PRODUCER = "scripts/build/build-webclone-sidecar.mjs"

/**
 * Produce it, or with `buildNothing` only say that it is missing: a build
 * on a stale leftover must not hide that a clean checkout would fail.
 */
export function prepareSidecarBuildInputs({
  root,
  buildNothing = false,
  exists = fs.existsSync,
  run = (script) => execFileSync(process.execPath, [script], { cwd: root, stdio: "inherit" }),
}) {
  if (!buildNothing) run(path.join(root, PRODUCER))
  if (!exists(path.join(root, WEBCLONE_RUNNER))) {
    throw new Error(`build-cli: missing ${WEBCLONE_RUNNER}, run pnpm sidecar:webclone:build`)
  }
}
