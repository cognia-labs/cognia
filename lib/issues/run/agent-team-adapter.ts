/**
 * `team` assignee → AgentTeam run (`lib/ai/agent/agent-team.ts`).
 *
 * The issue's `team` assignee id is an `AgentTeam` id. The adapter appends one
 * `AgentTeamTask` to the team (with `metadata.issueId` so the team board can
 * badge it "from KEY-1"), then starts the team. A Squad run snapshots the
 * team's task list when it begins, so a team that is already
 * executing / planning / paused cannot take a new task mid-run — the adapter
 * refuses with `team-busy` rather than adding a task nobody will pick up.
 *
 * `startSquadRun` resolves once the run is journalled and its lifecycle is
 * under way (the lifecycle itself is fire-and-forget there), so the adapter
 * awaits it: a refusal throws through to the bridge, which settles the claim
 * as failed. The Squad run id it returns is kept on the issue run
 * (`targetRef.squadRunId`), and `poll` (driven by the store subscription and
 * the `agentTeamRuns` watch in `install.ts`) settles once that Squad run's own
 * record ends, from the task's status. That also covers a reload mid-run.
 *
 * The Squad run is launched for that one task (`taskScope`): the team's board
 * may hold tasks an earlier issue's run left failed or pending, and they are
 * not this issue's work.
 *
 * Artifacts come from that Squad run's durable-v2 tables (delivery nodes → PR
 * urls; child runs → branch / worktree), after the team workspace link.
 *
 * Everything that reaches the Squad goes through that id. A row without it
 * names no run, and the team may be serving another issue by now, so nothing
 * is matched by time or by team: such a row has no sessions, no steer target
 * and no durable artifacts, `cancel` has no run it could stop, and `poll`
 * fails it unless its task already finished.
 *
 * Run trees (ADR-0264 §5): given a parent run, the Squad run starts as its
 * child (`authorityParentRunId`), bounded by its authority, and `poll`
 * reports the Squad's execution run. Given a delivery's workspace, the Squad
 * works from that worktree (`delivery`, `lib/squads/squad/delivery-run.ts`):
 * its teammates' changesets land on the worktree's branch, where the delivery
 * captures them as one changeset. `checkRunTree` refuses, before the claim, a
 * workspace or a team that could not land its work there.
 */

import type { ChatSession } from "@cognia/agent-config-types"
import { isTerminalTeamStatus } from "@cognia/agent-orchestration/rules"
import type {
  AgentTeam,
  AgentTeamTask,
  CreateTaskInput,
} from "@cognia/plugin-contract/types/agent/agent-team"
import type { ConversationReference } from "@cognia/plugin-contract/types/connectors/event"
import { parseConversationKey } from "@cognia/plugin-contract/types/connectors/event"
import type { IssueRun, IssueRunArtifact } from "@cognia/plugin-contract/types/issues/index"
import type {
  AgentTeamChildRun,
  AgentTeamRunRecord,
} from "@cognia/plugin-contract/types/agent/agent-team-runtime"
import type { SteerTarget } from "@/lib/execution/steer"
import type { WorkflowTriggeredFrom } from "@cognia/plugin-contract/types/workflow/visual"
import type { SquadPlanApprovalDelegate } from "@/lib/squads/squad/start-squad-run"
import type { SquadStartSurface } from "@/lib/squads/squad/build-start-input"
import type { SquadDelivery, SquadDeliveryRefusal } from "@/lib/squads/squad/delivery-run"
import type { WorkspaceBundle } from "@/lib/task-workspace/types"
import { usableBundlePrimary } from "@/lib/task-workspace/session-execution-context"
import {
  getAgentTeamDeliveryGraph,
  getAgentTeamRun,
  listAgentTeamChildRuns,
  listAgentTeamDeliveryNodes,
} from "@/lib/db/agent-team-runtime"
import type {
  IssueRunAdapter,
  IssueRunConversation,
  IssueRunDispatch,
  IssueRunOrigin,
  IssueRunPollResult,
  IssueRunRefusalReason,
  IssueRunStartContext,
  IssueRunTarget,
  IssueRunVerdict,
} from "./types"
import { issuePriorityToSubAgentPriority } from "@/lib/issues/sources/agent-status-map"
import { withRunBrief } from "./types"

