// `which`-style PATH lookup, with simulated-platform support for tests.

import { existsSync } from "node:fs"
import path from "node:path"
import { spawnInProcessSandbox as spawn } from "./exec.ts"

export interface PathLookupOptions {
  platform?: NodeJS.Platform
  /** The PATH value to search; defaults to the process PATH. */
  pathVar?: string
  /** The Windows PATHEXT value; defaults to the process PATHEXT. */
  pathext?: string
  exists?: (candidate: string) => boolean
}

/**
 * `which`-style lookup honoring `PATHEXT` on Windows when `name` has no
 * extension (so a bare `pwsh` matches `pwsh.exe`). Returns the matched leaf
 * (`name + ext`) on a hit, else null. All inputs are injectable for tests.
 */
export function findOnPathSync(name: string, opts: PathLookupOptions = {}): string | null {
  const platform = opts.platform ?? process.platform
  const isWin = platform === "win32"
  const pathVar = opts.pathVar ?? process.env.PATH ?? ""
  if (!pathVar) return null
  const exists = opts.exists ?? existsSync
  // Use platform-correct path semantics from the `platform` opt, not the host's
  // — `path.join`/`extname` are host-bound, which would break simulated-platform
  // unit tests (and, in theory, a non-native runner).
  const p = isWin ? path.win32 : path.posix
  const sep = isWin ? ";" : ":"
  const hasExt = p.extname(name) !== ""
  const exts =
    isWin && !hasExt
      ? (opts.pathext ?? process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM")
          .split(";")
          .filter((s) => s.length > 0)
      : [""]
  for (const dir of pathVar.split(sep)) {
    if (!dir) continue
    for (const ext of exts) {
      if (exists(p.join(dir, name + ext))) return name + ext
    }
  }
  return null
}

/**
 * Locate a binary on PATH asynchronously without blocking the event loop
 * (`where` on win32, `command -v` on POSIX, bounded by a 5s timeout).
 */
export async function lookupBinaryOnPath(name: string): Promise<string | null> {
  const [cmd, args]: [string, string[]] =
    process.platform === "win32" ? ["where", [name]] : ["sh", ["-c", `command -v ${name}`]]
  const child = await spawn(cmd, args, { windowsHide: true })
  return new Promise<string | null>((resolve) => {
    let settled = false
    const finish = (val: string | null) => {
      if (!settled) {
        settled = true
        resolve(val)
      }
    }
    let out = ""
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        /* already gone */
      }
      finish(null)
    }, 5_000)
    child.stdout?.on("data", (chunk: Buffer | string) => {
      out += chunk
    })
    child.on("error", () => {
      clearTimeout(timer)
      finish(null)
    })
    child.on("close", (code: number | null) => {
      clearTimeout(timer)
      if (code === 0) {
        const first = out.split(/\r?\n/).find((l) => l.trim().length > 0)
        if (first && existsSync(first.trim())) return finish(first.trim())
      }
      finish(null)
    })
  })
}
