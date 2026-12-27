/**
 * Drives the {@link createCheckpointStore} shadow-backup store from the turn
 * lifecycle so `/rewind` has checkpoints to restore.
 *
 * Model: a checkpoint represents the state *before* a turn. Its `userTurns` is
 * the persisted conversation boundary read at the turn's prompt (`beginTurn`),
 * and its file shadows are the original bytes recorded the first time that turn
 * mutates each file (`onToolCall`, `onPreMutationFrame`). The turn's segment is
 * committed when the turn ends (`commit`); listing never commits, so looking at
 * the checkpoints mid-turn leaves the running turn's capture whole.
 *
 * Pure-ish: the store fs + clock are injected, so it unit-tests without disk.
 */
import path from "node:path"

import {
  createCheckpointStore,
  type Checkpoint,
  type CheckpointFs,
  type CheckpointStore,
  type PreMutationSnapshot,
} from "./checkpoint-store"
import { FILE_PATH_KEYS, firstStringRaw } from "../format/tools"
import { bareToolName } from "../markdown/diff"
import { MUTATING_TOOLS } from "./pre-tool-seam"

export interface CheckpointCaptureDeps {
  home: string
  /** Resolve the live session id at call time (it can change on /clear, /resume,
   * and is minted by the session itself — so it's read lazily, not baked in). */
  getSessionId: () => string
  fs: CheckpointFs
  /** Injectable store (defaults to a real one over `fs`). */
  store?: CheckpointStore
  /** Clock for checkpoint timestamps (injected for deterministic tests). */
  now?: () => number
  /** Override the mutating-tool set (defaults to {@link MUTATING_TOOLS}). */
  mutating?: Set<string>
}

export interface CheckpointCapture {
  /**
   * Prompt boundary: start tracking this turn. `userTurns` is how many user
   * entries the session transcript held before this turn's prompt.
   */
  beginTurn(userTurns: number, label: string): number | undefined
  /** A tool is about to run; snapshot the target file if the tool mutates it. */
  onToolCall(toolName: string, input: unknown): void
  /**
   * The sidecar's `file_pre_mutation` frame: the bytes it read after the gate
   * allowed a call and before the tool ran. Authoritative over `onToolCall`.
   */
  onPreMutationFrame(frame: unknown): void
  /** The turn ended: commit its segment. A no-op when no turn is open. */
  commit(): void
  /** The current session's committed checkpoints, newest-first. */
  list(): Checkpoint[]
  /** The underlying store (for restore). */
  readonly fs: CheckpointFs
  readonly store: CheckpointStore
}

/** Pull a file path out of a tool's input (Edit/Write/… use `file_path`). */
function filePathOf(input: unknown): string | null {
  if (!input || typeof input !== "object") return null
  return firstStringRaw(input as Record<string, unknown>, FILE_PATH_KEYS) ?? null
}

/**
 * Decode a sidecar `file_pre_mutation` frame (see
 * `sidecar/src/tools/middleware/file-checkpoint.ts`). Malformed entries are
 * dropped; a frame for another session is the caller's to filter.
 */
export function preMutationSnapshotsOf(frame: unknown): PreMutationSnapshot[] {
  if (!frame || typeof frame !== "object") return []
  const { type, entries } = frame as { type?: unknown; entries?: unknown }
  if (type !== "file_pre_mutation" || !Array.isArray(entries)) return []
  const out: PreMutationSnapshot[] = []
  for (const raw of entries) {
    if (!raw || typeof raw !== "object") continue
    const entry = raw as Record<string, unknown>
    const absPath = entry.path
    const before = entry.before
    if (typeof absPath !== "string" || !path.isAbsolute(absPath)) continue
    if (before !== "file" && before !== "absent" && before !== "directory") continue
    const omitted = entry.omitted
    if (omitted === "too-large" || omitted === "unreadable" || omitted === "outside-workspace") {
      out.push({ absPath, before, omitted })
      continue
    }
    if (before === "file") {
      if (typeof entry.contentBase64 !== "string") continue
      out.push({ absPath, before, content: Buffer.from(entry.contentBase64, "base64") })
      continue
    }
    out.push({ absPath, before })
  }
  return out
}

export function createCheckpointCapture(deps: CheckpointCaptureDeps): CheckpointCapture {
  const store = deps.store ?? createCheckpointStore({ home: deps.home, fs: deps.fs })
  const now = deps.now ?? (() => 0)
  const mutating = deps.mutating ?? MUTATING_TOOLS

  let openedFor: string | null = null
  /** The open turn, bound to the session it ran in. */
  let pending: { sessionId: string; userTurns: number; label: string } | null = null
  let seq = 0

  const commit = (): void => {
    if (!pending) return
    store.commitCheckpoint(pending.sessionId, {
      userTurns: pending.userTurns,
      label: pending.label,
      ts: now(),
      seq: seq++,
    })
    pending = null
  }

  // Open a fresh segment when the session changes (first use, /clear, /resume).
  // A turn still open for the previous session is committed to that session
  // first. Numbering continues after the session's committed checkpoints, so a
  // resumed session never mints a second `#N` that shadows an older one.
  const ensureOpen = (sid: string): void => {
    if (openedFor === sid) return
    commit()
    store.openSegment(sid)
    openedFor = sid
    seq = store.listCheckpoints(sid).reduce((max, cp) => Math.max(max, cp.seq + 1), 0)
  }

  return {
    fs: deps.fs,
    store,
    beginTurn(userTurns, label) {
      const sid = deps.getSessionId()
      if (!sid) return
      ensureOpen(sid)
      // A turn that never reached its end (its session was replaced mid-turn)
      // still owns what it changed.
      commit()
      pending = { sessionId: sid, userTurns, label }
      return seq
    },
    onToolCall(toolName, input) {
      // Match both raw and namespaced tool names (`mcp__cognia-tools__write_file`).
      if (!mutating.has(toolName) && !mutating.has(bareToolName(toolName))) return
      const sid = deps.getSessionId()
      if (!sid) return
      ensureOpen(sid)
      const path = filePathOf(input)
      if (path) store.recordPreMutation(sid, path)
    },
    onPreMutationFrame(frame) {
      const snapshots = preMutationSnapshotsOf(frame)
      if (snapshots.length === 0) return
      const sid = deps.getSessionId()
      if (!sid) return
      ensureOpen(sid)
      for (const snapshot of snapshots) store.recordSnapshot(sid, snapshot)
    },
    commit,
    list() {
      const sid = deps.getSessionId()
      return sid ? store.listCheckpoints(sid) : []
    },
  }
}