export const AGENT_TEAM_RUN_ADAPTER_ID = "agent-team"

/** Team workspace deep link — query param, never `[id]` (static export). */
export function agentTeamWorkspaceHref(teamId: string): string {
  return `/squads?id=${encodeURIComponent(teamId)}`
}

/**
 * Where an agent branch left behind by a run can actually be seen.
 *
 * `AgentBranchesSection` is rendered by `/workspace`'s Environments tab, and
 * `?tab=` is real URL state there. Branches outlive the worktrees they came
 * from and are scoped to the repository rather than to one Squad, which is why
 * this carries no team id.
 */
export const AGENT_BRANCHES_HREF = "/workspace?tab=environments"

/** Team statuses during which the task snapshot is fixed. */
export const BUSY_TEAM_STATUSES: ReadonlySet<AgentTeam["status"]> = new Set([
  "planning",
  "executing",
  "paused",
])

export interface AgentTeamRunAdapterDeps {
  /**
   * The team, or undefined once it is known not to exist. A team saved on this
   * Host but not loaded yet is waited for, not reported missing.
   */
  getTeam: (teamId: string) => AgentTeam | undefined | Promise<AgentTeam | undefined>
  /**
   * The task: from memory, else its saved row, so a poll that runs before the
   * Squads have loaded does not mistake it for a deleted one. Rejects when the
   * saved row cannot be read.
   */
  getTask: (taskId: string) => AgentTeamTask | undefined | Promise<AgentTeamTask | undefined>
  createTask: (input: CreateTaskInput) => AgentTeamTask
  /** Remove a task this adapter added, when the run it was added for never started. */
  deleteTask: (taskId: string) => void
  /**
   * Kick off the run. Resolves once the Squad run is accepted (journalled,
   * lifecycle under way) with its id; throws when the Squad refused.
   *
   * `goal` is the issue, stated as the Squad's objective, so the lead plans
   * against it rather than whatever objective the Squad was configured with,
   * and the run row is named after it. `taskIds` are the tasks the run is
   * for: it works those and none another run left on the team's board.
   */
  startTeam: (
    teamId: string,
    origin: IssueRunOrigin,
    goal?: string,
    conversation?: IssueRunConversation,
    tree?: AgentTeamRunTree,
    taskIds?: readonly string[]
  ) => Promise<{ squadRunId: string }>
  /**
   * Stop the Squad run serving this issue run: abort it in this window and
   * stop its durable record, so a run parked or recovering elsewhere stops
   * too. Resolves once nothing of it runs any more; rejects when a teammate
   * could not be proven stopped, so the bridge keeps the issue's run lock.
   */
  abortTeam: (teamId: string, reason: string, squadRunId: string) => Promise<void>
  /** The Squad run record an issue run was served by (`targetRef.squadRunId`). */
  getSquadRun: (runId: string) => Promise<AgentTeamRunRecord | undefined>
  /** Teammate child runs for a durable Squad run (for live session lookup & check-in). */
  listChildRuns: (squadRunId: string) => Promise<AgentTeamChildRun[]>
  /** The team workspace link plus the issue run's Squad run artifacts. */
  collectArtifacts: (run: IssueRun) => Promise<IssueRunArtifact[]>
  /** The workspace bundle a run was given, on the execution Host. */
  getBundle: (bundleId: string) => Promise<WorkspaceBundle | null>
  /** Why the team could not deliver from this worktree, or null (`checkSquadDelivery`). */
  checkDelivery: (team: AgentTeam, workingDir: string) => Promise<SquadDeliveryRefusal | null>
  now: () => number
}

/** The run tree a Squad run joins (ADR-0264 §5). */
export interface AgentTeamRunTree {
  /** The run the Squad run starts under, as its child. */
  authorityParentRunId?: string
  /** The delivery worktree the Squad works from. */
  delivery?: SquadDelivery
}

/** The issue-run refusal for each reason a team cannot deliver from a worktree. */
export const SQUAD_DELIVERY_REFUSALS: Readonly<
  Record<SquadDeliveryRefusal, IssueRunRefusalReason>
> = {
  multiple_writable_repositories: "multi-repository",
  no_writable_repository: "team-cannot-write",
  workspace_detached: "workspace-detached",
  workspace_not_clean: "workspace-not-clean",
}

