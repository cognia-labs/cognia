// Plugin telemetry hourly rollups (`pluginTelemetry`, Dexie v281).
//
// One row per (plugin, hour, channel, name): how many calls a plugin's tool,
// command or `ctx.*` API method took in that hour, how many failed, their
// summed duration, and a latency histogram over the fixed bounds in
// `lib/plugin/telemetry/latency.ts`. The recorder accumulates deltas in memory
// and merges them here in one transaction per flush, so two windows flushing
// the same hour add up instead of overwriting each other. Rows older than the
// retention window are pruned by the recorder; uninstalling a plugin with its
// data deletes its rows.

import { getDb } from "./schema"

/** What produced the call: an agent tool, a plugin command, or a `ctx.*` method. */
export type PluginTelemetryChannel = "tool" | "api" | "command"

export interface PluginTelemetryRow {
  /** `${pluginId}|${hourStart}|${channel}|${name}`. */
  id: string
  pluginId: string
  /** Start of the epoch hour the calls finished in (ms). */
  hourStart: number
  channel: PluginTelemetryChannel
  /** Tool name, command id, or API method id. */
  name: string
  calls: number
  failures: number
  /** Summed call duration (ms). */
  totalMs: number
  /** Call counts per latency bucket, indexed like `PLUGIN_LATENCY_BOUNDS_MS` plus one overflow bucket. */
  latencyBuckets: number[]
  /** Error code of the most recent failure in the hour. */
  lastErrorCode?: string
  /** When that failure happened (ms). Windows flush out of order, so this decides which code is latest. */
  lastErrorAt?: number
  updatedAt: number
}

/** One flush's contribution to a row. */
export type PluginTelemetryDelta = Omit<PluginTelemetryRow, "id" | "updatedAt">

export function pluginTelemetryRowId(
  pluginId: string,
  hourStart: number,
  channel: PluginTelemetryChannel,
  name: string
): string {
  return `${pluginId}|${hourStart}|${channel}|${name}`
}

function addBuckets(left: readonly number[], right: readonly number[]): number[] {
  const length = Math.max(left.length, right.length)
  const sum = new Array<number>(length)
  for (let index = 0; index < length; index += 1) {
    sum[index] = (left[index] ?? 0) + (right[index] ?? 0)
  }
  return sum
}

/** Add a delta to the stored row (or start one). Pure. */
export function mergePluginTelemetryRow(
  existing: PluginTelemetryRow | undefined,
  delta: PluginTelemetryDelta,
  now: number
): PluginTelemetryRow {
  const id = pluginTelemetryRowId(delta.pluginId, delta.hourStart, delta.channel, delta.name)
  const latest =
    delta.lastErrorCode !== undefined && (delta.lastErrorAt ?? 0) >= (existing?.lastErrorAt ?? 0)
      ? delta
      : existing
  return {
    id,
    pluginId: delta.pluginId,
    hourStart: delta.hourStart,
    channel: delta.channel,
    name: delta.name,
    calls: (existing?.calls ?? 0) + delta.calls,
    failures: (existing?.failures ?? 0) + delta.failures,
    totalMs: (existing?.totalMs ?? 0) + delta.totalMs,
    latencyBuckets: addBuckets(existing?.latencyBuckets ?? [], delta.latencyBuckets),
    ...(latest?.lastErrorCode !== undefined ? { lastErrorCode: latest.lastErrorCode } : {}),
    ...(latest?.lastErrorAt !== undefined ? { lastErrorAt: latest.lastErrorAt } : {}),
    updatedAt: now,
  }
}

/**
 * Merge a flush's deltas into their rows in one read-write transaction. A
 * failure writes nothing, so the caller can keep the deltas and retry.
 */
export async function mergePluginTelemetryDeltas(
  deltas: readonly PluginTelemetryDelta[],
  now: number = Date.now()
): Promise<void> {
  if (deltas.length === 0) return
  const db = getDb()
  await db.transaction("rw", db.pluginTelemetry, async () => {
    const ids = deltas.map((delta) =>
      pluginTelemetryRowId(delta.pluginId, delta.hourStart, delta.channel, delta.name)
    )
    const existing = await db.pluginTelemetry.bulkGet(ids)
    await db.pluginTelemetry.bulkPut(
      deltas.map((delta, index) => mergePluginTelemetryRow(existing[index], delta, now))
    )
  })
}

/** A plugin's rows whose hour starts in `[since, until)`. */
export async function listPluginTelemetryRows(
  pluginId: string,
  since: number,
  until: number
): Promise<PluginTelemetryRow[]> {
  if (until <= since) return []
  return getDb()
    .pluginTelemetry.where("[pluginId+hourStart]")
    .between([pluginId, since], [pluginId, until], true, false)
    .toArray()
}

/** Every plugin's rows whose hour starts at or after `since`. */
export async function listTelemetryRowsSince(since: number): Promise<PluginTelemetryRow[]> {
  return getDb().pluginTelemetry.where("hourStart").aboveOrEqual(since).toArray()
}

/** Delete rows whose hour started before `before`. Returns the count removed. */
export async function prunePluginTelemetry(before: number): Promise<number> {
  return getDb().pluginTelemetry.where("hourStart").below(before).delete()
}

/** Delete every row of one plugin (uninstall with data). Returns the count removed. */
export async function deletePluginTelemetryRows(pluginId: string): Promise<number> {
  return getDb().pluginTelemetry.where("pluginId").equals(pluginId).delete()
}
