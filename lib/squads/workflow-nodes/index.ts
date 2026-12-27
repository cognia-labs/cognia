/**
 * The Agent Team's workflow node implementations (ADR-0217).
 *
 * `lib/workflow` registers the team node kinds so every workflow host knows
 * them, but it never imports team code: each executor runs through the
 * installable port in `lib/workflow/nodes/teams/team-runtime-port.ts`. This
 * module is what the team side installs there (see `./install.ts`), which
 * keeps the dependency one-way — team → workflow — and breaks the cycle the
 * workflow orchestrator used to close through `built-ins → teams → runtime`.
 */

import type {
  StepExecutionContext,
  StepExecutionResult,
} from "@cognia/plugin-contract/types/workflow/visual"
import type { TeamWorkflowNodes } from "@/lib/workflow/nodes/teams/team-runtime-port"
import { nonRetryable } from "@/lib/workflow/nodes/shared/executor-support"
import { runTeamCompose, runTeamDelegate, runTeamMessage, runTeamStatus } from "./team-ops"
import { isTerminalRunStatus } from "@cognia/plugin-contract/types/execution/run"

/** Use the same roster, capability overlays and effective backing profiles as dispatch. */
export async function resolveTeamKnowledgeBaseIds(teamId: string): Promise<readonly string[]> {
  const [
    { useAgentTeamStore },
    { resolveCharacterById },
    { resolveTeammateCapabilities },
    { teammateBaseAgentId },
  ] = await Promise.all([
    import("@/stores/squads/agent-team-store/store"),
    import("@/lib/db/characters"),
    import("../teammate/capability-resolver"),
    import("../teammate/teammate-character"),
  ])
  const state = useAgentTeamStore.getState()
  const team = state.getTeam(teamId)
  if (!team) throw nonRetryable(`team ${teamId} not found during knowledge admission`)
  const characterIds = new Set(
    state
      .getTeammates(teamId)
      .map((teammate) => teammateBaseAgentId(resolveTeammateCapabilities(team, teammate)))
      .filter((id): id is string => id !== undefined)
  )
  const knowledgeBaseIds = new Set<string>()
  for (const characterId of characterIds) {
    const character = await resolveCharacterById(characterId)
    if (!character)
      throw nonRetryable(
        `team ${teamId} backing agent ${characterId} not found during knowledge admission`
      )
    for (const knowledgeBaseId of character.knowledgeBaseIds ?? [])
      knowledgeBaseIds.add(knowledgeBaseId)
  }
  return [...knowledgeBaseIds]
}

// ── action.team.run ───────────────────────────────────────────────────────
// Starts a Squad run through the one launch seam (`startSquadRun`, ADR-0252
// §5) and waits for it to end. The workflow run is the Squad run's parent, so
// a stop of the workflow reaches it and the run tree shows it under the node.
// Returns the Squad run's id so the UI can navigate to it.
export async function runTeamNode(ctx: StepExecutionContext): Promise<StepExecutionResult> {
  const params = ctx.params as { teamId?: string; goal?: string }
  const teamId = params.teamId?.trim()
  if (!teamId) throw nonRetryable("action.team.run requires 'teamId'")

  const [
    { useAgentTeamStore },
    { buildSquadStartInput },
    { runSquadToEnd },
    { workflowSquadSurface },
  ] = await Promise.all([
    import("@/stores/squads/agent-team-store/store"),
    import("../squad/build-start-input"),
    import("../squad/run-squad-to-end"),
    import("./workflow-squad-surface"),
  ])
  if (!useAgentTeamStore.getState().getTeam(teamId)) throw nonRetryable(`team ${teamId} not found`)

  const end = await runSquadToEnd(
    buildSquadStartInput({
      squadId: teamId,
      ...(params.goal?.trim() ? { goal: params.goal.trim() } : {}),
      surface: await workflowSquadSurface(ctx),
    }),
    { ...(ctx.signal ? { signal: ctx.signal } : {}) }
  ).catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err)
    const wrapped = new Error(`action.team.run: ${message}`) as Error & { retryable?: boolean }
    wrapped.retryable = false
    throw wrapped
  })

  return {
    output: {
      teamId,
      teamRunId: end.start.runId,
      status: end.outcome,
      reason: end.reason,
    },
  }
}

