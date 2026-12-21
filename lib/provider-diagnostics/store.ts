/**
 * Dexie persistence, indexed queries, pruning, and redacted export for provider diagnostics.
 *
 * Stores diagnostic jobs, benchmark samples, and balance snapshots while ensuring
 * exported JSON/CSV strips credentials and technical failure details.
 */

import type {
  ProviderBalanceSnapshot,
  ProviderDiagnosticJob,
  ProviderDiagnosticSample,
} from "@cognia/provider-types"

import Dexie from "dexie"

import { getDb } from "@/lib/db/schema"
import { uniqueIndexKeys } from "@/lib/db/unique-keys"

/** Filter and limit options for querying stored provider diagnostic samples. */
export interface ProviderDiagnosticHistoryQuery {
  providerId?: string
  modelId?: string
  status?: ProviderDiagnosticSample["status"]
  from?: number
  to?: number
  limit?: number
}

/** Filter and limit options for querying stored provider balance snapshots. */
export interface ProviderBalanceHistoryQuery {
  providerId?: string
  sourceId?: string
  limit?: number
}

/** Insert or update a provider diagnostic job record in Dexie. */
export async function recordProviderDiagnosticJob(
  job: ProviderDiagnosticJob
): Promise<ProviderDiagnosticJob> {
  await getDb().providerDiagnosticJobs.put(job)
  return job
}

/** Insert or update a provider diagnostic sample record in Dexie. */
export async function recordProviderDiagnosticSample(
  sample: ProviderDiagnosticSample
): Promise<ProviderDiagnosticSample> {
  await getDb().providerDiagnosticSamples.put(sample)
  return sample
}

/** Insert or update a provider balance snapshot record in Dexie. */
export async function recordProviderBalanceSnapshot(
  snapshot: ProviderBalanceSnapshot
): Promise<ProviderBalanceSnapshot> {
  await getDb().providerBalanceSnapshots.put(snapshot)
  return snapshot
}

/** Query stored diagnostic samples matching optional provider, model, status, and time bounds, newest first. */
export async function queryProviderDiagnosticHistory(
  query: ProviderDiagnosticHistoryQuery
): Promise<ProviderDiagnosticSample[]> {
  const table = getDb().providerDiagnosticSamples
  const lower = query.from ?? Dexie.minKey
  const upper = query.to ?? Dexie.maxKey
  let collection =
    query.providerId !== undefined
      ? table
          .where("[providerId+startedAt]")
          .between([query.providerId, lower], [query.providerId, upper], true, true)
          .reverse()
      : table.where("startedAt").between(lower, upper, true, true).reverse()

  if (query.modelId !== undefined || query.status !== undefined) {
    collection = collection.filter(
      (row) =>
        (query.modelId === undefined || row.modelId === query.modelId) &&
        (query.status === undefined || row.status === query.status)
    )
  }
  if (query.limit !== undefined) {
    collection = collection.limit(Math.max(0, query.limit))
  }
  return collection.toArray()
}

/**
 * Latest sample per provider — one indexed `last()` per distinct provider id
 * over `[providerId+startedAt]` instead of a full-table scan. The provider rail
 * re-derives its diagnostic badges from this on every table change; with the
 * scan that was every sample ever recorded (pruning keeps it bounded, but a
 * busy install still carries thousands of rows).
 */
export async function queryLatestProviderDiagnosticSamples(): Promise<
  Map<string, ProviderDiagnosticSample>
> {
  const table = getDb().providerDiagnosticSamples
  const providerIds = (await uniqueIndexKeys(table.orderBy("providerId"))) as string[]
  const latest = new Map<string, ProviderDiagnosticSample>()
  await Promise.all(
    providerIds.map(async (providerId) => {
      const sample = await table
        .where("[providerId+startedAt]")
        .between([providerId, Dexie.minKey], [providerId, Dexie.maxKey])
        .last()
      if (sample) latest.set(providerId, sample)
    })
  )
  return latest
}

/**
 * Latest sample per model for ONE provider (`Map<modelId, sample>`), read from
 * the `providerId` index. Only the selected provider's models need badges, so
 * this replaces scanning every provider's samples for model-level rows.
 */
export async function queryLatestProviderModelDiagnosticSamples(
  providerId: string
): Promise<Map<string, ProviderDiagnosticSample>> {
  const rows = await getDb()
    .providerDiagnosticSamples.where("providerId")
    .equals(providerId)
    .toArray()
  const latest = new Map<string, ProviderDiagnosticSample>()
  for (const row of rows) {
    const key = row.modelId ?? ""
    const current = latest.get(key)
    if (!current || row.startedAt > current.startedAt) latest.set(key, row)
  }
  return latest
}

/** List stored balance snapshots matching optional provider and source filters, newest first. */
export async function listProviderBalanceSnapshots(
  query: ProviderBalanceHistoryQuery
): Promise<ProviderBalanceSnapshot[]> {
  const table = getDb().providerBalanceSnapshots
  let collection =
    query.providerId !== undefined
      ? table
          .where("[providerId+fetchedAt]")
          .between([query.providerId, Dexie.minKey], [query.providerId, Dexie.maxKey], true, true)
          .reverse()
      : query.sourceId !== undefined
        ? table
            .where("[sourceId+fetchedAt]")
            .between([query.sourceId, Dexie.minKey], [query.sourceId, Dexie.maxKey], true, true)
            .reverse()
        : table.orderBy("fetchedAt").reverse()

  if (query.providerId !== undefined && query.sourceId !== undefined) {
    collection = collection.filter((row) => row.sourceId === query.sourceId)
  }
  if (query.limit !== undefined) {
    collection = collection.limit(Math.max(0, query.limit))
  }
  return collection.toArray()
}

