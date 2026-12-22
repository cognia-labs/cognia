/**
 * `merge-all` for an Agent Team run (ADR-0227 §5): every successful
 * teammate's detached environment becomes a changeset, each changeset goes
 * through the review gate, and the ones that pass are integrated by the
 * host's queue — one transaction per repository, verified as composed,
 * published by compare-and-swap.
 *
 * ADR-0111 left this mode refused because no host-side transaction existed;
 * the queue is that transaction, so this module only decides WHAT goes in:
 *
 * - **Order.** Changesets are captured in task-dependency order, so each one
 *   declares the changesets of the tasks it depends on, and the host composes
 *   them in that order (and refuses a cycle).
 * - **Who waits.** A changeset that owes a human approval, or whose review
 *   asked for changes, is not integrated unattended. Neither is anything that
 *   depends on it, in its repository or another one, and neither is anything
 *   whose prerequisite failed, was blocked, or did not merge. Each held
 *   changeset carries a record naming the prerequisite it waits on.
 * - **Across repositories.** The host composes one repository at a time, so a
 *   changeset only declares the prerequisites in its own repository. Edges
 *   between repositories (a task depending on a task in another repository, or
 *   a repository binding's `dependsOn`, or a repository's own declared
 *   `dependsOn`) are enforced here: repositories integrate in dependency
 *   order. A consumer whose provider merged a change in this run waits for a
 *   person (ADR-0147 / ADR-0227, 2026-11-08 amendments, decision D15): its
 *   own checks ran against the provider as it was, and no check here
 *   composes the two repositories yet. A consumer whose provider changed
 *   nothing goes in; one whose declaration names no repository of the run,
 *   or several, waits with that declaration in its record.
 * - **Across legs.** A later wave, or a run a person sent back after it
 *   waited for them, finds the changesets it already captured by their
 *   workspace: one that merged stays merged, one a person abandoned or rolled
 *   back stays out, and any other is captured again under its own id, so a
 *   review or an approval of an unchanged head still counts. A person's
 *   approval of the current head is also the decision a cross-repository
 *   consumer waits for.
 * - **Where it lands.** By default a branch this run creates,
 *   `agent/<run>/integrated`, starting at the source checkout's HEAD — an
 *   unattended team never moves a branch nobody named. `target: "base"`
 *   integrates into the branch the source checkout is on, and only when it is
 *   on one.
 * - **As a stack.** A team that delivers stacked pull requests lands each
 *   task on a branch of its own, `agent/<run>/stack/<position>-<task>`, which
 *   starts at the layer below it. The queue composes and verifies one layer at
 *   a time. A layer that cannot go in keeps its place: everything above it
 *   waits, so no layer is ever built on a base that later changes under it.
 */

import type { ChangesetReviewResult } from "@/lib/scm/review/review-changeset"
import { requiredChecksFor } from "@/lib/scm/review/review-changeset"
import type {
  IntegrateChangesetsInput,
  IntegrationOutcome,
} from "@/lib/scm/integration/orchestrator"
import { scmErrorCode, type ScmHost } from "@/lib/scm/host"
import type { UnresolvedRepositoryDependency } from "./declared-dependencies"
import type {
  AgentChangeset,
  IntegrationConflictPolicy,
  IntegrationStrategy,
} from "@/lib/scm/types"

import { sanitizePromotionSegment } from "./promotion"

export type AgentTeamIntegrationTarget = "branch" | "base"

export interface AgentTeamIntegrationConfig {
  target: AgentTeamIntegrationTarget
  strategy: IntegrationStrategy
  onConflict: IntegrationConflictPolicy
  /** Profiles every changeset of the run owes, on top of each target's policy. */
  requiredChecks: string[]
  /** An existing branch to integrate into, in place of `target` (a stack layer's rework). */
  branch?: string
  /** Land each task on its own layer of a stack, in place of `target`. */
  stack?: {
    /** Where a repository's bottom layer starts: the base its pull request opens against. */
    startPoint: (logicalRootId: string, sourceRoot: string) => Promise<string>
  }
}

/** One layer a run's stack has in a repository. */
export interface TeamStackLayer {
  taskId: string
  changesetId: string
  branch: string
}

