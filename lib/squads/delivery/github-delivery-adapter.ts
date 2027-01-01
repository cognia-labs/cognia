import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { fetchPrObservation } from "@/lib/github/pr-observe/fetch"
import { parseRepoFullName, type OctokitLike } from "@/lib/github/pr-observe/types"
import { octokitPullRequestTransport, openPullRequestOnce } from "@/lib/github/pull-request-create"
import {
  mergePullRequestAtHead,
  PullRequestMergeRefusedError,
} from "@/lib/github/pull-request-merge"
import { hasNoLeakingPii, normalizeForRedaction, redactText } from "@cognia/redact"
import type { AgentTeamDeliveryNode } from "@cognia/plugin-contract/types/agent/agent-team-runtime"
import type { AgentTeam } from "@cognia/plugin-contract/types/agent/agent-team"
import type {
  ReviewedDeliveryLayer,
  ScmDeliveryAdapter,
  ScmDeliveryObservation,
} from "./delivery-graph"
import { getDb } from "@/lib/db/schema"
import type { ResolvedTeamRepo } from "@/lib/github/repository-access"
import { stackLayerPosition } from "../workspace/integrate-team-run"
import { stackedDeliveryOn } from "@/lib/stack/team-policy"
import { baseBranches, type Stack } from "@/lib/stack/model"
import { validateStack } from "@/lib/stack/validate"
import type { GitStackLayerState } from "@cognia/plugin-contract/types/git/index"
import type { HumanGithubWrite } from "@/lib/policy/action-review/human-github-write"
import type { OutboundTarget } from "@/lib/policy/action-review/outbound-targets"
import {
  buildStackDeliveryCardMeta,
  type StackDeliveryCardState,
  type StackDeliveryLayerItem,
} from "@/lib/notifications/forge-card-meta"
import { registerNotificationCommand } from "@/lib/notifications/action-registry"

/** Notification Center action command key for held Stacked PR delivery cards. */
export const STACK_DELIVERY_RESPOND_COMMAND = "stack.delivery.respond"

interface PendingStackNotificationHold {
  team: AgentTeam
  targets: readonly OutboundTarget[]
}

const pendingStackNotificationHolds = new Map<string, PendingStackNotificationHold>()
const activeStackNotificationResponders = new Set<string>()
let stackNotificationCommandInstalled = false

function sanitizeStackError(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const flat = raw.replace(/\s+/g, " ").trim().slice(0, 240)
  if (!flat) return undefined
  const redacted = redactText(normalizeForRedaction(flat)).redacted
  return hasNoLeakingPii(redacted) ? redacted : "Delivery step failed (details redacted)"
}

/**
 * Register the Notification Center command (`stack.delivery.respond`) so
 * clicking Approve / Refuse on a Feishu Stacked PR delivery card directly
 * invokes `approveAndPublishGithubStack` or `declineGithubStackPublish`.
 *
 * Validates live Dexie run state (`status === "needs_input"` and
 * `recoveryReason === STACK_PUBLISH_HELD_REASON`) and reconstructs `team` /
 * `targets` from Dexie if the process restarted while the card awaited approval.
 */
export function installStackDeliveryNotificationActions(): () => void {
  stackNotificationCommandInstalled = true
  const dispose = registerNotificationCommand(STACK_DELIVERY_RESPOND_COMMAND, async (ctx) => {
    const runId = ctx.args?.runId
    const teamId = ctx.args?.teamId
    const decision = ctx.args?.decision
    if (
      typeof runId !== "string" ||
      typeof teamId !== "string" ||
      (decision !== "approve" && decision !== "reject")
    ) {
      return false
    }
    if (activeStackNotificationResponders.has(runId)) {
      return { ok: false, reason: "already-handled" }
    }
    const db = getDb()
    const run = await db.agentTeamRuns.get(runId).catch(() => undefined)
    if (
      !run ||
      run.teamId !== teamId ||
      run.status !== "needs_input" ||
      run.recoveryReason !== STACK_PUBLISH_HELD_REASON
    ) {
      pendingStackNotificationHolds.delete(runId)
      return { ok: false, reason: "already-handled" }
    }
    activeStackNotificationResponders.add(runId)
    try {
      const held = pendingStackNotificationHolds.get(runId)
      pendingStackNotificationHolds.delete(runId)
      const team = held?.team
        ? await currentTeam(held.team)
        : ((await db.agentTeams.get(teamId).catch(() => undefined)) as AgentTeam | undefined)
      if (!team) {
        return { ok: false, reason: "gone" }
      }
      if (decision === "approve") {
        await approveAndPublishGithubStack(team, runId)
        return true
      }
      let targets = held?.targets
      if (!targets) {
        targets = await reconstructStackTargets(team)
      }
      await declineGithubStackPublish(team, runId, targets, {}, { skipNotification: true })
      return true
    } finally {
      activeStackNotificationResponders.delete(runId)
    }
  })
  return () => {
    stackNotificationCommandInstalled = false
    dispose()
  }
}

async function reconstructStackTargets(team: AgentTeam): Promise<OutboundTarget[]> {
  const { repositoryOnHost, unknownGithubTarget } =
    await import("@/lib/policy/action-review/outbound-targets")
  const bindings =
    team.config.repositories && team.config.repositories.length > 0
      ? team.config.repositories
      : team.config.workingDir
        ? [{ id: "primary", path: team.config.workingDir }]
        : []
  if (bindings.length === 0) return [unknownGithubTarget()]
  try {
    const { buildAgentTeamRuntimeDeps } = await import("../agent-team-runtime-deps")
    const resolveTeamRepo = buildAgentTeamRuntimeDeps().resolveTeamRepo
    if (!resolveTeamRepo) return [unknownGithubTarget()]
    const out: OutboundTarget[] = []
    for (const binding of bindings) {
      const resolved = await resolveTeamRepo(binding.path).catch(() => null)
      out.push(
        resolved
          ? (repositoryOnHost(resolved.fullName, resolved.host?.id) ?? unknownGithubTarget())
          : unknownGithubTarget()
      )
    }
    return out.length > 0 ? out : [unknownGithubTarget()]
  } catch {
    return [unknownGithubTarget()]
  }
}