/** Delete stored diagnostic jobs, samples, and balance snapshots globally or for a single provider. */
export async function clearProviderDiagnosticHistory(query: {
  providerId?: string
}): Promise<void> {
  const db = getDb()
  await db.transaction(
    "rw",
    db.providerDiagnosticJobs,
    db.providerDiagnosticSamples,
    db.providerBalanceSnapshots,
    async () => {
      if (query.providerId === undefined) {
        await Promise.all([
          db.providerDiagnosticJobs.clear(),
          db.providerDiagnosticSamples.clear(),
          db.providerBalanceSnapshots.clear(),
        ])
        return
      }
      await Promise.all([
        db.providerDiagnosticJobs.where("providerId").equals(query.providerId).delete(),
        db.providerDiagnosticSamples.where("providerId").equals(query.providerId).delete(),
        db.providerBalanceSnapshots.where("providerId").equals(query.providerId).delete(),
      ])
    }
  )
}

/** Delete diagnostic records older than `retentionMs` and trim oldest rows above `rowLimit`. */
export async function pruneProviderDiagnosticHistory({
  now = Date.now(),
  retentionMs = 90 * 24 * 60 * 60 * 1_000,
  rowLimit = 20_000,
}: {
  now?: number
  retentionMs?: number
  rowLimit?: number
} = {}): Promise<void> {
  const db = getDb()
  const cutoff = now - retentionMs
  await db.transaction(
    "rw",
    db.providerDiagnosticJobs,
    db.providerDiagnosticSamples,
    db.providerBalanceSnapshots,
    async () => {
      await Promise.all([
        db.providerDiagnosticJobs.where("startedAt").below(cutoff).delete(),
        db.providerDiagnosticSamples.where("startedAt").below(cutoff).delete(),
        db.providerBalanceSnapshots.where("fetchedAt").below(cutoff).delete(),
      ])

      const [jobs, samples, balances] = await Promise.all([
        db.providerDiagnosticJobs.toArray(),
        db.providerDiagnosticSamples.toArray(),
        db.providerBalanceSnapshots.toArray(),
      ])
      const rows = [
        ...jobs.map((row) => ({ table: "jobs" as const, id: row.id, at: row.startedAt })),
        ...samples.map((row) => ({ table: "samples" as const, id: row.id, at: row.startedAt })),
        ...balances.map((row) => ({ table: "balances" as const, id: row.id, at: row.fetchedAt })),
      ].sort((a, b) => a.at - b.at)
      const overflow = rows.slice(0, Math.max(0, rows.length - Math.max(0, rowLimit)))
      await Promise.all([
        db.providerDiagnosticJobs.bulkDelete(
          overflow.filter((row) => row.table === "jobs").map((row) => row.id)
        ),
        db.providerDiagnosticSamples.bulkDelete(
          overflow.filter((row) => row.table === "samples").map((row) => row.id)
        ),
        db.providerBalanceSnapshots.bulkDelete(
          overflow.filter((row) => row.table === "balances").map((row) => row.id)
        ),
      ])
    }
  )
}

function sanitizedEndpoint(endpoint: string): string {
  try {
    const url = new URL(endpoint)
    url.username = ""
    url.password = ""
    url.search = ""
    url.hash = ""
    return url.toString()
  } catch {
    return "[INVALID ENDPOINT]"
  }
}

function sanitizedSample(sample: ProviderDiagnosticSample): ProviderDiagnosticSample {
  return {
    ...sample,
    endpoint: sanitizedEndpoint(sample.endpoint),
    ...(sample.failure
      ? { failure: { ...sample.failure, message: "[REDACTED TECHNICAL DETAIL]" } }
      : {}),
  }
}

/** Export queried diagnostic samples as sanitized JSON or CSV with credentials and error details redacted. */
export async function exportProviderDiagnosticHistory({
  format,
  ...query
}: ProviderDiagnosticHistoryQuery & { format: "json" | "csv" }): Promise<string> {
  const rows = (await queryProviderDiagnosticHistory(query)).map(sanitizedSample)
  if (format === "json") return JSON.stringify(rows, null, 2)
  const columns = [
    "id",
    "jobId",
    "providerId",
    "modelId",
    "endpoint",
    "capability",
    "status",
    "sampleRole",
    "startedAt",
    "completedAt",
    "ttftMs",
    "totalDurationMs",
    "outputTokensPerSecond",
    "outputTokensEstimated",
    "visibleCharactersPerSecond",
    "estimatedCostUsd",
    "failureCode",
  ]
  const escape = (value: unknown) => `"${String(value ?? "").replaceAll('"', '""')}"`
  return [
    columns.join(","),
    ...rows.map((row) =>
      [
        row.id,
        row.jobId,
        row.providerId,
        row.modelId,
        row.endpoint,
        row.capability,
        row.status,
        row.sampleRole,
        row.startedAt,
        row.completedAt,
        row.metrics?.ttftMs,
        row.metrics?.totalDurationMs,
        row.metrics?.outputTokensPerSecond,
        row.metrics?.outputTokensEstimated,
        row.metrics?.visibleCharactersPerSecond,
        row.metrics?.estimatedCostUsd,
        row.failure?.code,
      ]
        .map(escape)
        .join(",")
    ),
  ].join("\n")
}
