/**
 * Guarded issue-move semantics for the issue board.
 *
 * `canMoveIssue` is the SINGLE source of truth for which status transitions a
 * human (or an actor on the human's behalf) may perform. It is enforced in
 * one place, `moveIssue` (`lib/db/issues.ts`), which reads whether a run
 * holds the issue in the same transaction as the write — so every door that
 * moves an issue (board, bulk actions, IM card, phone, sync) is held to it.
 * Surfaces also call it ahead of time to offer only legal moves: the desktop
 * board greys out illegal drop targets at drag start
 * (`allowedIssueMoveTargets`), and the IM card builds its buttons from it.
 * The run bridge does not move issues through it: runtime transitions have
 * their own door (`applyRuntimeIssueStatus` / `handBackRuntimeIssueStatus`).
 *
 * Ownership model — deliberately identical to
 * `lib/squads/gates/task-move-guard.ts`, so the two boards never disagree:
 *   - Federated rows (GitHub mirrors, agent-team tasks) are read-only here;
 *     their own surface owns them. The board must grey them out, not fail on
 *     write.
 *   - `in_progress` belongs to the runtime while a run is active. A run
 *     finishing pushes the issue to `in_review` and stops — promoting to
 *     `done` is the human's call, exactly as `review → completed` is on the
 *     team board.
 *   - Everything else is human-owned and permissive: an issue tracker should
 *     not argue with its user. Re-opening (`done → todo`) is legal.
 *   - An issue held for acceptance (`Issue.completionHold`, ADR-0264 §2) is
 *     completed by a receipt or by a person. Until something was accepted, an
 *     agent, a team, a plugin, a workflow or sync moving it to `done` is
 *     refused; a person is never refused, and `moveIssue` records the
 *     person's move as an override.
 */

import type {
  IssueActorKind,
  IssueCompletionHold,
  IssueStatus,
} from "@cognia/plugin-contract/types/issues/index"
import { ISSUE_STATUSES } from "@cognia/plugin-contract/types/issues/index"
import type { UnifiedIssueCapabilities } from "@/types/issues/unified"
import type { IssueMoveDenial } from "@cognia/plugin-contract/lib/issues/state-machine"
export type { IssueMoveDenial } from "@cognia/plugin-contract/lib/issues/state-machine"

export type IssueMoveVerdict = { allowed: true } | { allowed: false; reason: IssueMoveDenial }

/** Store/RPC-level move failure: a guard denial or a missing row. */
export type IssueMoveError = IssueMoveDenial | "issue-not-found"

export interface IssueMoveContext {
  /** True while an `IssueRunAdapter` run is in flight for this issue. */
  runActive: boolean
  /**
   * True while the issue carries a completion hold nothing satisfied yet
   * (`Issue.completionHold` without `accepted`), or its latest result waits for
   * a person's verdict (`awaitsVerdict`, ADR-0288 §6).
   */
  acceptancePending?: boolean
  /**
   * Who is moving. `moveIssue` always passes its actor; a preview without one
   * (a board drawing drop targets for the person using it) reads as a person.
   */
  actorKind?: IssueActorKind
}

/** Longest completion-override reason kept on the trail; the rest is cut. */
export const COMPLETION_OVERRIDE_REASON_MAX = 2_000

/** Which acceptance requirement: the root that placed it, and when. */
export type IssueCompletionHoldRef = Pick<IssueCompletionHold, "rootRunId" | "since">

/**
 * Whether a completion hold still waits for acceptance: it exists and no
 * `deliverable_accepted` receipt of its cycle has satisfied it.
 */
export function isAcceptancePending(hold: IssueCompletionHold | undefined): boolean {
  return hold !== undefined && hold.accepted === undefined
}

/**
 * Decide whether an issue may move `from` → `to`.
 *
 * `from` is passed explicitly rather than read off the row so callers
 * validating a stale snapshot (IM callbacks, RPC round-trips) surface the
 * mismatch at their own layer instead of silently applying to a moved card.
 */
export function canMoveIssue(
  capabilities: Pick<UnifiedIssueCapabilities, "canMove">,
  from: IssueStatus,
  to: IssueStatus,
  context: IssueMoveContext
): IssueMoveVerdict {
  if (!capabilities.canMove) {
    return { allowed: false, reason: "federated-read-only" }
  }

  // Same column: reordering — always fine.
  if (from === to) return { allowed: true }

  // The runtime owns `in_progress` while it is actually running something.
  // Both directions are locked: the user may neither yank a running issue out
  // nor shove another one in on top of it.
  if (context.runActive && (from === "in_progress" || to === "in_progress")) {
    return { allowed: false, reason: "runtime-owned" }
  }

  // Until its delivery or result is accepted, only a person completes an issue
  // (ADR-0264 §2, ADR-0288 §6).
  if (
    to === "done" &&
    context.acceptancePending === true &&
    (context.actorKind ?? "human") !== "human"
  ) {
    return { allowed: false, reason: "acceptance-required" }
  }

  return { allowed: true }
}

/**
 * All statuses this issue may currently move to, excluding its own column
 * (which is always a legal reorder target). Drives dnd-kit droppable disabling
 * and the mobile action sheet.
 */
export function allowedIssueMoveTargets(
  capabilities: Pick<UnifiedIssueCapabilities, "canMove">,
  status: IssueStatus,
  context: IssueMoveContext
): IssueStatus[] {
  return ISSUE_STATUSES.filter(
    (to) => to !== status && canMoveIssue(capabilities, status, to, context).allowed
  )
}

/** Lifecycle timestamps implied by entering a status. */
export interface IssueStatusTimestamps {
  startedAt?: number
  completedAt?: number
  canceledAt?: number
}

/**
 * Timestamp patch for a status change. Returns only the fields that should be
 * written, so a re-open (`done → todo`) clears `completedAt` rather than
 * leaving a stale one behind.
 *
 * `undefined` values are meaningful here — the CRUD layer deletes those keys.
 */
export function statusTimestampPatch(
  to: IssueStatus,
  now: number,
  previous: IssueStatusTimestamps
): IssueStatusTimestamps {
  switch (to) {
    case "in_progress":
    case "in_review":
      return {
        startedAt: previous.startedAt ?? now,
        completedAt: undefined,
        canceledAt: undefined,
      }
    case "done":
      return {
        startedAt: previous.startedAt ?? now,
        completedAt: now,
        canceledAt: undefined,
      }
    case "canceled":
      return {
        startedAt: previous.startedAt,
        completedAt: undefined,
        canceledAt: now,
      }
    case "backlog":
    case "todo":
      // Re-opened: it has not started, finished, or been cancelled.
      return { startedAt: undefined, completedAt: undefined, canceledAt: undefined }
  }
}