export const DEFAULT_AGENT_TEAM_INTEGRATION: Readonly<AgentTeamIntegrationConfig> = Object.freeze({
  target: "branch",
  strategy: "merge",
  onConflict: "skip",
  requiredChecks: [],
})

/** One teammate's environment in one repository, ready to become a changeset. */
export interface TeamIntegrationCandidate {
  key: string
  taskId: string
  teammateName: string
  logicalRootId: string
  sourceRoot: string
  workspaceId: string
  /** The environment's directory, when known: finds its changeset once the workspace is gone. */
  executionRoot?: string
}

export interface AgentTeamIntegrationDeps {
  host: ScmHost
  /** `keepPersonVerdict`: a person already approved this head; only run its checks. */
  review: (
    changesetId: string,
    options?: { keepPersonVerdict?: boolean }
  ) => Promise<ChangesetReviewResult>
  integrate: (input: IntegrateChangesetsInput) => Promise<IntegrationOutcome>
  /** Current branch of a checkout, or null when HEAD is detached. */
  currentBranch: (sourceRoot: string) => Promise<string | null>
  /** Create `name` at `from` without checking it out; resolves when it exists. */
  createBranch: (sourceRoot: string, name: string, from: string) => Promise<void>
  /** Whether a local branch exists already. */
  branchExists: (sourceRoot: string, name: string) => Promise<boolean>
  /** Drop a layer branch made for a task that then had nothing to land. */
  deleteBranch?: (sourceRoot: string, name: string) => Promise<void>
  signal: AbortSignal
}

/** Why a changeset that could otherwise integrate is waiting. */
export type TeamIntegrationHoldCause =
  /** The prerequisite owes a human approval or a check that has not passed. */
  | "provider_awaiting_approval"
  /** A reviewer asked for changes to the prerequisite. */
  | "provider_changes_requested"
  /** The prerequisite is itself held by one of its own prerequisites. */
  | "provider_held"
  /** The prerequisite's teammate, capture or review failed. */
  | "provider_failed"
  /** The prerequisite's repository could not be integrated (e.g. a detached base). */
  | "provider_blocked"
  /** The prerequisite went to its queue but did not merge (conflict, drop, stale). */
  | "provider_not_merged"
  /**
   * The prerequisite is in another repository and merged a change in this
   * run. Nothing here checks the two together, so a person decides.
   */
  | "provider_changed"
  /**
   * The repository's own `dependsOn` names a repository no root of the run
   * reads, or several do; the edge is not guessed.
   */
  | "dependency_unresolved"
  /** Repositories depend on each other in a cycle; the later one cannot wait for the earlier. */
  | "dependency_cycle"

/** One held changeset and the prerequisite it waits on. */
export interface TeamIntegrationHold {
  key: string
  changesetId: string
  cause: TeamIntegrationHoldCause
  /** The prerequisite waited on; null for `dependency_unresolved`, which has none. */
  provider: {
    /** Candidate key, or null for a teammate that never produced a candidate. */
    key: string | null
    logicalRootId: string | null
    taskId: string
    changesetId: string | null
  } | null
  /** The declaration that did not resolve, for `dependency_unresolved`. */
  dependency?: UnresolvedRepositoryDependency
}

/** Edges `integrateTeamRun` reads besides the task graph. */
export interface TeamIntegrationGraph {
  /**
   * logicalRootId → the logicalRootIds it depends on: repository bindings'
   * `dependsOn` and the repositories' own declarations, unioned.
   */
  repositoryDependencies?: Readonly<Record<string, readonly string[]>>
  /** logicalRootId → its declared dependencies that matched no root, or several. */
  unresolvedDependencies?: Readonly<Record<string, readonly UnresolvedRepositoryDependency[]>>
  /** Tasks whose teammate did not succeed, so they never became candidates. */
  unsuccessfulTasks?: readonly string[]
}

