// Host-backed background-shell registry.
//
// Implements the SAME port interface as the in-process registry in
// `./background-shells.ts` (`spawnBackground` / `read` / `waitForOutput` /
// `kill` / `killAll` / `list`), so `bash.ts` and the dispatch modules are
// unchanged — only the adapter behind the port swaps. What changes is where the processes actually
// live: the Rust supervisor (`crates/cognia-jobs`) instead of this Node
// process.
//
// That relocation is what buys:
//   * process-group kill, so `sh -c "pnpm dev"` grandchildren die too,
//   * survival across a sidecar restart and a webview reload,
//   * visibility from the Job Center, a remote client, and a headless host,
//   * output history on disk rather than a 256 KB in-memory window.
//
// Offsets, not a consume-once cursor. The host serves byte ranges and reads are
// non-destructive, so this adapter can keep a convenience cursor per shell
// (preserving the "give me what's new" ergonomics) while still being able to
// re-read a range. That is what makes `filter` mean "wait until this matches"
// instead of "eat everything, then show what matched".

import { HOST_RPC_TIMEOUT_MARGIN_MS } from "../../platform/host-rpc.ts"
import type { HostRpcClient } from "../../platform/host-rpc.ts"
import { createBgShellRegistry, createOutputScanner } from "./background-shells.ts"
import type {
  BackgroundDelivery,
  BackgroundJobSettlement,
  BgShellRegistry,
  SpawnBackgroundOptions,
} from "./background-shells.ts"

/** Cap on bytes pulled per host round-trip. */
const READ_CHUNK_BYTES = 30_000

/** Longest a single long-poll may block, mirroring the tool schema's cap. */
export const MAX_WAIT_MS = 30_000

/** The end of a turn waits for the answer, so this is shorter than for other calls. */
const RETURN_TIMEOUT_MS = 5_000

/** Who owns a host job: the session that started it, or the app (detached). */
export type JobOwner = { kind: "session"; sessionId: string } | { kind: "app" }

/** A byte range of a job's output, as `jobs.read` / `jobs.wait` return it. */
export interface HostJobSlice {
  data: string
  fromOffset?: number
  nextOffset: number
  status: string
  exitCode?: number | null
  hasMore?: boolean
}

/** A job record, as `jobs.spawn` / `jobs.kill` / `jobs.list` return it. */
export interface HostJobRecord {
  id: string
  /** The OS pid, once the job has spawned. */
  pid?: number | null
  command?: string
  cwd?: string
  status?: string
  /** Leader status is independent of the Host-created group's liveness. */
  processGroupRunning?: boolean
  exitCode?: number | null
  startedAtMs: number
  endedAtMs?: number | null
  owner?: JobOwner
  droppedOutputBytes?: number
}

export interface HostSpawnOptions extends SpawnBackgroundOptions {
  /** Outlive ordinary session disposal. A durable processOrigin still binds it to child teardown. */
  detach?: boolean | undefined
  label?: string | null | undefined
}

export interface HostReadOptions {
  filter?: string | undefined
  maxChars?: number | undefined
  /** An explicit look-back offset; leaves the cursor alone. */
  fromOffset?: number | undefined
}

export type HostReadResult =
  | {
      ok: true
      data: string
      status: string
      exitCode: number | null
      nextOffset: number
      hasMore: boolean
      truncated?: boolean
    }
  | { ok: false; reason: string }

export type HostKillResult = { ok: true; exitCode: number | null } | { ok: false; reason: string }

export type HostKillByPidResult =
  | { matched: false }
  | { matched: true; ok: true; jobId: string | null }
  | { matched: true; ok: false; reason: string }

export interface HostBgShellRow {
  pid?: number | null | undefined
  id: string
  command: string | undefined
  status: "running" | "exited"
  exitCode: number | null
  startedAt: number
  endedAt: number | null
  durationMs: number
  cwd: string | undefined
  owner: JobOwner | undefined
  terminalStatus: string | undefined
  droppedOutputBytes: number
}

export interface HostBgShellRegistry {
  /** Durable child attribution opts into origin-wide stop proof, including detached jobs. */
  readonly processOrigin?: { childRunId: string; dispatchEpoch: number } | undefined
  spawnBackground(opts: HostSpawnOptions): Promise<HostJobRecord>
  read(id: string, opts?: HostReadOptions): Promise<HostReadResult>
  waitForOutput(
    id: string,
    opts?: { filter?: string | undefined; maxChars?: number | undefined; waitMs?: number }
  ): Promise<HostReadResult>
  kill(id: string): Promise<HostKillResult>
  killByPid(pid: number): Promise<HostKillByPidResult>
  killAll(): Promise<void>
  list(): Promise<HostBgShellRow[]>
  hasRunningProcesses(): Promise<boolean>
  hasLiveProcesses(): Promise<boolean>
}

