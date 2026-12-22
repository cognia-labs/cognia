/**
 * Watching the stacked pull requests a Squad published.
 *
 * One watcher per app process, started with the Squad runtime. It follows
 * every open layer of a Squad with PR feedback on: a stack published while it
 * runs, one published before a restart, and the ones a Squad already had when
 * its setting is turned on. Each observation is written to the team's PR rows,
 * which the member list shows, and feedback is handed to
 * {@link reworkLayer}. It polls, like the thread watcher in
 * `lib/project-coordinator/pr-watch.ts`: nothing outside can reach a desktop.
 */

import type { AgentTeam } from "@cognia/plugin-contract/types/agent/agent-team"
import type {
  AgentTeamChildRun,
  AgentTeamDeliveryGraph,
  AgentTeamDeliveryNode,
} from "@cognia/plugin-contract/types/agent/agent-team-runtime"
import { isRepositoryComment } from "@cognia/github-bot-kit"
import { getDb } from "@/lib/db/schema"
import {
  getTeamPrObservation,
  recordTeamPrObservation,
  teamPrObservationId,
  type TeamPrObservationRow,
  type TeamPrRework,
} from "@/lib/db/team-pr-observations"
import type { GithubHost } from "@/lib/github/host"
import { fetchPrObservation } from "@/lib/github/pr-observe/fetch"
import type { OctokitLike, PrObservation } from "@/lib/github/pr-observe/types"
import {
  createResolveOctokit,
  createResolveTeamRepo,
  type ResolvedTeamRepo,
} from "@/lib/github/repository-access"
import { bindingRef } from "./binding"
import { derivePrStatus } from "./derive-status"
import {
  createRealPrFeedbackTimers,
  PrFeedbackController,
  type PrFeedbackDeps,
  type PrObservationRecord,
} from "./observer"
import type { PrReactionSignature } from "./reactions"
import {
  defaultStackReworkDeps,
  reworkLayer,
  settleLayerRework,
  stackFeedbackOn,
  type StackPrBinding,
  type StackReworkDeps,
} from "./stack-rework"

export const STACK_PR_POLL_INTERVAL_MS = 60_000

/**
 * Whether what the last reworks were about is settled, so the attempt count
 * starts over. Checks have to pass: right after a push there are none yet, and
 * counting that as settled would let a failing pull request be reworked for
 * ever.
 */
function reworkSettled(rework: TeamPrRework, observation: PrObservation): boolean {
  if (rework.category === "conflict")
    return !observation.mergeability.conflict && observation.mergeability.mergeable
  return observation.ci.summary === "passing" && !observation.mergeability.conflict
}

/**
 * Only the repository's own people send a Squad back to work: on a public
 * repository anybody can comment on a pull request.
 */
function fromRepositoryPeople(observation: PrObservation): PrObservation {
  const threads = observation.review.threads.flatMap((thread) => {
    const comments = thread.comments.filter(isRepositoryComment)
    return comments.length > 0 ? [{ ...thread, comments }] : []
  })
  return { ...observation, review: { ...observation.review, threads } }
}

export interface StackPrWatchDeps {
  getTeam: (teamId: string) => AgentTeam | undefined
  /** Calls back whenever a Squad may have changed; returns the unsubscribe. */
  onTeamsChanged: (listener: (teams: Readonly<Record<string, AgentTeam>>) => void) => () => void
  resolveRepo: (path: string) => Promise<ResolvedTeamRepo | null>
  resolveOctokit: (repo: string, host?: GithubHost) => Promise<OctokitLike | null>
  fetch: typeof fetchPrObservation
  rework: () => Promise<StackReworkDeps>
  timers: Pick<PrFeedbackDeps, "now" | "setTimer" | "clearTimer">
  pollIntervalMs: number
  onError: (binding: StackPrBinding, error: unknown) => void
}

async function defaultDeps(): Promise<StackPrWatchDeps> {
  const { useAgentTeamStore } = await import("@/stores/squads/agent-team-store/store")
  return {
    getTeam: (teamId) => useAgentTeamStore.getState().teams[teamId],
    onTeamsChanged: (listener) =>
      useAgentTeamStore.subscribe((state, previous) => {
        if (state.teams !== previous.teams) listener(state.teams)
      }),
    resolveRepo: createResolveTeamRepo(),
    resolveOctokit: createResolveOctokit(),
    fetch: fetchPrObservation,
    rework: defaultStackReworkDeps,
    timers: createRealPrFeedbackTimers(),
    pollIntervalMs: STACK_PR_POLL_INTERVAL_MS,
    onError: (binding, error) =>
      console.warn("stacked PR watch failed", { branch: binding.branch, error }),
  }
}

