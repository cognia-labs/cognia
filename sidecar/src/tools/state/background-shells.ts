// Session-scoped registry of background shells started by `bash` with
// `run_in_background: true`. Mirrors the tracked-PID discipline in
// `../builtin/process/`: the agent can only read/kill shells IT started this session,
// and the dispatch layer calls `killAll()` at session teardown so no
// background process outlives the chat session (no orphans).
//
// Output is held in a per-shell ring buffer (≤256 KB, oldest bytes dropped);
// `read()` is a NON-destructive incremental read — it returns only the bytes
// appended since the previous poll (Claude Code's BashOutput semantics) and
// advances a cursor, so repeated polls don't re-show old output.

import { assertPatternLength, boundedRegexScan } from "../kernel/regex-scan.ts"
import { spawn } from "node:child_process"
import type { ChildProcess } from "node:child_process"
import { randomUUID } from "node:crypto"
import { trackChildProcessGroup, type ProcessGroup } from "./process-group.ts"

import { pickStreamDecoder } from "../../platform/process/console-decode.ts"

/** Max bytes of combined stdout+stderr retained per background shell. */
export const MAX_RING_BYTES = 256 * 1024

/**
 * Output tail a settlement carries into its session (ADR-0249 §2): the `bash`
 * tool's inline output budget. The host supervisor uses the same number
 * (`crates/cognia-jobs/src/limits.rs` `JOB_OUTPUT_TAIL_BYTES`).
 */
export const SETTLEMENT_TAIL_CHARS = 30_000

/**
 * How long an exited shell waits for its pipes to close before it settles. A
 * grandchild that keeps a pipe open must not hold the settlement back.
 */
export const SETTLEMENT_DRAIN_GRACE_MS = 250

/** Whether a job's end is delivered into its session (ADR-0249 §5). */
export type BackgroundNotify = "on_exit" | "none"

/** Who stopped a job that did not end on its own. */
export type BackgroundStopCause = "agent" | "person" | "owner" | "shutdown"

/**
 * Where an agent-started job or monitor reports its end (ADR-0249): the chat
 * session the agent's turn runs in, not the executor id that owns the work.
 */
export interface BackgroundDelivery {
  sessionId: string
  /** The run the executor was created for, when the send named one. */
  runId?: string | undefined
}

/**
 * One job's end, in the host supervisor's `JobExit` wire shape so a consumer
 * settles a host job and an in-process shell the same way.
 */
export interface BackgroundJobSettlement {
  jobId: string
  status: "exited" | "killed" | "interrupted" | "failed"
  exitCode: number | null
  startedAtMs: number
  endedAtMs: number
  command: string
  label?: string | undefined
  outputTail?: string | undefined
  delivery?:
    | {
        sessionId: string
        runId?: string | undefined
        notify: BackgroundNotify
        stoppedBy?: BackgroundStopCause | undefined
      }
    | undefined
}

export type BgShellStatus = "running" | "exited"

export interface BgShellEntry {
  id: string
  command: string
  child: ChildProcess
  pid: number | undefined
  /** Combined stdout+stderr ring buffer. */
  buffer: string
  bufferBytes: number
  /** Absolute byte offset of the retained log. */
  bufferStart: number
  /** Absolute byte cursor and corresponding index into the retained string. */
  cursor: number
  cursorIndex: number
  status: BgShellStatus
  exitCode: number | null
  startedAt: number
  endedAt: number | null
  cwd: string | undefined
  waiters: Set<() => void>
  label?: string | undefined
  notify: BackgroundNotify
  /** Set when a kill, not the program, ended it. */
  stoppedBy?: BackgroundStopCause | undefined
}

export interface SpawnBackgroundOptions {
  command: string
  shell: string
  shellArgs: string[]
  cwd?: string | undefined
  isWin?: boolean | undefined
  env?: NodeJS.ProcessEnv | undefined
  label?: string | null | undefined
  /** Default `on_exit`: the end is delivered into the session. */
  notify?: BackgroundNotify | undefined
}

export interface ReadOptions {
  filter?: string | undefined
  maxChars?: number | undefined
  fromOffset?: number | undefined
}

export type ReadResult =
  | {
      ok: true
      data: string
      status: BgShellStatus
      exitCode: number | null
      nextOffset?: number
      hasMore?: boolean
      truncated?: boolean
    }
  | { ok: false; reason: "not_found" }

export type KillResult = { ok: true; exitCode: number | null } | { ok: false; reason: "not_found" }

export type KillByPidResult = { matched: false } | { matched: true; ok: true; jobId: string }

export interface BgShellSummary {
  pid?: number | undefined
  id: string
  command: string
  status: BgShellStatus
  exitCode: number | null
  startedAt: number
  endedAt: number | null
  durationMs: number
  cwd: string | undefined
}

