/**
 * The coding template's stage handlers, P02–P08 (plan §6).
 *
 * Each handler takes the delivery as saved, does one stage's work against the
 * host, and returns it saved again with where it goes next. Every host write
 * is idempotent under a key derived from the record (the root key, a decision
 * key, an attempt's request key), and every write that is costly or creates
 * something new runs as a memoized step, so a replayed or retried run repeats
 * nothing a person would notice.
 */
import type {
  PluginChangeset,
  PluginExecutionRoot,
  PluginChangesetEligibilityGap,
  PluginIssueRunRefusalReason,
} from "@cognia/plugin-sdk"
import type { IssueStatus } from "@cognia/plugin-sdk/api/issues"

import { awaitDecision, consumedAsk, type DecisionResult } from "./decisions"
import { digestOf } from "./digest"
import { translate, type DeliveryEnv } from "./env"
import {
  endDelivery,
  proceed,
  reasonText,
  record,
  save,
  waitFor,
  withNote,
  type StageResult,
} from "./ops"
import { draftPlan, engineBrief, planInputDigest, planRecord } from "./plan"
import {
  engineFor,
  evaluateReadiness,
  gatherReadiness,
  resolveDeliveryTargetRoot,
} from "./readiness"
import { acceptanceRenewal, type Delivery, type DeliveryTargetRoot } from "./records"
import type { DeliveryStage } from "./template"

type Stage = (env: DeliveryEnv, delivery: Delivery) => Promise<StageResult>

/** Settled terminal states of an execution run. */
const ROOT_TERMINAL = new Set(["completed", "failed", "cancelled"])

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 500)
}

/** Rethrow what must end the run itself: a cancellation, or the host parking it. */
function rethrowRunControl(env: DeliveryEnv, error: unknown): void {
  if (env.run.signal.aborted) throw error
  const name = error instanceof Error ? error.name : ""
  if (name === "BotRunParkedError" || name === "BotRunCancelledError") throw error
}

/**
 * The answer-independent outcomes of waiting on a person: still pending
 * (wait), superseded by a newer question (ask the next one) or the root gone
 * (the control check ends the delivery). `null` when there is an answer.
 */
async function unanswered(
  env: DeliveryEnv,
  delivery: Delivery,
  result: DecisionResult,
  kind: Parameters<typeof consumedAsk>[1]
): Promise<StageResult | null> {
  if (result.status === "root-ended") return proceed(env, delivery)
  if (result.status === "pending") {
    return waitFor(env, delivery, {
      kind: "decision",
      decisionKind: kind,
      requestKey: result.requestKey,
    })
  }
  if (result.answer.outcome === "superseded") {
    await record(env, delivery, "superseded", result.requestKey, { kind })
    return proceed(env, consumedAsk(delivery, kind))
  }
  return null
}

/**
 * Ask a person how to go on after `code` stopped this stage. Approve and
 * revise take `retry` (a revise also leaves its text for the next attempt);
 * reject stops the delivery.
 */
async function recover(
  env: DeliveryEnv,
  delivery: Delivery,
  code: string,
  detail: string,
  retry: (delivery: Delivery) => Promise<StageResult>,
  kind: "recovery" | "clarification" = "recovery"
): Promise<StageResult> {
  const asked = delivery.asked[kind] ?? 0
  await record(env, delivery, "problem", `${delivery.stage}:${code}:${kind}:${asked}`, {
    code,
    ...(detail ? { detail: detail.slice(0, 300) } : {}),
  })
  const result = await awaitDecision(env, delivery, kind, () => ({
    subject: { kind: "delivery-stage", id: `${delivery.id}:${delivery.stage}` },
    subjectRevision: `${delivery.stage}:${code}:${asked}`,
    title:
      kind === "clarification"
        ? translate(env, "decision.clarification.title", {
            identifier: delivery.issueIdentifier,
            problems: reasonText(env, "problem", code),
          })
        : translate(env, "decision.recovery.title", {
            identifier: delivery.issueIdentifier,
            reason: reasonText(env, "problem", code),
            detail: detail ? ` (${detail.slice(0, 160)})` : "",
          }),
  }))
  const pending = await unanswered(env, delivery, result, kind)
  if (pending || result.status !== "answered") return pending ?? proceed(env, delivery)
  const answer = result.answer
  const taken = consumedAsk(delivery, kind)
  await record(env, taken, "decided", result.requestKey, { kind, outcome: answer.outcome })
  if (answer.outcome === "reject") {
    return endDelivery(
      env,
      taken,
      kind === "clarification" ? "rejected" : "stopped",
      `${kind}-declined`
    )
  }
  const notes = answer.outcome === "revise" ? withNote(env, taken, kind, answer.text) : taken.notes
  return retry({ ...taken, notes })
}

// ── P02 readiness ───────────────────────────────────────────────────────────

const readiness: Stage = async (env, delivery) => {
  const clarified = delivery.notes.some((note) => note.source === "clarification")
  const facts = await gatherReadiness(env.ctx, delivery.issueId, clarified)
  const report = evaluateReadiness(facts)
  if (report.fatal.length) return endDelivery(env, delivery, "stopped", report.fatal[0]!)
  const asking =
    delivery.wait?.kind === "decision" && delivery.wait.decisionKind === "clarification"
  if (!asking) {
    if (report.ready) {
      await record(env, delivery, "ready", delivery.asked.clarification ?? 0, {
        engine: report.engine ?? "",
      })
      return proceed(env, delivery, {
        stage: "plan",
        engine: report.engine,
        ...(facts.issue
          ? { issueTitle: facts.issue.title, issueProjectId: facts.issue.issueProjectId }
          : {}),
        ...(report.targetRoot ? { targetRoot: report.targetRoot } : {}),
      })
    }
    if (!report.clarify.length && facts.issue) {
      return waitFor(env, delivery, {
        kind: "project-paused",
        issueProjectId: facts.issue.issueProjectId,
      })
    }
  }
  const result = await awaitDecision(env, delivery, "clarification", () => ({
    subject: { kind: "issue", id: delivery.issueId },
    subjectRevision: `${delivery.asked.clarification ?? 0}:${digestOf(report.clarify)}`,
    title: translate(env, "decision.clarification.title", {
      identifier: delivery.issueIdentifier,
      problems: report.clarify.map((code) => reasonText(env, "readiness", code)).join("; "),
    }),
  }))
  const pending = await unanswered(env, delivery, result, "clarification")
  if (pending || result.status !== "answered") return pending ?? proceed(env, delivery)
  const answer = result.answer
  const taken = consumedAsk(delivery, "clarification")
  await record(env, taken, "decided", result.requestKey, {
    kind: "clarification",
    outcome: answer.outcome,
  })
  if (answer.outcome === "reject")
    return endDelivery(env, taken, "rejected", "clarification-declined")
  const notes =
    answer.outcome === "revise" ? withNote(env, taken, "clarification", answer.text) : taken.notes
  // Look again: the person fixed the issue, or said what was missing.
  return proceed(env, taken, { notes })
}

// ── P03 plan ────────────────────────────────────────────────────────────────