// ── action.team.task.dispatch ─────────────────────────────────────────────
// Per ADR-0022 §3.6. Synthesizer-emitted node: one per AgentTeamTask. Looks
// up the per-run TeamRunContext (registered by the synthesizer before
// runWorkflow) and delegates to the shared `dispatchTeammate` primitive, which
// claims a teammate, runs one turn (tool-enabled via the sidecar on desktop,
// text-only fallback on web/mobile), validates output, and records pool /
// budget / hooks. The same primitive powers the ultracode `pattern.*` nodes.
//
// The workflow waits for settlement and checks this task's entire child history
// before retrying, including when the pool rotates to another teammate.
export async function assertTeamDispatchRetry(
  ctx: StepExecutionContext,
  executionSettled = true
): Promise<void> {
  const { getTeamRunContext } = await import("../team-run-context")
  const team = getTeamRunContext(ctx.runId)
  if (!team) throw nonRetryable("stop_unconfirmed")
  const taskId = (ctx.params as { taskId?: string }).taskId
  if (!taskId) throw nonRetryable("stop_unconfirmed")
  const [{ getDurableTeamCoordinator }, { assessStoredTaskRecovery }] = await Promise.all([
    import("../durable/durable-runtime"),
    import("@cognia/agent-orchestration/coordinator"),
  ])
  const store = getDurableTeamCoordinator().store
  const [{ parkActiveSquadRun }, { isTerminalTeamStatus }] = await Promise.all([
    import("../squad/squad-run-records"),
    import("@cognia/agent-orchestration/rules"),
  ])
  const run = await store.getRun(team.runId)
  if (!run || run.stop?.state === "requested" || run.stop?.state === "unconfirmed")
    throw Object.assign(nonRetryable("stop_unconfirmed"), {
      name: "NeedsHumanError",
      needsHuman: true,
    })
  const eligibility = await assessStoredTaskRecovery(store, team.runId, taskId, Date.now())
  if (isTerminalTeamStatus(run.status) && eligibility.eligible) return
  if (eligibility.eligible && executionSettled) return
  const reason = eligibility.eligible ? "stop_unconfirmed" : eligibility.reason
  // A stop can finish while recovery reads children/checkpoints. Compare the
  // snapshot and canonical terminal state inside the same write transaction.
  if (!(await parkActiveSquadRun(team.runId, reason, Date.now(), run))) {
    const latest = await store.getRun(team.runId)
    if (latest && latest.stop?.state !== "requested" && latest.stop?.state !== "unconfirmed") {
      if (isTerminalTeamStatus(latest.status) && eligibility.eligible) return
      const [{ getDb }, { agentTeamExecutionRunId }] = await Promise.all([
        import("@/lib/db/schema"),
        import("@/lib/execution/agent-team-bridge"),
      ])
      const execution = await getDb().executionRuns.get(agentTeamExecutionRunId(team.runId))
      if (execution && isTerminalRunStatus(execution.status) && eligibility.eligible) return
    }
  }
  throw Object.assign(nonRetryable(reason), { name: "NeedsHumanError", needsHuman: true })
}

/** What the evidence gate will ask of a UI task, said before the work rather than after it. */
const UI_EVIDENCE_NOTE =
  "\nThis task changes the UI. After your last edit, open the result and take a screenshot with your browser or screenshot tool: the task is not accepted without one."

