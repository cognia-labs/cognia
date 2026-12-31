/**
 * Applying one edit to many issues.
 *
 * This is where eight exports that had no caller in the whole app finally get
 * one: `updateIssue`, `setIssueAssignee`, `addIssueLabel`, `removeIssueLabel`,
 * `moveIssueToProject` and `deleteIssue`, alongside `moveIssue`. Before this,
 * an issue could be created, dragged between columns, assigned and run — but
 * never renamed, re-prioritised, labelled, moved between containers or deleted.
 *
 * TWO RULES, both non-negotiable:
 *
 *  1. Every item is gated on its own `capabilities` before any write. A bulk
 *     action over a mixed selection must not fail halfway through on the first
 *     GitHub row — it skips it and reports the skip. ADR-0132 is explicit that
 *     the UI disables honestly rather than failing at write time; a bulk path
 *     that ignored capabilities would be that failure with extra steps.
 *  2. The outcome is COUNTED, not assumed. "12 issues updated" when four were
 *     silently skipped is a lie the user has no way to catch.
 */

import {
  addIssueBlocker,
  addIssueComment,
  addIssueLabel,
  deleteIssue,
  linkIssueExternal,
  moveIssue,
  moveIssueToProject,
  removeIssueBlocker,
  removeIssueLabel,
  setIssueAssignee,
  setIssueCycle,
  setIssueDueDate,
  setIssueEstimate,
  setIssueStage,
  setIssueTriage,
  setIssueParent,
  unlinkIssueExternal,
  updateIssue,
} from "@/lib/db/issues"
import { canMoveIssue, isAcceptancePending, type IssueMoveDenial } from "./state-machine"
import { collabActorRefusal } from "./collab-actor"
import { completionDenial } from "./completion-verdict"
import type { CollabActorRefusal } from "@/types/issues/collab"
import type { IssueActor, IssueActorKind } from "@cognia/plugin-contract/types/issues/index"
import type { IssueSourceMutation, UnifiedIssueItem } from "@/types/issues/unified"
import { parseUnifiedIssueId } from "@/types/issues/unified"
import { getIssueSourceRegistry } from "./sources/registry"
import type {
  IssueBulkAction,
  IssueBulkOutcome,
} from "@cognia/plugin-contract/lib/issues/bulk-actions"
export type {
  IssueBulkAction,
  IssueBulkOutcome,
} from "@cognia/plugin-contract/lib/issues/bulk-actions"

/**
 * What one action did to a selection. `applied` counts rows this device wrote;
 * `queued` counts edits handed to a source that sends them later and may still
 * refuse them, which is not the same promise. A row that was gone by the time
 * its transaction ran is `skipped`: nothing was written.
 */
export interface IssueBulkReport extends IssueBulkOutcome {
  queued: number
}

/** Which capability bit an action needs. */
function requiredCapability(action: IssueBulkAction): keyof UnifiedIssueItem["capabilities"] {
  switch (action.kind) {
    case "status":
      return "canMove"
    case "assignee":
      return "canAssign"
    case "priority":
    case "title":
    case "description":
    case "cycle":
    case "dueDate":
    case "estimate":
    case "stage":
    case "triage":
    case "parent":
    case "addBlocker":
    case "removeBlocker":
    case "linkExternal":
    case "unlinkExternal":
      return "canEdit"
    case "addLabel":
    case "removeLabel":
      return "canManageLabels"
    case "project":
      return "canMoveProject"
    case "comment":
      return "canComment"
    case "delete":
      return "canDelete"
  }
}

/**
 * The subset a federated source's `mutate` understands. Anything else on a
 * federated row is a refusal, which `applyIssueBulkAction` counts as failed
 * rather than pretending the source took it.
 */
function toSourceMutation(action: IssueBulkAction): IssueSourceMutation | null {
  switch (action.kind) {
    case "status":
    case "title":
    case "description":
    case "priority":
    case "assignee":
    case "addLabel":
    case "removeLabel":
    case "project":
    case "comment":
    case "delete":
      return action
    default:
      return null
  }
}

