// Native history scans use a dedicated confined read-only command.
// Picker imports supply contents directly and never touch the filesystem.

import { isDescendant, joinPath } from "@/lib/agents/instructions/paths"
import { isTauri } from "@/lib/platform/detect"
import { mapBounded } from "./pacing"
import type { SessionFs } from "./types"

type HistoryFsResults = {
  readText: { kind: "text"; content: string }
  readBlobBase64: { kind: "blob"; base64: string }
  readDir: { kind: "directory"; entries: Array<{ name: string; isFile?: boolean }> }
  stat: { kind: "stat"; exists: boolean; size: number; isFile: boolean }
}

async function readNativeHistory<K extends keyof HistoryFsResults>(
  operation: K,
  path: string
): Promise<HistoryFsResults[K]> {
  const { invoke } = await import("@tauri-apps/api/core")
  const result = await invoke<HistoryFsResults[K]>("session_import_fs", { operation, path })
  const expected = {
    readText: "text",
    readBlobBase64: "blob",
    readDir: "directory",
    stat: "stat",
  }[operation]
  if (result.kind !== expected)
    throw new Error(`Unexpected history filesystem response: ${result.kind}`)
  return result
}

/**
 * Check whether a native-resume working directory (`cwd`) exists on disk.
 *
 * Uses the dedicated local-UI `session_resume_cwd_exists` Tauri command on
 * desktop because ordinary project repositories live outside `session_import_fs`'s
 * confined agent history roots (`~/.codex/sessions`, etc.).
 */
export async function checkResumeCwdExists(path: string): Promise<boolean> {
  if (isTauri()) {
    const { invoke } = await import("@tauri-apps/api/core")
    return invoke<boolean>("session_resume_cwd_exists", { path })
  }
  const { exists } = await import("@/lib/file/file-operations")
  return exists(path)
}

/** Read-only native history access. Picker contents bypass this adapter. */
export function realSessionFs(): SessionFs {
  return {
    async exists(path) {
      if (isTauri()) return (await readNativeHistory("stat", path)).exists
      const { exists } = await import("@/lib/file/file-operations")
      return exists(path)
    },
    async readDir(path) {
      if (isTauri())
        return (await readNativeHistory("readDir", path)).entries.map((entry) => entry.name)
      const { readDir } = await import("@/lib/file/file-operations")
      return readDir(path)
    },
    async readDirEntries(path) {
      if (isTauri()) return (await readNativeHistory("readDir", path)).entries
      const { readDirEntries } = await import("@/lib/file/file-operations")
      return readDirEntries(path)
    },
    async stat(path) {
      if (isTauri()) {
        const result = await readNativeHistory("stat", path)
        if (!result.exists) throw new Error(`History path does not exist: ${path}`)
        return { size: result.size, isFile: result.isFile }
      }
      const { statFile } = await import("@/lib/file/file-operations")
      const s = await statFile(path)
      return { size: s.size, isFile: s.isFile }
    },
    async readTextFile(path) {
      if (isTauri()) return (await readNativeHistory("readText", path)).content
      const { readTextFile } = await import("@/lib/file/file-operations")
      return readTextFile(path)
    },
    async readBlobBase64(path) {
      try {
        if (isTauri()) return (await readNativeHistory("readBlobBase64", path)).base64
        const ops = (await import("@/lib/file/file-operations")) as {
          readBinaryFile?: (target: string) => Promise<Uint8Array>
        }
        if (typeof ops.readBinaryFile !== "function") return null
        const bytes = await ops.readBinaryFile(path)
        let binary = ""
        for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]!)
        return typeof btoa === "function" ? btoa(binary) : Buffer.from(bytes).toString("base64")
      } catch {
        return null
      }
    },
  }
}

const failedReads = new WeakMap<SessionFs, Set<string>>()

/**
 * The same filesystem, remembering every path it failed to read.
 *
 * Adapters keep listing past a locked file or an unreadable directory, so the
 * list they return looks the same whether a session was deleted or only could
 * not be read. Recording the failure here covers every adapter, plugin ones
 * included, whatever each does with the error.
 */