export async function dispatchTeamTask(ctx: StepExecutionContext): Promise<StepExecutionResult> {
  const params = ctx.params as {
    teamId?: string
    taskId?: string
    title?: string
    description?: string
    expectedOutput?: string
    assignedTo?: string
    dependencies?: string[]
    access?: "read" | "write"
    taskKind?: "general" | "code" | "ui"
    repositoryId?: string
    fileOwnership?: string[]
  }
  if (!params.teamId || !params.taskId) {
    throw nonRetryable("action.team.task.dispatch requires 'teamId' and 'taskId'")
  }
  const teamId = params.teamId
  const taskId = params.taskId
  const [
    { getTeamRunContext },
    { buildTeammatePrompt },
    { dispatchTeammate },
    { readDependencyResultsForRun, autoPublishTaskResult },
    { resolvePrompt },
    { loadPromptOverrideSnapshot },
    { TEAMMATE_UPSTREAM_RESULTS_PROMPT, teamPromptContext },
    { briefResult },
  ] = await Promise.all([
    import("@/lib/squads/team-run-context"),
    import("@/lib/squads/agent-team-runtime-deps"),
    import("@/lib/squads/teammate/dispatch-teammate"),
    import("@/lib/squads/memory/shared-memory-orchestrator"),
    import("@/lib/prompts/resolve"),
    import("@/lib/prompts/snapshot"),
    import("@/lib/squads/team-prompts"),
    import("@/lib/squads/memory/result-brief"),
  ])
  const teamCtx = getTeamRunContext(ctx.runId)
  if (!teamCtx) {
    throw nonRetryable(
      `action.team.task.dispatch: no TeamRunContext registered for runId=${ctx.runId}`
    )
  }

  const task = {
    id: taskId,
    title: params.title ?? taskId,
    description: params.description ?? "",
    expectedOutput: params.expectedOutput,
  } as Parameters<typeof buildTeammatePrompt>[2]

  // Blackboard read: pull the results of this task's upstream dependencies so
  // the teammate builds on prior work instead of starting cold. Dependency
  // nodes always finish first (they're DAG predecessors), so their
  // `task:<id>` entries are on the board by the time this node runs.
  let depIds = Array.isArray(params.dependencies)
    ? params.dependencies.filter((d): d is string => typeof d === "string" && d.length > 0)
    : []
  // An autonomous run reads them from the live plan below instead.
  for (const depId of teamCtx.desk ? [] : depIds) {
    const depUpstream = ctx.upstream[depId] as
      { cancelled?: boolean; blockedByCancelledDependency?: string } | undefined
    const depCancelled =
      depUpstream?.cancelled === true ||
      typeof depUpstream?.blockedByCancelledDependency === "string" ||
      teamCtx.cancelledTaskIds?.has(depId) === true ||
      teamCtx.blockedByCancelledTaskIds?.has(depId) === true ||
      teamCtx.storeWriter.getTaskStatus?.(teamId, depId) === "cancelled"
    if (depCancelled) {
      teamCtx.blockedByCancelledTaskIds?.add(taskId)
      return {
        output: {
          blockedByCancelledDependency: depId,
          taskId,
        },
      }
    }
  }

  // Atomic live-status claim BEFORE opening workspace leases or calling a model:
  // a task cancelled mid-run (or already claimed by another actor) must never
  // execute, while claiming transitions pending -> in_progress (`runtime-owned`).
  const schedulerClaimId = `scheduler:${ctx.runId}:${taskId}`
  let releaseReservation: (() => void) | undefined
  let assignedTo = params.assignedTo
  if (teamCtx.storeWriter.claimTaskForDispatch) {
    const [{ getDurableTeamCoordinator }, { waitForSquadDispatch }] = await Promise.all([
      import("../durable/durable-runtime"),
      import("../durable/durable-dispatch"),
    ])
    await waitForSquadDispatch(getDurableTeamCoordinator().store, teamCtx.runId, ctx.signal)
    // Members change an autonomous run's plan while it runs (ADR-0278): what
    // the task waits for is what the board says, read in the tick of the claim
    // so that no change lands between the two.
    const planned = teamCtx.desk?.tasks().find((row) => row.id === taskId)
    if (planned) {
      if (teamCtx.desk!.unmetDependencies(planned).length > 0)
        return { output: { putOff: true, taskId }, putOff: true }
      depIds = planned.dependencies
    }
    const claim = teamCtx.storeWriter.claimTaskForDispatch(teamId, taskId, {
      claimantId: schedulerClaimId,
      allowSameClaimant: true,
    })
    if (!claim.ok) {
      if (claim.reason === "cancelled") {
        teamCtx.cancelledTaskIds?.add(taskId)
        return { output: { cancelled: true, taskId } }
      }
      if (claim.reason === "already_terminal") {
        return { output: { skipped: true, status: claim.status, taskId } }
      }
      throw nonRetryable(
        `action.team.task.dispatch: task "${taskId}" unavailable (${claim.reason})`
      )
    }
    releaseReservation = claim.releaseReservation
    // It may have changed hands since the graph was built: a member claimed it,
    // or a person gave it to someone.
    if (claim.task) assignedTo = claim.task.assignedTo
  } else if (teamCtx.storeWriter.getTaskStatus?.(teamId, taskId) === "cancelled") {
    teamCtx.cancelledTaskIds?.add(taskId)
    return { output: { cancelled: true, taskId } }
  }

  const access = params.access === "read" ? "read" : "write"
  const taskKind =
    params.taskKind === "ui" || params.taskKind === "general" ? params.taskKind : "code"
  const { repositoryId, fileOwnership } = writeTargetOf(params)
  let result: Awaited<ReturnType<typeof dispatchTeammate>>
  try {
    const upstream = await readDependencyResultsForRun(teamCtx, depIds)
    const withheld = upstream.filter((result) => result.withheld).map((result) => result.taskId)
    if (withheld.length > 0) {
      // The notice standing in for a result is not the result. Working from it
      // would finish this task without the input it was planned on.
      throw nonRetryable(
        `action.team.task.dispatch: task "${taskId}" needs the results of ${withheld.join(", ")}, ` +
          "which this run may not read. Run those tasks again first."
      )
    }
    // Kept off the blackboard (personal data in it, or no run recorded it).
    // The teammate is told, so a gap does not read as "nothing to build on".
    const missing = depIds.filter((id) => !upstream.some((result) => result.taskId === id))
    // One snapshot for the step (ADR-0236): the upstream heading and the
    // teammate prompt (built later, inside the claim callback) read the same
    // revision set.
    const promptSnapshot = await loadPromptOverrideSnapshot().catch(() => null)
    const promptContext = teamPromptContext(teamCtx.team)
    // A result one task alone builds on is what that task is about: it gets it
    // whole. One that several build on is seldom needed whole by each (ADR-0278).
    const briefs = new Map<string, string>()
    if (teamCtx.team.config?.longResults === "brief") {
      const { useAgentTeamStore } = await import("@/stores/squads/agent-team-store/store")
      const tasks = useAgentTeamStore.getState().getTeamTasks(teamId)
      for (const result of upstream) {
        const readers = tasks.filter((row) => row.dependencies.includes(result.taskId)).length
        const brief = readers > 1 ? briefResult(`task:${result.taskId}`, result.value) : undefined
        if (brief) briefs.set(result.taskId, brief)
      }
    }
    const upstreamBlock = (teamTools: boolean) =>
      upstream.length > 0 || missing.length > 0
        ? [
            resolvePrompt(TEAMMATE_UPSTREAM_RESULTS_PROMPT, {
              context: promptContext,
              snapshot: promptSnapshot,
            }).text,
            ...upstream.map(
              (u) =>
                `### ${u.taskTitle ?? u.taskId}${u.writerName ? ` (by ${u.writerName})` : ""}\n${(teamTools && briefs.get(u.taskId)) || u.value}`
            ),
            ...missing.map(
              (id) =>
                `### ${id}\n(The result of this finished task is not available to you. Do not guess it: say so if your task depends on it.)`
            ),
            "",
          ].join("\n\n")
        : ""

    ctx.signal.throwIfAborted()
    result = await dispatchTeammate(teamCtx, {
      taskId,
      // Persona-aware prompt built from the teammate the pool actually claims,
      // prefixed with any upstream dependency results.
      prompt: (teammate, { teamTools }) => {
        const base = buildTeammatePrompt(teamCtx.team, teammate, task, { snapshot: promptSnapshot })
        const wantsPicture =
          taskKind === "ui" && teamCtx.team.config?.evidencePolicy?.requireVisualForUi !== false
        return [upstreamBlock(teamTools), base, wantsPicture ? UI_EVIDENCE_NOTE : ""]
          .filter(Boolean)
          .join("\n")
      },
      signal: ctx.signal,
      validateOutput: true,
      recordToStore: true,
      access,
      taskKind,
      ...(repositoryId ? { repositoryId } : {}),
      ...(fileOwnership ? { fileOwnership } : {}),
      // Skill-aware claim: prefer the teammate the task was assigned to.
      ...(assignedTo
        ? teamCtx.acceptWorkflowReview
          ? { requireTeammateId: assignedTo }
          : { preferTeammateId: assignedTo }
        : {}),
    })
  } catch (error) {
    releaseReservation?.()
    throw error
  }

  // A reviewed task publishes once its review approves it (`reviewTeamTask`):
  // a draft the lead sends back must never be on the blackboard.
  if (!teamCtx.runLeadReview) {
    publishTaskResult(autoPublishTaskResult, teamCtx, {
      teamId,
      taskId,
      title: params.title ?? taskId,
      text: result.text,
      writer: { id: result.teammateId, name: result.teammateName },
    })
  }

  return {
    output: {
      text: result.text,
      teammateId: result.teammateId,
      teammateName: result.teammateName,
      // What this task was dispatched as. A lead review's revision re-dispatch
      // reads them back, so a revision runs in the same repository, with the
      // same access and file ownership, and answers to the same evidence gate
      // as the work it revises.
      access,
      taskKind,
      ...(repositoryId ? { repositoryId } : {}),
      ...(fileOwnership ? { fileOwnership } : {}),
      tokenUsage: result.usage,
      attempt: 1,
      // ADR-0090: surface a degraded dispatch (lesser rail than the
      // teammate's configuration asked for) on the workflow event stream.
      ...(result.degradedReason ? { degradedReason: result.degradedReason } : {}),
    },
  }
}