function ensureStackDeliveryNotificationCommand(): void {
  if (!stackNotificationCommandInstalled) {
    installStackDeliveryNotificationActions()
  }
}

async function readStackLayers(
  graphId: string,
  repositories: Readonly<Record<string, string>>
): Promise<StackDeliveryLayerItem[]> {
  try {
    const nodes = await getDb()
      .agentTeamDeliveryNodes.where("graphId")
      .equals(graphId)
      .sortBy("order")
    if (nodes.length === 0) return []
    return nodes.map((node, idx) => ({
      index: idx + 1,
      repo: repositories[node.repositoryId] ?? node.repositoryId,
      sourceBranch: node.branch,
      targetBranch: node.baseBranch,
      status:
        node.status === "merged" ||
        node.status === "ci_pending" ||
        node.status === "awaiting_approval" ||
        node.status === "merging" ||
        typeof node.pullRequestNumber === "number"
          ? "published"
          : node.status === "failed" || node.status === "needs_remediation"
            ? "failed"
            : node.status === "publishing"
              ? "publishing"
              : node.status === "cancelled"
                ? "paused"
                : "pending",
      ...(typeof node.pullRequestNumber === "number"
        ? { pullRequestNumber: node.pullRequestNumber }
        : {}),
      ...(node.error ? { error: sanitizeStackError(node.error) } : {}),
    }))
  } catch {
    return []
  }
}

async function notifyStackDeliveryState(args: {
  team: AgentTeam
  runId: string
  state: StackDeliveryCardState
  layers: StackDeliveryLayerItem[]
  failureDetail?: string
  approvedSha?: string
  currentSha?: string
  compareUrl?: string
}): Promise<void> {
  if (!getDb().isOpen()) return
  try {
    const [{ notify }, { agentTeamExecutionRunId }] = await Promise.all([
      import("@/lib/notifications/runtime"),
      import("@/lib/execution/agent-team-bridge"),
    ])
    const execRunId = agentTeamExecutionRunId(args.runId)
    const href = `/agent-runs?run=${encodeURIComponent(execRunId)}`
    const safeFailure = sanitizeStackError(args.failureDetail)
    const meta = buildStackDeliveryCardMeta({
      forge: "github",
      state: args.state,
      teamName: args.team.name,
      runId: args.runId,
      layers: args.layers,
      ...(safeFailure ? { failureDetail: safeFailure } : {}),
      ...(args.approvedSha ? { approvedSha: args.approvedSha } : {}),
      ...(args.currentSha ? { currentSha: args.currentSha } : {}),
      ...(args.compareUrl ? { compareUrl: args.compareUrl } : {}),
      workbenchHref: href,
    })
    const titleByState: Record<StackDeliveryCardState, string> = {
      awaiting_approval: `${args.team.name}: ${args.layers.length} stacked PR(s) awaiting publish approval`,
      publishing: `${args.team.name}: publishing stacked PRs`,
      completed: `${args.team.name}: ${args.layers.length} stacked PR(s) published`,
      partial_failed: `${args.team.name}: stacked PR publish partially failed`,
      revision_changed: `${args.team.name}: stack revision changed — renewed approval required`,
      refused: `${args.team.name}: stacked PR publish refused`,
    }
    const level =
      args.state === "partial_failed"
        ? "error"
        : args.state === "awaiting_approval" || args.state === "revision_changed"
          ? "warning"
          : args.state === "completed"
            ? "success"
            : "info"
    const actions =
      args.state === "awaiting_approval"
        ? [
            {
              id: "approve",
              label: "Approve & publish",
              command: STACK_DELIVERY_RESPOND_COMMAND,
              args: { teamId: args.team.id, runId: args.runId, decision: "approve" },
              variant: "primary" as const,
            },
            {
              id: "reject",
              label: "Refuse",
              command: STACK_DELIVERY_RESPOND_COMMAND,
              args: { teamId: args.team.id, runId: args.runId, decision: "reject" },
              variant: "secondary" as const,
            },
          ]
        : undefined
    await notify(
      {
        source: "agent-team",
        level,
        title: titleByState[args.state],
        body:
          safeFailure ?? `${args.layers.length} layer(s) in delivery stack for ${args.team.name}.`,
        href,
        dedupeKey: `stack-delivery:${args.runId}:${args.state}`,
        groupKey: args.team.sessionId ?? args.runId,
        directed:
          args.state === "awaiting_approval" ||
          args.state === "revision_changed" ||
          args.state === "partial_failed",
        sourceRef: { kind: "team-run", id: args.runId },
        ...(actions ? { actions } : {}),
        meta: meta as unknown as Record<string, unknown>,
      },
      { personalContext: { executionRunId: execRunId } }
    )
  } catch {
    // Notification delivery is best-effort and must never fail delivery execution.
  }
}

export interface GithubDeliveryAdapterOptions {
  octokit: OctokitLike
  repositories: Record<string, string>
  observePullRequest?: (
    repositoryFullName: string,
    pullRequestNumber: number
  ) => Promise<ScmDeliveryObservation>
}

function ensureSuccess(status: number, operation: string): void {
  if (status < 200 || status >= 300) throw new Error(`GitHub ${operation} failed with ${status}`)
}

