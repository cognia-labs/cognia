/**
 * Brain durability (ADR-0059).
 *
 * The long-lived `cognia serve` brain runs directly against on-disk `node:sqlite`
 * WAL storage (`lib/db/sqlite-indexeddb/` + `./persistence/`): every committed
 * Dexie transaction IS a durable SQLite WAL `COMMIT` (`synchronous=FULL`) with
 * zero in-memory full-database copy, O(schema) startup, and bounded RSS.
 *
 * This module arms the account's on-disk SQLite store and adds:
 * - **Exit hooks**: SIGINT/SIGTERM request shutdown or close a standalone store.
 * - **RSS gauge**: `rss()` feeds the bridge pong frames with process RSS +
 *   monotonic commit sequence (`lastFlushAt`).
 */
import { getDb } from "@/lib/db/schema"

import { prepareBuiltinPluginSchema } from "../db/bootstrap"
import type { SnapshotSource } from "../db/snapshot"
import {
  openDurabilityStore,
  type DurabilityDbLike,
  type DurabilitySourceLike,
  type DurabilityStore,
} from "./persistence/store"
import type { DurabilityBackendId } from "./persistence/types"

export interface DurabilityOptions {
  /** Persistence home (`~/.cognia/serve` by default at the call site). */
  home: string
  accountId: string
  /** Injected process for signal hooks (tests). */
  proc?: Pick<NodeJS.Process, "on" | "off" | "memoryUsage">
  /** A managed Host stops its runtimes before calling dispose(). */
  onShutdownRequested?: () => void
  /** Warn when the long-lived brain crosses this RSS ceiling. */
  rssWarningBytes?: number
  /** Injected alert sink (tests/embedding). */
  onRssWarning?: (rssBytes: number, limitBytes: number) => void
}

export interface DurabilityHandle {
  /** The backend wire identifier this process armed. */
  backend: DurabilityBackendId
  /**
   * Required by `bootstrapHeadlessRuntimes`. A no-op: every committed
   * Dexie transaction is already on disk in SQLite WAL before it resolves.
   */
  notifyDbWrite: () => void
  /** RSS + monotonic commit sequence gauge for the bridge pong frames. */
  rss(): { rssBytes: number; lastFlushAt: number }
  /** Close the store + detach signal hooks. Safe to call more than once. */
  dispose(): Promise<void>
}

async function resolveDurabilitySources(): Promise<DurabilitySourceLike[]> {
  const { SCHEDULER_SNAPSHOT_EXCLUDED_TABLES } = await import("@/lib/scheduler/scheduler-db")
  const primary = getDb() as unknown as DurabilityDbLike
  return [
    {
      name: primary.name ?? "CogniaDB",
      db: primary,
      excludeTables: SCHEDULER_SNAPSHOT_EXCLUDED_TABLES,
    },
  ]
}

export async function startDurability(opts: DurabilityOptions): Promise<DurabilityHandle> {
  const proc = opts.proc ?? process
  const rssWarningBytes = opts.rssWarningBytes ?? 1_500 * 1024 * 1024
  const onRssWarning =
    opts.onRssWarning ??
    ((rssBytes: number, limitBytes: number) => {
      process.emitWarning(
        `cognia serve RSS ${rssBytes} bytes exceeded the ${limitBytes} byte durability ceiling`,
        { code: "COGNIA_SERVE_RSS_HIGH" }
      )
    })
  let rssWarningActive = false

  function readRss(): number {
    const rssBytes = proc.memoryUsage().rss
    if (rssBytes >= rssWarningBytes) {
      if (!rssWarningActive) onRssWarning(rssBytes, rssWarningBytes)
      rssWarningActive = true
    } else {
      rssWarningActive = false
    }
    return rssBytes
  }

  const store: DurabilityStore = await openDurabilityStore({
    home: opts.home,
    accountId: opts.accountId,
    getSources: resolveDurabilitySources,
    prepareDynamicSchema: (sources, persistedVersions, persistedTables) =>
      prepareBuiltinPluginSchema(
        sources as unknown as SnapshotSource[],
        persistedVersions,
        persistedTables,
        { home: opts.home }
      ),
    whenReady: async () => {
      const { whenSeeded } = await import("@/lib/db/schema")
      await whenSeeded()
    },
  })

  const onSignal =
    opts.onShutdownRequested ??
    (() => {
      void dispose()
    })
  proc.on("SIGINT", onSignal)
  proc.on("SIGTERM", onSignal)

  function dispose(): Promise<void> {
    proc.off?.("SIGINT", onSignal)
    proc.off?.("SIGTERM", onSignal)
    return store.close()
  }

  return {
    backend: store.backendId,
    notifyDbWrite: () => {},
    rss: () => ({ rssBytes: readRss(), lastFlushAt: store.sequence() }),
    dispose,
  }
}
