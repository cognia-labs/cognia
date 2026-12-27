/**
 * Field-level bridge between a `RemoteIssue` and a local `Issue`.
 *
 * Three jobs, all pure except the writes:
 *   - read a field off either side in one comparable shape,
 *   - decide whether two such values differ,
 *   - write a remote value onto the local row through the SAME writers the
 *     board uses, attributed to the sync actor, with a `synced_in` event.
 *
 * Labels are the one field that needs a lookup: remote systems speak in
 * names, local rows in ids, so `ensureIssueLabels` resolves (and creates)
 * rows by name in the `issue` scope.
 */

import {
  addIssueLabel,
  moveIssue,
  removeIssueLabel,
  setIssueAssignee,
  setIssueCycle,
  setIssueDueDate,
  setIssueEstimate,
  updateIssue,
} from "@/lib/db/issues"
import { appendIssueEvent } from "@/lib/db/issue-events"
import { createLabel, listLabels } from "@/lib/db/labels"
import { completionDenial } from "@/lib/issues/completion-verdict"
import type { IssueMoveError } from "@/lib/issues/state-machine"
import type {
  Issue,
  IssueActor,
  IssuePriority,
  IssueStatus,
  IssueSyncField,
} from "@cognia/plugin-contract/types/issues/index"
import type { LabelRow } from "@/types/labels"
import type { RemoteIssue } from "./types"

/** The comparable shape of one field on either side. */
export type RemoteFieldValue = string | number | null | readonly string[]

function sortedNames(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))].sort()
}

/** Read one field off the remote item, or `undefined` when it does not carry it. */
export function remoteFieldValue(
  remote: RemoteIssue,
  field: IssueSyncField
): RemoteFieldValue | undefined {
  switch (field) {
    case "title":
      return remote.title
    case "description":
      return remote.description === undefined ? undefined : (remote.description ?? null) || null
    case "status":
      return remote.status
    case "priority":
      return remote.priority ?? undefined
    case "assignee":
      return remote.assigneeLabel === undefined ? undefined : (remote.assigneeLabel ?? null)
    case "labels":
      return remote.labels === undefined ? undefined : sortedNames(remote.labels)
    case "dueDate":
      return remote.dueDate === undefined ? undefined : (remote.dueDate ?? null)
    case "estimate":
      return remote.estimate === undefined ? undefined : (remote.estimate ?? null)
    case "cycle":
      return remote.cycleExternalId === undefined ? undefined : (remote.cycleExternalId ?? null)
  }
}

/**
 * A remote assignee as a board actor. The id names the provider, so it never
 * reads as "Me" (a human with no id) or as a workspace member, and it is what
 * lets the same person be sent back.
 */
export function remoteAssigneeActor(providerId: string, assignee: string): IssueActor {
  return { kind: "human", id: `${providerId}:${assignee}`, label: assignee }
}

/**
 * The provider's own name for an assignee: `null` for nobody, `undefined` for
 * someone the provider does not know (an agent, a team, "Me", a member, a
 * person of another system). A display name is never taken for a login.
 */
export function remoteAssigneeOf(
  actor: IssueActor | null | undefined,
  providerId: string
): string | null | undefined {
  if (!actor) return null
  const prefix = `${providerId}:`
  return actor.kind === "human" && actor.id !== undefined && actor.id.startsWith(prefix)
    ? actor.id.slice(prefix.length) || undefined
    : undefined
}

export interface LocalFieldContext {
  providerId: string
  labelsById: ReadonlyMap<string, LabelRow>
  /** Local cycle id to the external id it carries for THIS binding. */
  cycleExternalIdOf: (cycleId: string) => string | undefined
}

/**
 * Read one field off the local row in the same shape as `remoteFieldValue`, or
 * `undefined` for a value the remote has no word for: an assignee it does not
 * know, a cycle that lives only here. Not the same as `null`, which is the
 * person's own "nobody" or "no cycle" and is sent.
 */
export function localFieldValue(
  issue: Issue,
  field: IssueSyncField,
  context: LocalFieldContext
): RemoteFieldValue | undefined {
  switch (field) {
    case "title":
      return issue.title
    case "description":
      return issue.description?.trim() ? issue.description : null
    case "status":
      return issue.status
    case "priority":
      return issue.priority
    case "assignee":
      return remoteAssigneeOf(issue.assignee, context.providerId)
    case "labels":
      return sortedNames(
        issue.labelIds.map((id) => context.labelsById.get(id)?.name).filter((n): n is string => !!n)
      )
    case "dueDate":
      return issue.dueDate ?? null
    case "estimate":
      return issue.estimate ?? null
    case "cycle":
      return issue.cycleId ? context.cycleExternalIdOf(issue.cycleId) : null
  }
}