/** @internal Test seam: exported for its unit tests, not for production callers. */
export function createGithubDeliveryAdapter(
  options: GithubDeliveryAdapterOptions
): ScmDeliveryAdapter {
  const repository = (repositoryId: string) => {
    const fullName = options.repositories[repositoryId]
    if (!fullName) throw new Error(`Unknown GitHub repository binding: ${repositoryId}`)
    return parseRepoFullName(fullName)
  }
  const pullNumber = (node: AgentTeamDeliveryNode): number => {
    if (!node.pullRequestNumber) throw new Error(`Delivery node ${node.id} has no pull request`)
    return node.pullRequestNumber
  }

  const observePullRequest =
    options.observePullRequest ??
    (async (repositoryFullName: string, number: number): Promise<ScmDeliveryObservation> => {
      const observation = await fetchPrObservation(
        options.octokit,
        repositoryFullName,
        { number },
        undefined,
        Date.now()
      )
      return {
        ...(observation.fetched
          ? { headSha: observation.pr.headSha, merged: observation.pr.merged }
          : {}),
        ci:
          observation.fetched && observation.ci.headSha === observation.pr.headSha
            ? observation.ci.summary
            : "unknown",
        approved: observation.fetched && observation.review.decision === "approved",
        mergeable: observation.fetched && observation.mergeability.mergeable,
        conflict: observation.fetched && observation.mergeability.conflict,
      }
    })

  return {
    async createPullRequest(input) {
      const repo = repository(input.repositoryId)
      // Lookup before create, and again after an ambiguous create: the
      // branch/base identity survives a lost POST response and a restart.
      return openPullRequestOnce(octokitPullRequestTransport(options.octokit, repo.fullName), {
        repoFullName: repo.fullName,
        branch: input.branch,
        baseBranch: input.baseBranch,
        title: input.title,
        body: `AgentTeam stacked delivery layer ${input.order + 1}`,
      })
    },

    async observe(node) {
      const repo = repository(node.repositoryId)
      return observePullRequest(repo.fullName, pullNumber(node))
    },

    async retarget(node, baseBranch) {
      const repo = repository(node.repositoryId)
      const response = await options.octokit.request(
        "PATCH /repos/{owner}/{repo}/pulls/{pull_number}",
        {
          owner: repo.owner,
          repo: repo.name,
          pull_number: pullNumber(node),
          base: baseBranch,
        }
      )
      ensureSuccess(response.status, "retarget pull request")
    },

    async updateBranch(node) {
      const repo = repository(node.repositoryId)
      const response = await options.octokit.request(
        "PUT /repos/{owner}/{repo}/pulls/{pull_number}/update-branch",
        { owner: repo.owner, repo: repo.name, pull_number: pullNumber(node) }
      )
      ensureSuccess(response.status, "update pull request branch")
    },

    async merge(node) {
      if (!node.approvedHeadSha || node.headSha !== node.approvedHeadSha)
        throw new Error("Delivery requires an approved matching revision before merge")
      if (!node.approvedBaseBranch || node.baseBranch !== node.approvedBaseBranch)
        throw new Error("Delivery requires an approved matching target before merge")
      const repo = repository(node.repositoryId)
      // Re-read, refuse a moved head or base, and merge at the approved head.
      await mergePullRequestAtHead(options.octokit, {
        repoFullName: repo.fullName,
        number: pullNumber(node),
        headSha: node.approvedHeadSha,
        baseBranch: node.approvedBaseBranch,
      })
    },
  }
}

export interface ApproveAndMergeGithubStackOptions {
  resolveTeamRepo?: (path: string) => Promise<ResolvedTeamRepoLike | null>
  resolveOctokit?: (
    fullName: string,
    host?: import("@/lib/github/host").GithubHost,
    context?: import("@/lib/execution/personal-credential").PersonalCredentialContext
  ) => Promise<OctokitLike | null>
  /** Record a layer's parent in the repository's own config. */
  recordParent?: (repositoryRoot: string, branch: string, parent: string) => Promise<void>
  /** Ask git what is actually true about a chain of branches. */
  validateLayers?: (repositoryRoot: string, branches: string[]) => Promise<GitStackLayerState[]>
  /**
   * Push the layers' branches, all or none. `expectedHeads` are the tips that
   * were checked; a branch at any other is not pushed.
   */
  pushLayers?: (
    repositoryRoot: string,
    remote: string,
    branches: string[],
    expectedHeads: Record<string, string>
  ) => Promise<void>
  /** Record the person's merge as a human receipt (ADR-0239). */
  recordWrite?: (write: HumanGithubWrite) => Promise<void>
}

/**
 * Check that the chain a run produced is a stack in git, not just in order of
 * completion, and record it as one.
 *
 * The layers come from `agentTeamChildRuns` sorted by `createdAt`, which says
 * who finished first and nothing at all about ancestry. Two agents that
 * branched off the trunk in parallel produce exactly that list, and publishing
 * it as a stack opens a pull request for layer 2 whose diff also contains layer
 * 1 — reviewed, approved and merged as one change nobody described.
 *
 * So the intended parent is written first (that IS the fix for a layer git was
 * never told about, and it is what makes the Stacks panel show the run's work),
 * and then git is asked. A chain that does not hold is refused by name rather
 * than published and discovered later.
 */
export async function assertPublishableStack(
  repositoryRoot: string,
  stack: Stack,
  deps: {
    recordParent: (repositoryRoot: string, branch: string, parent: string) => Promise<void>
    validateLayers: (repositoryRoot: string, branches: string[]) => Promise<GitStackLayerState[]>
  }
): Promise<Record<string, string>> {
  const ordered = [...stack.layers].sort((left, right) => left.order - right.order)
  const bases = baseBranches(stack)
  for (const layer of ordered) {
    const parent = bases.get(layer.branch)
    if (parent) await deps.recordParent(repositoryRoot, layer.branch, parent)
  }
  const states = await deps.validateLayers(
    repositoryRoot,
    ordered.map((layer) => layer.branch)
  )
  const verdict = validateStack({ stack, states })
  if (verdict.ok) {
    return Object.fromEntries(states.map((state) => [state.branch, state.head ?? ""]))
  }
  const detail = verdict.problems
    .map((problem) =>
      problem.kind === "behindParent"
        ? `${problem.branch} does not contain ${problem.parent}`
        : problem.kind === "missingBranch"
          ? `${problem.branch} does not exist`
          : problem.kind === "checkedOut"
            ? `${problem.branch} is checked out in ${problem.worktree}`
            : problem.kind === "parentMismatch"
              ? `${problem.branch} sits on ${problem.recorded}, not ${problem.expected}`
              : problem.kind === "parentUnrecorded"
                ? `${problem.branch} has no recorded parent`
                : `only a fork of ${problem.repository} is writable`
    )
    .join("; ")
  throw new Error(
    `Repository ${stack.id} is not a stack in git, so it was not published: ${detail}`
  )
}