interface LivePlanInputs {
  issue: NonNullable<Awaited<ReturnType<DeliveryEnv["ctx"]["issues"]["get"]>>>
  project: Awaited<ReturnType<DeliveryEnv["ctx"]["issues"]["getProject"]>>
  workspace: Awaited<ReturnType<DeliveryEnv["ctx"]["project"]["getProject"]>>
  targetRoot?: DeliveryTargetRoot
  targetReady: boolean
  repoBindingsDigest: string
  engine: ReturnType<typeof engineFor>
  inputDigest: string
}

function repoBindingsDigestOf(
  project: Awaited<ReturnType<DeliveryEnv["ctx"]["issues"]["getProject"]>>,
  targetRoot?: DeliveryTargetRoot
): string {
  const bindings = (project?.resources ?? [])
    .flatMap((resource) => {
      if (resource.kind === "workspace-root") return [`workspace-root:${resource.rootId}`]
      if (resource.kind === "github-repo") return [`github-repo:${resource.repoFullName.trim()}`]
      return []
    })
    .sort()
  return digestOf({
    bindings,
    ...(targetRoot ? { rootId: targetRoot.rootId, path: targetRoot.path } : {}),
  })
}

async function readLivePlanInputs(
  env: DeliveryEnv,
  delivery: Delivery
): Promise<LivePlanInputs | null> {
  const issue = await env.ctx.issues.get(delivery.issueId)
  if (!issue) return null
  const [project, workspace] = await Promise.all([
    env.ctx.issues.getProject(issue.issueProjectId),
    env.ctx.project.getProject(issue.projectId),
  ])
  const resolved = resolveDeliveryTargetRoot(project, workspace)
  const targetRoot = resolved.status === "resolved" ? resolved.root : undefined
  return {
    issue,
    project,
    workspace,
    ...(targetRoot ? { targetRoot } : {}),
    targetReady: resolved.status === "resolved" || resolved.status === "deferred-to-host",
    repoBindingsDigest: repoBindingsDigestOf(project, targetRoot),
    engine: engineFor(issue.assignee),
    inputDigest: planInputDigest({
      issue,
      project,
      ...(targetRoot ? { targetRoot } : {}),
    }),
  }
}

function workspaceMatchesTarget(delivery: Delivery, live: LivePlanInputs): boolean {
  const ws = delivery.workspace
  if (!ws) return true
  if (ws.repoBindingsDigest && ws.repoBindingsDigest !== live.repoBindingsDigest) return false
  if (ws.sourceRootId && live.targetRoot?.rootId && ws.sourceRootId !== live.targetRoot.rootId) {
    return false
  }
  return true
}

/**
 * When the Project's target repository changed after a worktree was already
 * acquired, release the stale worktree (and abandon any changeset captured
 * from the old repo) so `dispatch` acquires a worktree in the new repo (R3-H4).
 */
async function releaseStaleWorkspaceIfMoved(
  env: DeliveryEnv,
  delivery: Delivery,
  live: LivePlanInputs
): Promise<Partial<Delivery>> {
  if (!delivery.workspace || workspaceMatchesTarget(delivery, live)) return {}
  if (delivery.changeset) {
    const cs = await env.ctx.changesets.get(delivery.changeset.id).catch(() => null)
    if (cs && cs.state !== "merged" && cs.state !== "abandoned") {
      await env.ctx.changesets.abandon(delivery.changeset.id).catch(() => undefined)
    }
  }
  await env.ctx.executionRoots.releaseWorkspace(delivery.rootId).catch(() => undefined)
  return {
    workspace: undefined,
    changeset: undefined,
    pullRequest: undefined,
    publishApproval: undefined,
    acceptance: undefined,
    receipt: undefined,
  }
}

async function invalidateStalePlan(
  env: DeliveryEnv,
  delivery: Delivery,
  plan: NonNullable<Delivery["plan"]>,
  live: LivePlanInputs,
  options: { expireRequestKey?: string } = {}
): Promise<StageResult> {
  await record(env, delivery, "plan-stale", `${plan.revision}:${live.inputDigest.slice(0, 12)}`)
  const needsReadiness = !live.engine || !live.targetReady
  if (options.expireRequestKey && needsReadiness) {
    // Transitioning to `readiness` will not request a replacement `plan`
    // decision, so explicitly retire the superseded `plan` decision (R3-M5).
    await env.ctx.deliveryDecisions
      .expire?.(delivery.rootId, options.expireRequestKey)
      .catch(() => undefined)
  }
  const workspaceReset = await releaseStaleWorkspaceIfMoved(env, delivery, live)
  return proceed(env, delivery, {
    ...workspaceReset,
    stage: needsReadiness ? "readiness" : "plan",
    issueTitle: live.issue.title,
    issueProjectId: live.issue.issueProjectId,
    engine: live.engine,
    targetRoot: live.targetRoot,
    plan: {
      ...plan,
      approvedAt: undefined,
      sentBackAt: env.now(),
    },
  })
}