/** Where a task's dispatch works and what it may write, off node params or a dispatch output. */
function writeTargetOf(source: { repositoryId?: unknown; fileOwnership?: unknown }): {
  repositoryId?: string
  fileOwnership?: string[]
} {
  return {
    ...(typeof source.repositoryId === "string" ? { repositoryId: source.repositoryId } : {}),
    ...(Array.isArray(source.fileOwnership)
      ? {
          fileOwnership: source.fileOwnership.filter(
            (path): path is string => typeof path === "string" && path.length > 0
          ),
        }
      : {}),
  }
}

/**
 * Blackboard write: publish a task's accepted result under `task:<taskId>` so
 * downstream teammates can read it. PII-gated and best-effort: a blackboard
 * write must never fail the task itself.
 */
function publishTaskResult(
  autoPublish: typeof import("@/lib/squads/memory/shared-memory-orchestrator").autoPublishTaskResult,
  teamCtx: import("@/lib/squads/team-run-context").TeamRunContext,
  accepted: {
    teamId: string
    taskId: string
    title: string
    text: string
    writer: { id: string; name: string }
  }
): void {
  try {
    autoPublish(
      { id: accepted.teamId },
      { id: accepted.taskId, title: accepted.title },
      accepted.text,
      accepted.writer,
      teamCtx.personalExecutionRunId ?? `execution:team:${teamCtx.runId}`
    )
  } catch {
    /* never fail a completed task on a blackboard write */
  }
}