/**
 * What the resolver reports back, with the trunk fields optional so a caller
 * that only needs `fullName` (approve-and-merge) can pass a narrower stub.
 */
export type ResolvedTeamRepoLike = {
  fullName: string
} & Partial<
  Pick<
    ResolvedTeamRepo,
    | "host"
    | "defaultBranch"
    | "defaultBranchSource"
    | "defaultBranchExists"
    | "remote"
    | "pushMismatch"
  >
>

/**
 * Resolve real GitHub bindings, persist the single stack approval, then merge
 * fail-stop. Only a person's click calls this, so the merge is recorded as
 * theirs (a human receipt naming every repository) before anything is written.
 * `reviewed` is every layer as the person saw it: a stack that changed since
 * is not approved, recorded or merged.
 */
export async function approveAndMergeGithubStack(
  team: AgentTeam,
  graphId: string,
  reviewed: readonly ReviewedDeliveryLayer[],
  options: ApproveAndMergeGithubStackOptions = {}
): Promise<void> {
  let resolveTeamRepo = options.resolveTeamRepo
  let resolveOctokit = options.resolveOctokit
  if (!resolveTeamRepo || !resolveOctokit) {
    const { buildAgentTeamRuntimeDeps } = await import("../agent-team-runtime-deps")
    const deps = buildAgentTeamRuntimeDeps()
    resolveTeamRepo ??= deps.resolveTeamRepo
    resolveOctokit ??= deps.resolvePrObserveOctokit
  }
  if (!resolveTeamRepo || !resolveOctokit) {
    throw new Error("GitHub delivery credentials are unavailable")
  }
  const bindings =
    team.config.repositories && team.config.repositories.length > 0
      ? team.config.repositories
      : team.config.workingDir
        ? [{ id: "primary", path: team.config.workingDir }]
        : []
  const { repositoryOnHost } = await import("@/lib/policy/action-review/outbound-targets")
  const repositories: Record<string, string> = {}
  const targets: (OutboundTarget | undefined)[] = []
  for (const binding of bindings) {
    const resolved = await resolveTeamRepo(binding.path)
    if (!resolved) throw new Error(`Repository ${binding.id} has no GitHub remote`)
    repositories[binding.id] = resolved.fullName
    targets.push(repositoryOnHost(resolved.fullName, resolved.host?.id))
  }
  const first = Object.values(repositories)[0]
  if (!first) throw new Error("GitHub delivery requires a repository binding")
  const octokit = await resolveOctokit(first, undefined, { localAuthorization: LOCAL_PERSON_RUN })
  if (!octokit) throw new Error("GitHub delivery credentials are unavailable")
  const { createDeliveryGraphService } = await import("./delivery-graph")
  const service = createDeliveryGraphService({
    adapter: createGithubDeliveryAdapter({ octokit, repositories }),
  })
  await service.approve(graphId, reviewed)
  const record =
    options.recordWrite ??
    (await import("@/lib/policy/action-review/human-github-write")).recordHumanGithubWrite
  await record({ targets, operation: "github.mergeStack", surface: "agent-team-operations" })
  // Snapshot approved Head SHAs before merge because `delivery-graph.ts` wipes
  // `approvedHeadSha` on drift before throwing.
  const preMergeNodes = await getDb()
    .agentTeamDeliveryNodes.where("graphId")
    .equals(graphId)
    .sortBy("order")
    .catch(() => [])
  const approvedShaByNode = new Map(
    preMergeNodes.map((node) => [node.id, node.approvedHeadSha ?? node.headSha])
  )
  try {
    await service.merge(graphId)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const isDrift =
      (error instanceof PullRequestMergeRefusedError &&
        (error.reason === "head_moved" || error.reason === "base_moved")) ||
      /revision changed|target or revision changed|changed;\s*renewed approval required/i.test(
        message
      )
    if (isDrift) {
      const [graph, postNodes] = await Promise.all([
        getDb()
          .agentTeamDeliveryGraphs.get(graphId)
          .catch(() => undefined),
        getDb()
          .agentTeamDeliveryNodes.where("graphId")
          .equals(graphId)
          .sortBy("order")
          .catch(() => []),
      ])
      const layers = await readStackLayers(graphId, repositories)
      const drifted = postNodes.find(
        (node) =>
          node.status === "needs_remediation" ||
          node.status === "awaiting_approval" ||
          Boolean(node.error)
      )
      const approvedSha = drifted ? approvedShaByNode.get(drifted.id) : undefined
      const driftedRepo = drifted ? repositories[drifted.repositoryId] : undefined
      const compareUrl =
        driftedRepo && approvedSha && drifted?.headSha
          ? `https://github.com/${driftedRepo}/compare/${approvedSha}...${drifted.headSha}`
          : undefined
      void notifyStackDeliveryState({
        team,
        runId: graph?.runId ?? graphId.replace(/^delivery:/, ""),
        state: "revision_changed",
        layers,
        failureDetail: message,
        ...(approvedSha ? { approvedSha } : {}),
        ...(drifted?.headSha ? { currentSha: drifted.headSha } : {}),
        ...(compareUrl ? { compareUrl } : {}),
      })
    }
    throw error
  }
}

/**
 * The branch a stack's bottom layer is based on.
 *
 * Two inputs, in order of authority. An explicit `baseBranch` on the repository
 * binding is an operator's statement about their own repository and wins
 * outright — including over a resolver that disagrees, because the operator may
 * be stacking onto a release branch on purpose.
 *
 * Otherwise the resolved trunk, but only when it exists. The alternative to
 * throwing here is publishing a stack rooted on a branch GitHub has never heard
 * of, which fails layer by layer with `Base ref must be a branch` — an error
 * that points at the pull request instead of at the root that produced it.
 * Refusing once, by name, is the difference between a fixable message and a
 * confusing one.
 */