const plan: Stage = async (env, delivery) => {
  const liveAtEntry = await readLivePlanInputs(env, delivery)
  if (!liveAtEntry) return endDelivery(env, delivery, "stopped", "issue-missing")
  const current = delivery.plan
  if (current?.approvedAt && !current.sentBackAt) {
    if (
      current.inputDigest !== liveAtEntry.inputDigest ||
      !liveAtEntry.engine ||
      !liveAtEntry.targetReady
    ) {
      return invalidateStalePlan(env, delivery, current, liveAtEntry)
    }
    return proceed(env, delivery, {
      stage: "dispatch",
      issueTitle: liveAtEntry.issue.title,
      issueProjectId: liveAtEntry.issue.issueProjectId,
      engine: liveAtEntry.engine,
      targetRoot: liveAtEntry.targetRoot,
    })
  }
  let working = delivery
  // If a draft was saved before a crash (before its decision was requested on
  // the Host) and inputs already changed, re-draft immediately instead of
  // requesting approval on stale plan text with the new inputDigest (R3-L7).
  if (current && !current.sentBackAt && current.inputDigest !== liveAtEntry.inputDigest) {
    const existingDecision = await env.ctx.deliveryDecisions.get(
      delivery.rootId,
      `${delivery.id}:plan:${(delivery.asked.plan ?? 0) + 1}`
    )
    if (!existingDecision) {
      return invalidateStalePlan(env, delivery, current, liveAtEntry)
    }
  }
  if (!current || current.sentBackAt) {
    if (!liveAtEntry.engine || !liveAtEntry.targetReady) {
      return proceed(env, delivery, {
        stage: "readiness",
        issueTitle: liveAtEntry.issue.title,
        issueProjectId: liveAtEntry.issue.issueProjectId,
        engine: liveAtEntry.engine,
        targetRoot: liveAtEntry.targetRoot,
      })
    }
    const revision = (current?.revision ?? 0) + 1
    let draft
    try {
      draft = await env.run.step.run(`plan:draft:${delivery.id}:${revision}`, () =>
        draftPlan(env.ctx, {
          issue: liveAtEntry.issue,
          project: liveAtEntry.project,
          notes: delivery.notes,
          ...(liveAtEntry.targetRoot ? { targetRoot: liveAtEntry.targetRoot } : {}),
          ...(current ? { previous: current } : {}),
          signal: env.run.signal,
        })
      )
    } catch (error) {
      rethrowRunControl(env, error)
      return recover(env, delivery, "plan-failed", errorText(error), (next) => proceed(env, next))
    }
    working = await save(env, delivery, {
      issueTitle: liveAtEntry.issue.title,
      issueProjectId: liveAtEntry.issue.issueProjectId,
      engine: liveAtEntry.engine,
      targetRoot: liveAtEntry.targetRoot,
      plan: planRecord(draft, revision, env.now(), liveAtEntry.inputDigest),
    })
    await record(env, working, "planned", revision, { steps: draft.steps.length })
  }
  const drafted = working.plan!
  const result = await awaitDecision(
    env,
    working,
    "plan",
    async () => {
      const fresh = await readLivePlanInputs(env, working)
      const revisionInputDigest = fresh?.inputDigest ?? drafted.inputDigest
      return {
        subject: { kind: "delivery-plan", id: working.id },
        subjectRevision: `${drafted.revision}:${drafted.digest}:${revisionInputDigest}`,
        title: translate(env, "decision.plan.title", {
          identifier: working.issueIdentifier,
          revision: drafted.revision,
          summary: drafted.summary.slice(0, 200),
        }),
      }
    },
    { revisionBound: true }
  )
  if (result.status === "answered" && result.answer.outcome === "superseded") {
    await record(env, working, "superseded", result.requestKey, { kind: "plan" })
    const taken = consumedAsk(working, "plan")
    const fresh = await readLivePlanInputs(env, taken)
    if (!fresh) return endDelivery(env, taken, "stopped", "issue-missing")
    if (fresh.inputDigest !== drafted.inputDigest || !fresh.engine || !fresh.targetReady) {
      return invalidateStalePlan(env, taken, drafted, fresh, {
        expireRequestKey: result.requestKey,
      })
    }
    return proceed(env, taken)
  }
  const pending = await unanswered(env, working, result, "plan")
  if (pending || result.status !== "answered") return pending ?? proceed(env, working)
  const answer = result.answer
  const taken = consumedAsk(working, "plan")
  await record(env, taken, "decided", result.requestKey, { kind: "plan", outcome: answer.outcome })
  if (answer.outcome === "reject") return endDelivery(env, taken, "rejected", "plan-rejected")
  if (answer.outcome === "revise") {
    return proceed(env, taken, {
      notes: withNote(env, taken, "plan", answer.text),
      plan: { ...drafted, sentBackAt: env.now() },
    })
  }
  // Final re-check before locking approval: a substantive requirement or
  // assignee change must never be authorized by a plan drafted for old inputs.
  const freshAfterApprove = await readLivePlanInputs(env, taken)
  if (!freshAfterApprove) return endDelivery(env, taken, "stopped", "issue-missing")
  if (
    freshAfterApprove.inputDigest !== drafted.inputDigest ||
    !freshAfterApprove.engine ||
    !freshAfterApprove.targetReady
  ) {
    return invalidateStalePlan(env, taken, drafted, freshAfterApprove)
  }
  return proceed(env, taken, {
    stage: "dispatch",
    issueTitle: freshAfterApprove.issue.title,
    issueProjectId: freshAfterApprove.issue.issueProjectId,
    engine: freshAfterApprove.engine,
    targetRoot: freshAfterApprove.targetRoot,
    plan: { ...drafted, approvedAt: env.now() },
  })
}

// ── P04 dispatch ────────────────────────────────────────────────────────────

const dispatch: Stage = async (env, delivery) => {
  const { ctx, config } = env
  const live = await readLivePlanInputs(env, delivery)
  if (!live) return endDelivery(env, delivery, "stopped", "issue-missing")
  if (
    delivery.plan &&
    (live.inputDigest !== delivery.plan.inputDigest || !live.engine || !live.targetReady)
  ) {
    return invalidateStalePlan(env, delivery, delivery.plan, live)
  }
  const held = await ctx.issues.holdCompletion(delivery.issueId, {
    rootId: delivery.rootId,
    profile: delivery.profile,
  })
  if (held === "hold-exists") {
    return recover(env, delivery, "hold-exists", "", (next) => proceed(env, next))
  }
  const workspaceReset = await releaseStaleWorkspaceIfMoved(env, delivery, live)
  const working = Object.keys(workspaceReset).length
    ? await save(env, delivery, workspaceReset)
    : delivery
  let workspace = working.workspace
  let confirmedTargetRoot = working.targetRoot ?? live.targetRoot
  if (!workspace) {
    const issueProjectId = working.issueProjectId ?? live.issue.issueProjectId
    // Only pass `workspaceRootId` when the target root was explicitly bound via
    // `workspace-root` — never forward an implicit primary fallback, which
    // would bypass Host `github-repo` checkout matching (R3-C1).
    const explicitRootId = confirmedTargetRoot?.explicit ? confirmedTargetRoot.rootId : undefined
    try {
      const acquired = await env.run.step.run(
        `dispatch:workspace:${working.id}:${live.repoBindingsDigest}`,
        () =>
          ctx.executionRoots.acquireWorkspace({
            rootId: working.rootId,
            projectId: working.projectId,
            ...(issueProjectId ? { issueProjectId } : {}),
            ...(explicitRootId ? { workspaceRootId: explicitRootId } : {}),
            branch: working.branch,
            base: config.baseRef
              ? { kind: "gitRef", gitRef: config.baseRef }
              : { kind: "remoteDefault" },
          })
      )
      if (acquired.state !== "active") {
        return recover(env, working, "workspace-unavailable", acquired.state, (next) =>
          proceed(env, next)
        )
      }
      const sourceRootId = acquired.sourceRootId ?? explicitRootId
      if (sourceRootId && live.workspace?.roots) {
        const matched = live.workspace.roots.find((root) => root.id === sourceRootId)
        if (matched?.path?.trim()) {
          confirmedTargetRoot = {
            rootId: matched.id,
            path: matched.path.trim(),
            ...(matched.label?.trim() ? { label: matched.label.trim() } : {}),
            explicit: Boolean(explicitRootId),
          }
        }
      }
      workspace = {
        bundleId: acquired.bundleId,
        workspaceId: acquired.workspaceId,
        branch: acquired.branch,
        ...(sourceRootId ? { sourceRootId } : {}),
        repoBindingsDigest: live.repoBindingsDigest,
      }
    } catch (error) {
      rethrowRunControl(env, error)
      return recover(env, working, "workspace-failed", errorText(error), (next) =>
        proceed(env, next)
      )
    }
    await record(env, working, "workspace", workspace.bundleId, {
      branch: workspace.branch ?? "",
      ...(workspace.sourceRootId ? { rootId: workspace.sourceRootId } : {}),
    })
  }
  return proceed(env, working, {
    stage: "execute",
    workspace,
    ...(confirmedTargetRoot ? { targetRoot: confirmedTargetRoot } : {}),
  })
}

// ── P05 execute ─────────────────────────────────────────────────────────────

