/**
 * v304 (ADR-0281 §8): one setting says where an environment's work runs. It
 * used to be three (`target`, `localContainer`, `hostProcess`), which could
 * contradict each other. A row keeps the place it really ran in.
 *
 * Works on the passed transaction only and never calls `getDb()`.
 */

import Dexie, { type Transaction } from "dexie"
import type { RunTarget } from "@cognia/plugin-contract/types/project-environment"

type Row = Record<string, unknown>

/** `alwaysOn`: this database is an always-on Host's own. */
export async function upgradeRunTargets(tx: Transaction, alwaysOn: boolean): Promise<void> {
  const versions = tx.table<Row, string>("projectEnvironmentVersions")
  await versions.bulkPut(converted(await versions.toArray(), alwaysOn))

  const table = tx.table<Row, string>("projectEnvironments")
  const rows = await table.toArray()
  const changed = converted(rows, alwaysOn)
  if (changed.length === 0) return
  // A paired device cannot tell what `hostProcess` meant on its Host, so the
  // Host's rows get a new stamp and are sent again.
  const deleted = await tx
    .table<{ deletedAt: number }>("syncTombstones")
    .where("[table+deletedAt]")
    .between([table.name, Dexie.minKey], [table.name, Dexie.maxKey])
    .last()
  const updatedAt = Math.max(
    Date.now(),
    ...rows.map((row) => Number(row.updatedAt) + 1),
    (deleted?.deletedAt ?? 0) + 1
  )
  await table.bulkPut(
    changed.map((row) => ("syncedFromHostAt" in row ? row : { ...row, updatedAt }))
  )
}

function converted(rows: readonly Row[], alwaysOn: boolean): Row[] {
  return rows.flatMap((row) => {
    const runtime = row.runtime as Row | undefined
    if (!runtime) return []
    const next = withRunTarget(runtime, alwaysOn)
    return next === runtime ? [] : [{ ...row, runtime: next }]
  })
}

/**
 * A desktop ignored `hostProcess`. `localContainer` won over every target but
 * a named provider, where the run went.
 */
export function withRunTarget(runtime: Row, alwaysOn: boolean): Row {
  const { localContainer, hostProcess, ...rest } = runtime
  const named = rest.target as RunTarget | undefined
  if (named && localContainer === undefined && hostProcess === undefined) return runtime
  const target: RunTarget =
    alwaysOn && hostProcess === true
      ? { kind: "process" }
      : localContainer === true && named?.kind !== "provider"
        ? { kind: "local" }
        : (named ?? { kind: "auto" })
  return { ...rest, target }
}