export interface TeamRootIntegrationResult {
  logicalRootId: string
  targetRef: string
  /** Branch this run created to integrate into, when `target` is `branch`. */
  createdBranch: string | null
  outcome: IntegrationOutcome["kind"] | "nothingToIntegrate"
  integrationId: string | null
  resultSha: string | null
  merged: string[]
  conflicted: string[]
  dropped: string[]
  /** Owes a human approval (or depends on one that does). */
  awaitingApproval: string[]
  changesRequested: string[]
  /** Candidates with nothing to capture: the teammate changed nothing. */
  unchanged: string[]
  /** Changesets a person abandoned or rolled back: decided, never integrated here. */
  abandoned: string[]
  /** Candidates whose capture or review failed, with the host's code. */
  failed: Array<{ key: string; reason: string }>
  /** Changesets held for a prerequisite, each with the one it waits on. */
  holds: TeamIntegrationHold[]
  /** The stack's landed layers, bottom first, when the run builds one. */
  layers?: TeamStackLayer[]
  /** Candidates whose layer waits for the one below it to land. */
  waitingForLayer?: string[]
  reason?: string
}

export interface AgentTeamIntegrationResult {
  roots: TeamRootIntegrationResult[]
  /** Every changeset this run captured, by candidate key. */
  changesets: Record<string, string>
}

/** Why a finished run still has work outside its integration target. */
export type TeamIntegrationGapReason =
  /** Everything outside waits for a person to approve a change. */
  | "integration_awaiting_approval"
  /** Something conflicted, failed, was refused, or was sent back. */
  | "integration_blocked"

export interface TeamIntegrationGap {
  reason: TeamIntegrationGapReason
  /** Changes that did not land, across repositories. */
  outstanding: number
  detail: string
}

const APPROVAL_HOLDS: ReadonlySet<TeamIntegrationHoldCause> = new Set([
  "provider_awaiting_approval",
  "provider_held",
  "provider_changed",
  "dependency_unresolved",
  "dependency_cycle",
])

/**
 * What an integration left undone, or null when everything the team produced
 * landed (or changed nothing, or was dropped by a person). A run must not
 * report itself completed while this names a gap.
 */
export function teamIntegrationGap(result: AgentTeamIntegrationResult): TeamIntegrationGap | null {
  let awaiting = 0
  let blocked = 0
  // Never the reason itself: the layer they wait for is counted above.
  let waitingLayers = 0
  const detail: string[] = []
  for (const root of result.roots) {
    const approvalHeld = root.holds.filter((hold) => APPROVAL_HOLDS.has(hold.cause)).length
    const blockedHeld = root.holds.length - approvalHeld
    awaiting += root.awaitingApproval.length - blockedHeld
    const problems =
      blockedHeld +
      root.changesRequested.length +
      root.failed.length +
      root.conflicted.length +
      root.dropped.length
    const refused = ["blocked", "failed", "conflicted"].includes(root.outcome)
    blocked += refused ? Math.max(problems, 1) : problems
    const layersWaiting = root.waitingForLayer?.length ?? 0
    waitingLayers += layersWaiting
    const parts = [
      root.awaitingApproval.length ? `${root.awaitingApproval.length} awaiting approval` : "",
      root.changesRequested.length ? `${root.changesRequested.length} sent back for changes` : "",
      root.conflicted.length ? `${root.conflicted.length} conflicted` : "",
      root.dropped.length ? `${root.dropped.length} dropped by verification` : "",
      root.failed.length
        ? `${root.failed.length} not captured or reviewed (${root.failed.map((f) => f.reason).join(", ")})`
        : "",
      layersWaiting ? `${layersWaiting} waiting for the layer below` : "",
      refused ? `integration ${root.outcome}${root.reason ? `: ${root.reason}` : ""}` : "",
    ].filter(Boolean)
    if (parts.length > 0) detail.push(`${root.logicalRootId}: ${parts.join(", ")}`)
  }
  if (awaiting + blocked === 0) return null
  return {
    reason: blocked > 0 ? "integration_blocked" : "integration_awaiting_approval",
    outstanding: awaiting + blocked + waitingLayers,
    detail: detail.join("; "),
  }
}

/**
 * `agent/<run>/integrated`, suffixed per repository when the run has several.
 *
 * @internal Test seam: exported for its unit tests, not for production callers.
 */
export function integrationBranchName(
  runId: string,
  logicalRootId: string,
  multiRoot: boolean
): string {
  const base = `agent/${sanitizePromotionSegment(runId)}/integrated`
  return multiRoot ? `${base}-${sanitizePromotionSegment(logicalRootId)}` : base
}

const STACK_LAYER_BRANCH = /^agent\/[^/]+\/stack\/(?:[^/]+\/)?(\d{3,})-[^/]+$/

