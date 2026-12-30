/**
 * The write half of plugin telemetry: what the plugin detail Data tab reads
 * through `./query.ts`.
 *
 * Four seams report calls here: every `ctx.*` API call (the governed
 * context's metadata-only audit, `recordPluginApiAudit`), every agent tool
 * execution (`lib/plugin/core/invoke-plugin-tool.ts`), every manifest command
 * a plugin handles (`PluginLifecycleHooks.dispatchOnCommand`), and every
 * command a plugin registered itself, however it was invoked (the command
 * registry's `observeCommandExecutions`).
 *
 * Calls are folded into hourly deltas in memory and merged into
 * `pluginTelemetry` in one transaction per flush. A flush is scheduled
 * {@link TELEMETRY_FLUSH_DELAY_MS} after the first call since the previous
 * one, and runs early when the page is hidden or unloaded. Nothing runs while
 * no plugin is called: there is no interval and no polling. A failed write
 * keeps its deltas for the next flush, up to {@link MAX_PENDING_TELEMETRY_ROWS}
 * rows, past which the oldest hours are dropped and logged. Rows older than
 * {@link TELEMETRY_RETENTION_DAYS} are pruned at most once a day, after a
 * successful flush and once shortly after start.
 *
 * Telemetry never fails the call it describes: recording is synchronous and
 * cannot throw, and the database is imported lazily so a caller on a path
 * with no database does not drag it in.
 */

import { loggers } from "@cognia/logging"
import { registerPendingAccountWriteFlusher } from "@/lib/accounts/pending-write-flush"
import {
  clearPluginApiAuditEvents,
  subscribePluginApiAudit,
  type PluginApiAuditEvent,
} from "@/lib/plugin/contracts/interface-catalog"
import { observeCommandExecutions } from "@/lib/plugin/commands/registry"
import type { PluginTelemetryChannel, PluginTelemetryDelta } from "@/lib/db/plugin-telemetry"
import { emptyLatencyBuckets, latencyBucketIndex, normalizeDurationMs } from "./latency"

export const TELEMETRY_FLUSH_DELAY_MS = 10_000
export const TELEMETRY_RETENTION_DAYS = 30
export const TELEMETRY_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000
export const MAX_PENDING_TELEMETRY_ROWS = 5_000
export const HOUR_MS = 60 * 60 * 1000

/** One finished call. */
export interface PluginTelemetryEvent {
  pluginId: string
  channel: PluginTelemetryChannel
  /** Tool name, command id, or API method id. */
  name: string
  durationMs: number
  ok: boolean
  errorCode?: string
  /** When the call finished (ms); defaults to now. */
  at?: number
}

export interface PluginTelemetryRecorderDeps {
  merge: (deltas: readonly PluginTelemetryDelta[], now: number) => Promise<void>
  prune: (before: number) => Promise<number>
  now: () => number
}

const defaultDeps: PluginTelemetryRecorderDeps = {
  merge: async (deltas, now) => {
    const { mergePluginTelemetryDeltas } = await import("@/lib/db/plugin-telemetry")
    await mergePluginTelemetryDeltas(deltas, now)
  },
  prune: async (before) => {
    const { prunePluginTelemetry } = await import("@/lib/db/plugin-telemetry")
    return prunePluginTelemetry(before)
  },
  now: () => Date.now(),
}

function hourStartOf(at: number): number {
  return Math.floor(at / HOUR_MS) * HOUR_MS
}

function deltaKey(
  delta: Pick<PluginTelemetryDelta, "pluginId" | "hourStart" | "channel" | "name">
) {
  return `${delta.pluginId}|${delta.hourStart}|${delta.channel}|${delta.name}`
}

