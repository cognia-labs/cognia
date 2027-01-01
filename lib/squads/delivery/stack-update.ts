/**
 * Bringing a published stack's pull requests up to date with a reworked layer.
 *
 * A rework lands on the layer's own branch, which leaves every layer above it
 * behind. They are restacked first, then all moved branches are pushed at
 * once, so nobody reviews an upper pull request that shows the rework as its
 * own change. The outbound policy is asked before anything is pushed
 * (ADR-0239), exactly as for the first publish.
 *
 * A layer that cannot be restacked without a person stays where it was, and so
 * does everything above it; the reworked layer's own pull request is still
 * updated.
 */

import type { AgentTeam } from "@cognia/plugin-contract/types/agent/agent-team"
import type { AgentTeamDeliveryNode } from "@cognia/plugin-contract/types/agent/agent-team-runtime"
import type { GitStackLayerState } from "@cognia/plugin-contract/types/git/index"

import { getDb } from "@/lib/db/schema"
import type { HeldIntegrationJobPush } from "@/lib/integrations/outbound-hold"
import type { RestackStackInput, RestackStackResult } from "@/lib/stack/restack"
import type { ResolvedTeamRepoLike, planStackWrite } from "./github-delivery-adapter"

export type StackUpdateResult =
  /** Pushed. `stuck` names a layer above that needs a person to restack it. */
  | { status: "published"; branches: string[]; stuck?: { branch: string; detail: string } }
  /** The layer is what its pull request already shows. */
  | { status: "unchanged" }
  /** A person has to approve the push, and has been asked. */
  | { status: "held" }
  /** A person refused to write to this repository for the current request. */
  | { status: "refused" }

export interface StackUpdateInput {
  team: AgentTeam
  runId: string
  nodeId: string
  /** The repository binding's checkout. */
  repositoryRoot: string
  decidedBy?: { by: "run" } | { by: "person"; forRequest?: boolean }
  /** Told how a held push a person answered ended. */
  onSettled?: (result: StackUpdateResult | { status: "failed"; error: unknown }) => Promise<void>
}

export interface StackUpdateDeps {
  resolveRepo: (path: string) => Promise<ResolvedTeamRepoLike | null>
  validate: (repositoryRoot: string, branches: string[]) => Promise<GitStackLayerState[]>
  restack: (input: RestackStackInput) => Promise<RestackStackResult>
  push: (
    repositoryRoot: string,
    remote: string,
    branches: string[],
    expectedHeads: Record<string, string>
  ) => Promise<unknown>
  plan: typeof planStackWrite
  pushHold: (hold: HeldIntegrationJobPush) => Promise<void>
  isHeld: (jobId: string) => boolean
  recordRefusal: (
    input: Pick<StackUpdateInput, "team" | "runId">,
    targets: Awaited<ReturnType<typeof planStackWrite>>["targets"]
  ) => Promise<void>
  now: () => number
}

async function defaultDeps(): Promise<StackUpdateDeps> {
  const [
    { createResolveTeamRepo },
    { gitStackPush, gitStackValidate },
    { restackStack },
    { planStackWrite: plan, recordStackRefusal },
    { isHeldIntegrationJobPushed, pushHeldIntegrationJob },
  ] = await Promise.all([
    import("@/lib/github/repository-access"),
    import("@/lib/git/commands"),
    import("@/lib/stack/restack"),
    import("./github-delivery-adapter"),
    import("@/lib/integrations/outbound-hold"),
  ])
  return {
    resolveRepo: createResolveTeamRepo(),
    validate: gitStackValidate,
    restack: (input) => restackStack(input),
    push: gitStackPush,
    plan,
    pushHold: pushHeldIntegrationJob,
    isHeld: isHeldIntegrationJobPushed,
    recordRefusal: recordStackRefusal,
    now: Date.now,
  }
}

/** What a held update is pushed as, one per layer. */
export function stackUpdateHoldId(nodeId: string): string {
  return `team-delivery-update:${nodeId}`
}

/** The layer and the open ones above it in its repository, bottom first. */
async function layerAndAbove(nodeId: string): Promise<AgentTeamDeliveryNode[]> {
  const db = getDb()
  const node = await db.agentTeamDeliveryNodes.get(nodeId)
  if (!node) throw new Error(`Unknown delivery layer: ${nodeId}`)
  const nodes = await db.agentTeamDeliveryNodes
    .where("graphId")
    .equals(node.graphId)
    .sortBy("order")
  return nodes.filter(
    (candidate) =>
      candidate.repositoryId === node.repositoryId &&
      candidate.order >= node.order &&
      candidate.status !== "merged" &&
      candidate.pullRequestNumber !== undefined
  )
}

