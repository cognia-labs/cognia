import type { AgentTeam } from "@cognia/plugin-contract/types/agent/agent-team"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import type { HeldIntegrationJobPush } from "@/lib/integrations/outbound-hold"
import type { RestackStackResult } from "@/lib/stack/restack"
import { createDeliveryGraphService } from "./delivery-graph"
import { publishStackUpdate, stackUpdateHoldId, type StackUpdateDeps } from "./stack-update"

jest.setTimeout(30_000)
const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
beforeEach(fixture.restore)
afterAll(fixture.dispose)

const team = { id: "team-1", name: "Team", config: { workingDir: "/repo" } } as AgentTeam
const input = { team, runId: "run-1", nodeId: "layer-a", repositoryRoot: "/repo" }

/** A published stack of three, whose first layer moved to `a2`. */
async function setup(over: Partial<StackUpdateDeps> = {}) {
  await createDeliveryGraphService({}).create({
    id: "graph-1",
    runId: "run-1",
    repositories: [
      {
        repositoryId: "primary",
        baseBranch: "main",
        layers: ["a", "b", "c"].map((branch) => ({
          id: `layer-${branch}`,
          branch,
          title: branch.toUpperCase(),
        })),
      },
    ],
  })
  const db = getDb()
  await db.agentTeamDeliveryGraphs.update("graph-1", { status: "awaiting_approval", approvedAt: 5 })
  for (const [index, branch] of ["a", "b", "c"].entries())
    await db.agentTeamDeliveryNodes.update(`layer-${branch}`, {
      pullRequestNumber: index + 1,
      headSha: `${branch}1`,
      approvedHeadSha: `${branch}1`,
      status: "approved",
    } as never)
  const heads: Record<string, string | null> = { a: "a2", b: "b1", c: "c1" }
  const order: string[] = []
  const deps = {
    resolveRepo: async () => ({
      fullName: "acme/repo",
      defaultBranch: "main",
      defaultBranchExists: true,
      remote: "upstream",
    }),
    validate: async (_root: string, branches: string[]) =>
      branches.map((branch) => ({
        branch,
        parent: null,
        head: heads[branch] ?? null,
        containsParent: true,
        checkedOutIn: null,
      })),
    restack: jest.fn(async () => {
      order.push("restack")
      heads.b = "b2"
      heads.c = "c2"
      return { status: "restacked", updates: [] } as unknown as RestackStackResult
    }),
    push: jest.fn(
      async (
        _root: string,
        _remote: string,
        _branches: string[],
        _expectedHeads: Record<string, string>
      ) => {
        order.push("push")
      }
    ),
    plan: jest.fn(async () => ({
      decision: { action: "allow" },
      targets: [],
    })) as unknown as jest.MockedFunction<StackUpdateDeps["plan"]>,
    pushHold: jest.fn(async (_hold: HeldIntegrationJobPush) => {}),
    isHeld: () => false,
    recordRefusal: jest.fn(async () => {}),
    now: () => 50,
  } satisfies StackUpdateDeps
  Object.assign(deps, over)
  return { deps, heads, order }
}

const node = (id: string) => getDb().agentTeamDeliveryNodes.get(id)
const park = (async () => ({
  decision: { action: "park", review: { enforced: true } },
  targets: [{ recipient: "github:acme/repo" }],
})) as unknown as StackUpdateDeps["plan"]