export function stackRootBase(
  repositoryId: string,
  declaredBase: string | undefined,
  resolved: ResolvedTeamRepoLike
): string {
  if (declaredBase) return declaredBase
  const trunk = resolved.defaultBranch
  if (!trunk || resolved.defaultBranchExists === false) {
    const guess = trunk ? ` (guessed \`${trunk}\`, which does not exist)` : ""
    throw new Error(
      `Repository ${repositoryId} has no resolvable default branch${guess} — ` +
        `set a base branch on the repository binding`
    )
  }
  return trunk
}

/** The run reasons a stack publish the outbound policy stopped leaves on the run. */
export const STACK_PUBLISH_HELD_REASON = "delivery_awaiting_approval"
export const STACK_PUBLISH_REFUSED_REASON = "delivery_refused"

/**
 * The outbound policy stopped a stack publish (ADR-0239): nothing
 * authorized a repository (`held`, waiting for a person to approve the
 * publish), or a person refused one for the current request (`refused`). The
 * draft graph stays, so approving publishes it as it was checked.
 */
export class StackPublishHeldError extends Error {
  constructor(readonly reason: "held" | "refused") {
    super(
      reason === "held"
        ? "outbound_held: the stack publish waits for a person to approve it"
        : "outbound_fenced: a person refused a repository of this stack for the current request"
    )
  }
}

export interface PrepareAndPublishGithubStackOptions extends ApproveAndMergeGithubStackOptions {
  /**
   * Who publishes: the team's completed run, nobody watching (default), or a
   * person's "approve and publish", for this publish or (`forRequest`) the
   * rest of the request.
   */
  publishedBy?: { by: "run" } | { by: "person"; forRequest?: boolean }
  /** Test seams for the outbound plan and the hold's push. */
  planDeps?: import("@/lib/policy/action-review/plan-integration").PlanIntegrationDeps
  pushHold?: (
    push: import("@/lib/integrations/outbound-hold").HeldIntegrationJobPush
  ) => Promise<void>
}

/**
 * The publish is not wanted any more: the run was stopped, or its hold was
 * already answered. Nothing (more) was written to GitHub.
 */
export class StackPublishNotWantedError extends Error {
  constructor(readonly runId: string) {
    super("This stack publish is no longer waiting: the run was stopped or already answered")
    this.name = "StackPublishNotWantedError"
  }
}

/** Runs a person's approval is publishing right now, in this process. */
const publishingHeldRuns = new Set<string>()

/**
 * Throws unless the publish may still write. A person's approval answers a
 * hold, so the run must still carry it; a run publishing on its own must not
 * have been stopped or paused.
 */
async function assertPublishWanted(runId: string, by: "run" | "person"): Promise<void> {
  const [{ getAgentTeamRun }, { controlDecisionStands }] = await Promise.all([
    import("@/lib/db/agent-team-runtime"),
    import("../squad/squad-lifecycle-runner"),
  ])
  const run = await getAgentTeamRun(runId)
  const stopping = run?.stop?.state === "requested" || run?.stop?.state === "unconfirmed"
  const wanted =
    by === "person"
      ? run?.status === "needs_input" && isHeldPublishReason(run.recoveryReason) && !stopping
      : !run || !(controlDecisionStands(run.status) || stopping)
  if (!wanted) throw new StackPublishNotWantedError(runId)
}

function isHeldPublishReason(reason: string | undefined): boolean {
  return reason === STACK_PUBLISH_HELD_REASON || reason === STACK_PUBLISH_REFUSED_REASON
}

/** What a held publish is pushed as, and withdrawn by. */
function stackHoldId(runId: string): string {
  return `team-delivery:${runId}`
}

async function recordStackReceipt(
  receipt: import("@/lib/policy/action-review/plan-integration").IntegrationReceipt | undefined
): Promise<void> {
  if (!receipt) return
  try {
    const { projectActionReviewSettled } = await import("@/lib/policy/action-review/projection")
    await projectActionReviewSettled(receipt.request, receipt.decision)
  } catch {
    // Audit is best-effort, as at the delivery gateway.
  }
}

export interface StackWriteBinding {
  id?: string
  path: string
  fullName: string
  host?: string
}

/**
 * Ask the outbound policy whether the team may write to these repositories'
 * stacks (ADR-0239), and record the receipt. The caller acts on the decision:
 * a first publish parks its run, an update of an open pull request asks.
 */
export async function planStackWrite(args: {
  team: AgentTeam
  runId: string
  bindings: readonly StackWriteBinding[]
  decidedBy: NonNullable<PrepareAndPublishGithubStackOptions["publishedBy"]>
  planDeps?: PrepareAndPublishGithubStackOptions["planDeps"]
}): Promise<{
  decision: import("@/lib/policy/action-review/plan-integration").IntegrationWriteDecision
  targets: OutboundTarget[]
}> {
  const { team, runId, bindings, decidedBy } = args
  const [
    { planIntegrationWrite },
    { teamDeliveryGrants },
    { repositoryOnHost, unknownGithubTarget },
  ] = await Promise.all([
    import("@/lib/policy/action-review/plan-integration"),
    import("@/lib/policy/action-review/configured-grants"),
    import("@/lib/policy/action-review/outbound-targets"),
  ])
  // A name that does not parse is never granted, so it reaches a person.
  const targets = bindings.map(
    (binding) => repositoryOnHost(binding.fullName, binding.host) ?? unknownGithubTarget()
  )
  const host = bindings.find((binding) => binding.host)?.host
  const decision = await planIntegrationWrite(
    {
      targets,
      operation: "github.publishStack",
      ...(host ? { host } : {}),
      authorization: {
        kind: "team-delivery",
        teamId: team.id,
        runId,
        ...(team.sessionId ? { sessionId: team.sessionId } : {}),
        decidedBy: decidedBy.by,
        ...(decidedBy.by === "person" && decidedBy.forRequest ? { forRequest: true } : {}),
        policyGrants: teamDeliveryGrants(team, bindings),
      },
    },
    args.planDeps
  )
  await recordStackReceipt(decision.receipt)
  return { decision, targets }
}