/** What an IM-dispatched run gets that a desktop-dispatched one does not. */
export interface ImSquadRunSurface {
  triggeredFrom: WorkflowTriggeredFrom
  planApprovalDelegate: SquadPlanApprovalDelegate
  /** The thread's bound session, when it has one; the run is carded on it. */
  session?: ChatSession
}

/**
 * What an IM-dispatched run needs so its Squad can ASK instead of failing.
 *
 * `origin: "im"` alone puts the run under the headless gate policy, whose plan
 * gate fails fast on the premise that nobody can answer. A card press in a
 * chat thread has a person on the other end, and the approval machinery they
 * answer through already exists, so this supplies the delegate the chat IM
 * lane builds (`lib/connectors/team-dispatch.ts`) and stamps the thread on
 * `triggeredFrom` so progress and the final result fan back to it. The card
 * is addressed the way the issue card itself is (`lib/issues/im/push.ts`):
 * by conversation key and a platform-level reference, with the bound
 * session's delivery target on top when the thread has one.
 */
export async function resolveImSquadRunSurface(input: {
  teamId: string
  runId: string
  objective: string
  conversation: IssueRunConversation
}): Promise<ImSquadRunSurface> {
  const { adapterId, conversationKey, initiatorUserId } = input.conversation
  const { findSessionByConversationKey } = await import("@/lib/connectors/session-bindings")
  const session = await findSessionByConversationKey(conversationKey)
  const deliveryTarget = session?.platformBinding?.deliveryTarget
  const conversationRef: ConversationReference = session?.platformBinding?.conversationRef ?? {
    platform: parseConversationKey(conversationKey).platform,
    adapterId,
  }
  const planApprovalDelegate: SquadPlanApprovalDelegate = async (request) => {
    const { makeImPlanApprovalDelegate } = await import("@/lib/connectors/hitl/plan-approval")
    return makeImPlanApprovalDelegate({
      runId: input.runId,
      teamId: input.teamId,
      objective: input.objective,
      adapterId,
      conversationKey,
      conversationRef,
      ...(deliveryTarget ? { deliveryTarget } : {}),
      ...(initiatorUserId ? { initiatorUserId } : {}),
    })(request)
  }
  return {
    triggeredFrom: {
      source: "im",
      adapterId,
      conversationKey,
      ...(deliveryTarget ? { deliveryTarget } : {}),
      ...(session ? { sessionId: session.id } : {}),
      ...(initiatorUserId ? { initiator: { remoteUserId: initiatorUserId } } : {}),
    },
    planApprovalDelegate,
    ...(session ? { session } : {}),
  }
}

/**
 * The launch surface a Squad run gets for an issue-run origin. A wakeup is a
 * scheduler fire: nobody is watching a modal, so the Squad gets the
 * scheduler's headless gate policy and says "schedule". An IM card press is an
 * IM surface, with somewhere to ask when its thread could be resolved. An
 * agent's unconfirmed `issue_run` is an automated turn of its conversation. A
 * plugin's start gets the plugin surface's API gate policy.
 */
export function squadStartSurfaceOf(
  origin: IssueRunOrigin,
  im?: ImSquadRunSurface
): SquadStartSurface {
  switch (origin) {
    case "wakeup":
      return { kind: "scheduler" }
    case "im":
      return im
        ? {
            kind: "im",
            triggeredFrom: im.triggeredFrom,
            planApprovalDelegate: im.planApprovalDelegate,
            ...(im.session ? { session: im.session } : {}),
          }
        : { kind: "im", triggeredFrom: { source: "im" } }
    case "interactive":
      return { kind: "issue" }
    case "agent":
      return { kind: "chat", person: false }
    case "plugin":
      // A plugin asked: nobody watches a modal, and the plugin's own run is
      // the acting identity the Squad answers to (ADR-0264 §7).
      return { kind: "plugin" }
  }
}

async function defaultGetTeamStore() {
  const { useAgentTeamStore } = await import("@/stores/squads/agent-team-store/store")
  return useAgentTeamStore
}

/**
 * Store + manager access is lazy: `agent-team.ts` drags the whole team runtime
 * chain in, and the tracker must not pay for that at import time (same
 * rationale as `lib/scheduler/executors/team-executor.ts`).
 */