export async function publishStackUpdate(
  input: StackUpdateInput,
  overrides?: Partial<StackUpdateDeps>
): Promise<StackUpdateResult> {
  const deps = { ...(await defaultDeps()), ...overrides }
  const { team, runId, repositoryRoot } = input
  const nodes = await layerAndAbove(input.nodeId)
  const [layer, ...above] = nodes
  if (!layer) return { status: "unchanged" }
  const branches = nodes.map((node) => node.branch)
  const heads = async () =>
    new Map((await deps.validate(repositoryRoot, branches)).map((s) => [s.branch, s.head]))
  const moved = (current: ReadonlyMap<string, string | null>) =>
    nodes.filter((node) => {
      const head = current.get(node.branch)
      return head !== undefined && head !== null && head !== node.headSha
    })

  const before = await heads()
  if (!before.get(layer.branch)) throw new Error(`Branch ${layer.branch} no longer exists`)
  if (moved(before).length === 0) return { status: "unchanged" }

  const repo = await deps.resolveRepo(repositoryRoot)
  if (!repo?.remote || repo.pushMismatch)
    throw new Error("The repository has no GitHub remote to push to")
  const { decision, targets } = await deps.plan({
    team,
    runId,
    bindings: [
      {
        id: layer.repositoryId,
        path: repositoryRoot,
        fullName: repo.fullName,
        ...(repo.host ? { host: repo.host.id } : {}),
      },
    ],
    decidedBy: input.decidedBy ?? { by: "run" },
  })
  if (decision.action === "deny") return { status: "refused" }
  if (decision.action === "park") {
    const jobId = stackUpdateHoldId(layer.id)
    if (deps.isHeld(jobId)) return { status: "held" }
    void deps
      .pushHold({
        jobId,
        sessionId: `agent-team-run:${runId}`,
        toolName: "agent_team__publish_stack",
        label: `${team.name}: update pull request #${layer.pullRequestNumber}`,
        origin: "agent-team",
        review: decision.review,
        onAnswer: async (answer) => {
          if (answer.kind === "denied") {
            await deps.recordRefusal({ team, runId }, targets)
            await input.onSettled?.({ status: "refused" })
            return
          }
          try {
            const result = await publishStackUpdate(
              {
                ...input,
                decidedBy: { by: "person", ...(answer.forRequest ? { forRequest: true } : {}) },
              },
              overrides
            )
            await input.onSettled?.(result)
          } catch (error) {
            await input.onSettled?.({ status: "failed", error })
          }
        },
      })
      .catch(() => undefined)
    return { status: "held" }
  }

  let stuck: { branch: string; detail: string } | undefined
  if (above.length > 0) {
    try {
      const outcome = await deps.restack({
        stack: {
          id: layer.graphId,
          repositoryRoot,
          trunk: layer.branch,
          model: "branchPerLayer",
          layers: above.map((node, order) => ({
            id: node.id,
            branch: node.branch,
            title: node.title,
            order,
          })),
        },
      })
      if (outcome.status === "conflict") {
        stuck = { branch: outcome.branch, detail: `conflict left in ${outcome.worktree}` }
      } else if (outcome.status === "refused") {
        stuck = { branch: above[0]!.branch, detail: `needs ${outcome.verdict.remedy}` }
      }
    } catch (error) {
      stuck = {
        branch: above[0]!.branch,
        detail: error instanceof Error ? error.message : String(error),
      }
    }
  }

  const after = await heads()
  const publish = moved(after)
  await deps.push(
    repositoryRoot,
    repo.remote,
    publish.map((node) => node.branch),
    // What is recorded as pushed below has to be what was pushed.
    Object.fromEntries(publish.map((node) => [node.branch, after.get(node.branch) ?? ""]))
  )
  await recordPushedHeads(publish, after, deps.now())
  return {
    status: "published",
    branches: publish.map((node) => node.branch),
    ...(stuck ? { stuck } : {}),
  }
}

/** The pull requests show new commits: what a person approved is not them. */
async function recordPushedHeads(
  nodes: readonly AgentTeamDeliveryNode[],
  heads: ReadonlyMap<string, string | null>,
  at: number
): Promise<void> {
  const db = getDb()
  await db.transaction("rw", [db.agentTeamDeliveryGraphs, db.agentTeamDeliveryNodes], async () => {
    for (const node of nodes) {
      await db.agentTeamDeliveryNodes.update(node.id, {
        headSha: heads.get(node.branch) ?? undefined,
        approvedHeadSha: undefined,
        status: "ci_pending",
        error: undefined,
        updatedAt: at,
      })
    }
    const graphId = nodes[0]?.graphId
    if (graphId)
      await db.agentTeamDeliveryGraphs.update(graphId, {
        status: "running",
        approvedAt: undefined,
        updatedAt: at,
      })
  })
}