/**
 * Plan a stack publish (ADR-0239): every repository the stack opens
 * pull requests on, as the team's, in the request of the session that created
 * the team. The team's consented repositories (`teamDeliveryGrants`) and the
 * GitHub accounts' lists grant them; a person's approval is recorded as
 * theirs. Returns when the publish may go ahead (shadow mode always), and
 * throws {@link StackPublishHeldError} when it may not, after pushing a held
 * publish to a person.
 */
async function planStackPublish(args: {
  team: AgentTeam
  runId: string
  graphId: string
  bindings: readonly StackWriteBinding[]
  options: PrepareAndPublishGithubStackOptions
}): Promise<void> {
  const { team, runId, graphId, bindings, options } = args
  const { decision, targets } = await planStackWrite({
    team,
    runId,
    bindings,
    decidedBy: options.publishedBy ?? { by: "run" },
    ...(options.planDeps ? { planDeps: options.planDeps } : {}),
  })
  if (decision.action === "proceed") return
  if (decision.action === "deny") throw new StackPublishHeldError("refused")

  const push =
    options.pushHold ??
    (async (hold: import("@/lib/integrations/outbound-hold").HeldIntegrationJobPush) => {
      const { pushHeldIntegrationJob } = await import("@/lib/integrations/outbound-hold")
      await pushHeldIntegrationJob(hold)
    })
  ensureStackDeliveryNotificationCommand()
  pendingStackNotificationHolds.set(runId, { team, targets })
  const repoById = Object.fromEntries(bindings.map((b, i) => [b.id ?? `repo_${i}`, b.fullName]))
  const persistedLayers = await readStackLayers(graphId, repoById)
  const layersForCard: StackDeliveryLayerItem[] =
    persistedLayers.length > 0
      ? persistedLayers
      : bindings.map((b, i) => ({
          index: i + 1,
          repo: b.fullName,
          sourceBranch: "stack",
          targetBranch: "main",
          status: "pending",
        }))
  await notifyStackDeliveryState({
    team,
    runId,
    state: "awaiting_approval",
    layers: layersForCard,
  })
  void push({
    jobId: stackHoldId(runId),
    sessionId: `agent-team-run:${runId}`,
    toolName: "agent_team__publish_stack",
    label: `${team.name}: publish stacked pull requests`,
    origin: "agent-team",
    review: decision.review,
    onAnswer: async (answer) => {
      pendingStackNotificationHolds.delete(runId)
      const current = await currentTeam(team)
      if (answer.kind === "approved") {
        await approveAndPublishGithubStack(current, runId, {
          ...(answer.forRequest ? { forRequest: true } : {}),
        })
      } else {
        await declineGithubStackPublish(current, runId, targets)
      }
    },
  }).catch(() => undefined)
  throw new StackPublishHeldError("held")
}

/** The team as the store holds it now, else as it was handed in. */
async function currentTeam(team: AgentTeam): Promise<AgentTeam> {
  try {
    const { useAgentTeamStore } = await import("@/stores/squads/agent-team-store/store")
    return useAgentTeamStore.getState().teams[team.id] ?? team
  } catch {
    return team
  }
}

/**
 * A person approved a held stack publish (the run's "approve and publish", or
 * the pushed card): publish the draft graph the run left, as theirs, and
 * finish the run it held. Nothing else releases a held publish. The run
 * finishes on what was published, never on the click: a team whose stacked
 * delivery was switched off meanwhile publishes nothing, and its run keeps
 * waiting.
 */
export async function approveAndPublishGithubStack(
  team: AgentTeam,
  runId: string,
  options: Omit<PrepareAndPublishGithubStackOptions, "publishedBy"> & { forRequest?: boolean } = {}
): Promise<string> {
  const { forRequest, ...rest } = options
  const { withdrawHeldIntegrationJob } = await import("@/lib/integrations/outbound-hold")
  withdrawHeldIntegrationJob(stackHoldId(runId))
  pendingStackNotificationHolds.delete(runId)
  if (publishingHeldRuns.has(runId)) throw new StackPublishNotWantedError(runId)
  publishingHeldRuns.add(runId)
  try {
    await assertPublishWanted(runId, "person")
    let graphId: string | undefined
    try {
      graphId = await prepareAndPublishGithubStack(team, runId, {
        ...rest,
        publishedBy: { by: "person", ...(forRequest ? { forRequest: true } : {}) },
      })
    } catch (error) {
      await settleHeldRun(team.id, runId, "failed")
      throw error
    }
    if (!graphId) {
      throw new Error(
        "Nothing was published: this Squad's stacked delivery is off. Turn it on again to publish, or stop the run."
      )
    }
    await settleHeldRun(team.id, runId, "completed")
    return graphId
  } finally {
    publishingHeldRuns.delete(runId)
  }
}

/**
 * A person refused a held stack publish on its pushed card: the repositories
 * are fenced for the rest of the request, the draft stays unpublished, and the
 * run says so. The run's "approve and publish" still publishes it.
 *
 * @internal Test seam: exported for its unit tests, not for production callers.
 */
export async function declineGithubStackPublish(
  team: AgentTeam,
  runId: string,
  targets: readonly import("@/lib/policy/action-review/outbound-targets").OutboundTarget[],
  deps: Pick<
    import("@/lib/policy/action-review/plan-integration").PlanIntegrationDeps,
    "resolveSessionOrigin"
  > = {},
  options: { skipNotification?: boolean } = {}
): Promise<void> {
  pendingStackNotificationHolds.delete(runId)
  await recordStackRefusal({ team, runId }, targets, deps)
  await settleHeldRun(team.id, runId, "refused")
  if (!options.skipNotification) {
    const graph = await getDb()
      .agentTeamDeliveryGraphs.where("runId")
      .equals(runId)
      .first()
      .catch(() => undefined)
    const layers = await readStackLayers(graph?.id ?? `delivery:${runId}`, {})
    void notifyStackDeliveryState({ team, runId, state: "refused", layers })
  }
}