export interface BgShellRegistry {
  spawnBackground(opts: SpawnBackgroundOptions): BgShellEntry
  read(id: string, opts?: ReadOptions): ReadResult
  waitForOutput(id: string, opts?: ReadOptions & { waitMs?: number }): Promise<ReadResult>
  kill(id: string, signal?: NodeJS.Signals | number): KillResult
  killByPid(pid: number): KillByPidResult
  killAll(): Promise<void>
  hasLiveProcesses?(): boolean
  list(): BgShellSummary[]
}

/** Count codepoints, without allocating an array for the entire log. */
function prefix(text: string, limit: number) {
  if (text.length <= limit) return text
  let end = 0
  for (const char of text) {
    end += char.length
    if (--limit === 0) break
  }
  return text.slice(0, end)
}

/**
 * Both backends scan at most a ring's worth per call. A filter consumes the
 * scanned log, while an ordinary read only consumes the returned codepoints.
 * Retain only the open line across pages, never re-testing completed lines.
 */
export function createOutputScanner({ filter, maxChars }: ReadOptions) {
  const limit =
    maxChars !== undefined && Number.isFinite(maxChars)
      ? Math.max(1, Math.floor(maxChars))
      : MAX_RING_BYTES
  let regex: RegExp | undefined
  if (filter) {
    assertPatternLength(filter)
    try {
      regex = new RegExp(filter)
    } catch {
      // Invalid regular expressions historically fall back to raw output.
    }
  }
  let partial = ""
  let remaining = MAX_RING_BYTES
  let pages = 128
  return {
    get maxBytes() {
      return regex ? remaining : Math.min(limit * 4, MAX_RING_BYTES)
    },
    get exhausted() {
      return remaining <= 0 || pages <= 0
    },
    scan(text: string, hasMore = false) {
      if (!regex) {
        const data = prefix(text, limit)
        return { data, consumed: data.length, truncated: false }
      }
      remaining -= Buffer.byteLength(text)
      pages--
      const lines = (partial + text).split("\n")
      partial = lines.at(-1) ?? ""
      // A buffered continuation can complete this line before we evaluate
      // anchors like '$'. At the live tail a prompt need not end in a newline.
      const deferPartial = hasMore && remaining > 0 && pages > 0
      if (deferPartial) lines.pop()
      const matches: string[] = []
      let firstMatch = 0
      boundedRegexScan(() => {
        for (const line of lines) {
          const match = regex.exec(line)
          if (!match) continue
          if (!matches.length) firstMatch = match.index
          matches.push(line)
        }
      })
      const matched = matches.join("\n")
      let data = prefix(matched, limit)
      // Keep a late readiness marker visible when its line is longer than
      // the return budget. The caller can still look back at the full line.
      if (firstMatch && data.length < matched.length) {
        const start =
          firstMatch > 0 && /[\uDC00-\uDFFF]/.test(matched[firstMatch]!)
            ? firstMatch - 1
            : firstMatch
        data = prefix(matched.slice(start), limit)
      }
      // A match ends the scan. Leave any unexamined trailing fragment at
      // the cursor so the next call can scan that line from the beginning.
      const consumed = data && deferPartial ? text.length - partial.length : text.length
      return { data, consumed, truncated: data.length < matched.length }
    },
  }
}