/** Refusals a person fixes on the issue: asked as a clarification. */
const CLARIFY_REFUSALS = new Set<PluginIssueRunRefusalReason>([
  "assignee-kind-mismatch",
  "assignee-not-found",
  "issue-in-triage",
  "blocked",
])

/** Refusals that pass on their own: waited out. */
const WAIT_REFUSALS: Partial<Record<PluginIssueRunRefusalReason, "run-active" | "team-busy">> = {
  "run-active": "run-active",
  "team-busy": "team-busy",
}

const execute: Stage = async (env, delivery) => {
  const { ctx } = env
  const current = delivery.issueRun
  if (current) {
    const issueRun = await ctx.issues.getRun(current.id)
    const status = issueRun?.status ?? "failed"
    if (status === "queued" || status === "running") {
      return waitFor(env, delivery, { kind: "run", issueRunId: current.id })
    }
    if (status === "succeeded") {
      await record(env, delivery, "attempt-finished", current.attempt, { status })
      return proceed(env, delivery, { stage: "verify" })
    }
    await record(env, delivery, "attempt-finished", current.attempt, {
      status,
      ...(issueRun?.error ? { error: issueRun.error.slice(0, 300) } : {}),
    })
    // A turn that ended on its cap or an error never counts as delivered
    // (W4): the person decides whether another attempt is worth it.
    return recover(
      env,
      delivery,
      status === "cancelled" ? "attempt-cancelled" : "attempt-failed",
      issueRun?.error ?? "",
      (next) => proceed(env, next, { issueRun: undefined })
    )
  }

  if (!delivery.engine || !delivery.workspace) return proceed(env, delivery, { stage: "readiness" })
  // Re-verify execution-affecting inputs before starting an engine attempt so
  // a requirement or assignee change never runs with an outdated plan (P1-04).
  if (delivery.plan) {
    const live = await readLivePlanInputs(env, delivery)
    if (!live) return endDelivery(env, delivery, "stopped", "issue-missing")
    if (
      live.inputDigest !== delivery.plan.inputDigest ||
      live.engine !== delivery.engine ||
      !live.targetReady
    ) {
      return invalidateStalePlan(env, delivery, delivery.plan, live)
    }
  }
  const attempt = delivery.attempt + 1
  const requestKey = `${delivery.id}:attempt:${attempt}`
  const started = await ctx.issues.startRun(delivery.issueId, {
    engine: delivery.engine,
    requestKey,
    parentRunId: delivery.rootId,
    workspace: { bundleId: delivery.workspace.bundleId },
    brief: engineBrief(delivery.plan, delivery.notes),
  })
  if (started.started) {
    await record(env, delivery, "attempt-started", attempt, { run: started.run.id })
    const next = await save(env, delivery, {
      attempt,
      issueRun: { id: started.run.id, requestKey, attempt },
    })
    return proceed(env, next)
  }
  const reason = started.reason
  if (reason === "issue-finished") return endDelivery(env, delivery, "stopped", reason)
  // The project was paused or closed after readiness passed: readiness waits
  // a pause out and asks a person about a closed project, as it would have.
  if (reason === "project-paused" || reason === "project-closed") {
    return proceed(env, delivery, { stage: "readiness" })
  }
  const waitReason = WAIT_REFUSALS[reason]
  if (waitReason) return waitFor(env, delivery, { kind: "control", reason: waitReason })
  if (CLARIFY_REFUSALS.has(reason)) {
    // Something on the issue a person fixes (its assignee, a blocker, triage):
    // they answer once it is fixed, and the attempt is started again.
    return recover(
      env,
      delivery,
      `run-${reason}`,
      started.detail ?? "",
      (next) => proceed(env, next),
      "clarification"
    )
  }
  return recover(env, delivery, `run-${reason}`, started.detail ?? "", (next) => proceed(env, next))
}

// ── P06 verify ──────────────────────────────────────────────────────────────

/** What failed, as feedback the next attempt reads. */
export function verificationFeedback(
  changeset: PluginChangeset,
  gaps: readonly PluginChangesetEligibilityGap[]
): string {
  const lines: string[] = []
  const review = changeset.review
  if (review && review.verdict !== "approve") {
    lines.push(`Review (${review.verdict}): ${review.reasons.join("; ")}`)
    for (const finding of review.findings.slice(0, 20)) {
      lines.push(`- ${finding.severity} ${finding.path}: ${finding.note}`)
    }
  }
  for (const gap of gaps) {
    if (gap.kind === "checkNotPassed") lines.push(`Check ${gap.profile} ${gap.outcome}.`)
    else if (gap.kind === "missingCheck") lines.push(`Check ${gap.profile} did not run.`)
    else if (gap.kind === "missingReview") lines.push("The change was not reviewed.")
  }
  return lines.join("\n")
}

/** States a capture may record a new head into (the host refuses the rest). */
const RECAPTURABLE = new Set<PluginChangeset["state"]>([
  "draft",
  "ready",
  "approved",
  "changesRequested",
  "conflicted",
  "failed",
])

/**
 * The changeset to capture into: the one the delivery recorded, else one the
 * root already has. A run that died between the host's capture and saving
 * its id leaves that changeset on the root; capturing without an id would
 * make a second one beside it.
 */
async function captureTarget(env: DeliveryEnv, delivery: Delivery): Promise<string | undefined> {
  if (delivery.changeset) return delivery.changeset.id
  const existing = await env.ctx.changesets.list(delivery.rootId)
  return existing
    .filter((changeset) => RECAPTURABLE.has(changeset.state))
    .sort((left, right) => right.createdAt - left.createdAt)[0]?.id
}

const verify: Stage = async (env, delivery) => {
  const { ctx, run, config } = env
  const title = `${delivery.issueIdentifier}: ${delivery.issueTitle}`.slice(0, 200)
  const pass = delivery.captures + 1
  let changeset: PluginChangeset
  try {
    const changesetId = await captureTarget(env, delivery)
    changeset = await run.step.run(`verify:capture:${delivery.id}:${pass}`, () =>
      ctx.changesets.capture({
        rootId: delivery.rootId,
        title,
        ...(config.requiredChecks.length ? { requiredChecks: config.requiredChecks } : {}),
        ...(changesetId ? { changesetId } : {}),
      })
    )
  } catch (error) {
    rethrowRunControl(env, error)
    return recover(env, delivery, "capture-failed", errorText(error), (next) => proceed(env, next))
  }
  const captured = await save(env, delivery, {
    captures: pass,
    changeset: { id: changeset.id, headSha: changeset.headSha, state: changeset.state },
  })
  await record(env, captured, "captured", changeset.headSha, { files: changeset.files.length })

  const rework = async (code: string, feedback: string): Promise<StageResult> => {
    // Automatic rework while attempts remain; a person decides after that.
    if (captured.attempt < config.maxAttempts) {
      await record(env, captured, "rework", captured.attempt, { code })
      return proceed(env, captured, {
        stage: "execute",
        issueRun: undefined,
        reworks: captured.reworks + 1,
        notes: withNote(env, captured, "verify", feedback),
      })
    }
    return recover(env, captured, code, feedback.split("\n")[0] ?? "", (next) =>
      proceed(env, next, {
        stage: "execute",
        issueRun: undefined,
        notes: withNote(env, next, "verify", feedback),
      })
    )
  }

  if (!changeset.files.some((file) => !file.excluded)) {
    return rework("no-changes", "The previous attempt left no change in the working tree.")
  }
  let reviewed: PluginChangeset
  try {
    reviewed = await run.step.run(`verify:review:${delivery.id}:${changeset.headSha}`, () =>
      ctx.changesets.review(changeset.id, { signal: run.signal })
    )
  } catch (error) {
    rethrowRunControl(env, error)
    return recover(env, captured, "review-failed", errorText(error), (next) => proceed(env, next))
  }
  const eligibility = await ctx.changesets.eligibility(reviewed.id)
  const checked = await save(env, captured, {
    changeset: { id: reviewed.id, headSha: reviewed.headSha, state: reviewed.state },
  })
  await record(env, checked, "verified", reviewed.headSha, {
    eligible: eligibility.eligible,
    gaps: eligibility.gaps.map((gap) => gap.kind).join(","),
  })
  if (eligibility.eligible) return proceed(env, checked, { stage: "publish" })
  const gaps = eligibility.gaps
  if (gaps.some((gap) => gap.kind === "staleHead")) {
    // The worktree moved after the capture: the next pass captures it again.
    return proceed(env, checked)
  }
  if (gaps.every((gap) => gap.kind === "missingHumanApproval")) {
    return proceed(env, checked, {
      stage: "publish",
      publishApproval: { headSha: reviewed.headSha },
    })
  }
  return rework("checks-failed", verificationFeedback(reviewed, gaps))
}