/** Feedback was turned off, or the layer is gone: the poll has nothing to do. */
class WatchEnded extends Error {}

export class StackPrWatch {
  private readonly bindings = new Map<string, StackPrBinding>()
  private readonly octokits = new Map<string, OctokitLike>()
  private readonly latest = new Map<string, PrObservation>()
  private readonly controller: PrFeedbackController<StackPrBinding>
  private readonly unsubscribe: () => void
  private readonly on = new Set<string>()
  private rework: Promise<StackReworkDeps> | undefined
  private disposed = false

  constructor(private readonly deps: StackPrWatchDeps) {
    this.controller = new PrFeedbackController<StackPrBinding>({
      identify: (binding) => ({ key: binding.nodeId, recipient: binding.nodeId }),
      ...deps.timers,
      pollIntervalMs: deps.pollIntervalMs,
      // `reworkLayer` counts attempts itself, and tells a person when it stops.
      reviewMaxNudge: 0,
      fetch: (binding, previous) => this.observe(binding, previous),
      persist: (record) => this.persist(record),
      loadSignature: async (binding) =>
        (await getTeamPrObservation(this.rowId(binding)))?.lastNudgeSignature,
      deliver: async (binding, nudge) => {
        const observation = this.latest.get(binding.nodeId)
        if (!observation) return false
        const row = await this.write(binding, observation)
        return reworkLayer(binding, nudge, row, await this.reworkDeps())
      },
      onError: (binding, error) => {
        if (!(error instanceof WatchEnded)) deps.onError(binding, error)
      },
    })
    this.unsubscribe = deps.onTeamsChanged((teams) => this.teamsChanged(teams))
  }

  tracked(): string[] {
    return [...this.bindings.keys()]
  }

  dispose(): void {
    this.disposed = true
    this.unsubscribe()
    this.controller.dispose()
    this.bindings.clear()
  }

  /** Follow every published stack that is not merged yet. */
  async restore(): Promise<void> {
    const graphs = await getDb().agentTeamDeliveryGraphs.toArray()
    for (const graph of graphs) await this.trackGraph(graph)
  }

  async trackRun(runId: string): Promise<void> {
    const graph = await getDb().agentTeamDeliveryGraphs.where("runId").equals(runId).first()
    if (graph) await this.trackGraph(graph)
  }

  private teamsChanged(teams: Readonly<Record<string, AgentTeam>>): void {
    let turnedOn = false
    for (const team of Object.values(teams)) {
      if (!stackFeedbackOn(team)) this.on.delete(team.id)
      else if (!this.on.has(team.id)) {
        this.on.add(team.id)
        turnedOn = true
      }
    }
    if (turnedOn)
      void this.restore().catch((error) => console.warn("stacked PR watch failed", { error }))
  }

  private async trackGraph(graph: AgentTeamDeliveryGraph): Promise<void> {
    if (this.disposed || graph.status === "draft" || graph.status === "completed") return
    const db = getDb()
    const run = await db.agentTeamRuns.get(graph.runId)
    const team = run && this.deps.getTeam(run.teamId)
    if (!team || !stackFeedbackOn(team)) return
    this.on.add(team.id)
    const [nodes, children] = await Promise.all([
      db.agentTeamDeliveryNodes.where("graphId").equals(graph.id).sortBy("order"),
      db.agentTeamChildRuns.where("runId").equals(graph.runId).toArray(),
    ])
    for (const node of nodes) {
      if (node.status === "merged" || node.status === "cancelled") continue
      if (node.pullRequestNumber === undefined || this.bindings.has(node.id)) continue
      const child = children.find((candidate) => `delivery:${candidate.id}` === node.id)
      const binding = child && (await this.bindingFor(team, node, child))
      if (!binding || this.disposed || this.bindings.has(node.id)) continue
      this.bindings.set(node.id, binding)
      this.controller.track(binding)
    }
  }