// ── action.team.task.review ───────────────────────────────────────────────
// Per ADR-0071. Synthesizer-emitted: one per task when `taskReview.enabled`,
// placed between a task's dispatch node and that task's dependents, so an
// unapproved task blocks downstream work at the SCHEDULER — dependents are not
// runnable, rather than downstream nodes being trusted to check a flag.
//
// The lead judges the worker's output plus a deterministic diff of what the
// task actually changed, and returns approved / changes_requested. A
// changes_requested re-dispatches the SAME worker into the SAME worktree with
// the lead's feedback, then reviews again, up to the budget frozen at synthesis.
//
// Not retryable: every failure mode here (exhausted budget, missing worker,
// reviewer failure) is a decision that unreviewed work must not land. Retrying
// would re-run the worker against the same wall and, worse, could let a flaky
// reviewer eventually rubber-stamp.
export async function reviewTeamTask(ctx: StepExecutionContext): Promise<StepExecutionResult> {
  const params = ctx.params as {
    teamId?: string
    taskId?: string
    title?: string
    description?: string
    expectedOutput?: string
    dispatchNodeId?: string
    maxRevisions?: number
  }
  if (!params.teamId || !params.taskId || !params.dispatchNodeId) {
    throw nonRetryable("action.team.task.review requires 'teamId', 'taskId' and 'dispatchNodeId'")
  }
  const { teamId, taskId } = params
  const [
    { getTeamRunContext },
    { dispatchTeammate, UnavailableRequiredTeammateError },
    { buildReviewEvidence },
    { DEFAULT_TASK_REVIEW_MAX_REVISIONS },
    { resolvePromptAsync },
    { REVIEW_REVISION_REQUEST_PROMPT, teamPromptContext },
    { autoPublishTaskResult },
  ] = await Promise.all([
    import("@/lib/squads/team-run-context"),
    import("@/lib/squads/teammate/dispatch-teammate"),
    import("@/lib/squads/ledger/review-evidence"),
    import("@/lib/squads/gates/task-review-policy"),
    import("@/lib/prompts/resolve"),
    import("@/lib/squads/team-prompts"),
    import("@/lib/squads/memory/shared-memory-orchestrator"),
  ])

  const teamCtx = getTeamRunContext(ctx.runId)
  if (!teamCtx) {
    throw nonRetryable(
      `action.team.task.review: no TeamRunContext registered for runId=${ctx.runId}`
    )
  }
  // Fail closed. Review is on, so work that reaches here has to be reviewed;
  // silently skipping would be the worst outcome — an unreviewed task
  // presented as approved.
  if (!teamCtx.lead || !teamCtx.runLeadReview) {
    throw nonRetryable(
      "action.team.task.review: task review is enabled but no lead/reviewer is wired for this run"
    )
  }
  const runLeadReview = teamCtx.runLeadReview
  const lead = teamCtx.lead

  const task = {
    id: taskId,
    title: params.title ?? taskId,
    description: params.description ?? "",
    ...(params.expectedOutput ? { expectedOutput: params.expectedOutput } : {}),
  }

  // The dispatch node's output carries both the deliverable and its author —
  // the author is what makes "send it back to whoever wrote it" possible.
  const upstream = ctx.upstream[params.dispatchNodeId] as
    | {
        text?: string
        teammateId?: string
        teammateName?: string
        access?: unknown
        taskKind?: unknown
        repositoryId?: unknown
        fileOwnership?: unknown
        cancelled?: boolean
        skipped?: boolean
        putOff?: boolean
        blockedByCancelledDependency?: string
      }
    | undefined
  // The task did not run in this pass, so there is nothing to review yet.
  if (upstream?.putOff === true) return { output: upstream, putOff: true }
  if (
    upstream?.cancelled === true ||
    upstream?.skipped === true ||
    typeof upstream?.blockedByCancelledDependency === "string"
  ) {
    return { output: upstream }
  }
  if (!upstream || typeof upstream.text !== "string") {
    throw nonRetryable(
      `action.team.task.review: no output from dispatch node "${params.dispatchNodeId}"`
    )
  }
  // A revision is the same task: same repository and file ownership, same
  // access, same evidence gate. Without these a revision of dependency-repo
  // work ran in the primary repository, and a read-only research task was
  // revised with write access and then refused for lacking a code diff.
  const revisionTarget = writeTargetOf(upstream)
  const revisionAccess = upstream.access === "read" ? "read" : "write"
  const revisionTaskKind =
    upstream.taskKind === "ui" || upstream.taskKind === "general" ? upstream.taskKind : "code"

  let workerOutput = upstream.text
  let workerId = upstream.teammateId
  let workerName = upstream.teammateName
  // Schema-validated at the node boundary (`z.number().int().min(0)`), and
  // baked in by the synthesizer — no clamping needed here.
  const maxRevisions = params.maxRevisions ?? DEFAULT_TASK_REVIEW_MAX_REVISIONS
  let previousFeedback: string | undefined

  const fail = (reason: string): never => {
    teamCtx.storeWriter.setTaskStatus(taskId, "failed", undefined, reason)
    throw nonRetryable(`action.team.task.review: ${reason}`)
  }

  for (let revision = 0; revision <= maxRevisions; revision++) {
    const executionRoot = teamCtx.workspaceController?.getDispatchExecutionRoot(taskId)
    const workingDirBase = executionRoot ? await reviewBaseFor(teamCtx, taskId) : null
    // A run in a lightweight SSH workspace diffs its member worktree on the
    // host, through the same trust-gated channel the worktree was cut with.
    const remoteController = teamCtx.remoteWorkspace?.controller
    const evidence = await buildReviewEvidence({
      ...(executionRoot ? { workingDir: executionRoot } : {}),
      ...(workingDirBase ? { workingDirBase } : {}),
      taskId,
      ...(remoteController ? { git: remoteController.reviewGit() } : {}),
    })
    const durableEvidence = await (
      await import("@/lib/db/agent-team-runtime")
    ).listAgentTeamEvidence(ctx.runId)
    const durableEvidenceIds = durableEvidence
      .filter((item) => item.taskId === taskId)
      .map((item) => item.id)

    // Registry reviews normally inspect the still-live detached environment;
    // a commit SHA remains optional until explicit branch promotion.
    const reviewedCommitSha = evidence.commitSha

    let verdict: { verdict: "approved" | "changes_requested"; feedback: string }
    try {
      verdict = await runLeadReview({
        team: teamCtx.team,
        lead,
        task: durableEvidenceIds.length > 0 ? { ...task, evidenceIds: durableEvidenceIds } : task,
        ...(workerName ? { workerName } : {}),
        workerOutput,
        evidence,
        revision,
        ...(previousFeedback ? { previousFeedback } : {}),
        signal: ctx.signal,
      })
    } catch (err) {
      // A reviewer/provider failure is not an approval.
      return fail(
        `the lead could not review this task (${err instanceof Error ? err.message : String(err)})`
      )
    }

    teamCtx.storeWriter.addMessage({
      teamId,
      senderId: lead.id,
      type: "direct",
      ...(workerId ? { recipientId: workerId } : {}),
      content: `[review] ${verdict.verdict === "approved" ? "Approved" : "Changes requested"}: ${verdict.feedback}`,
      taskId,
    })
    teamCtx.storeWriter.addEvent?.({
      type: verdict.verdict === "approved" ? "plan_approved" : "plan_rejected",
      teamId,
      teammateId: lead.id,
      taskId,
      data: { scope: "task-review", revision, feedback: verdict.feedback },
      timestamp: new Date(),
    })

    if (verdict.verdict === "approved") {
      // The human board gate composes with this one: an automated approval
      // hands the card to a human when they asked for the last word,
      // otherwise it completes it.
      const requireHumanReview =
        teamCtx.team?.config?.governancePolicy?.approval?.requireResultReview === true
      let leadReport: string | undefined
      if (teamCtx.acceptWorkflowReview) {
        if (requireHumanReview) return fail("Human review still required")
        try {
          leadReport = await teamCtx.acceptWorkflowReview(taskId, workerId, workerOutput)
        } catch {
          return fail("Workflow Lead synthesis failed")
        }
      }
      teamCtx.storeWriter.setTaskStatus(
        taskId,
        requireHumanReview ? "review" : "completed",
        workerOutput
      )
      publishTaskResult(autoPublishTaskResult, teamCtx, {
        teamId,
        taskId,
        title: task.title,
        text: workerOutput,
        writer: { id: workerId ?? "system", name: workerName ?? "System" },
      })
      return {
        output: {
          text: workerOutput,
          ...(leadReport ? { leadReport } : {}),
          verdict: "approved",
          revisions: revision,
          reviewedCommitSha,
          ...(workerId ? { teammateId: workerId } : {}),
          ...(workerName ? { teammateName: workerName } : {}),
        },
      }
    }

    previousFeedback = verdict.feedback
    if (revision === maxRevisions) break

    if (!workerId) {
      return fail("the original worker is unknown, so the lead's changes cannot be applied")
    }
    try {
      // Resolved once per revision round (ADR-0236), in the team's project.
      const revisionPrompt = (
        await resolvePromptAsync(REVIEW_REVISION_REQUEST_PROMPT, {
          context: teamPromptContext(teamCtx.team),
          values: { taskTitle: task.title, feedback: verdict.feedback },
        })
      ).text
      ctx.signal?.throwIfAborted()
      const revised = await dispatchTeammate(teamCtx, {
        taskId,
        prompt: revisionPrompt,
        signal: ctx.signal,
        validateOutput: true,
        recordToStore: true,
        // Same author, same worktree: a revision addresses feedback on a diff
        // this teammate wrote, so substituting anyone else is meaningless.
        requireTeammateId: workerId,
        workspaceKey: taskId,
        access: revisionAccess,
        taskKind: revisionTaskKind,
        ...revisionTarget,
      })
      workerOutput = revised.text
      workerId = revised.teammateId
      workerName = revised.teammateName
    } catch (err) {
      if (err instanceof UnavailableRequiredTeammateError) {
        return fail(`the original worker is no longer available to revise this task`)
      }
      return fail(
        `the revision dispatch failed (${err instanceof Error ? err.message : String(err)})`
      )
    }
  }

  return fail(
    `the lead still requested changes after ${maxRevisions} revision(s): ${previousFeedback ?? "no feedback recorded"}`
  )
}

