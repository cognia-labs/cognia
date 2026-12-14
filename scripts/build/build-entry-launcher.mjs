#!/usr/bin/env node

/**
 * Build `cognia-app-launcher`, the executable every Artifact App entry runs
 * (ADR-0261 §6, plan decision D1), and stage it as a Tauri external binary.
 *
 * The source is C linked only against CoreFoundation and CoreServices:
 * `crates/cognia-artifact-apps/native/macos/cognia-app-launcher.c`. It is
 * built once per prepare, universal (arm64 + x86_64) so one file serves both
 * Mac architectures, with `-Wall -Wextra -Wpedantic`, and written to
 * `src-tauri/binaries/cognia-app-launcher-<target-triple>`: the
 * `<name>-<triple>` file `bundle.externalBin` in `tauri.macos.conf.json`
 * resolves for the target being bundled. Tauri copies it to
 * `Cognia.app/Contents/MacOS/cognia-app-launcher` without the suffix, where
 * `cognia-artifact-apps` finds it next to the host executable.
 *
 * macOS only. For any other target, or on a machine that is not a Mac, the
 * script prints why and does nothing: no other platform has `.app` entries,
 * and only `tauri.macos.conf.json` lists the binary.
 *
 * `--dev` also copies the binary to `<target dir>/debug/cognia-app-launcher`.
 * Development builds stage no external binaries (`apply_dev_bundle_override`
 * in `src-tauri/build.rs`), so this is where a debug host finds it beside its
 * own executable, as it finds the Rust helpers Cargo builds there.
 *
 * Signing, for release builds. This script never signs. The linker leaves
 * an ad-hoc signature on the arm64 slice only, and the x86_64 slice is
 * unsigned (spike evidence O4); that is fine for development, because every
 * entry is re-signed ad hoc as a whole bundle when it is created (decision
 * D2). A release `tauri build` signs every external binary in
 * `Contents/MacOS` itself, the same way it signs `cognia-server`:
 * `codesign --force -s <APPLE_SIGNING_IDENTITY> --options runtime <path>`
 * (tauri-macos-sign `Keychain::sign`, with hardened runtime because
 * `bundle.macOS.hardenedRuntime` is true and the binary counts as an
 * executable), then signs and notarizes the whole `.app`. `--force` replaces
 * the linker signature and `codesign` signs every slice of a universal
 * binary: checked on 2026-12-14 with an ad-hoc identity, both slices came out
 * `flags=0x10002(adhoc,runtime)` and `codesign --verify --strict
 * --all-architectures` passed. So a release build needs nothing beyond what
 * the other external binaries already get: a Developer ID identity, hardened
 * runtime on (the default here), and notarization credentials. What is still
 * unproven is the notary's verdict on the shipped launcher (ledger X6), which
 * the P7 packaged dry run records.
 */