function addDelta(target: PluginTelemetryDelta, source: PluginTelemetryDelta): void {
  target.calls += source.calls
  target.failures += source.failures
  target.totalMs += source.totalMs
  for (let index = 0; index < source.latencyBuckets.length; index += 1) {
    target.latencyBuckets[index] =
      (target.latencyBuckets[index] ?? 0) + source.latencyBuckets[index]
  }
  if (
    source.lastErrorCode !== undefined &&
    (source.lastErrorAt ?? 0) >= (target.lastErrorAt ?? 0)
  ) {
    target.lastErrorCode = source.lastErrorCode
    target.lastErrorAt = source.lastErrorAt
  }
}

function cloneDelta(delta: PluginTelemetryDelta): PluginTelemetryDelta {
  return { ...delta, latencyBuckets: [...delta.latencyBuckets] }
}

export class PluginTelemetryRecorder {
  private pending = new Map<string, PluginTelemetryDelta>()
  private timer: ReturnType<typeof setTimeout> | null = null
  private flushing: Promise<void> | null = null
  /** Plugins whose deltas were discarded while a batch of theirs was being written. */
  private discardedInFlight: Set<string> | null = null
  private lastPruneAt = 0
  private failureStreak = 0
  private disposed = false

  constructor(private readonly deps: PluginTelemetryRecorderDeps = defaultDeps) {}

  /** Fold one finished call into the pending deltas and schedule a flush. Never throws. */
  record(event: PluginTelemetryEvent): void {
    if (this.disposed || !event.pluginId || !event.name) return
    const durationMs = normalizeDurationMs(event.durationMs)
    const at = event.at ?? this.deps.now()
    const latencyBuckets = emptyLatencyBuckets()
    latencyBuckets[latencyBucketIndex(durationMs)] = 1
    this.merge({
      pluginId: event.pluginId,
      hourStart: hourStartOf(at),
      channel: event.channel,
      name: event.name,
      calls: 1,
      failures: event.ok ? 0 : 1,
      totalMs: Number.isFinite(durationMs) ? durationMs : 0,
      latencyBuckets,
      ...(!event.ok && event.errorCode ? { lastErrorCode: event.errorCode, lastErrorAt: at } : {}),
    })
    this.schedule()
  }

  /** Deltas not yet written, for one plugin (copies). */
  pendingFor(pluginId: string): PluginTelemetryDelta[] {
    const rows: PluginTelemetryDelta[] = []
    for (const delta of this.pending.values()) {
      if (delta.pluginId === pluginId) rows.push(cloneDelta(delta))
    }
    return rows
  }

  /** Every pending delta (copies). */
  pendingAll(): PluginTelemetryDelta[] {
    return Array.from(this.pending.values(), cloneDelta)
  }

  /**
   * Forget a plugin's unwritten deltas before its stored rows are deleted.
   * Resolves once no write that still carries its earlier deltas is running,
   * so the caller's delete runs after it and a failed one is never retried.
   */
  async discardPlugin(pluginId: string): Promise<void> {
    for (const [key, delta] of this.pending) {
      if (delta.pluginId === pluginId) this.pending.delete(key)
    }
    if (!this.flushing) return
    this.discardedInFlight?.add(pluginId)
    while (this.flushing) await this.flushing
  }

  get pendingSize(): number {
    return this.pending.size
  }

  /**
   * Write every pending delta now. Concurrent calls share one write; deltas
   * recorded during it are written by a second pass. Resolves once written or
   * kept for retry — never rejects.
   */
  async flush(): Promise<void> {
    this.clearTimer()
    while (this.flushing) await this.flushing
    if (this.pending.size === 0) return
    const batch = Array.from(this.pending.values())
    this.pending = new Map()
    const run = this.write(batch)
    this.flushing = run
    try {
      await run
    } finally {
      this.flushing = null
    }
  }