// ── P07 publish ─────────────────────────────────────────────────────────────

function pullRequestBody(env: DeliveryEnv, delivery: Delivery): string {
  const lines = [translate(env, "pr.body.intro", { identifier: delivery.issueIdentifier })]
  if (delivery.plan) {
    lines.push("", delivery.plan.summary, "")
    delivery.plan.steps.forEach((step, index) => lines.push(`${index + 1}. ${step}`))
  }
  return lines.join("\n").slice(0, 10_000)
}

const publish: Stage = async (env, delivery) => {
  const { ctx } = env
  const changesetId = delivery.changeset?.id
  if (!changesetId) return proceed(env, delivery, { stage: "verify" })
  const changeset = await ctx.changesets.get(changesetId)
  if (!changeset || changeset.headSha !== delivery.changeset?.headSha) {
    return proceed(env, delivery, { stage: "verify" })
  }
  if (delivery.publishApproval && !changeset.approval) {
    const head = changeset.headSha
    const result = await awaitDecision(
      env,
      delivery,
      "acceptance",
      async () => {
        const live = await ctx.changesets.get(changeset.id)
        const liveHead = live?.headSha ?? head
        return {
          subject: { kind: "changeset-publish", id: changeset.id },
          subjectRevision: liveHead,
          title: translate(env, "decision.publish.title", {
            identifier: delivery.issueIdentifier,
            head: liveHead.slice(0, 12),
          }),
        }
      },
      { revisionBound: true }
    )
    const pending = await unanswered(env, delivery, result, "acceptance")
    if (pending || result.status !== "answered") return pending ?? proceed(env, delivery)
    const answer = result.answer
    const taken = consumedAsk(delivery, "acceptance")
    await record(env, taken, "decided", result.requestKey, {
      kind: "publish",
      outcome: answer.outcome,
    })
    if (answer.outcome === "reject") return endDelivery(env, taken, "rejected", "publish-rejected")
    if (answer.outcome === "revise") {
      return proceed(env, taken, {
        stage: "execute",
        issueRun: undefined,
        publishApproval: undefined,
        notes: withNote(env, taken, "acceptance", answer.text),
      })
    }
    const approved = await ctx.changesets.approve({
      changesetId: changeset.id,
      rootId: delivery.rootId,
      decisionId: answer.decision.id,
    })
    if (approved.outcome === "refused") {
      if (approved.reason === "stale_head") return proceed(env, taken, { stage: "verify" })
      return recover(env, taken, `approve-${approved.reason}`, "", (next) => proceed(env, next))
    }
    return proceed(env, taken, {
      publishApproval: { headSha: head, decisionId: answer.decision.id },
    })
  }

  const published = await ctx.changesets.publish({
    changesetId: changeset.id,
    title: `${delivery.issueIdentifier}: ${delivery.issueTitle}`.slice(0, 200),
    body: pullRequestBody(env, delivery),
  })
  if (published.outcome === "published") {
    const pr = published.pullRequest
    await record(env, delivery, "published", pr.headSha, { url: pr.url, number: pr.number })
    return proceed(env, delivery, {
      stage: "accept",
      pullRequest: {
        url: pr.url,
        number: pr.number,
        headSha: pr.headSha,
        repository: pr.repository,
      },
      changeset: {
        id: published.changeset.id,
        headSha: published.changeset.headSha,
        state: published.changeset.state,
      },
    })
  }
  if (published.outcome === "held") {
    return waitFor(env, delivery, { kind: "publish-retry", reason: "held" })
  }
  switch (published.reason) {
    case "stale_head":
    case "not_eligible":
      return proceed(env, delivery, { stage: "verify" })
    case "not_approved":
      return proceed(env, delivery, { publishApproval: { headSha: changeset.headSha } })
    case "head_mismatch":
      return waitFor(env, delivery, { kind: "publish-retry", reason: "head_mismatch" })
    case "not_found":
    case "terminal":
      return endDelivery(env, delivery, "failed", `publish-${published.reason}`)
    default:
      return recover(env, delivery, `publish-${published.reason}`, "", (next) => proceed(env, next))
  }
}

// ── P08 accept ──────────────────────────────────────────────────────────────

/**
 * What the person said when the Host asked them again after a new opinion.
 * Null when the acceptance goes on: it stands, it was given again, or the
 * new question still waits (the Host refuses the merge until it is answered).
 */
async function takeRenewal(env: DeliveryEnv, delivery: Delivery): Promise<StageResult | null> {
  const renewal = await acceptanceRenewal(env.ctx, delivery)
  if (!renewal || renewal.status === "pending" || renewal.status === "approved") return null
  if (renewal.status === "expired") {
    // Withdrawn before anyone answered: the voided acceptance is asked anew.
    await record(env, delivery, "acceptance-void", renewal.decisionId)
    return proceed(env, delivery, { acceptance: undefined })
  }
  const outcome = renewal.outcome?.outcome === "revise" ? "revise" : "reject"
  await record(env, delivery, "decided", renewal.decisionId, {
    kind: "acceptance",
    outcome,
  })
  if (outcome === "reject") return endDelivery(env, delivery, "rejected", "acceptance-rejected")
  return proceed(env, delivery, {
    stage: "execute",
    issueRun: undefined,
    acceptance: undefined,
    notes: withNote(env, delivery, "acceptance", renewal.outcome?.text?.trim() ?? ""),
  })
}

