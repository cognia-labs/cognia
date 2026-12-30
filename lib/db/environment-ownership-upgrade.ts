/**
 * v298 (ADR-0281): an environment is one stored definition with a revision,
 * its setups are rows of their own, and a conversation or task stores which
 * environment it chose instead of an id that could also mean "none".
 *
 * Works on the passed transaction only and never calls `getDb()`.
 */

import type { Transaction } from "dexie"
import type { EnvironmentChoice } from "@cognia/plugin-contract/types/project-environment"

type Row = Record<string, unknown>
type StoredRun = Row & { attemptId?: string; status: string; startedAt: number }

const PAGE = 500
/** The two ids that used to say "no environment". */
const NO_ENVIRONMENT = new Set(["", "__none__"])

export async function upgradeEnvironmentOwnership(tx: Transaction): Promise<void> {
  const environments = await upgradeDefinitions(tx)
  await upgradeVersions(tx)
  await settleDefaults(tx, environments)
  await rewriteContexts(tx, "sessions", withEnvironmentChoice)
  await rewriteContexts(tx, "scheduledTasks", (row) => {
    const payload =
      typeof row.payload === "string"
        ? upgradeTaskPayload(row.payload)
        : withEnvironmentChoice(row.payload as Row)
    return payload === row.payload ? row : { ...row, payload }
  })
}

async function upgradeDefinitions(tx: Transaction): Promise<Row[]> {
  const table = tx.table<Row, string>("projectEnvironments")
  const runs: Row[] = []
  const upgraded = (await table.toArray()).map((row) => {
    const { lastInitialization, initializationHistory, ...environment } = row
    runs.push(
      ...storedRuns(
        environment,
        initializationHistory as StoredRun[] | undefined,
        lastInitialization as StoredRun | undefined
      )
    )
    return {
      ...environment,
      ...withoutBrowserSidecar(environment),
      isEnabled: environment.isEnabled !== false,
      setupScript: environment.setupScript ?? { default: "" },
      actions: environment.actions ?? [],
      variables: environment.variables ?? {},
      keyringReferences: environment.keyringReferences ?? [],
      revision: 1,
    }
  })
  await table.bulkPut(upgraded)
  await tx.table("projectEnvironmentRuns").bulkPut(runs)
  return upgraded
}

/** An attempt used to be listed twice: while it ran, and again when it ended. */
function storedRuns(
  environment: Row,
  history: readonly StoredRun[] = [],
  last: StoredRun | undefined
): Row[] {
  const byId = new Map<string, Row>()
  for (const { attemptId, ...run } of [...history, ...(last ? [last] : [])]) {
    const id = attemptId ?? `${String(environment.id)}:${run.startedAt}`
    const known = byId.get(id)
    if (known && known.status !== "running") continue
    byId.set(id, { ...run, id, environmentId: environment.id, projectId: environment.projectId })
  }
  return [...byId.values()]
}

function withoutBrowserSidecar(row: Row): Row {
  if (!row.runtime || !Object.hasOwn(row.runtime, "browserSidecar")) return {}
  const { browserSidecar: _retired, ...runtime } = row.runtime as Row
  return { runtime }
}

async function upgradeVersions(tx: Transaction): Promise<void> {
  const table = tx.table<Row, string>("projectEnvironmentVersions")
  const changed = (await table.toArray())
    .map((row) => ({ row, retired: withoutBrowserSidecar(row) }))
    .filter(({ retired }) => retired.runtime !== undefined)
    .map(({ row, retired }) => ({ ...row, ...retired }))
  await table.bulkPut(changed)
}

/**
 * A default that names nothing usable is dropped: such a project worked
 * without an environment. One that had no default worked where the newest
 * enabled environment said, so that one becomes the default when it says so.
 */
async function settleDefaults(tx: Transaction, environments: readonly Row[]): Promise<void> {
  const enabled = environments
    .filter((row) => row.isEnabled)
    .sort((a, b) => Number(b.updatedAt) - Number(a.updatedAt))
  const table = tx.table<Row, string>("projects")
  for (const project of await table.toArray()) {
    const own = environments.filter((row) => row.projectId === project.id)
    const named = own.find((row) => row.id === project.defaultEnvironmentId)
    if (named?.isEnabled) continue
    const [newest] = named ? [] : enabled.filter((row) => row.projectId === project.id)
    const next = newest?.runtime ? newest.id : undefined
    if (next === project.defaultEnvironmentId) continue
    await table.update(project.id as string, { defaultEnvironmentId: next })
  }
}

type StoredContext = {
  environment?: EnvironmentChoice
  environmentId?: string
  execution?: { environmentId?: string }
}

export function storedEnvironmentChoice(context: unknown): EnvironmentChoice | undefined {
  const value = context as StoredContext | undefined
  if (value?.environment) return value.environment
  const id = value?.environmentId ?? value?.execution?.environmentId
  if (id === undefined) return undefined
  return NO_ENVIRONMENT.has(id) ? { kind: "none" } : { kind: "environment", environmentId: id }
}

export function withEnvironmentChoice(holder: Row): Row {
  const context = holder?.executionContext as StoredContext | undefined
  if (
    !context ||
    (!Object.hasOwn(context, "environmentId") &&
      !(context.execution && Object.hasOwn(context.execution, "environmentId")))
  )
    return holder
  const { environmentId: _outer, execution, ...rest } = context
  const { environmentId: _inner, ...binding } = execution ?? {}
  const environment = storedEnvironmentChoice(context)
  return {
    ...holder,
    executionContext: {
      ...rest,
      ...(execution ? { execution: binding } : {}),
      ...(environment && { environment }),
    },
  }
}

export function upgradeTaskPayload(serialized: string): string {
  let payload: Row
  try {
    payload = JSON.parse(serialized)
  } catch {
    return serialized
  }
  const upgraded = withEnvironmentChoice(payload)
  return upgraded === payload ? serialized : JSON.stringify(upgraded)
}

/** Page by page, because a database can hold thousands of long conversations. */
async function rewriteContexts(
  tx: Transaction,
  name: "sessions" | "scheduledTasks",
  rewrite: (row: Row) => Row
): Promise<void> {
  const table = tx.table<Row, string>(name)
  let after: string | undefined
  for (;;) {
    const page = await (after === undefined ? table.toCollection() : table.where("id").above(after))
      .limit(PAGE)
      .toArray()
    if (page.length === 0) return
    const changed: Row[] = []
    for (const row of page) {
      const updated = rewrite(row)
      if (updated !== row) changed.push(updated)
    }
    if (changed.length > 0) await table.bulkPut(changed)
    after = page[page.length - 1].id as string
  }
}