/**
 * `agent/<run>/stack/<position>-<task>`, prefixed per repository when the run
 * has several.
 *
 * @internal Test seam: exported for its unit tests, not for production callers.
 */
export function stackLayerBranchName(
  runId: string,
  logicalRootId: string,
  multiRoot: boolean,
  position: number,
  taskId: string
): string {
  const root = multiRoot ? `${sanitizePromotionSegment(logicalRootId)}/` : ""
  return `agent/${sanitizePromotionSegment(runId)}/stack/${root}${String(position).padStart(3, "0")}-${sanitizePromotionSegment(taskId)}`
}

/** A layer branch's position in its stack, or null for any other branch. */
export function stackLayerPosition(branch: string): number | null {
  const match = STACK_LAYER_BRANCH.exec(branch)
  return match ? Number(match[1]) : null
}

/**
 * Candidates in an order where every task comes after the tasks it depends
 * on. A cycle is not broken here: its members keep their input order and the
 * host's analysis reports the cycle.
 *
 * @internal Test seam: exported for its unit tests, not for production callers.
 */
export function orderByDependencies(
  candidates: readonly TeamIntegrationCandidate[],
  dependencies: Readonly<Record<string, readonly string[]>>
): TeamIntegrationCandidate[] {
  const byTask = new Map<string, TeamIntegrationCandidate[]>()
  for (const candidate of candidates) {
    const list = byTask.get(candidate.taskId) ?? []
    list.push(candidate)
    byTask.set(candidate.taskId, list)
  }
  const ordered: TeamIntegrationCandidate[] = []
  const visited = new Set<string>()
  const visiting = new Set<string>()
  const visit = (taskId: string) => {
    if (visited.has(taskId) || visiting.has(taskId)) return
    visiting.add(taskId)
    for (const dependency of dependencies[taskId] ?? []) {
      if (byTask.has(dependency)) visit(dependency)
    }
    visiting.delete(taskId)
    visited.add(taskId)
    ordered.push(...(byTask.get(taskId) ?? []))
  }
  for (const candidate of candidates) visit(candidate.taskId)
  return ordered
}

/** A person approved exactly this head, and that review of it still stands. */
function approvedByPerson(changeset: AgentChangeset): boolean {
  return (
    changeset.approval?.headSha === changeset.headSha &&
    changeset.review?.headSha === changeset.headSha &&
    changeset.review.verdict === "approve"
  )
}

function isWaiting(result: ChangesetReviewResult): "approval" | "changes" | null {
  const review = result.changeset.review
  if (!review || review.headSha !== result.changeset.headSha) return "approval"
  if (review.verdict === "requestChanges") return "changes"
  if (review.verdict !== "approve") return "approval"
  if (review.requiresHumanApproval && !approvedByPerson(result.changeset)) return "approval"
  const unmet = result.changeset.requiredChecks
    .concat(result.policy?.requiredChecks ?? [])
    .some(
      (profile) =>
        !result.changeset.checks.some(
          (check) =>
            check.profileId === profile &&
            check.headSha === result.changeset.headSha &&
            check.outcome === "passed"
        )
    )
  return unmet ? "approval" : null
}

async function resolveTarget(
  runId: string,
  logicalRootId: string,
  sourceRoot: string,
  multiRoot: boolean,
  config: AgentTeamIntegrationConfig,
  deps: AgentTeamIntegrationDeps
): Promise<{ targetRef: string; createdBranch: string | null } | { refused: string }> {
  if (config.branch) {
    if (!(await deps.branchExists(sourceRoot, config.branch))) return { refused: "branch_missing" }
    return { targetRef: `refs/heads/${config.branch}`, createdBranch: null }
  }
  const current = await deps.currentBranch(sourceRoot)
  if (config.target === "base") {
    if (!current) return { refused: "base_detached" }
    return { targetRef: `refs/heads/${current}`, createdBranch: null }
  }
  const name = integrationBranchName(runId, logicalRootId, multiRoot)
  if (await deps.branchExists(sourceRoot, name)) {
    // A rerun of the same run integrates on top of what it already published.
    return { targetRef: `refs/heads/${name}`, createdBranch: null }
  }
  await deps.createBranch(sourceRoot, name, "HEAD")
  return { targetRef: `refs/heads/${name}`, createdBranch: name }
}

