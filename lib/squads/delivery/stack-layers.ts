/**
 * The branches a run's stacked pull requests are made of.
 *
 * A managed workspace is detached, so nothing a teammate does leaves a branch
 * behind. A Squad with stacked delivery on therefore integrates each task onto
 * a layer of its own (`integrateTeamRun`'s `stack`), and the child run that did
 * the task is told which branch carries it: that is what
 * `prepareAndPublishGithubStack` reads its layers from.
 */

import type { AgentTeam } from "@cognia/plugin-contract/types/agent/agent-team"
import type { AgentTeamChildRun } from "@cognia/plugin-contract/types/agent/agent-team-runtime"
import type { GitBranch } from "@cognia/plugin-contract/types/git/index"
import type { ResolvedTeamRepo } from "@/lib/github/repository-access"
import type { AgentTeamIntegrationResult } from "../workspace/integrate-team-run"

export interface StackStartPointDeps {
  resolveRepo: (path: string) => Promise<Pick<ResolvedTeamRepo, "remote" | "defaultBranch"> | null>
  branches: (path: string) => Promise<Pick<GitBranch, "name" | "isRemote">[]>
}

async function defaultStartPointDeps(): Promise<StackStartPointDeps> {
  const [{ createResolveTeamRepo }, { gitBranches }] = await Promise.all([
    import("@/lib/github/repository-access"),
    import("@/lib/git/commands"),
  ])
  return { resolveRepo: createResolveTeamRepo(), branches: gitBranches }
}

/**
 * Where a repository's bottom layer starts: the base its pull request opens
 * against, as the remote has it, so the pull request shows the team's work
 * and not what the local trunk is missing. A repository without that ref
 * starts from what is checked out.
 */
export async function stackStartPoint(
  team: Pick<AgentTeam, "config">,
  logicalRootId: string,
  sourceRoot: string,
  deps?: StackStartPointDeps
): Promise<string> {
  const { resolveRepo, branches } = deps ?? (await defaultStartPointDeps())
  const binding = team.config.repositories?.find((repository) => repository.id === logicalRootId)
  const resolved = await resolveRepo(sourceRoot)
  const base = binding?.baseBranch ?? resolved?.defaultBranch
  if (!base) return "HEAD"
  const known = await branches(sourceRoot)
  const remote = `${resolved?.remote ?? "origin"}/${base}`
  if (known.some((branch) => branch.isRemote && branch.name === remote)) return remote
  return known.some((branch) => !branch.isRemote && branch.name === base) ? base : "HEAD"
}

export interface RecordStackLayersDeps {
  listChildren: (runId: string) => Promise<AgentTeamChildRun[]>
  updateChild: (id: string, patch: { branch: string; updatedAt: number }) => Promise<unknown>
  now: () => number
}

async function defaultRecordDeps(): Promise<RecordStackLayersDeps> {
  const { listAgentTeamChildRuns, updateAgentTeamChildRun } =
    await import("@/lib/db/agent-team-runtime")
  return {
    listChildren: listAgentTeamChildRuns,
    updateChild: updateAgentTeamChildRun,
    now: Date.now,
  }
}

/**
 * Name each landed layer's branch on the child run that did its task.
 * Returns the layers no child run answers for: a task that also changed a
 * repository it was not dispatched to, whose layer no pull request can carry.
 */
export async function recordStackLayers(
  runId: string,
  integration: AgentTeamIntegrationResult,
  deps?: RecordStackLayersDeps
): Promise<string[]> {
  const layers = integration.roots.flatMap((root) =>
    (root.layers ?? []).map((layer) => ({ ...layer, repositoryId: root.logicalRootId }))
  )
  if (layers.length === 0) return []
  const { listChildren, updateChild, now } = deps ?? (await defaultRecordDeps())
  const children = await listChildren(runId)
  const unclaimed: string[] = []
  for (const layer of layers) {
    const child = children
      .filter(
        (candidate) =>
          candidate.taskId === layer.taskId &&
          candidate.repositoryId === layer.repositoryId &&
          candidate.status === "completed"
      )
      .sort((a, b) => a.createdAt - b.createdAt)
      .at(-1)
    if (!child) unclaimed.push(layer.branch)
    else if (child.branch !== layer.branch)
      await updateChild(child.id, { branch: layer.branch, updatedAt: now() })
  }
  return unclaimed
}
