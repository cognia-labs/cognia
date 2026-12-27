/**
 * Create local issues from parsed rows (spec 2026-09-06, Import).
 *
 * Every row carries an `import:<format>` external ref keyed by its workspace
 * and stable id, so a row already in the workspace is skipped rather than
 * duplicated, and another workspace's import of the same file is its own.
 * Parents are created before children, and a child names its parent as it is
 * created, so no failure leaves one filed without it. Labels are resolved by
 * name in the `issue` scope, created when missing. The outcome is counted,
 * never assumed, in the same shape the board's bulk actions report, and names
 * whatever a row lost on the way in.
 */

import { resolveCharacterById } from "@/lib/db/characters"
import { createIssueBatch, getIssueByExternalKey } from "@/lib/db/issues"
import { getDb } from "@/lib/db/schema"
import { ensureIssueLabels } from "@/lib/issues/sync/apply"
import type { IssueActor, IssueStatus } from "@cognia/plugin-contract/types/issues/index"
import type { ImportedIssue, IssueImportFormat } from "./parse"

export interface ImportIssuesInput {
  /** Owning workspace id. */
  projectId: string
  issueProjectId: string
  format: IssueImportFormat
  rows: readonly ImportedIssue[]
  /** Status for rows that name none. */
  defaultStatus?: IssueStatus
  /** Cycle to plan every created issue into. */
  cycleId?: string
  by: IssueActor
  /** Test injection. */
  now?: () => number
  executorExists?: (executor: NonNullable<ImportedIssue["executor"]>) => Promise<boolean>
}

export interface ImportIssuesOutcome {
  created: number
  /** Rows already present (same import ref). */
  skipped: number
  failed: number
  /** Ids of the issues created, in row order. */
  createdIds: string[]
  errors: Array<{ externalId: string; error: string }>
  /** Skipped rows whose issue goes by another title here. It was left as it is. */
  renamed: Array<{ title: string; existing: string }>
  /** Created without the agent or team they name, which this install does not have. */
  unassigned: Array<{ title: string; executor: string }>
  /** Created without the parent they name, which is nowhere to be found. */
  detached: Array<{ title: string }>
}

/** Issues written per transaction: the board stays usable during a long import. */
const BATCH_SIZE = 100

export function importProviderId(format: IssueImportFormat): string {
  return `import:${format}`
}

/** Parents first, then children, preserving relative order otherwise. */
export function orderForCreation(rows: readonly ImportedIssue[]): ImportedIssue[] {
  const byId = new Map(rows.map((row) => [row.externalId, row]))
  const placed = new Set<string>()
  const out: ImportedIssue[] = []
  for (const row of rows) {
    const chain: ImportedIssue[] = []
    const seen = new Set<string>()
    let cursor: ImportedIssue | undefined = row
    while (cursor && !placed.has(cursor.externalId) && !seen.has(cursor.externalId)) {
      seen.add(cursor.externalId)
      chain.push(cursor)
      cursor = cursor.parentExternalId ? byId.get(cursor.parentExternalId) : undefined
    }
    for (const entry of chain.reverse()) {
      placed.add(entry.externalId)
      out.push(entry)
    }
  }
  return out
}

async function executorIsHere({ kind, id }: NonNullable<ImportedIssue["executor"]>) {
  if (!id) return false
  return Boolean(await (kind === "agent" ? resolveCharacterById(id) : getDb().agentTeams.get(id)))
}

