/**
 * When did a person last change each synced field? (spec 2026-09-06, D2)
 *
 * The trail already records every edit with its time and its actor, so the
 * per-field clock the last-writer-wins rule needs is derived here instead of
 * being a column that every writer would have to remember to bump. Events
 * written by the sync engine itself (actor id `sync:<provider>`) do not
 * count: those are the remote's changes landing, not a local decision.
 */

import type {
  IssueActor,
  IssueEvent,
  IssueEventKind,
  IssueSyncField,
} from "@cognia/plugin-contract/types/issues/index"
import { isSyncActor } from "@cognia/plugin-contract/types/issues/index"

const EVENT_FIELD: Partial<Record<IssueEventKind, IssueSyncField>> = {
  title_changed: "title",
  description_changed: "description",
  status_changed: "status",
  priority_changed: "priority",
  assigned: "assignee",
  unassigned: "assignee",
  reassigned: "assignee",
  label_added: "labels",
  label_removed: "labels",
  due_date_changed: "dueDate",
  estimate_changed: "estimate",
  cycle_changed: "cycle",
}

/**
 * The field a local decision touched, or `undefined` for anything else. A
 * person keeping the local side of a conflict is one: it changes no value, but
 * it must reach the remote like an edit. The resolution names only its
 * conflict, so `events` has to include that conflict, however old.
 */
function localDecisionField(
  event: IssueEvent,
  events: readonly IssueEvent[]
): IssueSyncField | undefined {
  const payload = event.payload
  if (payload.kind === "sync_conflict_resolved") {
    if (payload.kept !== "local") return undefined
    const conflict = events.find((candidate) => candidate.id === payload.conflictEventId)?.payload
    return conflict?.kind === "sync_conflict" ? conflict.field : undefined
  }
  const field = EVENT_FIELD[event.kind]
  if (!field) return undefined
  return isSyncActor((payload as { by?: IssueActor }).by) ? undefined : field
}

/**
 * Latest LOCAL change per field strictly after `since`. A `created` event is
 * not a field change: a fresh local issue has nothing to argue with yet.
 * `editor: "person"` counts only what a human actor did.
 */
export function lastLocalChangeAt(
  events: readonly IssueEvent[],
  since: number,
  editor?: "person"
): Map<IssueSyncField, number> {
  const out = new Map<IssueSyncField, number>()
  for (const event of events) {
    if (event.ts <= since) continue
    if (editor && (event.payload as { by?: IssueActor }).by?.kind !== "human") continue
    const field = localDecisionField(event, events)
    if (!field) continue
    const previous = out.get(field) ?? 0
    if (event.ts > previous) out.set(field, event.ts)
  }
  return out
}

/**
 * Who made the local edits to `fields` strictly after `since`: `person` when
 * every one was a human actor's, else `automation` (an agent, a team, or an
 * edit that names no actor). The sync engine's own events are not edits.
 */
export function localEditorOf(
  events: readonly IssueEvent[],
  since: number,
  fields: ReadonlySet<IssueSyncField>
): "person" | "automation" {
  let edited = false
  for (const event of events) {
    if (event.ts <= since) continue
    const field = localDecisionField(event, events)
    if (!field || !fields.has(field)) continue
    const by = (event.payload as { by?: IssueActor }).by
    if (by?.kind !== "human") return "automation"
    edited = true
  }
  return edited ? "person" : "automation"
}