/**
 * The ref a task's Registry environment forked from, for the lead's evidence:
 * the run's `baseRef`, else the branch the source checkout is on. The diff is
 * three-dot, so a source branch that moved on since the fork still yields only
 * the environment's own commits. Null (no base) keeps the working-tree rung.
 */
async function reviewBaseFor(
  teamCtx: import("@/lib/squads/team-run-context").TeamRunContext,
  taskId: string
): Promise<string | null> {
  const configured = teamCtx.team.config.workspaceIsolation?.baseRef
  if (configured) return configured
  const sourceRoot = teamCtx.workspaceController?.getDispatchSourceRoot(taskId)
  if (!sourceRoot) return null
  try {
    const remote = teamCtx.remoteWorkspace?.controller
    if (remote) return (await remote.service.status(sourceRoot)).branch
    const { gitStatus } = await import("@/lib/git/commands")
    return (await gitStatus(sourceRoot)).branch
  } catch {
    return null
  }
}

// ── action.team.reconcile ─────────────────────────────────────────────────

/**
 * What `merge-all` integrates with (ADR-0227 §5): the production changeset
 * pipeline for the team's project, the run's integration policy, and the task
 * graph so each changeset declares the ones it depends on.
 */
async function mergeAllOptions(
  ctx: StepExecutionContext,
  team: import("@cognia/plugin-contract/types/agent/agent-team").AgentTeam,
  remote?: import("@/lib/squads/workspace/ssh-workspace-controller").AgentTeamSshWorkspaceController
): Promise<import("@/lib/squads/workspace/registry-controller").AgentTeamMergeAllOptions> {
  const [
    { createScmRuntime, scmGitPortsFor },
    { DEFAULT_AGENT_TEAM_INTEGRATION },
    { useSettingsStore },
    { useAgentTeamStore },
    { useProjectStore },
    { declaredDependencyDepsFor, resolveDeclaredDependencies, unionRepositoryEdges },
    { stackedDeliveryOn },
    { stackStartPoint },
    { gitDeleteBranch },
  ] = await Promise.all([
    import("@/lib/scm/runtime"),
    import("@/lib/squads/workspace/integrate-team-run"),
    import("@/stores/settings/settings-store"),
    import("@/stores/squads/agent-team-store/store"),
    import("@/stores/project/project-store"),
    import("@/lib/squads/workspace/declared-dependencies"),
    import("@/lib/stack/team-policy"),
    import("@/lib/squads/delivery/stack-layers"),
    import("@/lib/git/commands"),
  ])
  const configured = team.config.workspaceIsolation?.integration ?? {}
  const config = {
    target: configured.target ?? DEFAULT_AGENT_TEAM_INTEGRATION.target,
    strategy: configured.strategy ?? DEFAULT_AGENT_TEAM_INTEGRATION.strategy,
    onConflict: configured.onConflict ?? DEFAULT_AGENT_TEAM_INTEGRATION.onConflict,
    requiredChecks: configured.requiredChecks ?? [],
    ...(configured.branch ? { branch: configured.branch } : {}),
    // Stacked delivery publishes from this desktop only (squad readiness).
    ...(!remote && stackedDeliveryOn(team.config.githubDeliveryPolicy)
      ? {
          stack: {
            startPoint: (logicalRootId: string, sourceRoot: string) =>
              stackStartPoint(team, logicalRootId, sourceRoot),
          },
        }
      : {}),
  }
  const dependencies: Record<string, string[]> = {}
  for (const task of useAgentTeamStore.getState().getTeamTasks(team.id)) {
    dependencies[task.id] = [...task.dependencies]
  }
  if (remote) {
    // A run in a lightweight SSH workspace integrates in the repository on
    // the host, through the same pipeline (ADR-0082, 2026-12-17 amendment).
    // Its one repository declares no cross-repository edges, and no
    // acceptance profile on this desktop can run against it (`projectId:
    // null`: a required check stays unmet, and readiness refuses a Squad that
    // configures one).
    const remoteRuntime = createScmRuntime({
      projectId: null,
      appSettings: useSettingsStore.getState().settings,
      host: remote.host,
      service: remote.service,
    })
    return {
      config,
      dependencies,
      deps: {
        host: remote.host,
        review: (changesetId, options) => remoteRuntime.review(changesetId, ctx.signal, options),
        integrate: (input) => remoteRuntime.integrate(input),
        ...scmGitPortsFor(remote.service),
        signal: ctx.signal,
      },
    }
  }
  const runtime = createScmRuntime({
    projectId: ctx.projectId ?? team.projectId ?? null,
    appSettings: useSettingsStore.getState().settings,
  })
  // Repository ids are the logical root ids the controller acquired.
  const bindingDependencies: Record<string, string[]> = {}
  for (const repository of team.config.repositories ?? []) {
    if (repository.dependsOn?.length) bindingDependencies[repository.id] = [...repository.dependsOn]
  }
  // What each repository declares itself (ADR-0147, 2026-11-08 amendment):
  // its approved `dependsOn`, matched to the run's repositories by remote.
  const projectId = ctx.projectId ?? team.projectId ?? null
  const project = projectId
    ? useProjectStore.getState().projects.find((candidate) => candidate.id === projectId)
    : undefined
  const declared = await resolveDeclaredDependencies(
    (team.config.repositories ?? []).map((repository) => ({
      id: repository.id,
      path: repository.path,
    })),
    declaredDependencyDepsFor(project)
  )
  const repositoryDependencies = unionRepositoryEdges(bindingDependencies, declared.edges)
  return {
    config,
    dependencies,
    repositoryDependencies,
    unresolvedDependencies: declared.unresolved,
    deps: {
      host: runtime.host,
      review: (changesetId, options) => runtime.review(changesetId, ctx.signal, options),
      integrate: (input) => runtime.integrate(input),
      ...scmGitPortsFor(),
      // Only a layer branch nothing landed on: it still names the layer below.
      deleteBranch: (sourceRoot, name) => gitDeleteBranch(sourceRoot, name, true),
      signal: ctx.signal,
    },
  }
}

