/**
 * GitHub marketplace source store for the CLI. The desktop persists these in
 * the `pluginMarketplaceSources` Dexie table; the CLI has no Dexie, so we mirror
 * it as a JSON file under the resolved CLI home at `.cognia/plugin-marketplace-sources.json`
 * holding `{ "sources": ["owner/repo[@ref]", ...] }`. Mirrors the synchronous,
 * graceful-default style of `plugin-state.ts`.
 */
import nodeFs from "node:fs"
import path from "node:path"

import { writeAtomicFileSync } from "../util/fs"

export interface SourcesFs {
  readFileSync: (p: string, enc?: BufferEncoding) => string
  writeFileSync: (p: string, data: string) => void
  mkdirSync: (p: string, opts?: { recursive?: boolean }) => void
}

const defaultFs: SourcesFs = {
  readFileSync: (p) => nodeFs.readFileSync(p, "utf8"),
  writeFileSync: (p, d) => writeAtomicFileSync(p, d, 0o600),
  mkdirSync: (p, o) => void nodeFs.mkdirSync(p, o),
}

function sourcesPath(home: string): string {
  return path.join(home, ".cognia", "plugin-marketplace-sources.json")
}

/** Only a missing file means "empty" for a writer or the setup wizard. */
export function loadSources(home: string, fs: SourcesFs = defaultFs, strict = true): string[] {
  const file = sourcesPath(home)
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"))
    if (
      !Array.isArray(parsed?.sources) ||
      (strict && !parsed.sources.every((s: unknown) => typeof s === "string" && s.trim()))
    ) {
      throw new Error("expected a list of repository references")
    }
    return parsed.sources.filter((s: unknown): s is string => typeof s === "string")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
    throw new Error(`Cannot read ${file}. Check permissions and JSON before editing sources.`, {
      cause: error,
    })
  }
}

/** Preserve the graceful default for legacy read-only callers. */
export function readSources(home: string, fs: SourcesFs = defaultFs): string[] {
  try {
    return loadSources(home, fs, false)
  } catch {
    return []
  }
}

function writeSources(home: string, sources: string[], fs: SourcesFs): void {
  fs.mkdirSync(path.join(home, ".cognia"), { recursive: true })
  fs.writeFileSync(sourcesPath(home), JSON.stringify({ sources }, null, 2))
}

/** Add a source (deduped, trimmed). Returns the resulting list. */
export function addSource(home: string, repoRef: string, fs: SourcesFs = defaultFs): string[] {
  const ref = repoRef.trim()
  const current = loadSources(home, fs)
  if (!ref || current.includes(ref)) return current
  const next = [...current, ref]
  writeSources(home, next, fs)
  return next
}

/** Remove a source. Returns the resulting list. */
export function removeSource(home: string, repoRef: string, fs: SourcesFs = defaultFs): string[] {
  const next = loadSources(home, fs).filter((s) => s !== repoRef)
  writeSources(home, next, fs)
  return next
}