/** What the gate knows beyond the item itself. */
export interface BulkActionContext {
  /**
   * The signed-in person "Me" resolves to on the collaboration plane, `null`
   * when nobody is signed in. Absent means unknown: the gate then leaves a
   * shared row's assignee to the source, which refuses it at write time.
   */
  collabSelfUserId?: string | null
  /**
   * Who acts. `applyIssueBulkAction` fills it from its actor; a preview
   * without one (a menu drawn for the person using it) reads as a person.
   */
  actorKind?: IssueActorKind
  /**
   * Cycle id to the container it is a milestone of, or `undefined` for a
   * workspace-wide cycle. With it, a cycle that cannot plan a row's container
   * is refused here instead of by the write.
   */
  cycleProjects?: ReadonlyMap<string, string | undefined>
  /** The revision a text edit started from (`UnifiedIssueItem.revision`). */
  baseRevision?: number
}

export type BulkActionVerdict =
  | { ok: true }
  | { ok: false; reason: IssueMoveDenial }
  /** A shared row's assignee the collaboration plane cannot name (ADR-0149 §10). */
  | { ok: false; reason: "collab-actor"; refusal: CollabActorRefusal }
  /** A milestone of another container (`assertCycleHolds`). */
  | { ok: false; reason: "cycle-project" }

/**
 * May this action run on this item? Pure, and exported so the toolbar can grey
 * out an action the whole selection would refuse instead of offering it and
 * then reporting zero changes.
 */
export function canApplyBulkAction(
  item: UnifiedIssueItem,
  action: IssueBulkAction,
  runActive: boolean,
  context: BulkActionContext = {}
): BulkActionVerdict {
  const capability = requiredCapability(action)
  if (!item.capabilities[capability]) {
    return { ok: false, reason: "federated-read-only" }
  }
  // `canEdit` says a source takes edits, not that it stores every field.
  if (item.kind !== "local" && !toSourceMutation(action)) {
    return { ok: false, reason: "federated-read-only" }
  }

  if (action.kind === "cycle" && action.cycleId !== null) {
    const container = context.cycleProjects?.get(action.cycleId)
    if (container && container !== item.issueProjectId) {
      return { ok: false, reason: "cycle-project" }
    }
  }

  if (action.kind === "status") {
    const verdict = canMoveIssue(item.capabilities, item.status, action.to, {
      runActive,
      acceptancePending: isAcceptancePending(item.completionHold),
      ...(context.actorKind ? { actorKind: context.actorKind } : {}),
    })
    if (!verdict.allowed) return { ok: false, reason: verdict.reason }
  }

  // Deleting an issue an engine is working would orphan that engine: the run
  // is cancelled first (`deleteIssue` refuses as well, for a door that forgot).
  if (action.kind === "delete" && runActive) return { ok: false, reason: "runtime-owned" }

  if (
    item.kind === "collab" &&
    action.kind === "assignee" &&
    context.collabSelfUserId !== undefined
  ) {
    const refusal = collabActorRefusal(action.to, context.collabSelfUserId)
    if (refusal) return { ok: false, reason: "collab-actor", refusal }
  }

  return { ok: true }
}

/** How many of a selection an action would actually touch. */
export function countApplicableItems(
  items: readonly UnifiedIssueItem[],
  action: IssueBulkAction,
  runningIds: ReadonlySet<string>,
  context: BulkActionContext = {}
): number {
  return items.reduce(
    (total, item) =>
      total +
      (canApplyBulkAction(item, action, runningIds.has(item.unifiedId), context).ok ? 1 : 0),
    0
  )
}

/**
 * Whether the write landed; `false` means the issue was gone, and a denial is a
 * rule only the write itself can see, such as a result that waits for a person.
 * Throws when it failed.
 */