/** Create a fresh per-session background-shell registry. */
export function createBgShellRegistry({
  groupProofSupported = process.platform !== "win32",
  delivery,
  onSettled,
}: {
  groupProofSupported?: boolean
  /** The session agent-started shells report into; absent, nothing is reported. */
  delivery?: BackgroundDelivery | undefined
  /** Called once per shell when it ends, for a session with a delivery. */
  onSettled?: ((settlement: BackgroundJobSettlement) => void) | undefined
} = {}): BgShellRegistry {
  const shells = new Map<string, BgShellEntry>()
  let proofUnavailable = false
  const groups = new Map<string, ProcessGroup>()
  let closing = false
  let disposing: Promise<void> | undefined

  function spawnBackground({
    command,
    shell,
    shellArgs,
    cwd,
    isWin,
    env,
    label,
    notify = "on_exit",
  }: SpawnBackgroundOptions): BgShellEntry {
    if (closing) throw new Error("background shell registry is closing")
    const id = randomUUID()
    const child = spawn(shell, shellArgs, {
      cwd,
      // `env` carries the PowerShell-scrubbed environment when bash.ts supplies
      // it; undefined (legacy callers / tests) inherits the parent process env.
      ...(env ? { env } : {}),
      windowsHide: true,
      detached: process.platform !== "win32",
      windowsVerbatimArguments: Boolean(isWin),
      stdio: ["ignore", "pipe", "pipe"],
    })
    const entry: BgShellEntry = {
      id,
      command,
      child,
      pid: child.pid,
      buffer: "",
      bufferBytes: 0,
      bufferStart: 0,
      cursor: 0,
      cursorIndex: 0,
      status: "running",
      exitCode: null,
      startedAt: Date.now(),
      endedAt: null,
      cwd,
      waiters: new Set(),
      ...(label ? { label } : {}),
      notify,
    }
    groups.set(id, trackChildProcessGroup(child, groupProofSupported))
    if (!groupProofSupported) proofUnavailable = true
    const notifyWaiters = () => {
      for (const wake of [...entry.waiters]) wake()
    }
    // Decode bytes auto-detecting the console encoding (UTF-8, or the OEM code
    // page on Windows). One streaming decoder per shell, picked from the first
    // chunk, so multibyte chars split across chunks decode intact. Error strings
    // arrive already-decoded and pass straight through.
    let decoder: TextDecoder | null = null
    const cap = (chunk: Buffer | string) => {
      let s: string
      if (typeof chunk === "string") {
        s = chunk
      } else {
        if (!decoder) decoder = pickStreamDecoder(chunk)
        s = decoder.decode(chunk, { stream: true })
      }
      if (!s) return
      entry.buffer += s
      entry.bufferBytes += Buffer.byteLength(s)
      if (entry.bufferBytes > MAX_RING_BYTES) {
        const bytes = Buffer.from(entry.buffer)
        let drop = bytes.length - MAX_RING_BYTES
        while ((bytes[drop]! & 0xc0) === 0x80) drop++
        const tail = bytes.subarray(drop).toString()
        entry.bufferBytes -= drop
        entry.bufferStart += drop
        entry.cursor = Math.max(entry.bufferStart, entry.cursor)
        entry.cursorIndex = Math.max(0, entry.cursorIndex - (entry.buffer.length - tail.length))
        entry.buffer = tail
      }
      notifyWaiters()
    }
    // Report the end once, with the output that arrived: on `close`, or a
    // short grace after `exit` when a grandchild keeps the pipes open.
    let reported = false
    let graceTimer: ReturnType<typeof setTimeout> | undefined
    const report = () => {
      if (reported) return
      reported = true
      if (graceTimer) clearTimeout(graceTimer)
      if (!delivery || !onSettled) return
      try {
        onSettled({
          jobId: entry.id,
          status: entry.stoppedBy ? "killed" : "exited",
          exitCode: entry.stoppedBy ? null : entry.exitCode,
          startedAtMs: entry.startedAt,
          endedAtMs: entry.endedAt ?? Date.now(),
          command: entry.command,
          ...(entry.label ? { label: entry.label } : {}),
          outputTail: entry.buffer.slice(-SETTLEMENT_TAIL_CHARS),
          delivery: {
            sessionId: delivery.sessionId,
            ...(delivery.runId ? { runId: delivery.runId } : {}),
            notify: entry.notify,
            ...(entry.stoppedBy ? { stoppedBy: entry.stoppedBy } : {}),
          },
        })
      } catch {
        // A consumer's failure must not break the shell's own lifecycle.
      }
    }
    child.stdout?.on("data", cap)
    child.stderr?.on("data", cap)
    child.on("error", (err: Error) => {
      cap(String(err?.message ?? err))
      if (entry.status !== "exited") {
        entry.status = "exited"
        entry.exitCode = entry.exitCode ?? null
        entry.endedAt = Date.now()
        notifyWaiters()
      }
      report()
    })
    child.on("exit", (code) => {
      entry.status = "exited"
      entry.exitCode = code
      entry.endedAt = Date.now()
      notifyWaiters()
      graceTimer ??= setTimeout(report, SETTLEMENT_DRAIN_GRACE_MS)
      graceTimer.unref?.()
    })
    child.on("close", (code) => {
      if (decoder) cap(decoder.decode())
      entry.status = "exited"
      entry.exitCode = code
      entry.endedAt = Date.now()
      notifyWaiters()
      report()
    })
    shells.set(id, entry)
    return entry
  }

  function readPage(
    id: string,
    scanner: ReturnType<typeof createOutputScanner>,
    fromOffset?: number
  ): ReadResult {
    const entry = shells.get(id)
    if (!entry) return { ok: false, reason: "not_found" }
    let start = entry.cursor
    let text = entry.buffer.slice(entry.cursorIndex)
    const lookBack = fromOffset !== undefined && Number.isFinite(fromOffset)
    if (lookBack) {
      const bytes = Buffer.from(entry.buffer)
      let offset = Math.min(Math.max(0, Math.floor(fromOffset) - entry.bufferStart), bytes.length)
      while (offset < bytes.length && (bytes[offset]! & 0xc0) === 0x80) offset++
      start = entry.bufferStart + offset
      text = bytes.subarray(offset).toString()
    }
    const { data, consumed, truncated } = scanner.scan(text)
    const nextOffset = start + Buffer.byteLength(text.slice(0, consumed))
    if (!lookBack) {
      entry.cursor = nextOffset
      entry.cursorIndex += consumed
    }
    return {
      ok: true,
      data,
      status: entry.status,
      exitCode: entry.exitCode,
      nextOffset,
      hasMore: consumed < text.length,
      truncated,
    }
  }

  function read(id: string, opts: ReadOptions = {}): ReadResult {
    return readPage(id, createOutputScanner(opts), opts.fromOffset)
  }

  async function waitForOutput(
    id: string,
    opts: ReadOptions & { waitMs?: number } = {}
  ): Promise<ReadResult> {
    if (opts.fromOffset !== undefined) return read(id, opts)
    const deadline = Date.now() + Math.min(Math.max(0, Math.floor(opts.waitMs ?? 0)), 30_000)
    const scanner = createOutputScanner(opts)
    for (;;) {
      const result = readPage(id, scanner)
      const remaining = deadline - Date.now()
      if (
        !result.ok ||
        result.data ||
        result.status === "exited" ||
        remaining <= 0 ||
        scanner.exhausted
      )
        return result
      const entry = shells.get(id)
      if (!entry) return { ok: false, reason: "not_found" }
      // Registration is synchronous with the read. Every wake, including a
      // quiet deadline, removes its timer and waiter before the next scan.
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer)
          entry.waiters.delete(finish)
          resolve()
        }
        const timer = setTimeout(finish, remaining)
        entry.waiters.add(finish)
      })
    }
  }

  function signalEntry(entry: BgShellEntry, signal: NodeJS.Signals | number = "SIGTERM") {
    if (process.platform !== "win32") {
      groups.get(entry.id)?.signal(signal)
    } else if (entry.pid && entry.status === "running")
      spawn("taskkill", ["/PID", String(entry.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      }).on("error", () => {})
  }

  function groupIsLive(entry: BgShellEntry): boolean {
    return groups.get(entry.id)?.isLive() ?? true
  }

  function killByPid(pid: number): KillByPidResult {
    const entry = [...shells.values()].find((candidate) => candidate.pid === pid)
    if (!entry) return { matched: false }
    kill(entry.id)
    return { matched: true, ok: true, jobId: entry.id }
  }

  function kill(id: string, signal?: NodeJS.Signals | number): KillResult {
    const entry = shells.get(id)
    if (!entry) return { ok: false, reason: "not_found" }
    if (entry.status === "running") {
      // Only the agent's own tools reach this registry's kill (`kill_shell`,
      // `terminate_process`): its stop does not wake it.
      entry.stoppedBy ??= "agent"
      try {
        signalEntry(entry, signal)
      } catch {
        // Already gone — idempotent.
      }
    }
    return { ok: true, exitCode: entry.exitCode }
  }

  function killAll(): Promise<void> {
    if (disposing) return disposing
    closing = true
    const pending = [...shells.values()].map(async (entry) => {
      const pending = () => (groupProofSupported ? groupIsLive(entry) : entry.status === "running")
      const start = Date.now()
      let escalated = false
      if (entry.status === "running") entry.stoppedBy ??= "owner"
      try {
        if (pending()) signalEntry(entry)
      } catch {
        /* verify below */
      }
      while (pending()) {
        if (!escalated && Date.now() - start >= 1_000) {
          try {
            signalEntry(entry, "SIGKILL")
          } catch {
            /* verify below */
          }
          escalated = true
        }
        if (Date.now() - start >= 2_000)
          throw new Error(`background shell ${entry.id} process group did not exit`)
        await new Promise<void>((resolve) => setTimeout(resolve, 10))
      }
      shells.delete(entry.id)
      groups.delete(entry.id)
    })
    disposing = Promise.allSettled(pending).then((results) => {
      const errors = results.filter((result) => result.status === "rejected")
      // Fold unknown into this registry's owner record, then retire all pgids.
      for (const group of groups.values()) if (!group.retire()) proofUnavailable = true
      groups.clear()
      shells.clear()
      if (errors.length)
        throw new AggregateError(
          errors.map((result) => result.reason),
          "background shell cleanup failed"
        )
    })
    return disposing
  }

  function list(): BgShellSummary[] {
    return [...shells.values()].map((e) => ({
      id: e.id,
      pid: e.pid,
      command: e.command,
      status: e.status,
      exitCode: e.exitCode,
      startedAt: e.startedAt,
      endedAt: e.endedAt,
      durationMs: Math.max(0, (e.endedAt ?? Date.now()) - e.startedAt),
      cwd: e.cwd,
    }))
  }

  return {
    spawnBackground,
    read,
    waitForOutput,
    kill,
    killByPid,
    killAll,
    list,
    hasLiveProcesses: () => proofUnavailable || [...shells.values()].some(groupIsLive),
  }
}