const accept: Stage = async (env, delivery) => {
  const { ctx } = env
  const changesetId = delivery.changeset?.id
  const changeset = changesetId ? await ctx.changesets.get(changesetId) : null
  if (!changeset) return proceed(env, delivery, { stage: "verify" })
  const pullRequest = changeset.pullRequest
  if (!pullRequest || pullRequest.headSha !== changeset.headSha) {
    // A newer head than the one on GitHub: publish it before anyone accepts.
    return proceed(env, delivery, { stage: "publish", acceptance: undefined })
  }

  if (delivery.acceptance) {
    if (delivery.acceptance.headSha !== changeset.headSha) {
      // The head changed under the acceptance: it no longer counts.
      await record(env, delivery, "acceptance-void", delivery.acceptance.decisionId)
      return proceed(env, delivery, { acceptance: undefined })
    }
    // Once merged, only the completion still asks whether the acceptance counts.
    const renewed = changeset.state === "merged" ? null : await takeRenewal(env, delivery)
    if (renewed) return renewed
    if (delivery.profile === "pr-reviewed") {
      if (ctx.changesets.verifyPullRequest) {
        const verified = await ctx.changesets.verifyPullRequest(changeset.id)
        if (verified.outcome === "invalid") {
          await record(env, delivery, "pr-invalid", `${pullRequest.number}:${verified.reason}`, {
            reason: verified.reason,
          })
          if (verified.reason === "closed") {
            return recover(env, delivery, "pr-closed", "", (next) =>
              proceed(env, next, { stage: "publish", acceptance: undefined })
            )
          }
          await record(env, delivery, "acceptance-void", delivery.acceptance.decisionId)
          return proceed(env, delivery, { stage: "publish", acceptance: undefined })
        }
        if (verified.outcome === "refused") {
          return recover(env, delivery, `pr-${verified.reason}`, "", (next) => proceed(env, next))
        }
      }
      return proceed(env, delivery, {
        stage: "complete",
        receipt: { kind: "delivery-acceptance", ref: delivery.acceptance.decisionId },
      })
    }
    const merge = pullRequest.merge
    if (changeset.state === "merged" && merge) {
      await record(env, delivery, "merged", merge.mergeSha, { by: merge.mergedBy })
      return proceed(env, delivery, {
        stage: "complete",
        receipt: { kind: "pull-request-merge", ref: `${changeset.id}/${merge.receiptId}` },
        changeset: { id: changeset.id, headSha: changeset.headSha, state: changeset.state },
      })
    }
    if (ctx.changesets.verifyPullRequest) {
      const verified = await ctx.changesets.verifyPullRequest(changeset.id).catch(() => null)
      if (verified?.outcome === "valid" && verified.state === "merged") {
        const reconciled = await ctx.changesets.merge({
          changesetId: changeset.id,
          rootId: delivery.rootId,
          decisionId: delivery.acceptance.decisionId,
        })
        if (reconciled.outcome === "merged") {
          const mergedMeta = reconciled.changeset.pullRequest?.merge
          await record(env, delivery, "merged", mergedMeta?.mergeSha ?? verified.mergeSha ?? "", {
            by: mergedMeta?.mergedBy ?? "",
          })
          return proceed(env, delivery, {
            stage: "complete",
            receipt: reconciled.receipt,
            changeset: {
              id: reconciled.changeset.id,
              headSha: reconciled.changeset.headSha,
              state: reconciled.changeset.state,
            },
          })
        }
      }
    }
    return waitFor(env, delivery, { kind: "merge", changesetId: changeset.id })
  }

  const result = await awaitDecision(
    env,
    delivery,
    "acceptance",
    async () => {
      const live = await ctx.changesets.get(changeset.id)
      const liveHead = live?.headSha ?? changeset.headSha
      return {
        subject: { kind: "changeset", id: changeset.id },
        subjectRevision: liveHead,
        title: translate(env, "decision.acceptance.title", {
          identifier: delivery.issueIdentifier,
          url: live?.pullRequest?.url ?? pullRequest.url,
        }),
      }
    },
    { revisionBound: true }
  )
  const pending = await unanswered(env, delivery, result, "acceptance")
  if (pending || result.status !== "answered") return pending ?? proceed(env, delivery)
  const answer = result.answer
  const taken = consumedAsk(delivery, "acceptance")
  await record(env, taken, "decided", result.requestKey, {
    kind: "acceptance",
    outcome: answer.outcome,
  })
  if (answer.outcome === "reject") return endDelivery(env, taken, "rejected", "acceptance-rejected")
  if (answer.outcome === "revise") {
    return proceed(env, taken, {
      stage: "execute",
      issueRun: undefined,
      notes: withNote(env, taken, "acceptance", answer.text),
    })
  }
  if (delivery.profile === "merged" && !changeset.approval) {
    // The merge needs the head approved; the person's acceptance is that approval.
    const approved = await ctx.changesets.approve({
      changesetId: changeset.id,
      rootId: delivery.rootId,
      decisionId: answer.decision.id,
    })
    if (approved.outcome === "refused" && approved.reason === "stale_head") {
      return proceed(env, taken, { stage: "verify" })
    }
    if (approved.outcome === "refused" && approved.reason === "not_accepted") {
      return proceed(env, taken, { stage: "accept", acceptance: undefined })
    }
  }
  return proceed(env, taken, {
    acceptance: { decisionId: answer.decision.id, headSha: changeset.headSha, at: env.now() },
  })
}

// ── Completion ──────────────────────────────────────────────────────────────

/**
 * The root settled because this delivery closed its obligation with its own
 * receipt: a run that died after that write still has to end the delivery,
 * so the completion stage runs instead of ending it as stopped.
 */
export function closedByThisDelivery(delivery: Delivery, root: PluginExecutionRoot): boolean {
  const closed = root.completionObligation?.closed
  return (
    delivery.stage === "complete" &&
    closed !== undefined &&
    closed.kind === delivery.receipt?.kind &&
    closed.ref === delivery.receipt.ref
  )
}

/** Tries at closing the obligation in one pass before the watch retries it. */
const CLOSE_TRIES = 3

/**
 * Completion, in the order that keeps every step answerable: the acceptance
 * satisfies the issue's hold, the issue moves to Done, and only then does the
 * receipt close the root's obligation, which settles the root. Each step is
 * confirmed by the Host before the next; a step the Host refuses keeps the
 * delivery open (asking a person while the root can still ask), and a person
 * stopping the root meanwhile ends it as stopped. The delivery is Completed
 * only once the obligation is closed.
 */
/**
 * Re-read the root before each irreversible completion write: a Stop, a pause,
 * or another receipt closing the obligation meanwhile must prevent moving the
 * issue to Done under a stopped delivery.
 */
async function checkRootForCompletion(
  env: DeliveryEnv,
  delivery: Delivery,
  receipt: NonNullable<Delivery["receipt"]>
): Promise<StageResult | null> {
  const root = await env.ctx.executionRoots.get(delivery.rootId)
  if (!root) return endDelivery(env, delivery, "stopped", "root-missing")
  if (closedByThisDelivery(delivery, root)) {
    return endDelivery(env, delivery, "completed", receipt.kind)
  }
  if (root.completionObligation?.closed) {
    return endDelivery(env, delivery, "stopped", "obligation-closed-other")
  }
  if (ROOT_TERMINAL.has(root.status)) {
    return endDelivery(env, delivery, "stopped", `root-${root.status}`)
  }
  if (root.status === "paused") {
    return waitFor(env, delivery, { kind: "control", reason: "paused" })
  }
  return null
}