  /** Prune rows past retention if the last prune is a day old. Never rejects. */
  async pruneIfDue(): Promise<void> {
    const now = this.deps.now()
    if (now - this.lastPruneAt < TELEMETRY_PRUNE_INTERVAL_MS) return
    this.lastPruneAt = now
    try {
      await this.deps.prune(now - TELEMETRY_RETENTION_DAYS * 24 * HOUR_MS)
    } catch (error) {
      loggers.plugin.warn("Plugin telemetry prune failed; retrying within the hour", {
        error: error instanceof Error ? error.message : String(error),
      })
      // Retry on a later flush rather than never again this session.
      this.lastPruneAt = now - TELEMETRY_PRUNE_INTERVAL_MS + HOUR_MS
    }
  }

  /** Retired counters must not retry into a different account database. */
  dispose(): void {
    this.disposed = true
    this.clearTimer()
    this.pending.clear()
  }

  private async write(batch: PluginTelemetryDelta[]): Promise<void> {
    const discarded = new Set<string>()
    this.discardedInFlight = discarded
    try {
      await this.deps.merge(batch, this.deps.now())
      this.failureStreak = 0
    } catch (error) {
      this.failureStreak += 1
      // Everything pending now was recorded after this batch was taken, so
      // the batch is the older side of each merge and loses a last-error tie.
      for (const delta of batch) {
        if (discarded.has(delta.pluginId)) continue
        const key = deltaKey(delta)
        const older = cloneDelta(delta)
        const newer = this.pending.get(key)
        if (newer) addDelta(older, newer)
        this.pending.set(key, older)
      }
      this.enforcePendingCap()
      if (this.failureStreak === 1) {
        loggers.plugin.warn("Plugin telemetry flush failed; keeping the rollups for a retry", {
          rows: batch.length,
          error: error instanceof Error ? error.message : String(error),
        })
      }
      this.schedule()
      return
    } finally {
      this.discardedInFlight = null
    }
    await this.pruneIfDue()
  }

  private merge(delta: PluginTelemetryDelta): void {
    const key = deltaKey(delta)
    const current = this.pending.get(key)
    if (current) addDelta(current, delta)
    else this.pending.set(key, cloneDelta(delta))
  }

  private enforcePendingCap(): void {
    const excess = this.pending.size - MAX_PENDING_TELEMETRY_ROWS
    if (excess <= 0) return
    const oldestFirst = Array.from(this.pending.entries()).sort(
      ([, a], [, b]) => a.hourStart - b.hourStart
    )
    for (const [key] of oldestFirst.slice(0, excess)) this.pending.delete(key)
    loggers.plugin.warn("Plugin telemetry dropped unwritten rollups past the pending cap", {
      dropped: excess,
    })
  }

  private schedule(): void {
    if (this.timer || this.pending.size === 0) return
    this.timer = setTimeout(() => {
      this.timer = null
      void this.flush()
    }, TELEMETRY_FLUSH_DELAY_MS)
    unrefTimer(this.timer)
  }

  private clearTimer(): void {
    if (!this.timer) return
    clearTimeout(this.timer)
    this.timer = null
  }
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  const handle = timer as unknown as { unref?: () => void }
  if (typeof handle.unref === "function") handle.unref()
}

/**
 * An API audit event as a telemetry call. A shadow-mode denial is a call that
 * ran and succeeded (the policy only reported it), so it does not count as a
 * failure.
 */
export function apiAuditToTelemetry(event: PluginApiAuditEvent): PluginTelemetryEvent {
  const shadow = event.outcome === "denied" && event.errorCode?.startsWith("SHADOW_") === true
  const ok = event.outcome === "allowed" || shadow
  return {
    pluginId: event.pluginId,
    channel: "api",
    name: event.methodId,
    durationMs: event.durationMs,
    ok,
    ...(!ok ? { errorCode: event.errorCode ?? event.outcome.toUpperCase() } : {}),
    ...(event.timestamp !== undefined ? { at: event.timestamp } : {}),
  }
}

let recorder: PluginTelemetryRecorder | null = null
let startupPrune: Promise<void> | undefined
let stopActive: (() => void) | null = null
let generation = 0

