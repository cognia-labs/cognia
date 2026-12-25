export type PluginIntent = "auto" | "enabled" | "disabled"

export type PluginActualState =
  "inactive" | "activating" | "active" | "waiting" | "stopping" | "error" | "dirty"

export interface PluginDirtyDiagnostic {
  runtime: "frontend" | "node" | "python" | "wasm" | "vscode" | "native"
  reason: "timeout" | "error" | "unconfirmed"
  at: number
  message: string
  hostEpoch?: string
  runtimeGeneration?: string
  labels?: string[]
}

/**
 * The package on disk was replaced and its runtime could not come back, so it
 * was left stopped (ADR-0258). Cleared once the plugin runs again, is switched
 * off, or the Host that recorded it has restarted.
 */
export interface PluginRestartRequired {
  at: number
  message: string
  hostEpoch: string
}

export interface PluginLifecycleRecord {
  intent: PluginIntent
  actual: PluginActualState
  revision: number
  generation?: number
  dirty?: PluginDirtyDiagnostic
  restartRequired?: PluginRestartRequired
  lastError?: string
  updatedAt: number
}

export type PluginLifecyclePatch = Partial<
  Pick<
    PluginLifecycleRecord,
    "intent" | "actual" | "generation" | "dirty" | "restartRequired" | "lastError"
  >
>

export interface PluginLifecycleStateAdapter {
  read(pluginId: string): Promise<PluginLifecycleRecord>
  write(
    pluginId: string,
    expectedRevision: number,
    patch: PluginLifecyclePatch
  ): Promise<PluginLifecycleRecord>
  preload?(): Promise<void>
}

export class PluginLifecycleRevisionError extends Error {
  constructor(readonly pluginId: string) {
    super(`Plugin lifecycle state changed while updating ${pluginId}`)
    this.name = "PluginLifecycleRevisionError"
  }
}

export function deriveLegacyPluginIntent(input: {
  enabled?: boolean
  status?: string
}): PluginIntent {
  if (input.enabled === true) return "enabled"
  if (input.enabled === false && input.status === "disabled") return "disabled"
  return "auto"
}

function initialRecord(): PluginLifecycleRecord {
  return {
    intent: "auto",
    actual: "inactive",
    revision: 0,
    updatedAt: Date.now(),
  }
}

/** A field patched to `undefined` is removed, so the stored row does not keep the key. */
function dropClearedFields(next: PluginLifecycleRecord, patch: PluginLifecyclePatch): void {
  for (const field of ["dirty", "restartRequired", "lastError"] as const) {
    if (field in patch && patch[field] === undefined) delete next[field]
  }
}

export class InMemoryPluginLifecycleStateAdapter implements PluginLifecycleStateAdapter {
  private readonly records = new Map<string, PluginLifecycleRecord>()

  async read(pluginId: string): Promise<PluginLifecycleRecord> {
    return this.records.get(pluginId) ?? initialRecord()
  }

  async write(
    pluginId: string,
    expectedRevision: number,
    patch: PluginLifecyclePatch
  ): Promise<PluginLifecycleRecord> {
    const current = await this.read(pluginId)
    if (current.revision !== expectedRevision) {
      throw new PluginLifecycleRevisionError(pluginId)
    }
    const next: PluginLifecycleRecord = {
      ...current,
      ...patch,
      revision: current.revision + 1,
      updatedAt: Date.now(),
    }
    dropClearedFields(next, patch)
    this.records.set(pluginId, next)
    return next
  }
}

/**
 * Copies each saved record to `project`. The headless host keeps its records in
 * a file, but a paired device reads the plugin rows, so without the copy it
 * showed every running plugin as switched off. The record is saved by then: a
 * copy that fails leaves the row as it was.
 */
export function withProjectedLifecycle(
  adapter: PluginLifecycleStateAdapter,
  project: (pluginId: string, record: PluginLifecycleRecord) => Promise<void>
): PluginLifecycleStateAdapter {
  return {
    read: (pluginId) => adapter.read(pluginId),
    ...(adapter.preload ? { preload: () => adapter.preload!() } : {}),
    async write(pluginId, expectedRevision, patch) {
      const record = await adapter.write(pluginId, expectedRevision, patch)
      await project(pluginId, record).catch(() => undefined)
      return record
    },
  }
}

interface PersistentLifecycleRow {
  enabled?: boolean
  status?: string
  lifecycle?: PluginLifecycleRecord
}

export function createPersistentPluginLifecycleStateAdapter(deps: {
  readRow: (pluginId: string) => Promise<PersistentLifecycleRow | undefined>
  readAllRows?: () => Promise<Array<{ id: string } & PersistentLifecycleRow>>
  writeLifecycle: (pluginId: string, lifecycle: PluginLifecycleRecord) => Promise<void>
  compareAndWriteLifecycle?: (
    pluginId: string,
    expectedRevision: number,
    lifecycle: PluginLifecycleRecord
  ) => Promise<boolean>
}): PluginLifecycleStateAdapter {
  const cache = new Map<string, PluginLifecycleRecord>()
  const toRecord = (row: PersistentLifecycleRow | undefined): PluginLifecycleRecord => {
    if (row?.lifecycle) return row.lifecycle
    return {
      ...initialRecord(),
      intent: deriveLegacyPluginIntent(row ?? {}),
    }
  }
  const read = async (pluginId: string): Promise<PluginLifecycleRecord> => {
    const cached = cache.get(pluginId)
    if (cached) return cached
    const row = await deps.readRow(pluginId)
    const record = toRecord(row)
    cache.set(pluginId, record)
    return record
  }
  const preload = async (): Promise<void> => {
    if (!deps.readAllRows) return
    const rows = await deps.readAllRows()
    for (const row of rows) {
      cache.set(row.id, toRecord(row))
    }
  }
  return {
    read,
    preload,
    async write(pluginId, expectedRevision, patch) {
      const current = await read(pluginId)
      if (current.revision !== expectedRevision) {
        cache.delete(pluginId)
        throw new PluginLifecycleRevisionError(pluginId)
      }
      const next: PluginLifecycleRecord = {
        ...current,
        ...patch,
        revision: current.revision + 1,
        updatedAt: Date.now(),
      }
      dropClearedFields(next, patch)
      if (deps.compareAndWriteLifecycle) {
        const written = await deps.compareAndWriteLifecycle(pluginId, expectedRevision, next)
        if (!written) {
          cache.delete(pluginId)
          throw new PluginLifecycleRevisionError(pluginId)
        }
      } else {
        await deps.writeLifecycle(pluginId, next)
      }
      cache.set(pluginId, next)
      return next
    },
  }
}