export function fieldValuesDiffer(a: RemoteFieldValue, b: RemoteFieldValue): boolean {
  if (Array.isArray(a) || Array.isArray(b)) {
    const left = Array.isArray(a) ? a : []
    const right = Array.isArray(b) ? b : []
    if (left.length !== right.length) return true
    // Label names match case-insensitively on both sides (`ensureIssueLabels`).
    const folded = (names: readonly string[]) => names.map((name) => name.toLowerCase()).sort()
    const other = folded(right)
    return folded(left).some((name, index) => name !== other[index])
  }
  return a !== b
}

/** Resolve label names to rows in the `issue` scope, creating what is missing. */
export async function ensureIssueLabels(
  names: readonly string[],
  signal?: AbortSignal
): Promise<LabelRow[]> {
  const existing = await listLabels("issue")
  const byName = new Map(existing.map((row) => [row.name.toLowerCase(), row]))
  const out: LabelRow[] = []
  const seen = new Set<string>()
  for (const raw of names) {
    signal?.throwIfAborted()
    const name = raw.trim()
    const key = name.toLowerCase()
    if (!name || seen.has(key)) continue
    seen.add(key)
    const found = byName.get(key)
    if (found) {
      out.push(found)
      continue
    }
    const created = await createLabel({ scope: "issue", name })
    byName.set(key, created)
    out.push(created)
  }
  return out
}

export interface ApplyRemoteFieldOptions {
  signal?: AbortSignal
  /** Append a `synced_in` event naming the provider. Off when a person resolves a conflict. */
  record?: boolean
  provider?: string
  /** Local cycle id for a remote cycle external id, when the field is `cycle`. */
  cycleIdOf?: (externalId: string) => string | undefined
}

/**
 * Why a value could not be written: the board's own move refusal (a run owns
 * the status column, an acceptance hold, a vanished issue), a value the field
 * cannot hold (an empty title, a status that is not a string), or a cycle this
 * board has no row for. An unknown cycle is not "no cycle": it must not clear.
 */
export type RemoteFieldRefusal = IssueMoveError | "invalid-value" | "cycle-not-found"

/**
 * Write one remote value onto the local row through the board's own writers.
 * Returns `null` once written, else why the write was refused; a refused
 * field keeps its local value, so a caller must not report it as applied.
 */
export async function applyRemoteField(
  issue: Issue,
  field: IssueSyncField,
  value: RemoteFieldValue,
  by: IssueActor,
  options: ApplyRemoteFieldOptions = {}
): Promise<RemoteFieldRefusal | null> {
  options.signal?.throwIfAborted()
  switch (field) {
    case "title":
      if (typeof value !== "string" || !value.trim()) return "invalid-value"
      await updateIssue(issue.id, { title: value }, by)
      break
    case "description":
      await updateIssue(issue.id, { description: typeof value === "string" ? value : "" }, by)
      break
    case "status": {
      if (typeof value !== "string") return "invalid-value"
      // A stale acceptance is refused first; a run holding the issue, or an
      // open completion hold (ADR-0264 §2), inside `moveIssue`'s own write.
      // The field is then not applied.
      const to = value as IssueStatus
      const denial =
        (await completionDenial(issue.id, to, by)) ?? (await moveIssue({ id: issue.id, to, by }))
      if (denial) return denial
      break
    }
    case "priority":
      if (typeof value !== "string") return "invalid-value"
      await updateIssue(issue.id, { priority: value as IssuePriority }, by)
      break
    case "assignee":
      if (value && (typeof value !== "string" || !options.provider)) return "invalid-value"
      await setIssueAssignee(
        issue.id,
        typeof value === "string" && value ? remoteAssigneeActor(options.provider!, value) : null,
        by
      )
      break
    case "labels": {
      const names = Array.isArray(value) ? value : []
      const rows = await ensureIssueLabels(names, options.signal)
      const wanted = new Set(rows.map((row) => row.id))
      for (const id of issue.labelIds) {
        options.signal?.throwIfAborted()
        if (!wanted.has(id)) await removeIssueLabel(issue.id, id, by)
      }
      for (const id of wanted) {
        options.signal?.throwIfAborted()
        if (!issue.labelIds.includes(id)) await addIssueLabel(issue.id, id, by)
      }
      break
    }
    case "dueDate":
      await setIssueDueDate(issue.id, typeof value === "number" ? value : null, by)
      break
    case "estimate":
      await setIssueEstimate(issue.id, typeof value === "number" ? value : null, by)
      break
    case "cycle": {
      const cycleId = typeof value === "string" && value ? options.cycleIdOf?.(value) : null
      if (cycleId === undefined) return "cycle-not-found"
      await setIssueCycle(issue.id, cycleId, by)
      break
    }
  }
  if (options.record !== false && options.provider) {
    options.signal?.throwIfAborted()
    await appendIssueEvent({
      issueId: issue.id,
      payload: { kind: "synced_in", provider: options.provider, field, by },
    })
  }
  return null
}