/** Either registry a session may hold; callers await every method. */
export type SessionBgShellRegistry = HostBgShellRegistry | BgShellRegistry

/** The host-RPC surface this adapter uses. */
export type HostRpcCaller = Pick<HostRpcClient, "call">

const errorText = (err: unknown) => String((err as { message?: unknown } | null)?.message ?? err)

/**
 * Keep only lines matching `filter`. An invalid regex degrades to "no filter"
 * rather than failing the read — same tolerance the previous implementation had.
 */
export function applyLineFilter(text: string, filter: string | undefined): string {
  return createOutputScanner({ filter, maxChars: Math.max(1, text.length) }).scan(text).data
}

/**
 * Conversations that were asked for the jobs an earlier agent process left. Only
 * their first executor in this process asks: no other one can own those then.
 */
const askedForJobs = new Set<string>()

export function createHostBgShellRegistry({
  hostRpc,
  sessionId,
  processOrigin,
  delivery,
  groupProofSupported = process.platform !== "win32",
}: {
  hostRpc: HostRpcCaller
  sessionId: string
  processOrigin?: { childRunId: string; dispatchEpoch: number } | undefined
  /** The chat session agent-started jobs report into (ADR-0249). */
  delivery?: BackgroundDelivery | undefined
  groupProofSupported?: boolean | undefined
}): HostBgShellRegistry {
  /** shellId → next unread absolute byte offset. */
  const cursors = new Map<string, number>()
  let closing = false
  // Set before the RPC: a lost spawn response may still have admitted a job.
  let admittedSpawn = false
  const pendingSpawns = new Set<Promise<HostJobRecord>>()

  const sessionOwner: JobOwner = { kind: "session", sessionId }
  // A child run's jobs end with it (ADR-0244), so they are never returned.
  const returned = processOrigin || !delivery ? undefined : takeBackJobs(delivery.sessionId)

  /**
   * Own the jobs that the conversation left running when its agent process
   * ended, so that it can list and stop them, and its end stops them.
   */
  async function takeBackJobs(conversationId: string): Promise<void> {
    if (askedForJobs.has(conversationId)) return
    askedForJobs.add(conversationId)
    try {
      const { jobs } = (await hostRpc.call(
        "jobs.return",
        { owner: sessionOwner, conversationId },
        { timeoutMs: RETURN_TIMEOUT_MS }
      )) as { jobs: HostJobRecord[] }
      if (jobs.length > 0) admittedSpawn = true
    } catch {
      // The Host still stops them when the conversation closes or their time
      // is up. The next executor asks again.
      askedForJobs.delete(conversationId)
    }
  }
  /** `detach` promotes a job past the session that started it. */
  const ownerFor = (detach: boolean | undefined): JobOwner =>
    detach ? { kind: "app" } : sessionOwner

  function spawnBackground(options: HostSpawnOptions): Promise<HostJobRecord> {
    if (closing) return Promise.reject(new Error("background shell registry is closing"))
    admittedSpawn = true
    const pending = spawnAccepted(options)
    pendingSpawns.add(pending)
    return pending.finally(() => {
      pendingSpawns.delete(pending)
    })
  }

  async function spawnAccepted({
    command,
    shell,
    shellArgs,
    cwd,
    isWin,
    env,
    detach,
    label,
    notify,
  }: HostSpawnOptions): Promise<HostJobRecord> {
    const record = (await hostRpc.call("jobs.spawn", {
      command,
      program: shell,
      args: shellArgs,
      cwd,
      env: env ? { ...env } : {},
      owner: ownerFor(detach),
      origin: { sessionId, ...processOrigin },
      windowsVerbatimArguments: Boolean(isWin),
      label: label ?? null,
      // Passed into the start itself, so the exit event already carries it
      // even when the job ends before this call returns (ADR-0249 §1).
      ...(delivery
        ? {
            delivery: {
              sessionId: delivery.sessionId,
              ...(delivery.runId ? { runId: delivery.runId } : {}),
              notify: notify ?? "on_exit",
            },
          }
        : {}),
    })) as HostJobRecord
    cursors.set(record.id, 0)
    return record
  }

  function read(id: string, opts: HostReadOptions = {}): Promise<HostReadResult> {
    return readOutput(id, opts)
  }

  function waitForOutput(
    id: string,
    opts: HostReadOptions & { waitMs?: number } = {}
  ): Promise<HostReadResult> {
    return readOutput(id, opts, opts.waitMs ?? 0)
  }

  /** Terminal jobs can still have unread log pages. Drain those just like
   * live pages, stopping on a match, exhausted scan budget, or timeout. */
  async function readOutput(
    id: string,
    { filter, maxChars, fromOffset }: HostReadOptions,
    waitMs?: number
  ): Promise<HostReadResult> {
    const lookBack = fromOffset !== undefined && Number.isFinite(fromOffset)
    const wait = !lookBack && waitMs !== undefined
    const deadline = Date.now() + Math.min(Math.max(0, Math.floor(waitMs ?? 0)), MAX_WAIT_MS)
    const scanner = createOutputScanner({ filter, maxChars: maxChars ?? READ_CHUNK_BYTES })
    let cursor = lookBack ? fromOffset : (cursors.get(id) ?? 0)
    for (;;) {
      const remaining = Math.max(0, deadline - Date.now())
      const params = {
        jobId: id,
        fromOffset: cursor,
        maxBytes: Math.min(READ_CHUNK_BYTES, scanner.maxBytes),
      }
      let slice: HostJobSlice
      try {
        slice = (await (wait
          ? hostRpc.call(
              "jobs.wait",
              { ...params, waitMs: remaining },
              { timeoutMs: remaining + HOST_RPC_TIMEOUT_MARGIN_MS }
            )
          : hostRpc.call("jobs.read", params))) as HostJobSlice
      } catch (err) {
        return { ok: false, reason: errorText(err) }
      }
      const { data, consumed, truncated } = scanner.scan(slice.data, slice.hasMore)
      // A full page always carries the authoritative raw byte count. Modern
      // hosts isolate malformed sequences so a partial page is valid UTF-8.
      // For older mixed pages, count only the side free of replacement chars.
      let nextOffset = slice.nextOffset
      if (consumed < slice.data.length) {
        const prefix = slice.data.slice(0, consumed)
        const suffix = slice.data.slice(consumed)
        if (!suffix.includes("\uFFFD")) {
          nextOffset -= Buffer.byteLength(suffix)
        } else if (!prefix.includes("\uFFFD")) {
          nextOffset = (slice.fromOffset ?? cursor) + Buffer.byteLength(prefix)
        } else if (
          Buffer.byteLength(slice.data) ===
          slice.nextOffset - (slice.fromOffset ?? cursor)
        ) {
          nextOffset -= Buffer.byteLength(suffix)
        } else {
          return {
            ok: false,
            reason:
              "Cannot page mixed malformed UTF-8 from this host. Retry without a character limit.",
          }
        }
      }
      if (!lookBack) cursors.set(id, nextOffset)
      const hasMore = Boolean(slice.hasMore) || consumed < slice.data.length
      if (
        data ||
        scanner.exhausted ||
        nextOffset <= cursor ||
        !slice.data ||
        (wait && waitMs > 0 && Date.now() >= deadline) ||
        (!hasMore && (!wait || slice.status !== "running" || !waitMs))
      ) {
        return {
          ok: true,
          data,
          status: slice.status,
          exitCode: slice.exitCode ?? null,
          nextOffset,
          hasMore,
          truncated,
        }
      }
      cursor = nextOffset
    }
  }

  async function kill(id: string): Promise<HostKillResult> {
    await returned
    try {
      const record = (await hostRpc.call("jobs.kill", {
        jobId: id,
        // Scoped: an agent may only kill what its own session owns. The host
        // rejects anything else, so one chat cannot reach another's jobs.
        requester: sessionOwner,
      })) as HostJobRecord
      return { ok: true, exitCode: record.exitCode ?? null }
    } catch (err) {
      return { ok: false, reason: errorText(err) }
    }
  }

  /**
   * Kill a job addressed by OS pid, for `terminate_process`.
   *
   * `matched: false` distinguishes "that pid is not one of our jobs" from a
   * failure, so the caller can fall back to signalling the pid directly
   * instead of refusing to act on a process we simply do not own.
   */
  async function killByPid(pid: number): Promise<HostKillByPidResult> {
    await returned
    try {
      const res = (await hostRpc.call("jobs.killByPid", { pid, requester: sessionOwner })) as {
        matched?: boolean
        job?: { id?: string } | null
      } | null
      if (!res?.matched) return { matched: false }
      return { matched: true, ok: true, jobId: res.job?.id ?? null }
    } catch (err) {
      return { matched: true, ok: false, reason: errorText(err) }
    }
  }

  /**
   * Ordinary disposal reaps session-owned jobs. Durable children must also
   * reap promoted jobs by origin before their executor can prove stop.
   */
  async function killAll(): Promise<void> {
    closing = true
    // A spawn already sent to the Host can complete after teardown starts.
    // Reap only after those admissions settle, and refuse every later spawn.
    await Promise.allSettled([...pendingSpawns, returned])
    if (!admittedSpawn) return
    try {
      await hostRpc.call("jobs.killOwnedBy", {
        owner: sessionOwner,
        ...(processOrigin ? { includeOrigin: true } : {}),
      })
    } catch {
      // Best-effort: the host also reaps session-owned jobs on its own grace
      // timer, and everything is killed at app exit regardless.
    }
    cursors.clear()
  }

  async function list(): Promise<HostBgShellRow[]> {
    return (await listInScope(Boolean(processOrigin))).map(toListRow)
  }

  /**
   * `lifecycle` asks only which leaders run (power, turn settlement): the Host
   * answers it even when this executor's stop proof is unconfirmed (ADR-0244).
   */
  async function listInScope(includeOrigin: boolean, lifecycle = false): Promise<HostJobRecord[]> {
    await returned
    // Admission is owned exclusively by this registry. Once closed, absence
    // of even an attempted spawn is a local proof, independent of Host health.
    if (closing && !admittedSpawn) return []
    // Deliberately NOT catch-and-return-[]. An empty array is a factual claim
    // ("this session has no background shells") and swallowing an RPC failure
    // — a 30 s host timeout, a closed channel — made "we could not ask" look
    // identical to "there are none". `list_shells` surfaces the throw as a
    // tool error instead.
    const { jobs, originSessionId } = (await hostRpc.call("jobs.list", {
      owner: sessionOwner,
      ...(includeOrigin ? { includeOrigin: true } : {}),
      ...(lifecycle ? { lifecycle: true } : {}),
    })) as {
      jobs?: HostJobRecord[] | null
      originSessionId?: string
    }
    if (
      (includeOrigin && originSessionId !== sessionId) ||
      !Array.isArray(jobs) ||
      jobs.some(
        (job) =>
          !["running", "exited", "killed", "interrupted", "failed"].includes(job.status ?? "")
      )
    )
      throw new Error(
        `Host did not return an authoritative ${includeOrigin ? "origin " : ""}jobs list`
      )
    return jobs
  }

  return {
    processOrigin,
    spawnBackground,
    read,
    waitForOutput,
    kill,
    killByPid,
    killAll,
    list,
    async hasRunningProcesses() {
      await returned
      return (
        admittedSpawn && (await listInScope(true, true)).some((job) => job.status === "running")
      )
    },
    async hasLiveProcesses() {
      await returned
      if (!admittedSpawn) return false
      if (!groupProofSupported) return true
      return (await listInScope(Boolean(processOrigin))).some(
        (job) => job.status !== "failed" && job.processGroupRunning !== false
      )
    },
  }
}