export async function importIssues(input: ImportIssuesInput): Promise<ImportIssuesOutcome> {
  const provider = importProviderId(input.format)
  const outcome: ImportIssuesOutcome = {
    created: 0,
    skipped: 0,
    failed: 0,
    createdIds: [],
    errors: [],
    renamed: [],
    unassigned: [],
    detached: [],
  }
  const now = input.now ?? Date.now
  const refId = (externalId: string) => `${input.projectId}:${externalId}`
  const rows = orderForCreation(input.rows)
  const inFile = new Set(rows.map((row) => row.externalId))

  // Everything read or written outside the issue tables, before the first batch.
  const labels = await ensureIssueLabels(rows.flatMap((row) => row.labels))
  const labelIdByName = new Map(labels.map((label) => [label.name.toLowerCase(), label.id]))
  const executors = new Map<string, boolean>()
  const localIdByExternal = new Map<string, string>()
  for (const { executor, parentExternalId } of rows) {
    if (executor) {
      const key = `${executor.kind}:${executor.id}`
      if (!executors.has(key)) {
        executors.set(key, await (input.executorExists ?? executorIsHere)(executor))
      }
    }
    if (
      parentExternalId &&
      !inFile.has(parentExternalId) &&
      !localIdByExternal.has(parentExternalId)
    ) {
      const parent = await getIssueByExternalKey(provider, refId(parentExternalId))
      if (parent) localIdByExternal.set(parentExternalId, parent.id)
    }
  }

  for (let at = 0; at < rows.length; at += BATCH_SIZE) {
    const batch = rows.slice(at, at + BATCH_SIZE)
    // Counted into the outcome once the batch is committed.
    const settled: Array<() => void> = []
    const localIds = new Map<string, string>()
    const fail = (row: ImportedIssue, cause: unknown) => {
      outcome.failed += 1
      outcome.errors.push({
        externalId: row.externalId,
        error: cause instanceof Error ? cause.message : String(cause),
      })
    }
    try {
      await createIssueBatch(async (create) => {
        for (const row of batch) {
          const named = row.parentExternalId
          const parentId = named ? (localIds.get(named) ?? localIdByExternal.get(named)) : undefined
          if (named && !parentId && inFile.has(named)) {
            settled.push(() => fail(row, "Its parent could not be imported"))
            continue
          }
          const { executor } = row
          const assigned = executor && executors.get(`${executor.kind}:${executor.id}`)
          const assignee: IssueActor | undefined = assigned
            ? {
                kind: executor.kind,
                id: executor.id,
                ...(executor.label ? { label: executor.label } : {}),
              }
            : row.assigneeLabel
              ? { kind: "human", label: row.assigneeLabel }
              : undefined
          try {
            const { issue, created } = await create({
              projectId: input.projectId,
              issueProjectId: input.issueProjectId,
              title: row.title,
              ...(row.description ? { description: row.description } : {}),
              status: row.status ?? input.defaultStatus ?? "backlog",
              ...(row.priority ? { priority: row.priority } : {}),
              ...(assignee ? { assignee } : {}),
              createdBy: input.by,
              labelIds: [
                ...new Set(
                  row.labels.flatMap((name) => labelIdByName.get(name.trim().toLowerCase()) ?? [])
                ),
              ],
              ...(row.dueDate !== undefined ? { dueDate: row.dueDate } : {}),
              ...(row.estimate !== undefined ? { estimate: row.estimate } : {}),
              ...(input.cycleId ? { cycleId: input.cycleId } : {}),
              ...(parentId ? { parentId } : {}),
              externalRefs: [
                {
                  provider,
                  externalId: refId(row.externalId),
                  ...(row.sourceId ? { label: row.sourceId } : {}),
                  syncedAt: now(),
                },
              ],
            })
            localIds.set(row.externalId, issue.id)
            settled.push(() => {
              if (!created) {
                outcome.skipped += 1
                if (issue.title !== row.title) {
                  outcome.renamed.push({ title: row.title, existing: issue.title })
                }
                return
              }
              outcome.created += 1
              outcome.createdIds.push(issue.id)
              if (named && !parentId) outcome.detached.push({ title: row.title })
              if (executor && !assigned) {
                outcome.unassigned.push({
                  title: row.title,
                  executor: executor.label ?? executor.id,
                })
              }
            })
          } catch (cause) {
            settled.push(() => fail(row, cause))
          }
        }
      })
    } catch (cause) {
      // Nothing of this batch was written.
      for (const row of batch) fail(row, cause)
      continue
    }
    for (const settle of settled) settle()
    for (const [externalId, id] of localIds) localIdByExternal.set(externalId, id)
  }
  return outcome
}