  private async bindingFor(
    team: AgentTeam,
    node: AgentTeamDeliveryNode,
    child: AgentTeamChildRun
  ): Promise<StackPrBinding | null> {
    const repositoryRoot = team.config.repositories?.length
      ? team.config.repositories.find((repository) => repository.id === node.repositoryId)?.path
      : team.config.workingDir
    if (!repositoryRoot) return null
    const repo = await this.deps.resolveRepo(repositoryRoot)
    if (!repo) return null
    const octokit = await this.deps.resolveOctokit(repo.fullName, repo.host)
    if (!octokit) return null
    this.octokits.set(node.id, octokit)
    return {
      runId: node.runId,
      teamId: team.id,
      memberId: child.teammateId,
      taskId: child.taskId,
      nodeId: node.id,
      graphId: node.graphId,
      repositoryId: node.repositoryId,
      repositoryRoot,
      remote: repo.remote ?? "origin",
      baseBranch: node.baseBranch,
      bottom: node.order === 0,
      repo: repo.fullName,
      branch: node.branch,
      ...(node.pullRequestNumber !== undefined ? { prNumber: node.pullRequestNumber } : {}),
      ...(node.pullRequestUrl ? { prUrl: node.pullRequestUrl } : {}),
    }
  }

  private reworkDeps(): Promise<StackReworkDeps> {
    this.rework ??= this.deps.rework().catch((error) => {
      this.rework = undefined
      throw error
    })
    return this.rework
  }

  private rowId(binding: StackPrBinding): string {
    return teamPrObservationId(binding.runId, binding.prUrl ?? binding.branch)
  }

  private async observe(
    binding: StackPrBinding,
    previous: PrObservation | undefined
  ): Promise<PrObservation> {
    // A rework that ended is finished even when feedback was turned off since.
    await settleLayerRework(binding, this.rowId(binding), await this.reworkDeps())
    if (!stackFeedbackOn(this.deps.getTeam(binding.teamId))) {
      this.untrack(binding)
      throw new WatchEnded()
    }
    const octokit = this.octokits.get(binding.nodeId)
    if (!octokit) throw new Error(`No GitHub client for ${binding.repo}`)
    const fetched = await this.deps.fetch(
      octokit,
      binding.repo,
      bindingRef(binding),
      previous,
      this.deps.timers.now()
    )
    const observation = fromRepositoryPeople(fetched)
    if (observation.fetched) this.latest.set(binding.nodeId, observation)
    return observation
  }

  private untrack(binding: StackPrBinding): void {
    this.bindings.delete(binding.nodeId)
    this.latest.delete(binding.nodeId)
    this.octokits.delete(binding.nodeId)
    this.controller.untrack(binding)
  }

  private async write(
    binding: StackPrBinding,
    observation: PrObservation,
    signature?: PrReactionSignature
  ): Promise<TeamPrObservationRow> {
    const id = this.rowId(binding)
    const known = await getTeamPrObservation(id)
    const derivedStatus = derivePrStatus(observation)
    const rework = known?.rework
      ? { ...known.rework, ...(reworkSettled(known.rework, observation) ? { attempts: 0 } : {}) }
      : undefined
    const row: TeamPrObservationRow = {
      id,
      runId: binding.runId,
      teamId: binding.teamId,
      teammateId: binding.memberId,
      taskId: binding.taskId,
      prUrl: binding.prUrl ?? observation.pr.url,
      branch: binding.branch,
      repo: binding.repo,
      facts: observation,
      derivedStatus,
      lastNudgeSignature: signature ?? known?.lastNudgeSignature ?? {},
      ...(rework ? { rework } : {}),
      observedAt: observation.observedAt,
      updatedAt: observation.observedAt,
    }
    await recordTeamPrObservation(row)
    return row
  }

  private async persist(record: PrObservationRecord<StackPrBinding>): Promise<void> {
    await this.write(record.binding, record.observation, record.signature)
    if (record.observation.pr.merged || record.observation.pr.closed)
      queueMicrotask(() => this.untrack(record.binding))
  }
}

let shared: StackPrWatch | undefined
let generation = 0

/** Start watching with the Squad runtime; returns the stop. */
export function startStackPrWatch(): () => void {
  const mine = ++generation
  shared?.dispose()
  shared = undefined
  void defaultDeps()
    .then(async (deps) => {
      if (mine !== generation) return
      shared = new StackPrWatch(deps)
      await shared.restore()
    })
    .catch((error) => console.warn("stacked PR watch failed", { error }))
  return () => {
    if (mine !== generation) return
    generation += 1
    shared?.dispose()
    shared = undefined
  }
}

/** Follow a stack that was just published. Without a watcher nothing happens. */
export async function watchPublishedStack(runId: string): Promise<void> {
  await shared?.trackRun(runId)
}