/** Shape a host record like the old `list()` rows so callers are unchanged. */
function toListRow(job: HostJobRecord): HostBgShellRow {
  const endedAt = job.endedAtMs ?? null
  return {
    id: job.id,
    ...(job.pid != null ? { pid: job.pid } : {}),
    command: job.command,
    status: job.status === "running" ? "running" : "exited",
    exitCode: job.exitCode ?? null,
    startedAt: job.startedAtMs,
    endedAt,
    durationMs: Math.max(0, (endedAt ?? Date.now()) - job.startedAtMs),
    cwd: job.cwd,
    // New, and only available now that jobs outlive their session.
    owner: job.owner,
    terminalStatus: job.status,
    droppedOutputBytes: job.droppedOutputBytes ?? 0,
  }
}

/** Choose an implemented host port; an RPC transport alone is not jobs readiness. */
export function createSessionBgShellRegistry({
  hostRpc,
  sessionId,
  backgroundProcessHost,
  processOrigin,
  delivery,
  onSettled,
  groupProofSupported = process.platform !== "win32",
}: {
  hostRpc?: HostRpcCaller | null | undefined
  sessionId: string
  backgroundProcessHost?: string | undefined
  processOrigin?: { childRunId: string; dispatchEpoch: number } | undefined
  delivery?: BackgroundDelivery | undefined
  /**
   * In-process shells only: the host supervisor reports a host job's end
   * itself (`jobs://exited`).
   */
  onSettled?: ((settlement: BackgroundJobSettlement) => void) | undefined
  groupProofSupported?: boolean | undefined
}): SessionBgShellRegistry {
  return hostRpc && backgroundProcessHost !== "sidecar"
    ? createHostBgShellRegistry({
        hostRpc,
        sessionId,
        processOrigin,
        delivery,
        groupProofSupported,
      })
    : createBgShellRegistry({ groupProofSupported, delivery, onSettled })
}