/**
 * Repositories in an order where each comes after the repositories it depends
 * on. A cycle keeps input order; whichever member comes later holds its
 * consumers as `dependency_cycle`.
 */
function orderRoots(
  rootIds: readonly string[],
  edges: ReadonlyMap<string, ReadonlySet<string>>
): string[] {
  const ordered: string[] = []
  const visited = new Set<string>()
  const visiting = new Set<string>()
  const visit = (rootId: string) => {
    if (visited.has(rootId) || visiting.has(rootId)) return
    visiting.add(rootId)
    for (const provider of edges.get(rootId) ?? []) visit(provider)
    visiting.delete(rootId)
    visited.add(rootId)
    ordered.push(rootId)
  }
  for (const rootId of rootIds) visit(rootId)
  return ordered
}

type CandidateState =
  | { kind: "blocked" }
  | { kind: "unchanged" }
  | { kind: "failed" }
  | { kind: "captured"; changesetId: string }

export async function integrateTeamRun(
  runId: string,
  candidates: readonly TeamIntegrationCandidate[],
  dependencies: Readonly<Record<string, readonly string[]>>,
  config: AgentTeamIntegrationConfig,
  deps: AgentTeamIntegrationDeps,
  graph: TeamIntegrationGraph = {}
): Promise<AgentTeamIntegrationResult> {
  const roots = new Map<string, TeamIntegrationCandidate[]>()
  const byTask = new Map<string, TeamIntegrationCandidate[]>()
  for (const candidate of candidates) {
    const list = roots.get(candidate.logicalRootId) ?? []
    list.push(candidate)
    roots.set(candidate.logicalRootId, list)
    byTask.set(candidate.taskId, [...(byTask.get(candidate.taskId) ?? []), candidate])
  }
  const multiRoot = roots.size > 1
  const unsuccessful = new Set(graph.unsuccessfulTasks ?? [])

  // Every prerequisite of a candidate, in any repository: the candidates of
  // the tasks it depends on, and every candidate of the repositories its own
  // repository depends on.
  const providersOf = (candidate: TeamIntegrationCandidate): TeamIntegrationCandidate[] => {
    const providers = new Map<string, TeamIntegrationCandidate>()
    for (const taskId of dependencies[candidate.taskId] ?? []) {
      for (const provider of byTask.get(taskId) ?? []) providers.set(provider.key, provider)
    }
    for (const rootId of graph.repositoryDependencies?.[candidate.logicalRootId] ?? []) {
      if (rootId === candidate.logicalRootId) continue
      for (const provider of roots.get(rootId) ?? []) providers.set(provider.key, provider)
    }
    providers.delete(candidate.key)
    return [...providers.values()]
  }

  const rootEdges = new Map<string, Set<string>>()
  for (const candidate of candidates) {
    for (const provider of providersOf(candidate)) {
      if (provider.logicalRootId === candidate.logicalRootId) continue
      const edges = rootEdges.get(candidate.logicalRootId) ?? new Set<string>()
      edges.add(provider.logicalRootId)
      rootEdges.set(candidate.logicalRootId, edges)
    }
  }

  const changesetByKey: Record<string, string> = {}
  const states = new Map<string, CandidateState>()
  const candidateByChangeset = new Map<string, TeamIntegrationCandidate>()
  const ready = new Set<string>()
  /** Held changesets, and why each one is held itself. */
  const held = new Map<string, "approval" | "changes" | "failed" | "dependency">()
  const merged = new Set<string>()
  const doneRoots = new Set<string>()
  const results = new Map<string, TeamRootIntegrationResult>()
  for (const logicalRootId of roots.keys()) {
    results.set(logicalRootId, {
      logicalRootId,
      targetRef: "",
      createdBranch: null,
      outcome: "nothingToIntegrate",
      integrationId: null,
      resultSha: null,
      merged: [],
      conflicted: [],
      dropped: [],
      awaitingApproval: [],
      changesRequested: [],
      unchanged: [],
      abandoned: [],
      failed: [],
      holds: [],
    })
  }

  /** Why `candidate` must wait for `provider`, or null when it need not. */
  const holdCause = (
    candidate: TeamIntegrationCandidate,
    provider: TeamIntegrationCandidate
  ): TeamIntegrationHoldCause | null => {
    const state = states.get(provider.key)
    if (!state) return "dependency_cycle"
    if (state.kind === "unchanged") return null
    if (state.kind === "failed") return "provider_failed"
    if (state.kind === "blocked") return "provider_blocked"
    const reason = held.get(state.changesetId)
    if (reason === "approval") return "provider_awaiting_approval"
    if (reason === "changes") return "provider_changes_requested"
    if (reason === "failed") return "provider_failed"
    if (reason === "dependency") return "provider_held"
    // Same repository: the queue composes it in order with its prerequisite.
    if (provider.logicalRootId === candidate.logicalRootId) return null
    if (!doneRoots.has(provider.logicalRootId)) return "dependency_cycle"
    return merged.has(state.changesetId) ? "provider_changed" : "provider_not_merged"
  }

  /**
   * The first prerequisite that keeps `candidate` out, or null when none does.
   * `decided`: a person approved this very head, which settles the holds that
   * only wait for a person to look at two repositories together.
   */
  const prerequisiteHold = (
    candidate: TeamIntegrationCandidate,
    decided: boolean
  ): Omit<TeamIntegrationHold, "key" | "changesetId"> | null => {
    const [unresolved] = graph.unresolvedDependencies?.[candidate.logicalRootId] ?? []
    if (unresolved && !decided) {
      return { cause: "dependency_unresolved", provider: null, dependency: unresolved }
    }
    for (const taskId of dependencies[candidate.taskId] ?? []) {
      if (unsuccessful.has(taskId) && !byTask.has(taskId)) {
        return {
          cause: "provider_failed",
          provider: { key: null, logicalRootId: null, taskId, changesetId: null },
        }
      }
    }
    for (const provider of providersOf(candidate)) {
      const cause = holdCause(candidate, provider)
      if (!cause) continue
      if (decided && (cause === "provider_changed" || cause === "dependency_cycle")) continue
      const state = states.get(provider.key)
      return {
        cause,
        provider: {
          key: provider.key,
          logicalRootId: provider.logicalRootId,
          taskId: provider.taskId,
          changesetId: state?.kind === "captured" ? state.changesetId : null,
        },
      }
    }
    return null
  }

  // What earlier legs of this run captured, newest last.
  const earlier = candidates.length > 0 ? await deps.host.listChangesets({ ownerRef: runId }) : []
  const earlierOf = (candidate: TeamIntegrationCandidate): AgentChangeset | undefined =>
    earlier
      .filter(
        (changeset) =>
          changeset.workspaceId === candidate.workspaceId ||
          (candidate.executionRoot !== undefined &&
            changeset.executionRoot === candidate.executionRoot)
      )
      .sort((a, b) => a.createdAt - b.createdAt)
      .at(-1)
  const personApproved = new Set<string>()

  /**
   * One layer per task, each on the layer below it. A layer an earlier leg
   * left unlanded comes first: its branch already starts at the current tip,
   * and nothing went in above it.
   */
  const buildStack = async (
    logicalRootId: string,
    sourceRoot: string,
    ordered: readonly TeamIntegrationCandidate[],
    stack: NonNullable<AgentTeamIntegrationConfig["stack"]>,
    result: TeamRootIntegrationResult,
    integrateBatch: (batch: readonly TeamIntegrationCandidate[], targetRef: string) => Promise<void>
  ): Promise<void> => {
    const layerOf = (changeset: AgentChangeset | undefined): string | null => {
      const branch = changeset?.targetRef.replace(/^refs\/heads\//, "")
      return branch && stackLayerPosition(branch) !== null ? branch : null
    }
    const settled = (candidate: TeamIntegrationCandidate) =>
      ["merged", "abandoned", "rolledBack"].includes(earlierOf(candidate)?.state ?? "")
    const landed = ordered.flatMap((candidate) => {
      const changeset = earlierOf(candidate)
      const branch = layerOf(changeset)
      return changeset?.state === "merged" && branch
        ? [{ taskId: candidate.taskId, changesetId: changeset.changesetId, branch }]
        : []
    })
    landed.sort((a, b) => stackLayerPosition(a.branch)! - stackLayerPosition(b.branch)!)
    const layers: TeamStackLayer[] = [...landed]
    const waiting: string[] = []
    result.layers = layers
    result.waitingForLayer = waiting
    const top = layers.at(-1)
    if (top) result.targetRef = `refs/heads/${top.branch}`

    // Decided by an earlier leg: only read back, nothing is captured.
    await integrateBatch(ordered.filter(settled), result.targetRef)
    const open = ordered.filter((candidate) => !settled(candidate))
    open.sort((a, b) => Number(!layerOf(earlierOf(a))) - Number(!layerOf(earlierOf(b))))
    for (const [index, candidate] of open.entries()) {
      if (deps.signal.aborted) return
      const below = layers.at(-1)
      const name =
        layerOf(earlierOf(candidate)) ??
        stackLayerBranchName(
          runId,
          logicalRootId,
          multiRoot,
          (below ? stackLayerPosition(below.branch)! : 0) + 1,
          candidate.taskId
        )
      const created = !(await deps.branchExists(sourceRoot, name))
      if (created) {
        const from = below?.branch ?? (await stack.startPoint(logicalRootId, sourceRoot))
        await deps.createBranch(sourceRoot, name, from)
      }
      const targetRef = `refs/heads/${name}`
      await integrateBatch([candidate], targetRef)
      const state = states.get(candidate.key)
      if (state?.kind === "unchanged") {
        await deps.deleteBranch?.(sourceRoot, name).catch(() => undefined)
        continue
      }
      if (state?.kind === "captured" && merged.has(state.changesetId)) {
        layers.push({ taskId: candidate.taskId, changesetId: state.changesetId, branch: name })
        result.targetRef = targetRef
        if (created) result.createdBranch ??= name
        continue
      }
      for (const above of open.slice(index + 1)) {
        waiting.push(above.key)
        states.set(above.key, { kind: "blocked" })
      }
      return
    }
  }

  for (const logicalRootId of orderRoots([...roots.keys()], rootEdges)) {
    const rootCandidates = roots.get(logicalRootId) ?? []
    const result = results.get(logicalRootId)!
    const sourceRoot = rootCandidates[0].sourceRoot

    const ordered = orderByDependencies(rootCandidates, dependencies)
    const changesetByTask = new Map<string, string[]>()
    const requiredChecks = new Set(config.requiredChecks)

    /** Capture, review and integrate `batch` into `targetRef`, as one transaction. */
    const integrateBatch = async (
      batch: readonly TeamIntegrationCandidate[],
      targetRef: string
    ): Promise<void> => {
      // ── capture, in dependency order ─────────────────────────────────────────
      // A changeset declares only the prerequisites the host can compose with
      // it: those in its own repository.
      const captured: AgentChangeset[] = []
      for (const candidate of batch) {
        if (deps.signal.aborted) break
        const dependsOn = (dependencies[candidate.taskId] ?? []).flatMap(
          (taskId) => changesetByTask.get(taskId) ?? []
        )
        const previous = earlierOf(candidate)
        if (previous?.state === "merged") {
          changesetByKey[candidate.key] = previous.changesetId
          states.set(candidate.key, { kind: "captured", changesetId: previous.changesetId })
          merged.add(previous.changesetId)
          continue
        }
        if (previous?.state === "abandoned" || previous?.state === "rolledBack") {
          result.abandoned.push(previous.changesetId)
          states.set(candidate.key, { kind: "unchanged" })
          continue
        }
        try {
          const capture = {
            workspaceId: candidate.workspaceId,
            targetRef,
            title: `${candidate.teammateName}: ${candidate.taskId}`,
            dependsOn,
            requiredChecks: config.requiredChecks,
          }
          let changeset = await deps.host.captureChangeset({
            ...capture,
            ...(previous ? { changesetId: previous.changesetId } : {}),
          })
          if (changeset.state === "conflicted" || changeset.state === "failed") {
            // Nothing changed since the queue gave it back, and no review can be
            // recorded on it: try the same content again as a new changeset.
            await deps.host.abandonChangeset(changeset.changesetId)
            changeset = await deps.host.captureChangeset(capture)
          }
          captured.push(changeset)
          if (approvedByPerson(changeset)) personApproved.add(changeset.changesetId)
          changesetByKey[candidate.key] = changeset.changesetId
          candidateByChangeset.set(changeset.changesetId, candidate)
          states.set(candidate.key, { kind: "captured", changesetId: changeset.changesetId })
          changesetByTask.set(candidate.taskId, [
            ...(changesetByTask.get(candidate.taskId) ?? []),
            changeset.changesetId,
          ])
        } catch (error) {
          if (scmErrorCode(error) === "nothing_to_capture") {
            result.unchanged.push(candidate.key)
            states.set(candidate.key, { kind: "unchanged" })
          } else {
            result.failed.push({
              key: candidate.key,
              reason: scmErrorCode(error) ?? "capture_failed",
            })
            states.set(candidate.key, { kind: "failed" })
          }
        }
      }

      // ── review; hold back what owes a person, and what depends on it ─────────
      for (const changeset of captured) {
        let reviewed: ChangesetReviewResult
        try {
          reviewed = await deps.review(
            changeset.changesetId,
            ...(personApproved.has(changeset.changesetId) ? [{ keepPersonVerdict: true }] : [])
          )
        } catch (error) {
          result.failed.push({
            key: candidateByChangeset.get(changeset.changesetId)?.key ?? changeset.changesetId,
            reason: scmErrorCode(error) ?? "review_failed",
          })
          held.set(changeset.changesetId, "failed")
          continue
        }
        for (const profile of requiredChecksFor(reviewed.changeset, reviewed.policy))
          requiredChecks.add(profile)
        const waiting = isWaiting(reviewed)
        if (waiting === "changes") {
          result.changesRequested.push(changeset.changesetId)
          held.set(changeset.changesetId, "changes")
        } else if (waiting === "approval") {
          result.awaitingApproval.push(changeset.changesetId)
          held.set(changeset.changesetId, "approval")
        } else {
          ready.add(changeset.changesetId)
        }
      }
      // Anything whose prerequisite is not going in waits with it, until no
      // more changes: a hold can make another changeset's prerequisite held.
      let changed = true
      while (changed) {
        changed = false
        for (const changeset of captured) {
          if (!ready.has(changeset.changesetId)) continue
          const candidate = candidateByChangeset.get(changeset.changesetId)!
          const hold = prerequisiteHold(candidate, personApproved.has(changeset.changesetId))
          if (!hold) continue
          ready.delete(changeset.changesetId)
          held.set(changeset.changesetId, "dependency")
          result.awaitingApproval.push(changeset.changesetId)
          result.holds.push({ key: candidate.key, changesetId: changeset.changesetId, ...hold })
          changed = true
        }
      }

      const integrable = captured
        .filter((changeset) => ready.has(changeset.changesetId))
        .map((c) => c.changesetId)
      if (integrable.length === 0 || deps.signal.aborted) return

      const outcome = await deps.integrate({
        changesetIds: integrable,
        targetRef,
        strategy: config.strategy,
        onConflict: config.onConflict,
        requiredChecks: [...requiredChecks],
        signal: deps.signal,
      })
      result.outcome = outcome.kind
      result.integrationId = outcome.run?.integrationId ?? null
      result.resultSha = outcome.run?.resultSha ?? null
      result.dropped.push(...outcome.dropped)
      if (outcome.reason) result.reason = outcome.reason
      for (const item of outcome.run?.items ?? []) {
        if (
          outcome.kind === "published" &&
          (item.outcome === "merged" || item.outcome === "rerereResolved")
        ) {
          result.merged.push(item.changesetId)
          merged.add(item.changesetId)
        }
        if (item.outcome === "conflicted") result.conflicted.push(item.changesetId)
      }
    }

    if (config.stack) {
      await buildStack(logicalRootId, sourceRoot, ordered, config.stack, result, integrateBatch)
      doneRoots.add(logicalRootId)
      continue
    }

    const target = await resolveTarget(runId, logicalRootId, sourceRoot, multiRoot, config, deps)
    if ("refused" in target) {
      result.outcome = "blocked"
      result.reason = target.refused
      for (const candidate of rootCandidates) states.set(candidate.key, { kind: "blocked" })
      doneRoots.add(logicalRootId)
      continue
    }
    result.targetRef = target.targetRef
    result.createdBranch = target.createdBranch
    await integrateBatch(ordered, target.targetRef)
    doneRoots.add(logicalRootId)
  }

  return {
    roots: [...roots.keys()].map((logicalRootId) => results.get(logicalRootId)!),
    changesets: changesetByKey,
  }
}