/** Record that a person refused a write to the team's stack for this request. */
export async function recordStackRefusal(
  run: { team: AgentTeam; runId: string },
  targets: readonly OutboundTarget[],
  deps: Pick<
    import("@/lib/policy/action-review/plan-integration").PlanIntegrationDeps,
    "resolveSessionOrigin"
  > = {}
): Promise<void> {
  const { team, runId } = run
  const { heldJobAnswerReceipt, teamDeliveryOutbound } =
    await import("@/lib/policy/action-review/plan-integration")
  const outbound = await teamDeliveryOutbound(
    { teamId: team.id, runId, ...(team.sessionId ? { sessionId: team.sessionId } : {}) },
    deps
  )
  await recordStackReceipt(
    heldJobAnswerReceipt({ outbound, targets, operation: "github.publishStack", answer: "denied" })
  )
}

/** Move a run a held publish parked: finished, or refused by a person. */
async function settleHeldRun(
  teamId: string,
  runId: string,
  outcome: "completed" | "failed" | "refused"
): Promise<void> {
  const [
    { getAgentTeamRun, updateAgentTeamRun },
    { agentTeamExecutionRunId },
    { appendRunEventInsideTransaction, semanticRunEvent, jobExecutionTables },
  ] = await Promise.all([
    import("@/lib/db/agent-team-runtime"),
    import("@/lib/execution/agent-team-bridge"),
    import("@/lib/db/execution-runs"),
  ])
  const db = getDb()
  const settled = await db.transaction(
    "rw",
    [db.agentTeamRuns, ...jobExecutionTables(db)],
    async () => {
      const run = await getAgentTeamRun(runId)
      if (
        !run ||
        run.teamId !== teamId ||
        run.status !== "needs_input" ||
        !isHeldPublishReason(run.recoveryReason)
      )
        return undefined
      if (outcome === "refused") {
        // A refusal keeps the draft resumable; only stop/cancel ends that turn.
        await updateAgentTeamRun(runId, {
          recoveryReason: STACK_PUBLISH_REFUSED_REASON,
          updatedAt: Date.now(),
        })
        return undefined
      }
      const now = Date.now()
      await updateAgentTeamRun(runId, {
        status: outcome,
        recoveryReason: outcome === "failed" ? "delivery_failed" : undefined,
        completedAt: now,
        updatedAt: now,
      })
      // The chat watcher observes this execution, not the durable/store mirror.
      // Commit both together and never overwrite a stop that won during publish.
      await appendRunEventInsideTransaction(
        db,
        agentTeamExecutionRunId(runId),
        semanticRunEvent(
          `run.${outcome}`,
          {},
          { ts: now, sourceEventId: `agent-team:${runId}:terminal:${outcome}` }
        )
      )
      return run
    }
  )
  if (!settled || outcome === "refused") return
  const [{ useAgentTeamStore }, { announceSquadRunEnd }] = await Promise.all([
    import("@/stores/squads/agent-team-store/store"),
    import("../squad/squad-run-end"),
  ])
  useAgentTeamStore.getState().setTeamStatus(teamId, outcome)
  await announceSquadRunEnd(runId)
}

