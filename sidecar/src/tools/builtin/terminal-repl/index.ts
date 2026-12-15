import { isDeepStrictEqual } from "node:util"
import {
  sandboxedProcessTarget,
  sandboxedProcessEnv,
  resolveProcessPortEnv,
} from "../../../platform/process/exec.ts"
import type { ProcessSandboxScope } from "../../../platform/process/exec.ts"
// terminal-repl-tool — agent-facing interactive REPL MCP tool.
//
// Wave 1 (orthogonal to dock-relay). Where `terminal_dock_*` ride
// `plugin_tool_exec` to drive the user's *visible* PTY in the renderer
// (`lib/terminal/dock-tool-handler.ts`), `terminal_repl_*` live entirely
// in the sidecar and back a *private* persistent PTY via `node-pty`.
// Use case: python / claude-code / sql REPLs where the agent expects to
// hold state across multiple write/read turns.
//
// Surface (4 actions):
//   terminal_repl_spawn   — open a new PTY, return sessionId
//   terminal_repl_write   — push bytes to PTY stdin (non-blocking)
//   terminal_repl_read    — drain the in-memory output ring (since last read)
//   terminal_repl_kill    — signal-terminate the PTY
//
// Dependency model — node-pty is OPTIONAL. The sidecar runs in heterogeneous
// hosts (Windows without a C++ toolchain, headless CI). We require() it
// lazily inside `spawn`; on failure we return a clean structured error so
// the model sees "REPL unavailable" instead of an unhandled rejection.
//
// Security model — mirrors `src/tools/builtin/shell-advanced/` + `terminal-dock-tool` (now
// deleted):
//   * cwd must exist
//   * caller's `agentId` is recorded on each session; reads/writes filter
//     by it so an agent only addresses its own sessions
//   * output ring buffer capped at 256 KiB per session (drop oldest)
//   * idle GC: sessions with no write/read activity in 10 min are killed
//   * max 8 concurrent sessions per agent (back-pressure against runaways)

import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"
import { randomUUID } from "node:crypto"
import { createProcessGroup, type ProcessGroup } from "../../state/process-group.ts"
import { z } from "zod"

import { toolError, toolText } from "../../kernel/result.ts"
import type { ToolResult } from "../../kernel/result.ts"
import { tool, type ToolArgs } from "../../kernel/define.ts"

const OUTPUT_RING_BYTES = 256 * 1024
const IDLE_TIMEOUT_MS = 10 * 60 * 1000
const MAX_SESSIONS_PER_AGENT = 8

/** How a PTY reports its exit. */
export interface PtyExit {
  exitCode: number | null
  signal?: string | number | null
}

/** The slice of node-pty's `IPty` this module drives. */
export interface PtyProcess {
  /** node-pty's Unix forkpty leader also identifies its new process group. */
  pid?: number | undefined
  write(data: string): void
  resize?(cols: number, rows: number): void
  kill(signal?: string): void
  onData(listener: (data: string | Buffer) => void): unknown
  onExit?(listener: (exit: PtyExit) => void): unknown
}

export interface PtySpawnOptions {
  name: string
  cols: number
  rows: number
  cwd: string
  env: Record<string, string | undefined>
}

/** node-pty's module surface, or the Bun adapter below. */
export interface PtyModule {
  spawn(shell: string, args: string[], options: PtySpawnOptions): PtyProcess
}

/** The slice of Bun's runtime API the PTY adapter uses. */
export interface BunPtyRuntime {
  Terminal: unknown
  spawn(
    argv: string[],
    options: {
      cwd: string
      env: Record<string, string | undefined>
      terminal: {
        name: string
        cols: number
        rows: number
        data(terminal: unknown, data: Uint8Array | string): void
      }
    }
  ): {
    /** Bun's Subprocess pid. A PTY child is its own session and group leader. */
    pid?: number | undefined
    exited: Promise<number | null>
    terminal: { write(data: string): void; resize(cols: number, rows: number): void; close(): void }
    kill(signal?: string): void
  }
}

/**
 * True when `pid` leads a live process group of the same number. Right after
 * spawn only the child itself can have created that group, so this verifies
 * the PTY child is a group leader rather than assuming it.
 */
