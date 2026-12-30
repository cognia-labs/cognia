import { nanoid } from "nanoid"
import type { TaskExecution } from "@/types/scheduler"
import { unifiedKindForTaskType } from "@/types/scheduler/unified"

export function requestRunReceipt(
  submit: (onAccepted: (row: TaskExecution) => void) => Promise<TaskExecution | null>,
  onFailureAfterAcceptance?: (error: unknown) => void
) {
  return new Promise<TaskExecution | null>((resolve, reject) => {
    let accepted = false
    submit((row) => {
      accepted = true
      resolve({ ...row, logs: [...row.logs] })
    }).then(resolve, (error: unknown) => {
      if (accepted) onFailureAfterAcceptance?.(error)
      else reject(error)
    })
  })
}

export function newestRunFirst(a: TaskExecution, b: TaskExecution): number {
  return b.startedAt.getTime() - a.startedAt.getTime() || (a.id < b.id ? 1 : a.id === b.id ? 0 : -1)
}

export function selectRunWindow(
  runs: TaskExecution[],
  limit: number,
  since?: number
): TaskExecution[] {
  const counts = { app: 0, plugin: 0, connector: 0 }
  const selected = runs.filter((run) => {
    const kind = unifiedKindForTaskType(run.taskType)
    counts[kind] += 1
    return counts[kind] <= limit || (since !== undefined && run.startedAt.getTime() >= since)
  })
  return selected.length === runs.length ? runs : selected
}

export function applyRunDelta(
  previous: TaskExecution[],
  changed: TaskExecution[],
  removedIds: string[] = []
): TaskExecution[] {
  if (!changed.length && !removedIds.length) return previous
  const byId = new Map(previous.map((run) => [run.id, run]))
  for (const id of removedIds) byId.delete(id)
  for (const row of changed) byId.set(row.id, row)
  return [...byId.values()].sort(newestRunFirst)
}

export interface RunSnapshotPage<T = TaskExecution> {
  revision: string
  baseRevision?: string
  rows: T[]
  removedIds?: string[]
  nextOffset?: number
}

const PAGE_SIZE = 200
const RETAINED_REVISIONS = 4

export class RunSnapshotPages {
  private versions = new Map<string, { runs: TaskExecution[]; batch: RunSnapshotPage }>()

  begin(runs: TaskExecution[], baseRevision?: string): RunSnapshotPage {
    const base = baseRevision && this.versions.get(baseRevision)
    if (base && base.runs === runs) return { revision: baseRevision!, baseRevision, rows: [] }
    for (const [revision, version] of this.versions) {
      if (version.runs === runs && version.batch.baseRevision === baseRevision)
        return this.continue(revision, 0)
    }
    const revision = nanoid()
    let batch: RunSnapshotPage = { revision, rows: runs }
    if (base) {
      const previous = new Map(base.runs.map((row) => [row.id, row]))
      const changed = runs.filter((row) => {
        const old = previous.get(row.id)
        previous.delete(row.id)
        return old !== row
      })
      if (!changed.length && previous.size === 0)
        return { revision: baseRevision!, baseRevision, rows: [] }
      if (previous.size <= PAGE_SIZE && changed.length < runs.length) {
        batch = { revision, baseRevision, rows: changed, removedIds: [...previous.keys()] }
      }
    }
    this.versions.set(revision, { runs, batch })
    if (this.versions.size > RETAINED_REVISIONS)
      this.versions.delete(this.versions.keys().next().value!)
    return this.continue(revision, 0)
  }

  continue(revision: string, offset: number): RunSnapshotPage {
    const current = this.versions.get(revision)
    if (!current) throw new Error("Scheduler history snapshot expired")
    const { rows, baseRevision, removedIds } = current.batch
    const end = offset + PAGE_SIZE
    return {
      revision,
      baseRevision,
      rows: rows.slice(offset, end),
      ...(offset === 0 && removedIds?.length && { removedIds }),
      ...(end < rows.length && { nextOffset: end }),
    }
  }
}