/**
 * Re-verify that the changeset (and published PR for `pr-reviewed`) is still
 * at the accepted head before satisfying the hold or moving the issue to Done.
 * A newer revision published after acceptance selection voids the old
 * acceptance and routes back to `accept` for a fresh decision.
 */
/** Undo a hold acceptance that matched a superseded head so the issue stays held. */
async function resetCompletionHold(env: DeliveryEnv, delivery: Delivery): Promise<boolean> {
  try {
    await env.ctx.issues.releaseCompletion(delivery.issueId, delivery.rootId)
    const held = await env.ctx.issues.holdCompletion(delivery.issueId, {
      rootId: delivery.rootId,
      profile: delivery.profile,
    })
    return held === "held"
  } catch {
    return false
  }
}

/**
 * Roll back an issue moved to `done` and re-place an unaccepted completion
 * hold. Returns `true` ONLY when the issue is confirmed no longer `done` AND
 * the hold is confirmed re-placed — never swallows failures or drops
 * `statusBeforeDone` on a failed rollback (R3-H2).
 */
async function rollbackDoneAndResetHold(
  env: DeliveryEnv,
  delivery: Delivery,
  restoreStatus?: IssueStatus
): Promise<boolean> {
  try {
    if (restoreStatus) {
      const live = await env.ctx.issues.get(delivery.issueId)
      if (live && live.status === "done") {
        const moved = await env.ctx.issues.update(delivery.issueId, { status: restoreStatus })
        if (moved.applied === 0) return false
      }
    }
  } catch {
    return false
  }
  return resetCompletionHold(env, delivery)
}

async function voidAcceptanceAndRoute(
  env: DeliveryEnv,
  delivery: Delivery,
  acceptance: NonNullable<Delivery["acceptance"]>,
  options: {
    targetStage: "accept" | "publish"
    resetHold?: boolean
    restoreStatus?: IssueStatus
    eventDetail?: Record<string, string | number | boolean>
  }
): Promise<StageResult> {
  if (options.restoreStatus) {
    const rolledBack = await rollbackDoneAndResetHold(env, delivery, options.restoreStatus)
    if (!rolledBack) {
      // Keep `statusBeforeDone` intact and stay in `complete` to retry rollback
      // on the next wake rather than leaving the Issue stuck in `done` (R3-H2).
      return waitFor(env, delivery, { kind: "control", reason: "settling" })
    }
  } else if (options.resetHold) {
    const resetOk = await resetCompletionHold(env, delivery)
    if (!resetOk) {
      return waitFor(env, delivery, { kind: "control", reason: "settling" })
    }
  }
  await record(env, delivery, "acceptance-void", acceptance.decisionId, options.eventDetail)
  return proceed(env, delivery, {
    stage: options.targetStage,
    acceptance: undefined,
    receipt: undefined,
    statusBeforeDone: undefined,
  })
}

async function voidIfAcceptanceStale(
  env: DeliveryEnv,
  delivery: Delivery,
  acceptance: NonNullable<Delivery["acceptance"]>,
  options: { resetHold?: boolean; restoreStatus?: IssueStatus } = {}
): Promise<StageResult | null> {
  const changesetId = delivery.changeset?.id
  if (!changesetId) return null
  const current = await env.ctx.changesets.get(changesetId)
  const stale =
    !current ||
    current.headSha !== acceptance.headSha ||
    (delivery.profile === "pr-reviewed" &&
      (!current.pullRequest || current.pullRequest.headSha !== acceptance.headSha))
  if (!stale) return null
  return voidAcceptanceAndRoute(env, delivery, acceptance, {
    targetStage: "accept",
    ...options,
  })
}

/**
 * For `pr-reviewed`, verify the remote PR on GitHub still points at the
 * accepted head (both before satisfying the hold AND after `issues.update` /
 * on crash-replay before `closeObligation`, R3-H3).
 */
async function verifyRemotePullRequestForCompletion(
  env: DeliveryEnv,
  delivery: Delivery,
  acceptance: NonNullable<Delivery["acceptance"]>,
  receipt: NonNullable<Delivery["receipt"]>,
  options: { restoreStatus?: IssueStatus } = {}
): Promise<StageResult | null> {
  const { ctx } = env
  if (
    delivery.profile !== "pr-reviewed" ||
    !delivery.changeset?.id ||
    !ctx.changesets.verifyPullRequest
  ) {
    return null
  }
  const verified = await ctx.changesets.verifyPullRequest(delivery.changeset.id)
  if (verified.outcome === "invalid") {
    const prNumber = delivery.pullRequest?.number ?? 0
    await record(env, delivery, "pr-invalid", `${prNumber}:${verified.reason}`, {
      reason: verified.reason,
    })
    if (verified.reason === "closed") {
      if (options.restoreStatus) {
        const rolledBack = await rollbackDoneAndResetHold(env, delivery, options.restoreStatus)
        if (!rolledBack) {
          return waitFor(env, delivery, { kind: "control", reason: "settling" })
        }
      }
      return recover(env, delivery, "pr-closed", "", (next) =>
        proceed(env, next, {
          stage: "publish",
          acceptance: undefined,
          receipt: undefined,
          statusBeforeDone: undefined,
        })
      )
    }
    return voidAcceptanceAndRoute(env, delivery, acceptance, {
      targetStage: "publish",
      ...(options.restoreStatus ? { restoreStatus: options.restoreStatus } : {}),
    })
  }
  if (verified.outcome === "refused") {
    if (verified.reason === "stale_publication") {
      return voidAcceptanceAndRoute(env, delivery, acceptance, {
        targetStage: "accept",
        ...(options.restoreStatus ? { restoreStatus: options.restoreStatus } : {}),
      })
    }
    return recover(env, delivery, `pr-${verified.reason}`, "", (next) => proceed(env, next))
  }
  const rootAfterVerify = await checkRootForCompletion(env, delivery, receipt)
  if (rootAfterVerify) return rootAfterVerify
  return voidIfAcceptanceStale(env, delivery, acceptance, {
    ...(options.restoreStatus ? { resetHold: true, restoreStatus: options.restoreStatus } : {}),
  })
}