export async function prepareAndPublishGithubStack(
  team: AgentTeam,
  runId: string,
  options: PrepareAndPublishGithubStackOptions = {}
): Promise<string | undefined> {
  const policy = team.config.githubDeliveryPolicy
  if (!stackedDeliveryOn(policy) || !policy) return undefined
  const db = getDb()
  const existing = await db.agentTeamDeliveryGraphs.where("runId").equals(runId).first()
  if (existing && existing.status !== "draft") return existing.id
  const persistedNodes = existing
    ? await db.agentTeamDeliveryNodes.where("graphId").equals(existing.id).sortBy("order")
    : undefined
  if (persistedNodes?.length === 0) throw new Error("Draft delivery graph has no persisted layers")
  const children = await db.agentTeamChildRuns.where("runId").equals(runId).toArray()
  const bindings =
    team.config.repositories && team.config.repositories.length > 0
      ? team.config.repositories
      : team.config.workingDir
        ? [
            {
              id: "primary",
              role: "primary" as const,
              path: team.config.workingDir,
              writable: true,
            },
          ]
        : []
  const minLayers = Math.max(2, policy.minLayers)
  const maxLayers = Math.min(100, policy.maxLayers)
  const stackBindings = bindings.filter((binding) => {
    if (persistedNodes) return persistedNodes.some((node) => node.repositoryId === binding.id)
    const count = children.filter(
      (child) => child.repositoryId === binding.id && child.status === "completed" && child.branch
    ).length
    return count >= minLayers
  })
  if (
    persistedNodes?.some(
      (node) => !stackBindings.some((binding) => binding.id === node.repositoryId)
    )
  ) {
    throw new Error("Draft delivery graph repository binding is unavailable")
  }
  if (stackBindings.length === 0) return undefined

  let resolveTeamRepo = options.resolveTeamRepo
  let resolveOctokit = options.resolveOctokit
  if (!resolveTeamRepo || !resolveOctokit) {
    const { buildAgentTeamRuntimeDeps } = await import("../agent-team-runtime-deps")
    const deps = buildAgentTeamRuntimeDeps()
    resolveTeamRepo ??= deps.resolveTeamRepo
    resolveOctokit ??= deps.resolvePrObserveOctokit
  }
  if (!resolveTeamRepo || !resolveOctokit) throw new Error("GitHub delivery is unavailable")
  const repositories: Record<string, string> = {}
  const hosts: Record<string, string | undefined> = {}
  const defaults: Record<string, string> = {}
  const remotes: Record<string, string> = {}
  for (const binding of stackBindings) {
    const resolved = await resolveTeamRepo(binding.path)
    if (!resolved?.remote) throw new Error(`Repository ${binding.id} has no GitHub remote`)
    // Branches pushed elsewhere are not there for a pull request to name.
    if (resolved.pushMismatch)
      throw new Error(`Repository ${binding.id} pushes to another repository than it fetches from`)
    remotes[binding.id] = resolved.remote
    repositories[binding.id] = resolved.fullName
    hosts[binding.id] = resolved.host?.id
    const persistedBase = persistedNodes?.find(
      (node) => node.repositoryId === binding.id && node.order === 0
    )?.baseBranch
    if (persistedNodes && !persistedBase)
      throw new Error(`Draft delivery graph has no root for ${binding.id}`)
    defaults[binding.id] = persistedBase ?? stackRootBase(binding.id, binding.baseBranch, resolved)
  }
  const first = Object.values(repositories)[0]
  if (!first) return undefined

  // The layers, once, so the same list is what git is asked about and what is
  // published. Deriving them twice is how the check and the publish drift.
  const layersByBinding = new Map(
    stackBindings.map((binding) => [
      binding.id,
      persistedNodes
        ? persistedNodes
            .filter((node) => node.repositoryId === binding.id)
            .map((node) => ({ id: node.id, branch: node.branch, title: node.title }))
        : children
            .filter(
              (child) =>
                child.repositoryId === binding.id && child.status === "completed" && child.branch
            )
            .sort(
              (a, b) =>
                (stackLayerPosition(a.branch!) ?? Number.MAX_SAFE_INTEGER) -
                  (stackLayerPosition(b.branch!) ?? Number.MAX_SAFE_INTEGER) ||
                a.createdAt - b.createdAt
            )
            .slice(0, maxLayers)
            .map((child, index) => ({
              id: `delivery:${child.id}`,
              branch: child.branch!,
              title: `AgentTeam layer ${index + 1}: ${child.taskId}`,
            })),
    ])
  )

  const recordParent =
    options.recordParent ??
    (async (repositoryRoot: string, branch: string, parent: string) => {
      const { gitStackSetParent } = await import("@/lib/git/commands")
      await gitStackSetParent(repositoryRoot, branch, parent)
    })
  const validateLayers =
    options.validateLayers ??
    (async (repositoryRoot: string, branchNames: string[]) => {
      const { gitStackValidate } = await import("@/lib/git/commands")
      return gitStackValidate(repositoryRoot, branchNames)
    })

  // Before any network call: a refusal after three pull requests are open is a
  // mess somebody has to close by hand.
  const checkedHeads: Record<string, Record<string, string>> = {}
  for (const binding of stackBindings) {
    const layers = layersByBinding.get(binding.id) ?? []
    checkedHeads[binding.id] = await assertPublishableStack(
      binding.path,
      {
        id: binding.id,
        repositoryRoot: binding.path,
        trunk: defaults[binding.id]!,
        model: "branchPerLayer",
        layers: layers.map((layer, order) => ({ ...layer, order })),
      },
      { recordParent, validateLayers }
    )
  }

  const { createDeliveryGraphService } = await import("./delivery-graph")
  const graphId = existing?.id ?? `delivery:${runId}`
  if (!existing)
    await createDeliveryGraphService({}).create({
      id: graphId,
      runId,
      repositories: stackBindings.map((binding) => ({
        repositoryId: binding.id,
        // Every id is populated above or the loop threw; no `"main"` fallback.
        baseBranch: defaults[binding.id]!,
        dependsOn: (binding.dependsOn ?? []).filter((id) =>
          stackBindings.some((item) => item.id === id)
        ),
        layers: layersByBinding.get(binding.id) ?? [],
      })),
    })
  // Plan and check run personal-sink taint BEFORE admitting a personal GitHub
  // credential for delivery: admitting a PAT marks the run as having used
  // `github-user`, which must not withhold the publish it was admitted for, nor
  // touch PAT credentials while the publish is held awaiting approval.
  // The draft is kept either way, so a held publish is approved as checked.
  await planStackPublish({
    team,
    runId,
    graphId,
    bindings: stackBindings.map((binding) => ({
      id: binding.id,
      path: binding.path,
      fullName: repositories[binding.id]!,
      ...(hosts[binding.id] ? { host: hosts[binding.id] } : {}),
    })),
    options,
  })
  const { agentTeamExecutionRunId } = await import("@/lib/execution/agent-team-bridge")
  const octokit = await resolveOctokit(first, undefined, {
    executionRunId: agentTeamExecutionRunId(runId),
  })
  if (!octokit) throw new Error("GitHub delivery credentials are unavailable")
  const service = createDeliveryGraphService({
    adapter: createGithubDeliveryAdapter({ octokit, repositories }),
  })
  const pushLayers =
    options.pushLayers ??
    (async (repositoryRoot, remote, branches, expectedHeads) => {
      const { gitStackPush } = await import("@/lib/git/commands")
      await gitStackPush(repositoryRoot, remote, branches, expectedHeads)
    })
  try {
    const by = options.publishedBy?.by ?? "run"
    await assertPublishWanted(runId, by)
    // A pull request can only name branches the repository has.
    for (const binding of stackBindings) {
      await pushLayers(
        binding.path,
        remotes[binding.id]!,
        (layersByBinding.get(binding.id) ?? []).map((layer) => layer.branch),
        checkedHeads[binding.id]!
      )
    }
    await service.publish(graphId, () => assertPublishWanted(runId, by))
  } catch (error) {
    if (error instanceof StackPublishNotWantedError) throw error
    const layers = await readStackLayers(graphId, repositories)
    void notifyStackDeliveryState({
      team,
      runId,
      state: "partial_failed",
      layers,
      failureDetail: error instanceof Error ? error.message : String(error),
    })
    throw error
  }
  const publishedLayers = await readStackLayers(graphId, repositories)
  void notifyStackDeliveryState({
    team,
    runId,
    state: "completed",
    layers: publishedLayers,
  })
  void import("../pr-feedback/stack-watch")
    .then(({ watchPublishedStack }) => watchPublishedStack(runId))
    .catch((error) => console.warn("[agent-team] watching the stack failed", { runId, error }))
  return graphId
}