export function createDefaultAgentTeamRunAdapterDeps(): AgentTeamRunAdapterDeps {
  return {
    getTeam: async (teamId) => {
      const store = await ensureAgentTeamStoreLoaded()
      const team = store.getState().teams[teamId]
      if (team) return team
      const { getDb } = await import("@/lib/db/schema")
      if (!(await getDb().agentTeams.get(teamId))) return undefined
      const { awaitSquadRuntimeReady } = await import("@/lib/squads/bootstrap")
      await awaitSquadRuntimeReady()
      return store.getState().teams[teamId]
    },
    getTask: async (taskId) => {
      const store = await ensureAgentTeamStoreLoaded()
      const task = store.getState().tasks[taskId]
      if (task) return task
      const [{ getDb }, { agentTeamTaskFromRow }] = await Promise.all([
        import("@/lib/db/schema"),
        import("@/lib/db/agent-team-definitions"),
      ])
      const row = await getDb().agentTeamTasks.get(taskId)
      return row ? agentTeamTaskFromRow(row) : undefined
    },
    createTask: (input) => {
      if (!loadedStore) throw new Error("agent team store not loaded")
      return loadedStore.getState().createTask(input)
    },
    startTeam: async (teamId, origin, goal, conversation, tree, taskIds) => {
      // `startSquadRun` is the one launch (ADR-0140, ADR-0252 §5): it gives an
      // issue-dispatched run the run-id convention, the `projectId` stamp and
      // the execution row, so the cockpit shows it.
      //
      // An issue is not a conversation, so by default there is no `session`
      // and the run is uncarded — no thread to project progress onto and no
      // control callback to match — which the run row states rather than
      // implies. An IM card press is the exception: it names the thread, so
      // the run is minted up front (the approval delegate closes over its id)
      // and the Squad gets somewhere to ask.
      const [{ startSquadRun, mintSquadRunId }, { buildSquadStartInput }] = await Promise.all([
        import("@/lib/squads/squad/start-squad-run"),
        import("@/lib/squads/squad/build-start-input"),
      ])
      const objective = goal ?? ""
      const runId = origin === "im" && conversation ? mintSquadRunId() : undefined
      const im =
        runId && conversation
          ? await resolveImSquadRunSurface({ teamId, runId, objective, conversation })
          : undefined
      const result = await startSquadRun(
        buildSquadStartInput({
          squadId: teamId,
          goal: objective,
          ...(runId ? { runId } : {}),
          surface: squadStartSurfaceOf(origin, im),
          ...(tree?.authorityParentRunId
            ? { authorityParentRunId: tree.authorityParentRunId }
            : {}),
          ...(tree?.delivery ? { delivery: tree.delivery } : {}),
          ...(taskIds ? { taskScope: taskIds } : {}),
        })
      )
      if (!result.started) {
        const why = result.deliveryRefusal ? ` (${result.deliveryRefusal})` : ""
        throw new Error(`squad run refused: ${result.reason ?? "unknown"}${why}`)
      }
      if (!result.runId) throw new Error("squad run started without a run id")
      return { squadRunId: result.runId }
    },
    deleteTask: (taskId) => {
      loadedStore?.getState().deleteTask(taskId)
    },
    abortTeam: async (teamId, reason, squadRunId) => {
      // The in-window lifecycle first, so it ends with the issue's reason.
      const { abortTeam } = await import("@/lib/squads/agent-team-runtime")
      abortTeam(teamId, new Error(reason), squadRunId)
      // The same stop the Squad console sends: the one control machine reaches
      // a run that is parked or recovering, which the abort above cannot, and
      // denies the reviews nobody will now answer.
      const { controlSquadRun } = await import("@/lib/squads/durable/durable-control")
      const result = await controlSquadRun({ runId: squadRunId }, "stop")
      // A run that already ended, or has no record, has nothing left to stop.
      if (result.ok || result.reason === "already_terminal" || result.reason === "run_not_found") {
        return
      }
      throw new Error(`squad run ${squadRunId} is not confirmed stopped: ${result.reason}`)
    },
    getSquadRun: getAgentTeamRun,
    listChildRuns: listAgentTeamChildRuns,
    collectArtifacts: collectDurableArtifacts,
    getBundle: async (bundleId) =>
      (await import("@/lib/task-workspace/client")).getWorkspaceBundle(bundleId),
    checkDelivery: async (team, workingDir) => {
      const { checkSquadDelivery } = await import("@/lib/squads/squad/delivery-run")
      return checkSquadDelivery(team.config, { workingDir })
    },
    now: Date.now,
  }
}