const complete: Stage = async (env, delivery) => {
  const { ctx } = env
  const receipt = delivery.receipt
  const acceptance = delivery.acceptance
  if (!receipt || !acceptance) return proceed(env, delivery, { stage: "accept" })

  const rootAtEntry = await checkRootForCompletion(env, delivery, receipt)
  if (rootAtEntry) return rootAtEntry

  const issue = await ctx.issues.get(delivery.issueId)
  if (!issue) return endDelivery(env, delivery, "stopped", "issue-missing")
  if (issue.status !== "done") {
    if (issue.statusCategory === "completed" || issue.statusCategory === "canceled") {
      return endDelivery(env, delivery, "stopped", "issue-finished")
    }
    const staleBeforeHold = await voidIfAcceptanceStale(env, delivery, acceptance)
    if (staleBeforeHold) return staleBeforeHold

    // The hold the acceptance satisfies, placed again if it went missing.
    const held = await ctx.issues.holdCompletion(delivery.issueId, {
      rootId: delivery.rootId,
      profile: delivery.profile,
    })
    if (held === "hold-exists") {
      return recover(env, delivery, "hold-exists", "", (next) => proceed(env, next))
    }

    // Re-check after placing the hold: a newer head, a Stop, or a rival close
    // may have landed while `holdCompletion` ran.
    const rootAfterHold = await checkRootForCompletion(env, delivery, receipt)
    if (rootAfterHold) return rootAfterHold
    const staleAfterHold = await voidIfAcceptanceStale(env, delivery, acceptance)
    if (staleAfterHold) return staleAfterHold

    // For `pr-reviewed`, confirm the remote PR still points at the accepted
    // head BEFORE satisfying the hold (avoids writing `deliverable_accepted`
    // when a direct remote push or PR close landed while `complete` waited).
    const preHoldRemote = await verifyRemotePullRequestForCompletion(
      env,
      delivery,
      acceptance,
      receipt
    )
    if (preHoldRemote) return preHoldRemote

    const accepted = await ctx.issues.acceptCompletion(delivery.issueId, {
      rootId: delivery.rootId,
      decisionId: acceptance.decisionId,
    })
    await record(env, delivery, "hold-accepted", acceptance.decisionId, {
      outcome: accepted.outcome,
      ...(accepted.outcome === "refused" ? { reason: accepted.reason } : {}),
    })
    if (accepted.outcome === "refused") {
      // A root stop/rival-close may have been why the Host refused; stop rather
      // than re-asking on a dead root.
      const rootAfterRefusal = await checkRootForCompletion(env, delivery, receipt)
      if (rootAfterRefusal) return rootAfterRefusal
      // The Host does not count this answer as this root's acceptance: ask again.
      await record(env, delivery, "acceptance-void", acceptance.decisionId)
      return proceed(env, delivery, { stage: "accept", acceptance: undefined, receipt: undefined })
    }

    // Final guard right before writing Done: a Stop, a pause, a rival close,
    // or a newer head that landed during `acceptCompletion` must not move the
    // issue to Done.
    const rootBeforeDone = await checkRootForCompletion(env, delivery, receipt)
    if (rootBeforeDone) return rootBeforeDone
    const staleBeforeDone = await voidIfAcceptanceStale(env, delivery, acceptance, {
      resetHold: true,
    })
    if (staleBeforeDone) return staleBeforeDone

    // Record the pre-Done status before moving the issue so `endDelivery` or a
    // stale-head rollback can restore it if a Stop, rival close, or newer head
    // lands before obligation settlement.
    delivery = await save(env, delivery, { statusBeforeDone: issue.status })
    const moved = await ctx.issues.update(delivery.issueId, { status: "done" })
    if (moved.applied === 0) {
      delivery = await save(env, delivery, { statusBeforeDone: undefined })
      // If the Host refused Done because the changeset head moved past the
      // accepted revision, route straight back to `accept` for the new head.
      const staleOnRefusal = await voidIfAcceptanceStale(env, delivery, acceptance, {
        resetHold: true,
      })
      if (staleOnRefusal) return staleOnRefusal
      await record(env, delivery, "issue-not-completed", issue.status)
      return recover(env, delivery, "issue-not-completed", issue.status, (next) =>
        proceed(env, next)
      )
    }
  }

  for (let tries = 0; tries < CLOSE_TRIES; tries++) {
    // Re-check root, local changeset head, and (for `pr-reviewed`) remote PR
    // head right after moving the issue to Done and on crash-replay before
    // closing the obligation (P1-01 / B01 / R3-H3).
    const rootBeforeClose = await checkRootForCompletion(env, delivery, receipt)
    if (rootBeforeClose) return rootBeforeClose
    const staleBeforeClose = await voidIfAcceptanceStale(env, delivery, acceptance, {
      resetHold: true,
      restoreStatus: delivery.statusBeforeDone,
    })
    if (staleBeforeClose) return staleBeforeClose
    const remoteBeforeClose = await verifyRemotePullRequestForCompletion(
      env,
      delivery,
      acceptance,
      receipt,
      { ...(delivery.statusBeforeDone ? { restoreStatus: delivery.statusBeforeDone } : {}) }
    )
    if (remoteBeforeClose) return remoteBeforeClose

    const current = await ctx.executionRoots.get(delivery.rootId)
    if (!current) return endDelivery(env, delivery, "stopped", "root-missing")
    if (closedByThisDelivery(delivery, current)) {
      return endDelivery(env, delivery, "completed", receipt.kind)
    }
    // A person stopped the root while it settled: the stop wins.
    if (ROOT_TERMINAL.has(current.status)) {
      return endDelivery(env, delivery, "stopped", `root-${current.status}`)
    }
    const closed = await ctx.executionRoots.closeObligation({
      rootId: delivery.rootId,
      receipt,
      expectedRevision: current.revision,
      expectedHeadSha: acceptance.headSha,
      ...(delivery.changeset?.id ? { changesetId: delivery.changeset.id } : {}),
    })
    if (closed.outcome === "stale") continue
    if (closed.outcome === "receipt-stale") {
      return voidAcceptanceAndRoute(env, delivery, acceptance, {
        targetStage: "accept",
        resetHold: true,
        ...(delivery.statusBeforeDone ? { restoreStatus: delivery.statusBeforeDone } : {}),
        eventDetail: { reason: closed.reason },
      })
    }
    await record(env, delivery, "obligation", closed.outcome, { receipt: receipt.kind })
    if (closed.outcome === "closed") {
      return endDelivery(env, delivery, "completed", receipt.kind)
    }
    if (closed.outcome === "already-closed") {
      // Only treat `already-closed` as this delivery's completion when the
      // Host confirms the obligation closed with THIS delivery's exact receipt.
      if (closed.receipt.kind === receipt.kind && closed.receipt.ref === receipt.ref) {
        return endDelivery(env, delivery, "completed", receipt.kind)
      }
      return endDelivery(env, delivery, "stopped", "obligation-closed-other")
    }
    if (closed.outcome === "no-obligation") {
      return endDelivery(env, delivery, "failed", "obligation-missing")
    }
    // `settled`: the root ended before the close; the next read says how.
  }
  const settledNow = await ctx.executionRoots.get(delivery.rootId)
  if (settledNow && closedByThisDelivery(delivery, settledNow)) {
    return endDelivery(env, delivery, "completed", receipt.kind)
  }
  if (!settledNow || ROOT_TERMINAL.has(settledNow.status)) {
    return endDelivery(env, delivery, "stopped", `root-${settledNow?.status ?? "missing"}`)
  }
  // The root kept moving under every try: the watch tries again.
  return waitFor(env, delivery, { kind: "control", reason: "settling" })
}

export const STAGES: Record<DeliveryStage, Stage> = {
  readiness,
  plan,
  dispatch,
  execute,
  verify,
  publish,
  accept,
  complete,
}

export { ROOT_TERMINAL }