function leadsProcessGroup(pid: number): boolean {
  try {
    process.kill(-pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

interface ReplSession {
  id: string
  agentId: string
  shell: string
  pty: PtyProcess
  processGroupId: number | undefined
  groupProofSupported: boolean
  group: ProcessGroup
  buffer: Buffer
  buffered: number
  writeOffset: number
  truncated: boolean
  stopping: boolean
  processExited: boolean
  closed: Promise<void>
  exitCode: number | null
  createdAt: number
  lastActivityAt: number
  sandboxScope?: ProcessSandboxScope
}

/** The host session the tools are bound to; model input cannot override it. */
export interface TerminalReplContext {
  groupProofSupported?: boolean | undefined
  sessionId?: string | undefined
  builtinProcessSandbox?: ProcessSandboxScope | undefined
  processSignal?: AbortSignal | undefined
}

/** Per-session in-memory state. */
const sessions = new Map<string, ReplSession>()
const starting = new Map<string, number>()

/**
 * Lazy node-pty loader. Returns null on failure so `spawn` can surface
 * a structured error. Cached so repeated spawns don't pay the dynamic
 * import every time.
 *
 * Exposed so the test harness can swap in a stub without touching the
 * native module loader.
 */
let cachedNodePty: PtyModule | null | undefined = undefined
let nodePtyLoadError: string | null = null

/** Repair the executable bit lost by some package archives before native spawn. */
export function prepareNodePtyHelper(
  packageRoot: string,
  platform: string = process.platform,
  arch: string = process.arch
): void {
  if (platform === "win32") return
  for (const directory of ["build/Release", "build/Debug", `prebuilds/${platform}-${arch}`]) {
    const helper = path.join(packageRoot, directory, "spawn-helper")
    if (!fs.existsSync(helper)) continue
    const mode = fs.statSync(helper).mode
    if ((mode & 0o111) !== 0o111) {
      try {
        fs.chmodSync(helper, mode | 0o111)
      } catch (error) {
        throw new Error(
          `PTY helper is not executable: ${helper}. Reinstall node-pty or restore its executable permission. ${(error as Error).message}`
        )
      }
    }
  }
}

export function isBunPtyRuntime(runtime: unknown): runtime is BunPtyRuntime {
  const candidate = runtime as Partial<BunPtyRuntime> | null | undefined
  return typeof candidate?.Terminal === "function" && typeof candidate?.spawn === "function"
}

/**
 * Adapt Bun's built-in PTY to the narrow node-pty surface used below.
 *
 * Stop proof needs a process-group identity. The adapter exposes Bun's pid
 * only after verifying that it leads its own group; a runtime without a pid,
 * or a child that is not a group leader, yields a PTY without one. Such a
 * session's proof is explicitly unconfirmed (`retireTerminalRepls` returns
 * false) while its lifecycle still follows the leader's `exited` promise
 * (`hasRunningSessionTerminalRepls`), so it never blocks turn settlement.
 */
export function createBunPtyModule(
  runtime: BunPtyRuntime,
  verifyGroupLeader: (pid: number) => boolean = leadsProcessGroup
): PtyModule {
  return {
    spawn(shell, args, options) {
      let dataListener: ((data: string) => void) | null = null
      let exitListener: ((exit: PtyExit) => void) | null = null
      let settledExit: PtyExit | null = null
      const proc = runtime.spawn([shell, ...args], {
        cwd: options.cwd,
        env: options.env,
        terminal: {
          name: options.name,
          cols: options.cols,
          rows: options.rows,
          data(_terminal, data) {
            dataListener?.(Buffer.from(data).toString("utf8"))
          },
        },
      })
      void proc.exited.then((exitCode) => {
        settledExit = { exitCode, signal: null }
        exitListener?.(settledExit)
      })
      const pid =
        process.platform !== "win32" &&
        typeof proc.pid === "number" &&
        Number.isInteger(proc.pid) &&
        proc.pid > 0 &&
        verifyGroupLeader(proc.pid)
          ? proc.pid
          : undefined
      return {
        pid,
        write(data) {
          proc.terminal.write(data)
        },
        resize(cols, rows) {
          proc.terminal.resize(cols, rows)
        },
        kill(signal) {
          proc.kill(signal)
          proc.terminal.close()
        },
        onData(listener) {
          dataListener = listener
          return { dispose: () => (dataListener = null) }
        },
        onExit(listener) {
          exitListener = listener
          if (settledExit) listener(settledExit)
          return { dispose: () => (exitListener = null) }
        },
      }
    },
  }
}

async function loadNodePty(): Promise<{ mod: PtyModule | null; error: string | null }> {
  if (cachedNodePty !== undefined) return { mod: cachedNodePty, error: nodePtyLoadError }
  const bun = (globalThis as { Bun?: unknown }).Bun
  if (isBunPtyRuntime(bun)) {
    cachedNodePty = createBunPtyModule(bun)
    nodePtyLoadError = null
    return { mod: cachedNodePty, error: null }
  }
  try {
    const require = createRequire(import.meta.url)
    prepareNodePtyHelper(path.dirname(require.resolve("node-pty/package.json")))
    // node-pty's own IPty is wider than the slice this module drives.
    cachedNodePty = (await import("node-pty")) as unknown as PtyModule
    nodePtyLoadError = null
  } catch (err) {
    cachedNodePty = null
    nodePtyLoadError = err instanceof Error ? err.message : String(err)
  }
  return { mod: cachedNodePty, error: nodePtyLoadError }
}

export function __setNodePtyForTesting(
  mod: PtyModule | null | undefined,
  error: string | null = null
) {
  cachedNodePty = mod
  nodePtyLoadError = error
}

function appendToRing(session: ReplSession, chunk: Buffer): void {
  const max = OUTPUT_RING_BYTES
  if (!chunk.length) return
  if (!session.buffer.length) session.buffer = Buffer.alloc(max)
  if (session.buffered + chunk.length > max) session.truncated = true
  const tail = chunk.length > max ? chunk.subarray(-max) : chunk
  const written = tail.copy(session.buffer, session.writeOffset)
  if (written < tail.length) tail.copy(session.buffer, 0, written)
  session.writeOffset = (session.writeOffset + tail.length) % max
  session.buffered = Math.min(max, session.buffered + tail.length)
}

/** Keep the last few completed REPLs readable without retiring live groups. */
function pruneCompleted(agentId: string, now: number) {
  const completed = [...sessions.values()]
    .reverse()
    .filter(
      (s) =>
        s.agentId === agentId &&
        s.processExited &&
        (!s.groupProofSupported || !terminalGroupIsLive(s))
    )
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt || b.createdAt - a.createdAt)
  for (const [index, session] of completed.entries()) {
    if (index >= MAX_SESSIONS_PER_AGENT || now - session.lastActivityAt >= IDLE_TIMEOUT_MS) {
      sessions.delete(session.id)
    }
  }
}

function ensureOwner(
  session: ReplSession | undefined,
  agentId: string
): { ok: true; session: ReplSession } | { ok: false; reason: string } {
  if (!session) return { ok: false, reason: "unknown session" }
  if (session.agentId !== agentId) return { ok: false, reason: "session belongs to another agent" }
  return { ok: true, session }
}

function countSessionsForAgent(agentId: string): number {
  let n = starting.get(agentId) ?? 0
  for (const session of sessions.values()) {
    if (
      session.agentId === agentId &&
      (!session.processExited || (session.groupProofSupported && terminalGroupIsLive(session)))
    )
      n++
  }
  return n
}

/**
 * Idle GC — invoked from every action. Kills sessions whose
 * lastActivityAt is older than IDLE_TIMEOUT_MS so abandoned REPLs don't
 * leak.
 */
function reapIdleSessions(now: number = Date.now()): void {
  for (const session of sessions.values()) {
    if (now - session.lastActivityAt < IDLE_TIMEOUT_MS) continue
    if (session.processExited) {
      if (!session.groupProofSupported || !terminalGroupIsLive(session)) sessions.delete(session.id)
      continue
    }
    try {
      session.pty.kill()
      session.stopping = !session.processExited
      session.lastActivityAt = now
    } catch {
      // ignore
    }
  }
}

const spawnShape = {
  agentId: z
    .string()
    .min(1)
    .describe("Caller identity. Sessions filter on this — an agent only sees its own."),
  shell: z
    .string()
    .min(1)
    .describe("Interactive program to spawn (python / bash / pwsh / node …)."),
  args: z
    .array(z.string())
    .optional()
    .describe("Argv after the shell. E.g. ['-i'] for python interactive."),
  cwd: z.string().min(1).describe("Working directory. Must exist."),
  env: z
    .record(z.string(), z.string())
    .optional()
    .describe("Extra env vars to merge into the child env."),
  cols: z.number().int().min(20).max(500).default(80).describe("Terminal width in columns."),
  rows: z.number().int().min(5).max(200).default(24).describe("Terminal height in rows."),
}

// Shared identity params for the write/read/kill actions — these reach the
// model via the JSON schema, so the guidance lives in `.describe()` (a JS
// comment would be invisible to the model).
const ownerAgentIdParam = z
  .string()
  .min(1)
  .describe("Caller identity — must match the agentId that spawned the session.")
const sessionIdParam = z.string().min(1).describe("The sessionId returned by terminal_repl_spawn.")

/** `extra` is a {@link TerminalReplContext}, or the SDK tool context for the static tools. */
async function execSpawn(args: ToolArgs<typeof spawnShape>, extra: unknown = {}) {
  const ctx = (extra ?? {}) as TerminalReplContext
  if (ctx.processSignal?.aborted) return toolError("session is closing", "terminal_repl_spawn")
  reapIdleSessions()
  if (!fs.existsSync(args.cwd)) {
    return toolError(`cwd does not exist: ${args.cwd}`, "terminal_repl_spawn")
  }
  if (countSessionsForAgent(args.agentId) >= MAX_SESSIONS_PER_AGENT) {
    return toolError(
      `agent has already reached the ${MAX_SESSIONS_PER_AGENT}-session limit; kill an old REPL first`,
      "terminal_repl_spawn"
    )
  }

  starting.set(args.agentId, (starting.get(args.agentId) ?? 0) + 1)
  try {
    return await spawnReserved(args, ctx)
  } finally {
    const remaining = starting.get(args.agentId)! - 1
    if (remaining) starting.set(args.agentId, remaining)
    else starting.delete(args.agentId)
  }
}

async function spawnReserved(args: ToolArgs<typeof spawnShape>, ctx: TerminalReplContext) {
  const { mod, error } = await loadNodePty()
  if (!mod) {
    return toolError(
      `node-pty is not available on this host (${error ?? "unknown error"}). Interactive REPLs require the native module.`,
      "terminal_repl_spawn"
    )
  }

  let pty: PtyProcess
  try {
    const portEnv = await resolveProcessPortEnv(args.cwd)
    ctx.processSignal?.throwIfAborted()
    const target = sandboxedProcessTarget(
      args.shell,
      args.args ?? [],
      args.cwd,
      ctx.builtinProcessSandbox
    )
    pty = mod.spawn(target.command, target.args, {
      name: "xterm-color",
      cols: args.cols,
      rows: args.rows,
      cwd: args.cwd,
      env: sandboxedProcessEnv(process.env, ctx.builtinProcessSandbox, args.env, portEnv),
    })
  } catch (err) {
    return toolError(
      `node-pty spawn failed: ${err instanceof Error ? err.message : String(err)}`,
      "terminal_repl_spawn"
    )
  }

  const id = randomUUID()
  const now = Date.now()
  let resolveExit!: () => void
  const closed = new Promise<void>((resolve) => {
    resolveExit = resolve
  })
  const session: ReplSession = {
    id,
    agentId: args.agentId,
    shell: args.shell,
    pty,
    processGroupId: pty.pid,
    groupProofSupported:
      (ctx.groupProofSupported ?? process.platform !== "win32") && Boolean(pty.pid),
    group: createProcessGroup(pty.pid, ctx.groupProofSupported),
    buffer: Buffer.alloc(0),
    buffered: 0,
    writeOffset: 0,
    truncated: false,
    stopping: false,
    processExited: false,
    closed,
    exitCode: null,
    createdAt: now,
    lastActivityAt: now,
    ...(ctx.builtinProcessSandbox
      ? { sandboxScope: structuredClone(ctx.builtinProcessSandbox) }
      : {}),
  }
  if (!session.groupProofSupported) unconfirmedTerminalSessions.add(session.agentId)
  sessions.set(id, session)

  pty.onData((data: string | Buffer) => {
    const chunk = Buffer.isBuffer(data) ? data : Buffer.from(String(data), "utf8")
    appendToRing(session, chunk)
    session.lastActivityAt = Date.now()
  })
  pty.onExit?.(({ exitCode, signal }: PtyExit) => {
    session.stopping = false
    session.processExited = true
    session.group.leaderExited()
    resolveExit()
    session.exitCode = typeof exitCode === "number" ? exitCode : null
    // Track signal in the buffer footer so callers reading after exit
    // see a hint as to why the REPL died.
    if (signal) {
      appendToRing(session, Buffer.from(`\n[terminal_repl exit: signal ${signal}]\n`))
    }
    session.lastActivityAt = Date.now()
    pruneCompleted(session.agentId, session.lastActivityAt)
  })

  return toolText({ sessionId: id, shell: args.shell })
}

const writeShape = {
  agentId: ownerAgentIdParam,
  sessionId: sessionIdParam,
  data: z.string().describe("Bytes to write to PTY stdin. Append `\\n` to submit a command."),
}

async function execWrite(args: ToolArgs<typeof writeShape>) {
  reapIdleSessions()
  const owns = ensureOwner(sessions.get(args.sessionId), args.agentId)
  if (!owns.ok) return toolError(owns.reason, "terminal_repl_write")
  const { session } = owns
  if (session.processExited) {
    return toolError("session has exited", "terminal_repl_write")
  }
  if (session.stopping) return toolError("session is stopping", "terminal_repl_write")
  try {
    session.pty.write(args.data)
    session.lastActivityAt = Date.now()
  } catch (err) {
    return toolError(
      `write failed: ${err instanceof Error ? err.message : String(err)}`,
      "terminal_repl_write"
    )
  }
  return toolText({ ok: true })
}

const readShape = {
  agentId: ownerAgentIdParam,
  sessionId: sessionIdParam,
  drain: z
    .boolean()
    .default(true)
    .describe(
      "When true (default), clear the output ring after returning it so successive reads return only new bytes. Pass false for an idempotent peek."
    ),
  maxBytes: z
    .number()
    .int()
    .min(256)
    .max(OUTPUT_RING_BYTES)
    .default(OUTPUT_RING_BYTES)
    .describe("Max bytes to return (most-recent). The ring buffer caps at 256 KiB."),
}

async function execRead(args: ToolArgs<typeof readShape>) {
  reapIdleSessions()
  const owns = ensureOwner(sessions.get(args.sessionId), args.agentId)
  if (!owns.ok) return toolError(owns.reason, "terminal_repl_read")
  const { session } = owns
  const size = Math.min(session.buffered, args.maxBytes)
  const from = (session.writeOffset - size + OUTPUT_RING_BYTES) % OUTPUT_RING_BYTES
  const slice =
    from + size <= OUTPUT_RING_BYTES
      ? session.buffer.subarray(from, from + size)
      : Buffer.concat([
          session.buffer.subarray(from),
          session.buffer.subarray(0, session.writeOffset),
        ])
  const out = slice.toString("utf8")
  const truncated = session.truncated || session.buffered > args.maxBytes
  if (args.drain) {
    session.buffer = Buffer.alloc(0)
    session.buffered = 0
    session.writeOffset = 0
    session.truncated = false
  }
  session.lastActivityAt = Date.now()
  return toolText({
    data: out,
    truncated,
    exited: session.processExited,
    stopping: session.stopping,
    exitCode: session.exitCode,
  })
}

const killShape = {
  agentId: ownerAgentIdParam,
  sessionId: sessionIdParam,
  signal: z
    .string()
    .optional()
    .describe('POSIX signal name to send, e.g. "SIGTERM" (Unix only; ignored on Windows).'),
}

async function execKill(args: ToolArgs<typeof killShape>) {
  reapIdleSessions()
  const owns = ensureOwner(sessions.get(args.sessionId), args.agentId)
  if (!owns.ok) return toolError(owns.reason, "terminal_repl_kill")
  const { session } = owns
  if (!session.processExited) {
    try {
      session.pty.kill(args.signal)
    } catch (err) {
      return toolError(
        `kill failed: ${err instanceof Error ? err.message : String(err)}`,
        "terminal_repl_kill"
      )
    }
  }
  session.stopping = !session.processExited
  session.lastActivityAt = Date.now()
  return toolText({
    ok: true,
    exited: session.processExited,
    stopping: session.stopping,
    exitCode: session.exitCode,
  })
}

const terminal_repl_spawn = tool(
  "terminal_repl_spawn",
  "Open an interactive node-pty session backed by the named shell. Returns the sessionId. Use this for persistent REPLs (python, sql, claude-code, …) — for one-shot commands prefer the dock-relay path.",
  spawnShape,
  execSpawn
)

const terminal_repl_write = tool(
  "terminal_repl_write",
  "Write bytes into the PTY's stdin. Append `\\n` to submit a command. Non-blocking — read output with terminal_repl_read.",
  writeShape,
  execWrite
)

const terminal_repl_read = tool(
  "terminal_repl_read",
  "Read accumulated PTY output. Destructive by default (drain=true). Returns {data, truncated, stopping, exited, exitCode}. The latest eight completed sessions are retained for up to ten idle minutes.",
  readShape,
  execRead
)

const terminal_repl_kill = tool(
  "terminal_repl_kill",
  "Request REPL termination. Check exited for confirmation. A stopping session can be signalled again.",
  killShape,
  execKill
)

export const terminalReplTools = Object.freeze([
  terminal_repl_spawn,
  terminal_repl_write,
  terminal_repl_read,
  terminal_repl_kill,
])

/** Bind terminal ownership and confinement to the host session, not model input. */
export function createTerminalReplTools(ctx: TerminalReplContext = {}) {
  // Each handler takes its own tool's parsed arguments, in the same order as
  // terminalReplTools.
  const handlers = [execSpawn, execWrite, execRead, execKill] as ((
    args: Record<string, unknown>,
    extra?: unknown
  ) => Promise<ToolResult>)[]
  return terminalReplTools.map((definition, index) => ({
    ...definition,
    handler: async (args: Record<string, unknown>) => {
      const bound = ctx.sessionId ? { ...args, agentId: ctx.sessionId } : args
      if (index !== 0 && ctx.builtinProcessSandbox && typeof bound.sessionId === "string") {
        const owned = ensureOwner(sessions.get(bound.sessionId), String(bound.agentId ?? ""))
        if (owned.ok && !isDeepStrictEqual(owned.session.sandboxScope, ctx.builtinProcessSandbox)) {
          return toolError("terminal was started under a different sandbox policy", definition.name)
        }
      }
      return handlers[index]!(bound, ctx)
    },
  }))
}

const unconfirmedTerminalSessions = new Set<string>()

export function hasRunningSessionTerminalRepls(agentId: string): boolean {
  return [...sessions.values()].some(
    (session) => session.agentId === agentId && !session.processExited
  )
}

export async function disposeTerminalRepls(agentId: string): Promise<void> {
  const pending: Promise<void>[] = []
  for (const [id, session] of sessions) {
    if (session.agentId !== agentId) continue
    pending.push(
      (async () => {
        const start = Date.now()
        let escalated = false
        signalTerminalGroup(session, "SIGTERM")
        while (
          session.groupProofSupported ? terminalGroupIsLive(session) : !session.processExited
        ) {
          if (!escalated && Date.now() - start >= 1_000) {
            signalTerminalGroup(session, "SIGKILL")
            escalated = true
          }
          if (Date.now() - start >= 2_000)
            throw new Error(`terminal ${id} process group did not exit`)
          if (!session.processExited)
            await Promise.race([
              session.closed,
              new Promise<void>((resolve) => setTimeout(resolve, 10)),
            ])
          else await new Promise<void>((resolve) => setTimeout(resolve, 10))
        }
        sessions.delete(id)
      })()
    )
  }
  const results = await Promise.allSettled(pending)
  const failures = results.filter((result) => result.status === "rejected")
  if (failures.length)
    throw new AggregateError(
      failures.map((result) => result.reason),
      "terminal cleanup unconfirmed"
    )
}

function signalTerminalGroup(session: ReplSession, signal: NodeJS.Signals): void {
  if (!terminalGroupIsLive(session)) return
  session.group.signal(signal)
  if (!session.processExited) {
    try {
      session.pty.kill(signal)
    } catch {
      /* verify independently */
    }
  }
}

function terminalGroupIsLive(session: ReplSession): boolean {
  return session.group.isLive()
}

/** Neither a kill request nor a PTY leader exit proves its group empty. */
export function hasSessionTerminalRepls(agentId: string): boolean {
  return (
    unconfirmedTerminalSessions.has(agentId) ||
    [...sessions.values()].some(
      (session) => session.agentId === agentId && terminalGroupIsLive(session)
    )
  )
}

export function retireTerminalRepls(agentId: string): boolean {
  let confirmed = !unconfirmedTerminalSessions.has(agentId)
  for (const [id, session] of sessions) {
    if (session.agentId !== agentId) continue
    if (!session.group.retire()) confirmed = false
    sessions.delete(id)
  }
  unconfirmedTerminalSessions.delete(agentId)
  return confirmed
}

// Test-only helpers — used by `index.test.ts`.
export const __testExports = {
  execSpawn,
  execWrite,
  execRead,
  execKill,
  reset: () => {
    sessions.clear()
    starting.clear()
    unconfirmedTerminalSessions.clear()
  },
  sessions,
  reapIdleSessions,
  IDLE_TIMEOUT_MS,
  MAX_SESSIONS_PER_AGENT,
  OUTPUT_RING_BYTES,
}