export function recordFailedReads(fs: SessionFs): SessionFs {
  if (failedReads.has(fs)) return fs
  const failed = new Set<string>()
  const recorded =
    <T>(read: (path: string) => Promise<T>) =>
    async (path: string): Promise<T> => {
      try {
        const value = await read(path)
        failed.delete(path)
        return value
      } catch (error) {
        failed.add(path)
        throw error
      }
    }
  const recording: SessionFs = {
    exists: (path) => fs.exists(path),
    readDir: recorded((path) => fs.readDir(path)),
    stat: recorded((path) => fs.stat(path)),
    readTextFile: recorded((path) => fs.readTextFile(path)),
    ...(fs.readDirEntries ? { readDirEntries: recorded((path) => fs.readDirEntries!(path)) } : {}),
    ...(fs.readBlobBase64 ? { readBlobBase64: (path) => fs.readBlobBase64!(path) } : {}),
  }
  failedReads.set(recording, failed)
  return recording
}

/**
 * What a scan of `roots` through {@link recordFailedReads} did not see.
 * `unread` paths are there and could not be read. `missing` ones are not: a
 * root on a drive that is not mounted, a dangling link, a file deleted while
 * the scan ran.
 */
export async function unseenPaths(
  fs: SessionFs,
  roots: readonly string[]
): Promise<{ unread: string[]; missing: string[] }> {
  const unread: string[] = []
  const missing: string[] = []
  const failed = failedReads.get(fs) ?? new Set<string>()
  for (const path of new Set([...roots, ...failed])) {
    if (!roots.some((root) => root && isDescendant(root, path))) continue
    // The desktop reader refuses to look outside its history roots, which some
    // sources watch and never read (OpenCode's data directory).
    const exists = await fs.exists(path).catch(() => true)
    if (!exists) missing.push(path)
    else if (failed.has(path)) unread.push(path)
  }
  return { unread, missing }
}

/**
 * How deep {@link walkFiles} descends before giving up on a branch.
 *
 * The deepest real layout any source uses is Codex's `sessions/YYYY/MM/DD/` —
 * three levels below the root. 12 leaves a very wide margin while still being a
 * hard stop: a symlink loop inside a watched agent directory (`~/.claude` ->
 * `~`, a self-referential `node_modules`) would otherwise recurse until the
 * scan blew the stack, on a path the user cannot see and did not choose.
 */
const MAX_WALK_DEPTH = 12

/**
 * In-flight stat/readDir IPC calls during a walk. Eight lanes cut the
 * date-nested Codex tree's serial round-trips roughly eight-fold while
 * keeping nested recursion fan-out bounded (each level still caps its own).
 */
const WALK_IPC_LANES = 8

/**
 * Recursively list every file path under `dir` whose full path satisfies
 * `predicate`. Tolerant of unreadable subdirectories (skips them;
 * {@link recordFailedReads} remembers which), and bounded by
 * {@link MAX_WALK_DEPTH}. Used by the date-nested Codex scan and the flat
 * Claude Code scan alike.
 *
 * The predicate receives the full path, not the basename: suffix predicates
 * (`.jsonl`, `.md`) behave identically either way, but predicates that scope
 * by directory segment (`/teams/`, `/tasks/<name>/`) only work on full paths —
 * claude-code's `readJsonFiles` silently matched nothing when the argument
 * was the basename.
 */
export async function walkFiles(
  fs: SessionFs,
  dir: string,
  predicate: (path: string) => boolean,
  depth = 0
): Promise<string[]> {
  const out: string[] = []
  if (depth > MAX_WALK_DEPTH) return out
  // `readDirEntries` reports each entry's type for free — the real fs gets it
  // from the native history reader — so the desktop walk costs one IPC per
  // DIRECTORY instead of one per ENTRY. Fakes/other implementations that only
  // have `readDir` fall back to the per-entry `stat` path below.
  let entries: Array<{ name: string; isFile?: boolean }>
  try {
    entries = fs.readDirEntries
      ? await fs.readDirEntries(dir)
      : (await fs.readDir(dir)).map((name) => ({ name }))
  } catch {
    return out
  }
  // Stats and subdirectory descents run over bounded lanes: every stat/readDir
  // is a Tauri IPC, so a serial walk pays one round-trip per directory — the
  // date-nested Codex tree (sessions/YYYY/MM/DD) has hundreds. Order matches
  // the old serial walk (mapBounded preserves input order).
  const nested = await mapBounded(entries, WALK_IPC_LANES, async (entry) => {
    const full = joinPath(dir, entry.name)
    let isFile = entry.isFile
    if (isFile === undefined) {
      try {
        isFile = (await fs.stat(full)).isFile
      } catch {
        return null
      }
    }
    if (isFile) return predicate(full) ? [full] : null
    return walkFiles(fs, full, predicate, depth + 1)
  })
  for (const files of nested) {
    if (files) out.push(...files)
  }
  return out
}
