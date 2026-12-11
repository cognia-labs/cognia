/**
 * The writes every stage shares: save the record, append to the timeline,
 * wait, and end a delivery (releasing what it holds in the host).
 */
import type { IssueStatus } from "@cognia/plugin-sdk/api/issues"

import type { DeliveryEnv } from "./env"
import { translate } from "./env"
import {
  isTerminalDelivery,
  needsDeliveryCleanup,
  type Delivery,
  type DeliveryCleanupStep,
  type DeliveryEventDetail,
  type DeliveryNote,
  type DeliveryNoteSource,
  type DeliveryOutcomeKind,
  type DeliveryWait,
  type DeliveryWaitInput,
} from "./records"

export type StageResult =
  /** Saved; take the next step in this pass. */
  | { next: "continue"; delivery: Delivery }
  /** Saved with what it waits on; this pass ends. */
  | { next: "wait"; delivery: Delivery }
  /** Ended. */
  | { next: "end"; delivery: Delivery }

const NOTE_MAX = 4_000

/** Apply `patch` (an `undefined` value removes the field) and persist. */
export async function save(
  env: DeliveryEnv,
  delivery: Delivery,
  patch: Partial<Delivery>
): Promise<Delivery> {
  const next = { ...delivery, ...patch, updatedAt: env.now() } as Delivery
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete (next as unknown as Record<string, unknown>)[key]
  }
  await env.store.put(next)
  return next
}

/** One timeline fact; recording the same `key` again is a no-op. */
export async function record(
  env: DeliveryEnv,
  delivery: Delivery,
  kind: string,
  key: string | number,
  detail?: DeliveryEventDetail
): Promise<void> {
  await env.store.record({
    id: `${delivery.id}:${kind}:${key}`,
    deliveryId: delivery.id,
    at: env.now(),
    stage: delivery.stage,
    kind,
    ...(detail ? { detail } : {}),
  })
}

export function withNote(
  env: DeliveryEnv,
  delivery: Delivery,
  source: DeliveryNoteSource,
  text: string
): DeliveryNote[] {
  const trimmed = text.trim().slice(0, NOTE_MAX)
  return trimmed ? [...delivery.notes, { source, text: trimmed, at: env.now() }] : delivery.notes
}

export async function proceed(
  env: DeliveryEnv,
  delivery: Delivery,
  patch: Partial<Delivery> = {}
): Promise<StageResult> {
  return {
    next: "continue",
    delivery: await save(env, delivery, { status: "active", wait: undefined, ...patch }),
  }
}

export async function waitFor(
  env: DeliveryEnv,
  delivery: Delivery,
  wait: DeliveryWaitInput,
  patch: Partial<Delivery> = {}
): Promise<StageResult> {
  const same =
    delivery.status === "waiting" && delivery.wait && sameWait(delivery.wait, wait as DeliveryWait)
  const next = await save(env, delivery, {
    ...patch,
    status: "waiting",
    wait: same ? delivery.wait : ({ ...wait, since: env.now() } as DeliveryWait),
  })
  if (!same) {
    await record(env, next, "waiting", waitKey(wait as DeliveryWait), { on: wait.kind })
  }
  return { next: "wait", delivery: next }
}

function waitKey(wait: DeliveryWait): string {
  switch (wait.kind) {
    case "decision":
      return `decision:${wait.requestKey}`
    case "run":
      return `run:${wait.issueRunId}`
    case "control":
      return `control:${wait.reason}`
    case "project-paused":
      return `project:${wait.issueProjectId}`
    case "publish-retry":
      return `publish:${wait.reason}`
    case "merge":
      return `merge:${wait.changesetId}`
  }
}

function sameWait(left: DeliveryWait, right: DeliveryWait): boolean {
  return waitKey(left) === waitKey(right)
}

/**
 * Execute the requested cleanup steps for one delivery, strictly scoped to its
 * own `rootId`, `issueRun.id`, and `changeset.id` so retries can never affect
 * a newer delivery's hold or worktree (P1-05). Returns the subset that failed.
 */