type AgentTeamStoreApi = Awaited<ReturnType<typeof defaultGetTeamStore>>
let loadedStore: AgentTeamStoreApi | null = null

/** Resolve the lazily-imported store once; `install.ts` awaits this at boot. */
export async function ensureAgentTeamStoreLoaded(): Promise<AgentTeamStoreApi> {
  if (!loadedStore) loadedStore = await defaultGetTeamStore()
  return loadedStore
}

/** Test-only. */
export function __setLoadedAgentTeamStoreForTesting(store: AgentTeamStoreApi | null): void {
  loadedStore = store
}

/**
 * Durable-v2 artifacts for the Squad run that served this issue run
 * (`targetRef.squadRunId`): its delivery-node PRs and the child run (branch /
 * worktree) that executed the issue's task.
 */
export async function collectDurableArtifacts(run: IssueRun): Promise<IssueRunArtifact[]> {
  const artifacts: IssueRunArtifact[] = [
    { label: "Team workspace", href: agentTeamWorkspaceHref(run.targetId) },
  ]
  const taskId = run.targetRef?.taskId
  const squadRunId = run.targetRef?.squadRunId
  if (!squadRunId) return artifacts
  const record = await getAgentTeamRun(squadRunId)
  if (!record) return artifacts

  const graph = await getAgentTeamDeliveryGraph(record.id)
  if (graph) {
    const nodes = await listAgentTeamDeliveryNodes(graph.id)
    for (const node of nodes) {
      if (node.pullRequestUrl) {
        artifacts.push({
          label: node.pullRequestNumber ? `PR #${node.pullRequestNumber}` : node.title,
          href: node.pullRequestUrl,
        })
      }
    }
  }
  const children = await listAgentTeamChildRuns(record.id)
  for (const child of children) {
    if (taskId && child.taskId !== taskId) continue
    if (child.branch) {
      artifacts.push({
        label: `Branch ${child.branch}`,
        // `/squads?...&tab=worktrees` was a link to nowhere: `SQUAD_TABS` is
        // `squads | runs | board`, so `useSquadRouteState` dropped the value
        // and the console opened on its landing tab. ADR-0140 moved what a
        // finished run leaves behind onto the workspace surface —
        // `AgentBranchesSection` lives in `/workspace`'s Environments tab, and
        // `RunOperationsTab` sends a reader to the same place. That tab IS
        // addressable (`app/(app)/workspace/page.tsx` reads `?tab=`), which is what
        // the phone's Source Control screen already links to.
        href: AGENT_BRANCHES_HREF,
      })
    }
    if (child.sessionId) {
      artifacts.push({
        label: `Session (${child.teammateId})`,
        href: `/?session=${encodeURIComponent(child.sessionId)}`,
      })
    }
  }
  return artifacts
}