/** Work started before retirement cannot publish to the next runtime. */
export function getPluginTelemetryGeneration(): number {
  return generation
}

export function getPluginTelemetryRecorder(): PluginTelemetryRecorder {
  recorder ??= new PluginTelemetryRecorder()
  return recorder
}

/** Report one finished call. Safe from any path; never throws. */
export function recordPluginTelemetry(event: PluginTelemetryEvent): void {
  try {
    getPluginTelemetryRecorder().record(event)
  } catch (error) {
    loggers.plugin.debug("Skipped a plugin telemetry event", {
      pluginId: event.pluginId,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

/**
 * Start collecting `ctx.*` API calls and flushing on page hide. Idempotent:
 * the plugin manager may initialize more than once in a session. Tool and
 * command calls are recorded whether or not this ran.
 */
export function startPluginTelemetry(): () => void {
  if (stopActive) return stopActive
  const active = getPluginTelemetryRecorder()
  const unregister = registerPendingAccountWriteFlusher(() => active.flush())
  const unsubscribeAudit = subscribePluginApiAudit((event) => {
    active.record(apiAuditToTelemetry(event))
  })
  // Commands a plugin registered itself; its manifest commands are reported
  // by `PluginLifecycleHooks.dispatchOnCommand`.
  const unobserveCommands = observeCommandExecutions((execution) => {
    active.record({
      pluginId: execution.pluginId,
      channel: "command",
      name: execution.commandId,
      durationMs: execution.durationMs,
      ok: execution.ok,
      ...(execution.ok
        ? {}
        : {
            errorCode: execution.error instanceof Error ? execution.error.name : "UNKNOWN",
          }),
    })
  })
  const flushNow = () => void active.flush()
  const onVisibility = () => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") flushNow()
  }
  const hasWindow = typeof window !== "undefined" && typeof window.addEventListener === "function"
  const hasDocument =
    typeof document !== "undefined" && typeof document.addEventListener === "function"
  if (hasWindow) window.addEventListener("pagehide", flushNow)
  if (hasDocument) document.addEventListener("visibilitychange", onVisibility)
  // One prune shortly after start, off the boot path; later ones ride flushes.
  const pruneTimer = setTimeout(() => {
    startupPrune = active.pruneIfDue()
  }, TELEMETRY_FLUSH_DELAY_MS)
  unrefTimer(pruneTimer)
  stopActive = () => {
    unregister()
    unsubscribeAudit()
    unobserveCommands()
    clearTimeout(pruneTimer)
    if (hasWindow) window.removeEventListener("pagehide", flushNow)
    if (hasDocument) document.removeEventListener("visibilitychange", onVisibility)
    stopActive = null
  }
  return stopActive
}

/** Stop collecting API calls and write what is pending. Safe when not started. */
export async function stopPluginTelemetry(): Promise<void> {
  generation++
  stopActive?.()
  clearPluginApiAuditEvents()
  const retiring = recorder
  const pruning = startupPrune
  recorder = null
  startupPrune = undefined
  if (!retiring) return
  await Promise.all([retiring.flush(), pruning])
  if (retiring.pendingSize) {
    loggers.plugin.warn("Plugin telemetry stopped with unwritten rollups", {
      rows: retiring.pendingSize,
    })
  }
  retiring.dispose()
}

/**
 * Forget a plugin's telemetry: its unwritten deltas and its stored rows.
 * Called when a plugin is uninstalled together with its data.
 */
export async function deletePluginTelemetryData(pluginId: string): Promise<number> {
  await recorder?.discardPlugin(pluginId)
  const { deletePluginTelemetryRows } = await import("@/lib/db/plugin-telemetry")
  return deletePluginTelemetryRows(pluginId)
}

/** Test-only: drop the singleton and its listeners. */
export function __resetPluginTelemetryForTesting(): void {
  stopActive?.()
  recorder?.dispose()
  recorder = null
  startupPrune = undefined
}