async function runCleanupSteps(
  env: DeliveryEnv,
  delivery: Delivery,
  steps: readonly DeliveryCleanupStep[],
  restoreStatus?: IssueStatus
): Promise<DeliveryCleanupStep[]> {
  const { ctx } = env
  const failures: DeliveryCleanupStep[] = []
  const attempt = async (step: DeliveryCleanupStep, action: () => Promise<unknown>) => {
    try {
      await action()
    } catch {
      failures.push(step)
    }
  }
  for (const step of steps) {
    switch (step) {
      case "cancel-run": {
        if (!delivery.issueRun) break
        const issueRun = delivery.issueRun
        await attempt("cancel-run", async () => {
          const live = await ctx.issues.getRun(issueRun.id)
          if (live && (live.status === "queued" || live.status === "running")) {
            await ctx.issues.cancelRun(issueRun.id)
          }
        })
        break
      }
      case "restore-issue-status": {
        if (!restoreStatus) break
        await attempt("restore-issue-status", async () => {
          // Never overwrite an issue a newer delivery is already working on.
          const siblings = await env.store.forIssue(delivery.issueId)
          if (
            siblings.some((other) => other.cycle > delivery.cycle && !isTerminalDelivery(other))
          ) {
            return
          }
          const live = await ctx.issues.get(delivery.issueId)
          if (live && live.status === "done") {
            await ctx.issues.update(delivery.issueId, { status: restoreStatus })
          }
        })
        break
      }
      case "release-hold": {
        await attempt("release-hold", () =>
          ctx.issues.releaseCompletion(delivery.issueId, delivery.rootId)
        )
        break
      }
      case "stop-root": {
        await attempt("stop-root", async () => {
          const root = await ctx.executionRoots.get(delivery.rootId)
          if (root && !["completed", "failed", "cancelled"].includes(root.status)) {
            await ctx.executionRoots.stop(delivery.rootId)
          }
        })
        break
      }
      case "abandon-changeset": {
        if (!delivery.changeset) break
        const changesetId = delivery.changeset.id
        await attempt("abandon-changeset", async () => {
          const changeset = await ctx.changesets.get(changesetId)
          if (changeset && changeset.state !== "merged" && changeset.state !== "abandoned") {
            await ctx.changesets.abandon(changesetId)
          }
        })
        break
      }
      case "release-workspace": {
        await attempt("release-workspace", () =>
          ctx.executionRoots.releaseWorkspace(delivery.rootId)
        )
        break
      }
    }
  }
  return failures
}

/**
 * Retry any cleanup steps that failed when a terminal delivery ended (P1-05).
 * Idempotent and strictly scoped to `delivery.rootId`: repeated runs never
 * disturb a newer delivery's hold or worktree.
 */
export async function retryPendingCleanup(env: DeliveryEnv, delivery: Delivery): Promise<Delivery> {
  if (!needsDeliveryCleanup(delivery)) return delivery
  const remaining = await runCleanupSteps(
    env,
    delivery,
    delivery.pendingCleanup!,
    delivery.cleanupRestoreStatus
  )
  const keepRestore = remaining.includes("restore-issue-status")
  const updated = await save(env, delivery, {
    pendingCleanup: remaining.length ? remaining : undefined,
    cleanupRestoreStatus: keepRestore ? delivery.cleanupRestoreStatus : undefined,
  })
  if (remaining.length === 0) {
    await record(env, updated, "cleanup-completed", updated.outcome?.kind ?? updated.status)
  } else if (remaining.length < delivery.pendingCleanup!.length) {
    await record(env, updated, "cleanup-retried", remaining.join(","), {
      unreleased: remaining.join(","),
    })
  }
  return updated
}

/**
 * End a delivery and give back what it holds: its engine run, the issue's
 * completion hold, its root (unless it completed) and its worktree. Any step
 * that fails transiently is persisted in `pendingCleanup` so watch, manual
 * advance, and subsequent delivery starts retry it until released (P1-05).
 */
export async function endDelivery(
  env: DeliveryEnv,
  delivery: Delivery,
  kind: DeliveryOutcomeKind,
  reason: string
): Promise<StageResult> {
  const steps: DeliveryCleanupStep[] = []
  if (kind !== "completed") {
    if (delivery.issueRun) steps.push("cancel-run")
    if (delivery.statusBeforeDone) steps.push("restore-issue-status")
    steps.push("release-hold", "stop-root")
    if (kind === "rejected" && delivery.changeset) steps.push("abandon-changeset")
  }
  steps.push("release-workspace")

  const failures = await runCleanupSteps(env, delivery, steps, delivery.statusBeforeDone)
  const keepRestore = failures.includes("restore-issue-status")
  const now = env.now()
  const ended = await save(env, delivery, {
    status: kind,
    wait: undefined,
    lease: undefined,
    statusBeforeDone: undefined,
    outcome: { kind, reason, at: now },
    pendingCleanup: failures.length ? failures : undefined,
    cleanupRestoreStatus: keepRestore ? delivery.statusBeforeDone : undefined,
    endedAt: now,
  })
  await record(env, ended, "ended", kind, {
    reason,
    ...(failures.length ? { unreleased: failures.join(",") } : {}),
  })
  return { next: "end", delivery: ended }
}

/** Localized reason text for a code, falling back to the code itself. */
export function reasonText(env: DeliveryEnv, group: string, code: string): string {
  const key = `${group}.${code}`
  const text = translate(env, key)
  return text === key ? code : text
}