describe("publishStackUpdate (R08)", () => {
  it("restacks what is above, then pushes every moved branch at once", async () => {
    const { deps, order } = await setup()
    await expect(publishStackUpdate(input, deps)).resolves.toEqual({
      status: "published",
      branches: ["a", "b", "c"],
    })
    expect(order).toEqual(["restack", "push"])
    expect(deps.restack).toHaveBeenCalledWith({
      stack: expect.objectContaining({
        trunk: "a",
        layers: [
          expect.objectContaining({ branch: "b", order: 0 }),
          expect.objectContaining({ branch: "c", order: 1 }),
        ],
      }),
    })
    expect(deps.push.mock.calls).toEqual([
      ["/repo", "upstream", ["a", "b", "c"], { a: "a2", b: "b2", c: "c2" }],
    ])
    // Nobody approved these commits.
    expect(await node("layer-b")).toMatchObject({ headSha: "b2", status: "ci_pending" })
    expect((await node("layer-b"))?.approvedHeadSha).toBeUndefined()
    const graph = await getDb().agentTeamDeliveryGraphs.get("graph-1")
    expect(graph?.status).toBe("running")
    expect(graph?.approvedAt).toBeUndefined()
  })

  it("pushes the top layer without a restack, and leaves the ones below alone", async () => {
    const { deps, heads } = await setup()
    heads.a = "a1"
    heads.c = "c9"
    await expect(publishStackUpdate({ ...input, nodeId: "layer-c" }, deps)).resolves.toEqual({
      status: "published",
      branches: ["c"],
    })
    expect(deps.restack).not.toHaveBeenCalled()
    expect((await node("layer-a"))?.headSha).toBe("a1")
  })

  it("asks and pushes nothing when no branch moved", async () => {
    const { deps, heads } = await setup()
    heads.a = "a1"
    await expect(publishStackUpdate(input, deps)).resolves.toEqual({ status: "unchanged" })
    expect(deps.plan).not.toHaveBeenCalled()
    expect(deps.push).not.toHaveBeenCalled()
  })

  it.each([
    [{ status: "conflict", branch: "b", worktree: "/tmp/w" }, "conflict left in /tmp/w"],
    [{ status: "refused", verdict: { remedy: "commit" } }, "needs commit"],
    [new Error("git broke"), "git broke"],
  ])("still updates the reworked layer when one above is stuck: %o", async (outcome, detail) => {
    const { deps } = await setup({
      restack: jest.fn(async () => {
        if (outcome instanceof Error) throw outcome
        return outcome as unknown as RestackStackResult
      }),
    })
    await expect(publishStackUpdate(input, deps)).resolves.toEqual({
      status: "published",
      branches: ["a"],
      stuck: { branch: "b", detail },
    })
  })

  it("asks before pushing, once, and finishes on the person's approval", async () => {
    const { deps } = await setup({ plan: park })
    const onSettled = jest.fn(async () => {})
    await expect(publishStackUpdate({ ...input, onSettled }, deps)).resolves.toEqual({
      status: "held",
    })
    expect(deps.push).not.toHaveBeenCalled()
    expect(deps.restack).not.toHaveBeenCalled()
    const hold = deps.pushHold.mock.calls[0]![0]
    expect(hold.jobId).toBe(stackUpdateHoldId("layer-a"))
    await expect(
      publishStackUpdate(input, { ...deps, isHeld: (id) => id === hold.jobId })
    ).resolves.toEqual({ status: "held" })
    expect(deps.pushHold).toHaveBeenCalledTimes(1)

    const plan = jest.fn(async () => ({ decision: { action: "allow" }, targets: [] }))
    Object.assign(deps, { plan })
    await hold.onAnswer({ kind: "approved", forRequest: true } as never)
    expect(plan).toHaveBeenCalledWith(
      expect.objectContaining({ decidedBy: { by: "person", forRequest: true } })
    )
    expect(onSettled).toHaveBeenCalledWith({ status: "published", branches: ["a", "b", "c"] })
  })

  it("records a person's refusal, and reports an approved push that fails", async () => {
    const { deps } = await setup({ plan: park })
    const onSettled = jest.fn(async () => {})
    await publishStackUpdate({ ...input, onSettled }, deps)
    const hold = deps.pushHold.mock.calls[0]![0]
    await hold.onAnswer({ kind: "denied" } as never)
    expect(deps.recordRefusal).toHaveBeenCalledWith({ team, runId: "run-1" }, [
      { recipient: "github:acme/repo" },
    ])
    expect(onSettled).toHaveBeenLastCalledWith({ status: "refused" })

    const error = new Error("rejected")
    deps.push.mockRejectedValueOnce(error)
    Object.assign(deps, {
      plan: async () => ({ decision: { action: "allow" }, targets: [] }),
    })
    await hold.onAnswer({ kind: "approved" } as never)
    expect(onSettled).toHaveBeenLastCalledWith({ status: "failed", error })
    // Not on GitHub, so not recorded: the next look still finds it moved.
    expect((await node("layer-a"))?.headSha).toBe("a1")
  })

  it("pushes nothing it was refused, or to a remote that is not the pull request's", async () => {
    const { deps, heads } = await setup({
      plan: (async () => ({
        decision: { action: "deny" },
        targets: [],
      })) as unknown as StackUpdateDeps["plan"],
    })
    await expect(publishStackUpdate(input, deps)).resolves.toEqual({ status: "refused" })
    await expect(
      publishStackUpdate(input, { ...deps, resolveRepo: async () => null })
    ).rejects.toThrow("no GitHub remote")
    heads.a = null
    await expect(publishStackUpdate(input, deps)).rejects.toThrow("no longer exists")
    expect(deps.push).not.toHaveBeenCalled()
  })
})