// Explicit promotion checkpoint for Registry-managed Agent Team environments.
export async function reconcileTeamRun(ctx: StepExecutionContext): Promise<StepExecutionResult> {
  const params = ctx.params as {
    mode?: "manual" | "merge-all" | "select" | "pipeline"
    selectStrategy?: "manual" | "first-success" | "judge"
    retain?: "all" | "keep-winner" | "prune-losers"
  }
  const { getTeamRunContext } = await import("@/lib/squads/team-run-context")
  const teamCtx = getTeamRunContext(ctx.runId)
  if (!teamCtx) {
    throw nonRetryable(`action.team.reconcile: no TeamRunContext registered for runId=${ctx.runId}`)
  }
  if (!teamCtx.workspaceController) {
    return { output: { reconciled: false } }
  }
  if ((teamCtx.blockedByCancelledTaskIds?.size ?? 0) > 0) {
    return { output: { reconciled: false, reason: "blocked_by_cancelled_dependency" } }
  }
  const mode = params.mode ?? teamCtx.team.config.workspaceIsolation?.reconcile ?? "manual"
  if (mode === "merge-all") {
    const result = await teamCtx.workspaceController.reconcile({
      mode,
      mergeAll: await mergeAllOptions(ctx, teamCtx.team, teamCtx.remoteWorkspace?.controller),
    })
    if (result.integration) {
      ctx.signal.throwIfAborted()
      const { recordStackLayers } = await import("@/lib/squads/delivery/stack-layers")
      const unclaimed = await recordStackLayers(teamCtx.runId, result.integration)
      if (unclaimed.length > 0) {
        teamCtx.notifier.notify({
          level: "warn",
          title: "Some changes are left out of the pull requests",
          body: `A task changed a repository it was not assigned to. Those changes stay on ${unclaimed.join(", ")}.`,
          runId: teamCtx.runId,
          teamId: teamCtx.team.id,
          dedupeKey: `stack-unclaimed:${teamCtx.runId}`,
        })
      }
      const { teamIntegrationGap } = await import("@/lib/squads/workspace/integrate-team-run")
      const gap = teamIntegrationGap(result.integration)
      if (gap) {
        // The tasks are done, their changes are not in: the run waits for a
        // person (`runTeamLifecycle` parks it on this) instead of completing,
        // and no later wave starts on a base that is missing this one.
        teamCtx.integrationGap = gap
        throw nonRetryable(`The team's changes are not integrated yet (${gap.detail})`)
      }
    }
    return { output: { reconciled: true, ...result } }
  }
  const selectStrategy =
    params.selectStrategy ?? teamCtx.team.config.workspaceIsolation?.selectStrategy
  const result = await teamCtx.workspaceController.reconcile({
    mode,
    ...(selectStrategy ? { selectStrategy } : {}),
    ...(selectStrategy === "judge"
      ? {
          judge: async (candidates) => {
            const { executeAgent } = await import("@/lib/ai/agent/agent-executor")
            const { startToolExecutionRun, finishToolExecutionRun } =
              await import("@/lib/execution/acting-authority")
            const entry = await startToolExecutionRun(undefined, {
              parentRunId: teamCtx.personalExecutionRunId ?? `execution:team:${teamCtx.runId}`,
              title: "Squad reconcile judge",
            })
            let failed = true
            try {
              const prompt = candidates
                .map(
                  (candidate) => `key=${candidate.key}\n${(candidate.output ?? "").slice(0, 2000)}`
                )
                .join("\n\n")
              const { visibleTeamDerivedText } = await import("../team-run-context")
              const visiblePrompt = await visibleTeamDerivedText(
                teamCtx,
                `Pick the best candidate key only.\n\n${prompt}`,
                "team-reconcile-judge"
              )
              const { accountLeadTurn } = await import("../run-record/lead-turn-account")
              const { text } = await accountLeadTurn(
                {
                  runId: teamCtx.runId,
                  team: teamCtx.team,
                  lead: {
                    id: teamCtx.lead?.id ?? teamCtx.team.leadId,
                    name: "Squad reconcile judge",
                  },
                  phase: "review",
                  budget: teamCtx.budget,
                },
                (accounting) =>
                  executeAgent(visiblePrompt, {
                    executionIdentity: { runId: entry.id },
                    accounting,
                  })
              )
              failed = false
              return candidates.find((candidate) => text?.includes(candidate.key))?.key ?? null
            } finally {
              await finishToolExecutionRun(entry.id, failed)
            }
          },
        }
      : {}),
  })
  return { output: { reconciled: true, ...result } }
}

/** Every team node implementation, as installed into the workflow port. */
export const teamWorkflowNodes: TeamWorkflowNodes = {
  run: runTeamNode,
  dispatchTask: dispatchTeamTask,
  assertDispatchRetry: assertTeamDispatchRetry,
  reviewTask: reviewTeamTask,
  reconcile: reconcileTeamRun,
  compose: runTeamCompose,
  status: runTeamStatus,
  delegate: runTeamDelegate,
  message: runTeamMessage,
}
