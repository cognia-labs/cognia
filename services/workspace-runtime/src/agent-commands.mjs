/**
 * Discovery and PATH resolution for bundled agent binaries inside the workspace runtime container.
 */

import { constants } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"

/**
 * Where a deployment stages the agent bundle (ADR-0183) for this runtime:
 * the same `/cognia` injection root a sandbox gets, because the bundle's
 * shims name its Node by that absolute path. The runtime image carries no
 * agent CLI of its own; without a staged bundle only commands the image
 * happens to have resolve.
 */
export const AGENT_BUNDLE_ROOT = "/cognia"

const LIBC_TREES = ["glibc", "musl"]

/**
 * The staged bundle, or `null` when none is: its release, the libc tree that
 * was staged, the directories agents reach it through, and the commands it
 * offers for that libc (from its manifest).
 */
export async function readAgentBundle(root = AGENT_BUNDLE_ROOT) {
  let manifest
  try {
    manifest = JSON.parse(await fs.readFile(path.join(root, "bundle-manifest.json"), "utf8"))
  } catch {
    return null
  }
  let libc = null
  for (const candidate of LIBC_TREES) {
    if (await isDirectory(path.join(root, candidate, "bin"))) {
      libc = candidate
      break
    }
  }
  if (!libc) return null
  const runtimes = Array.isArray(manifest?.runtimes) ? manifest.runtimes : []
  const commands = [
    ...new Set(
      runtimes
        .filter((runtime) => Array.isArray(runtime?.libc) && runtime.libc.includes(libc))
        .flatMap((runtime) => (Array.isArray(runtime.commands) ? runtime.commands : []))
        .map((command) => command?.name)
        .filter((name) => typeof name === "string" && name !== "")
    ),
  ].sort()
  return {
    root,
    releaseTag: typeof manifest?.releaseTag === "string" ? manifest.releaseTag : null,
    libc,
    bin: [path.join(root, libc, "bin"), path.join(root, "common", "bin")],
    commands,
  }
}

/** `basePath` with the bundle's directories first, so its CLIs win. */
export function withBundlePath(bundle, basePath) {
  if (!bundle) return basePath
  const rest = (basePath ?? "").split(path.delimiter).filter((entry) => entry !== "")
  return [...bundle.bin, ...rest.filter((entry) => !bundle.bin.includes(entry))].join(
    path.delimiter
  )
}

/**
 * The executable `command` would start, looked up the way `spawn` without a
 * shell does: a name with a slash relative to `cwd`, a bare name along
 * `envPath`. `null` when nothing executable answers. Nothing is run.
 */
export async function resolveCommand(command, { envPath = "", cwd = process.cwd() } = {}) {
  if (typeof command !== "string" || command === "" || command.includes("\0")) return null
  if (command.includes("/")) {
    const candidate = path.resolve(cwd, command)
    return (await isExecutableFile(candidate)) ? candidate : null
  }
  for (const directory of envPath.split(path.delimiter)) {
    if (!directory || !path.isAbsolute(directory)) continue
    const candidate = path.join(directory, command)
    if (await isExecutableFile(candidate)) return candidate
  }
  return null
}

async function isDirectory(candidate) {
  try {
    return (await fs.stat(candidate)).isDirectory()
  } catch {
    return false
  }
}

async function isExecutableFile(candidate) {
  try {
    const stat = await fs.stat(candidate)
    if (!stat.isFile()) return false
    await fs.access(candidate, constants.X_OK)
    return true
  } catch {
    return false
  }
}