async function applyOne(
  sourceId: string,
  action: IssueBulkAction,
  by: IssueActor
): Promise<boolean | IssueMoveDenial> {
  switch (action.kind) {
    case "status": {
      const denial = await moveIssue({
        id: sourceId,
        to: action.to,
        by,
        ...(action.overrideReason ? { overrideReason: action.overrideReason } : {}),
      })
      return denial === "issue-not-found" ? false : (denial ?? true)
    }
    case "priority":
      return updateIssue(sourceId, { priority: action.to }, by)
    case "title":
      return updateIssue(sourceId, { title: action.to }, by)
    case "description":
      return updateIssue(sourceId, { description: action.to }, by)
    case "assignee":
      return setIssueAssignee(sourceId, action.to, by)
    case "addLabel":
      return addIssueLabel(sourceId, action.labelId, by)
    case "removeLabel":
      return removeIssueLabel(sourceId, action.labelId, by)
    case "project":
      return moveIssueToProject(sourceId, action.issueProjectId, by)
    case "cycle":
      return setIssueCycle(sourceId, action.cycleId, by)
    case "dueDate":
      return setIssueDueDate(sourceId, action.to, by)
    case "estimate":
      return setIssueEstimate(sourceId, action.to, by)
    case "stage":
      return setIssueStage(sourceId, action.to, by)
    case "triage":
      return setIssueTriage(sourceId, action.to, by)
    case "parent":
      return setIssueParent(sourceId, action.parentId, by)
    case "addBlocker":
      return addIssueBlocker(sourceId, action.blockerId, by)
    case "removeBlocker":
      return removeIssueBlocker(sourceId, action.blockerId, by)
    case "linkExternal":
      return linkIssueExternal(sourceId, action.ref, by)
    case "unlinkExternal":
      return unlinkIssueExternal(sourceId, action.ref, by)
    case "comment":
      return addIssueComment(sourceId, action.body, by)
    case "delete":
      return deleteIssue(sourceId)
  }
}

/**
 * Apply one action across a selection.
 *
 * Writes are sequential on purpose: these all land in the same Dexie tables and
 * each appends an event, and a parallel fan-out over the same rows buys
 * nothing but contention and a non-deterministic event order in the activity
 * trail.
 */
export async function applyIssueBulkAction(
  items: readonly UnifiedIssueItem[],
  action: IssueBulkAction,
  by: IssueActor,
  runningIds: ReadonlySet<string> = new Set(),
  context: BulkActionContext = {}
): Promise<IssueBulkReport> {
  let applied = 0
  let queued = 0
  let skipped = 0
  let failed = 0
  let reason: IssueMoveDenial | undefined
  const gate: BulkActionContext = { ...context, actorKind: context.actorKind ?? by.kind }

  for (const item of items) {
    const verdict = canApplyBulkAction(item, action, runningIds.has(item.unifiedId), gate)
    if (!verdict.ok) {
      skipped += 1
      // The outcome's reason names a state-machine denial; the other refusals
      // are counted as skips and explained where the value is picked.
      if (verdict.reason !== "collab-actor" && verdict.reason !== "cycle-project") {
        reason ??= verdict.reason
      }
      continue
    }
    const parsed = parseUnifiedIssueId(item.unifiedId)
    if (!parsed) {
      skipped += 1
      reason ??= "federated-read-only"
      continue
    }
    try {
      if (parsed.kind === "local") {
        const denial =
          action.kind === "status" && (await completionDenial(parsed.sourceId, action.to, by))
        if (denial) {
          skipped += 1
          reason ??= denial
          continue
        }
        const landed = await applyOne(parsed.sourceId, action, by)
        if (landed === true) applied += 1
        else {
          skipped += 1
          if (landed) reason ??= landed
        }
      } else {
        const source = getIssueSourceRegistry().getSource(parsed.kind)
        const mutation = toSourceMutation(action)
        if (!source?.mutate || !mutation) throw new Error("issue source is read-only")
        await source.mutate(
          parsed.sourceId,
          mutation,
          by,
          context.baseRevision === undefined ? undefined : { baseRevision: context.baseRevision }
        )
        queued += 1
      }
    } catch {
      // One bad row must not abandon the rest of the selection.
      failed += 1
    }
  }

  return { applied, queued, skipped, failed, ...(reason ? { reason } : {}) }
}