export function createAgentTeamRunAdapter(
  overrides: Partial<AgentTeamRunAdapterDeps> = {}
): IssueRunAdapter {
  const deps: AgentTeamRunAdapterDeps = { ...createDefaultAgentTeamRunAdapterDeps(), ...overrides }

  async function canRun(target: IssueRunTarget): Promise<IssueRunVerdict> {
    const assignee = target.issue.assignee
    if (!assignee || assignee.kind !== "team" || !assignee.id) {
      return { ok: false, reason: "assignee-kind-mismatch" }
    }
    const team = await deps.getTeam(assignee.id)
    if (!team) return { ok: false, reason: "assignee-not-found", detail: assignee.id }
    if (BUSY_TEAM_STATUSES.has(team.status)) {
      return { ok: false, reason: "team-busy", detail: team.status }
    }
    return { ok: true }
  }

  /**
   * The worktree a Squad run delivers from: the primary root of a usable
   * bundle with no other root (a delivery works in one repository).
   */
  async function deliveryWorktree(
    bundleId: string
  ): Promise<{ ok: true; workingDir: string } | Extract<IssueRunVerdict, { ok: false }>> {
    const bundle = await deps.getBundle(bundleId)
    if (!bundle) return { ok: false, reason: "workspace-unavailable", detail: bundleId }
    let workingDir: string
    try {
      workingDir = usableBundlePrimary(bundle).aliasPath
    } catch (error) {
      return {
        ok: false,
        reason: "workspace-unavailable",
        detail: error instanceof Error ? error.message : String(error),
      }
    }
    if (bundle.leases.length > 1) return { ok: false, reason: "multi-repository", detail: bundleId }
    return { ok: true, workingDir }
  }

  return {
    id: AGENT_TEAM_RUN_ADAPTER_ID,
    kind: "agent-team",
    runTree: { parent: true, workspace: true },
    canRun,
    async checkRunTree(target, tree): Promise<IssueRunVerdict> {
      if (!tree.workspace) return { ok: true }
      const worktree = await deliveryWorktree(tree.workspace.bundleId)
      if (!worktree.ok) return worktree
      const teamId = target.issue.assignee?.id
      const team = teamId ? await deps.getTeam(teamId) : undefined
      if (!team)
        return { ok: false, reason: "assignee-not-found", ...(teamId ? { detail: teamId } : {}) }
      const refusal = await deps.checkDelivery(team, worktree.workingDir)
      return refusal ? { ok: false, reason: SQUAD_DELIVERY_REFUSALS[refusal] } : { ok: true }
    },
    async start(target: IssueRunTarget, context: IssueRunStartContext): Promise<IssueRunDispatch> {
      const verdict = await canRun(target)
      if (!verdict.ok) throw new Error(`agent-team adapter refused: ${verdict.reason}`)
      const { issue, project } = target
      const teamId = issue.assignee!.id!
      // The worktree is read again here: the check before the claim may be
      // stale, and a run that cannot deliver must not leave a task behind.
      let delivery: SquadDelivery | undefined
      if (context.workspace) {
        const worktree = await deliveryWorktree(context.workspace.bundleId)
        if (!worktree.ok) throw new Error(`agent-team adapter refused: ${worktree.reason}`)
        delivery = { workingDir: worktree.workingDir }
      }
      const tree: AgentTeamRunTree = {
        ...(context.parentRunId ? { authorityParentRunId: context.parentRunId } : {}),
        ...(delivery ? { delivery } : {}),
      }
      const task = deps.createTask({
        teamId,
        title: `${issue.identifier}: ${issue.title}`,
        description: withRunBrief(
          [
            issue.description ?? issue.title,
            project?.description ? `\n\nProject context: ${project.description}` : "",
          ].join(""),
          context.brief
        ),
        priority: issuePriorityToSubAgentPriority(issue.priority),
        tags: ["issue", issue.identifier],
        metadata: { issueId: issue.id, issueIdentifier: issue.identifier },
      })
      let accepted: { squadRunId: string }
      try {
        accepted = await deps.startTeam(
          teamId,
          context.origin,
          `${issue.identifier}: ${issue.title}`,
          context.conversation,
          tree,
          [task.id]
        )
      } catch (error) {
        // The task was added for this run alone; a Squad that refused must
        // not find it in its list on the next unrelated run.
        deps.deleteTask(task.id)
        throw error
      }
      return {
        targetId: teamId,
        targetRef: { taskId: task.id, squadRunId: accepted.squadRunId },
        status: "running",
      }
    },
    async poll(run: IssueRun): Promise<IssueRunPollResult> {
      const outcome = await pollTask(run)
      // A run in a tree names the Squad's execution run, the parent's child.
      const squadRunId = run.parentRunId ? run.targetRef?.squadRunId : undefined
      if (!squadRunId) return outcome
      const { agentTeamExecutionRunId } = await import("@/lib/execution/agent-team-bridge")
      const executionRunId = agentTeamExecutionRunId(squadRunId)
      if (outcome) return { ...outcome, executionRunId }
      return executionRunId !== run.executionRunId ? { status: "running", executionRunId } : null
    },
    async cancel(run: IssueRun): Promise<void> {
      const squadRunId = run.targetRef?.squadRunId
      // Aborting the team's in-window run instead could stop another issue's.
      if (!squadRunId) return
      await deps.abortTeam(run.targetId, `issue run ${run.id} cancelled`, squadRunId)
    },
    async sessionIds(run: IssueRun): Promise<string[]> {
      const resolved = await resolveLiveSquadRun(run)
      if (!resolved) return []
      const ids: string[] = []
      const seen = new Set<string>()
      // Only actual live teammate child execution sessions belong to this run —
      // never include `triggeredFrom.sessionId` (the user's triggering IM/chat
      // thread), which would over-authorize unrelated turns in `link_artifact`
      // and `wakeup_checkin` (R1-M1).
      const liveChildren = resolved.children
        .filter((child) => child.sessionId && !isTerminalTeamStatus(child.status))
        .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt)
      for (const child of liveChildren) {
        const sid = child.sessionId!
        if (!seen.has(sid)) {
          seen.add(sid)
          ids.push(sid)
        }
      }
      return ids
    },
    async steerTarget(run: IssueRun): Promise<SteerTarget | null> {
      const resolved = await resolveLiveSquadRun(run)
      if (!resolved) return null
      // `steerDurableRun` returns `no_active_run` when no non-terminal child
      // exists yet; only advertise steerability once at least one child can
      // receive a live steer or durable receipt (R1-M2).
      if (!resolved.children.some((child) => !isTerminalTeamStatus(child.status))) return null
      const { agentTeamExecutionRunId } = await import("@/lib/execution/agent-team-bridge")
      return { runId: agentTeamExecutionRunId(resolved.record.id) }
    },
  }

  async function resolveLiveSquadRun(
    run: IssueRun
  ): Promise<{ record: AgentTeamRunRecord; children: AgentTeamChildRun[] } | undefined> {
    const squadRunId = run.targetRef?.squadRunId
    if (!squadRunId) return undefined
    const record = await deps.getSquadRun(squadRunId)
    if (!record || isTerminalTeamStatus(record.status)) return undefined
    return { record, children: await deps.listChildRuns(record.id) }
  }

  /**
   * The Squad run decides whether the run is over; the task says what it left.
   *
   *   - The Squad run is still going (or waiting for a person: `needs_input`,
   *     paused, recovering) → keep the run active, even when the task is
   *     already done. The Squad may still be integrating, or holding a
   *     delivery for approval. A parked launch is waiting for someone to
   *     resume it from the Squad console, not failed.
   *   - It completed → the task's own outcome. `review` is `succeeded`: it is
   *     the team's "a person has to look" state, exactly what the issue's
   *     `in_review` means; the run did its work.
   *   - It was cancelled / terminated → `cancelled`, and any other end →
   *     `failed`, whatever the task says: work the Squad did not deliver is
   *     not the issue's delivery.
   *
   * A row without a Squad run (none named, or its record is gone) has no run
   * to read, and the team's own status may belong to another issue's run. It
   * settles from its task when that finished, and fails otherwise.
   */
  async function pollTask(run: IssueRun): Promise<IssueRunPollResult> {
    const { taskId, squadRunId } = run.targetRef ?? {}
    const record = squadRunId ? await deps.getSquadRun(squadRunId) : undefined
    if (record && !isTerminalTeamStatus(record.status)) return null
    const task = taskId ? await deps.getTask(taskId) : undefined
    if (record?.status === "cancelled" || record?.status === "terminated") {
      return { status: "cancelled", reason: `squad run ${record.status}` }
    }
    if (record && record.status !== "completed") {
      return {
        status: "failed",
        error: task?.error ?? record.recoveryReason ?? `squad run ${record.status}`,
        artifacts: await deps.collectArtifacts(run),
      }
    }
    if (!task) return { status: "failed", error: "team task no longer exists" }
    switch (task.status) {
      case "completed":
        return succeededWith(run, task)
      case "review":
        if (record) return succeededWith(run, task)
        break
      case "failed":
        return {
          status: "failed",
          error: task.error ?? "team task failed",
          artifacts: await deps.collectArtifacts(run),
        }
      case "cancelled":
        return { status: "cancelled" }
    }
    if (!squadRunId) return { status: "failed", error: "issue run names no squad run" }
    if (!record) return { status: "failed", error: "squad run no longer exists" }
    return {
      status: "failed",
      error: `team run ended (${record.status}) before the task ran`,
      artifacts: await deps.collectArtifacts(run),
    }
  }

  async function succeededWith(run: IssueRun, task: AgentTeamTask): Promise<IssueRunPollResult> {
    return {
      status: "succeeded",
      ...(task.result ? { summary: task.result.slice(0, 500) } : {}),
      artifacts: await deps.collectArtifacts(run),
    }
  }
}
