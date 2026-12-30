// Ships the Visual C++ runtime with a third-party Windows program that imports it.
// A program we build can link it statically instead; a prebuilt one cannot.
//
// The DLLs come from Visual Studio's redistributable directory, found the way Tauri
// finds it for `bundleVCRuntime`: the newest version of the newest installation, or
// `VCTOOLS_REDIST_DIR` (the directory that holds the versions) when that is set.

import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"

import { visualCppRuntimeLibraries } from "./windows-imports.mjs"

const REDIST_COMPONENT = "Microsoft.VisualStudio.Component.VC.Redist.14.Latest"

/** Node's architecture names, and the directories Visual Studio uses for them. */
const ARCH_DIRECTORIES = { x64: "x64", arm64: "arm64", ia32: "x86" }

function redistDirectory(env, run) {
  if (env.VCTOOLS_REDIST_DIR) return env.VCTOOLS_REDIST_DIR
  // The one place the Visual Studio installer puts it, whatever is installed.
  const vswhere = path.join(
    env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)",
    "Microsoft Visual Studio/Installer/vswhere.exe"
  )
  const { stdout } = run(
    vswhere,
    ["-latest", "-prerelease", "-products", "*", "-requires", REDIST_COMPONENT, "-property", "installationPath", "-utf8"],
    { encoding: "utf8", windowsHide: true }
  )
  const installation = stdout?.trim()
  if (!installation) {
    throw new Error(
      `the Visual C++ runtime was not found: install the Visual Studio component ${REDIST_COMPONENT}, ` +
        "or set VCTOOLS_REDIST_DIR to a copy of its VC/Redist/MSVC directory"
    )
  }
  return path.join(installation, "VC/Redist/MSVC")
}

/** The directory with the runtime DLLs for one architecture. */
export function visualCppRuntimeDirectory(arch, { env = process.env, run = spawnSync } = {}) {
  const redist = redistDirectory(env, run)
  const [version] = fs
    .readdirSync(redist)
    .filter((name) => /^\d+(?:\.\d+)+$/.test(name))
    .sort((a, b) => b.localeCompare(a, "en", { numeric: true }))
  const libraries = path.join(redist, version ?? "", ARCH_DIRECTORIES[arch] ?? arch)
  const runtime =
    version && fs.existsSync(libraries)
      ? fs.readdirSync(libraries).find((name) => /^Microsoft\.VC\d+\.CRT$/i.test(name))
      : undefined
  if (!runtime) throw new Error(`no Visual C++ runtime for ${arch} in ${redist}`)
  return path.join(libraries, runtime)
}

/** Copies the runtime DLLs `program` imports, and the ones those import, into `outDir`. */
export function stageVisualCppRuntime(
  program,
  { outDir = path.dirname(program), arch = process.arch, ...lookup } = {}
) {
  const staged = new Map()
  const queue = [program]
  let source
  for (const file of queue) {
    for (const library of visualCppRuntimeLibraries(fs.readFileSync(file))) {
      const name = library.toLowerCase()
      if (staged.has(name)) continue
      source ??= visualCppRuntimeDirectory(arch, lookup)
      const destination = path.join(outDir, name)
      fs.copyFileSync(path.join(source, name), destination)
      staged.set(name, destination)
      queue.push(destination)
    }
  }
  return [...staged.values()]
}