import { spawnSync } from "node:child_process"
import { chmodSync, copyFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { parseRustHost } from "./build-terminal-host-sidecar.mjs"

const scriptPath = fileURLToPath(import.meta.url)
const projectRoot = resolve(dirname(scriptPath), "../..")

export const ENTRY_LAUNCHER_BIN = "cognia-app-launcher"
export const ENTRY_LAUNCHER_SOURCE = join(
  "crates",
  "cognia-artifact-apps",
  "native",
  "macos",
  "cognia-app-launcher.c"
)
/** The two slices of the universal binary. */
export const ENTRY_LAUNCHER_ARCHS = ["arm64", "x86_64"]
/** The only frameworks the launcher may link (decision D1). */
export const ENTRY_LAUNCHER_FRAMEWORKS = ["CoreFoundation", "CoreServices"]

/** Whether `target` is a Mac target triple, universal included. */
export function isMacTarget(target) {
  return typeof target === "string" && target.endsWith("-apple-darwin")
}

/** Where the source is read and the staged binaries are written. */
export function entryLauncherPaths(root, target, targetDir = join(root, "target")) {
  return {
    source: join(root, ENTRY_LAUNCHER_SOURCE),
    destination: join(root, "src-tauri", "binaries", `${ENTRY_LAUNCHER_BIN}-${target}`),
    devCopy: join(targetDir, "debug", ENTRY_LAUNCHER_BIN),
  }
}

/**
 * `bundle.macOS.minimumSystemVersion` from `src-tauri/tauri.conf.json`: the
 * launcher must run wherever the host does, and no lower bound is invented
 * here.
 */
export function minimumMacosVersion(root, read = readFileSync) {
  const config = JSON.parse(read(join(root, "src-tauri", "tauri.conf.json"), "utf8"))
  const version = config?.bundle?.macOS?.minimumSystemVersion
  if (typeof version !== "string" || !/^\d+(\.\d+){0,2}$/.test(version)) {
    throw new Error("src-tauri/tauri.conf.json has no bundle.macOS.minimumSystemVersion")
  }
  return version
}

/** The exact `xcrun clang` arguments for one build. */
export function clangArguments({ source, output, minimumVersion }) {
  return [
    "clang",
    "-std=c17",
    "-Wall",
    "-Wextra",
    "-Wpedantic",
    "-Os",
    ...ENTRY_LAUNCHER_ARCHS.flatMap((arch) => ["-arch", arch]),
    `-mmacosx-version-min=${minimumVersion}`,
    ...ENTRY_LAUNCHER_FRAMEWORKS.flatMap((framework) => ["-framework", framework]),
    "-o",
    output,
    source,
  ]
}

/** The target being bundled: Tauri's, then Cargo's, then the Rust host. */
export function resolveTarget({ root, target, run }) {
  if (target) return target
  const rustc = run("rustc", ["-vV"], { cwd: root, encoding: "utf8" })
  if (rustc.status !== 0) {
    throw new Error(`rustc -vV failed: ${rustc.stderr || rustc.error || "unknown error"}`)
  }
  return parseRustHost(rustc.stdout)
}

/** Whether `destination` is newer than every input that shapes it. */
function upToDate(destination, inputs, stat) {
  let built
  try {
    built = stat(destination).mtimeMs
  } catch {
    return false
  }
  return inputs.every((input) => stat(input).mtimeMs <= built)
}

/**
 * Build and stage the launcher. Returns what it did:
 * `{ skipped: reason }`, or `{ target, destination, devCopy?, rebuilt }`.
 */
export function prepareEntryLauncher({
  root = projectRoot,
  target = process.env.TAURI_ENV_TARGET_TRIPLE ?? process.env.CARGO_BUILD_TARGET,
  targetDir = process.env.CARGO_TARGET_DIR,
  platform = process.platform,
  dev = false,
  force = false,
  run = spawnSync,
  read = readFileSync,
  stat = statSync,
  log = console.log,
} = {}) {
  const resolvedTarget = resolveTarget({ root, target, run })
  if (!isMacTarget(resolvedTarget)) {
    return { skipped: `target ${resolvedTarget} has no app entries` }
  }
  if (platform !== "darwin") {
    return { skipped: `building the macOS launcher needs a Mac, not ${platform}` }
  }

  const baseTargetDir = targetDir ? resolve(root, targetDir) : join(root, "target")
  const paths = entryLauncherPaths(root, resolvedTarget, baseTargetDir)
  const inputs = [paths.source, scriptPath, join(root, "src-tauri", "tauri.conf.json")]
  let rebuilt = false
  if (force || !upToDate(paths.destination, inputs, stat)) {
    const minimumVersion = minimumMacosVersion(root, read)
    mkdirSync(dirname(paths.destination), { recursive: true })
    // Build beside the destination and rename over it, so an interrupted
    // build never leaves a truncated binary where Tauri looks.
    const partial = `${paths.destination}.partial`
    rmSync(partial, { force: true })
    const build = run("xcrun", clangArguments({ source: paths.source, output: partial, minimumVersion }), {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "inherit", "inherit"],
    })
    if (build.status !== 0) {
      rmSync(partial, { force: true })
      throw new Error(`building ${ENTRY_LAUNCHER_BIN} failed (xcrun clang exited ${build.status ?? build.error})`)
    }
    const archs = run("lipo", ["-archs", partial], { cwd: root, encoding: "utf8" })
    const found = archs.status === 0 ? archs.stdout.trim().split(/\s+/).sort() : []
    if (found.join(" ") !== [...ENTRY_LAUNCHER_ARCHS].sort().join(" ")) {
      rmSync(partial, { force: true })
      throw new Error(`${ENTRY_LAUNCHER_BIN} is not universal: lipo reported "${found.join(" ")}"`)
    }
    chmodSync(partial, 0o755)
    renameSync(partial, paths.destination)
    rebuilt = true
  } else {
    log(`${ENTRY_LAUNCHER_BIN} is up to date: ${paths.destination}`)
  }

  const result = { target: resolvedTarget, destination: paths.destination, rebuilt }
  if (dev) {
    mkdirSync(dirname(paths.devCopy), { recursive: true })
    copyFileSync(paths.destination, paths.devCopy)
    chmodSync(paths.devCopy, 0o755)
    result.devCopy = paths.devCopy
  }
  return result
}

if (process.argv[1] && resolve(process.argv[1]) === scriptPath) {
  try {
    const result = prepareEntryLauncher({
      dev: process.argv.includes("--dev"),
      force: process.argv.includes("--force"),
    })
    if (result.skipped) {
      console.log(`Skipped ${ENTRY_LAUNCHER_BIN}: ${result.skipped}`)
    } else {
      console.log(`Prepared Artifact App entry launcher: ${result.destination}`)
      if (result.devCopy) console.log(`Development copy: ${result.devCopy}`)
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
