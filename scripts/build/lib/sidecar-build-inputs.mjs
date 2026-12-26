import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"

/**
 * Generated sidecar files the CLI bundle is made from. None is committed, so a
 * clean checkout has to produce them before esbuild can resolve the entry.
 */
export const WEBCLONE_RUNNER = "sidecar/webclone/dist/runner.js"
const PRODUCERS = ["scripts/build/build-webclone-sidecar.mjs", "scripts/build/copy-codegraph-grammars.mjs"]

/**
 * Produce them, or with `buildNothing` only say which one is missing: a build
 * on a stale leftover must not hide that a clean checkout would fail.
 */
export function prepareSidecarBuildInputs({
  root,
  buildNothing = false,
  exists = fs.existsSync,
  run = (script) => execFileSync(process.execPath, [script], { cwd: root, stdio: "inherit" }),
}) {
  if (!buildNothing) for (const script of PRODUCERS) run(path.join(root, script))
  if (!exists(path.join(root, WEBCLONE_RUNNER))) {
    throw new Error(`build-cli: missing ${WEBCLONE_RUNNER}, run pnpm sidecar:webclone:build`)
  }
}
