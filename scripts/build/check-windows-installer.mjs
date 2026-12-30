#!/usr/bin/env node
// Check what the Windows installers are about to pack, before makensis and
// light.exe spend minutes on it. Runs as `beforeBundleCommand` in
// src-tauri/tauri.windows.conf.json.
//
// Both formats have a hard limit that they report as an unrelated failure:
//
// - NSIS keeps the uncompressed input of a solid installer in one data block
//   with signed 32-bit offsets. Past 2 GiB makensis stops with "error mmapping
//   datablock". Tauri's template always compresses solid.
// - WiX puts the input in one cabinet, which holds at most 65,535 files. Past
//   that light.exe stops with LGHT0306.
//
// The third check is for a DLL beside the program that the NSIS hooks do not
// install: the program would start here and not on the user's machine.

import fs from "node:fs"
import path from "node:path"

import { directoryBudgetProblem } from "./lib/directory-budget.mjs"

export const NSIS_HOOKS = "src-tauri/windows/installer-hooks.nsh"

/** The formats' own limits, less room for what the bundlers add: runtime DLLs, plugins, the bootstrapper. */
export const WINDOWS_INSTALLER_LIMITS = Object.freeze({
  bytes: 2 ** 31 - 64 * 1024 * 1024,
  files: 65_535 - 100,
})

/** The files `bundle.resources` and `bundle.externalBin` name, absolute, each once. */
export function installerInputs(root, target) {
  const tauriDir = path.join(root, "src-tauri")
  const { bundle } = JSON.parse(fs.readFileSync(path.join(tauriDir, "tauri.conf.json"), "utf8"))
  const files = new Set()
  for (const pattern of bundle.resources) {
    for (const entry of fs.globSync(pattern, { cwd: tauriDir, withFileTypes: true }))
      if (!entry.isDirectory()) files.add(path.join(entry.parentPath, entry.name))
  }
  for (const binary of bundle.externalBin) files.add(path.join(tauriDir, `${binary}-${target}.exe`))
  return [...files]
}

/** DLLs beside the program that no `File` line in the NSIS hooks installs. */
export function uninstalledLibraries(root, outDir) {
  const hooks = fs.readFileSync(path.join(root, NSIS_HOOKS), "utf8")
  const installed = new Set(
    [...hooks.matchAll(/^\s*File\s.*"\/oname=([^"]+)"/gm)].map(([, name]) => name.toLowerCase())
  )
  return fs
    .readdirSync(outDir)
    .filter((name) => name.toLowerCase().endsWith(".dll") && !installed.has(name.toLowerCase()))
}

export function checkWindowsInstaller({ root, target, outDir, limits = WINDOWS_INSTALLER_LIMITS }) {
  const program = path.join(outDir, "cognia-next.exe")
  const files = [program, ...installerInputs(root, target)]
  const size = { files: files.length, bytes: files.reduce((sum, file) => sum + fs.statSync(file).size, 0) }
  const problems = []
  const overBudget = directoryBudgetProblem(size, limits)
  if (overBudget) {
    problems.push(`the Windows installers cannot hold their input: ${overBudget}. Largest: ${largest(root, files)}`)
  }
  for (const name of uninstalledLibraries(root, outDir)) {
    problems.push(`${name} is beside the program, but ${NSIS_HOOKS} does not install it`)
  }
  return { ...size, problems }
}

/** The staged directories that hold the most, so the message names what grew. */
function largest(root, files) {
  const groups = new Map()
  for (const file of files) {
    const group = path.relative(root, path.dirname(file)).split(path.sep).slice(0, 4).join("/")
    const entry = groups.get(group) ?? { bytes: 0, files: 0 }
    entry.bytes += fs.statSync(file).size
    entry.files += 1
    groups.set(group, entry)
  }
  return [...groups]
    .sort(([, a], [, b]) => b.bytes - a.bytes)
    .slice(0, 3)
    .map(([name, entry]) => `${name} (${(entry.bytes / 2 ** 20).toFixed(0)} MiB, ${entry.files} files)`)
    .join(", ")
}

/** Cargo writes under the target's name only when the build was given `--target`: take the newer. */
export function programDirectory(targetRoot, target) {
  const built = [path.join(targetRoot, target, "release"), path.join(targetRoot, "release")]
    .map((dir) => ({ dir, stat: fs.statSync(path.join(dir, "cognia-next.exe"), { throwIfNoEntry: false }) }))
    .filter(({ stat }) => stat)
    .sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs)
  if (built.length === 0) throw new Error(`no cognia-next.exe under ${targetRoot}`)
  return built[0].dir
}

if (import.meta.main) {
  const root = path.resolve(import.meta.dirname, "../..")
  const target = process.env.TAURI_ENV_TARGET_TRIPLE ?? "x86_64-pc-windows-msvc"
  const targetRoot = path.resolve(root, process.env.CARGO_TARGET_DIR ?? "target")
  const { files, bytes, problems } = checkWindowsInstaller({
    root,
    target,
    outDir: programDirectory(targetRoot, target),
  })
  if (problems.length > 0) {
    console.error(problems.map((problem) => `check-windows-installer: ${problem}`).join("\n"))
    process.exit(1)
  }
  console.log(`check-windows-installer: ${files} files, ${(bytes / 2 ** 20).toFixed(0)} MiB`)
}
