import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import type { AgentTeamDeliveryNode } from "@cognia/plugin-contract/types/agent/agent-team-runtime"
import type { GitStackLayerState } from "@cognia/plugin-contract/types/git/index"
import type { Stack } from "@/lib/stack/model"
import { repositoryTarget } from "@/lib/policy/action-review/outbound-targets"
import { fetchPrObservation } from "@/lib/github/pr-observe/fetch"
import {
  approveAndMergeGithubStack,
  approveAndPublishGithubStack,
  assertPublishableStack,
  createGithubDeliveryAdapter,
  declineGithubStackPublish,
  prepareAndPublishGithubStack,
  StackPublishHeldError,
  StackPublishNotWantedError,
  stackRootBase,
} from "./github-delivery-adapter"

jest.mock("@/lib/github/pr-observe/fetch", () => {
  const actual = jest.requireActual("@/lib/github/pr-observe/fetch")
  return { ...actual, fetchPrObservation: jest.fn(actual.fetchPrObservation) }
})
const emitRunCompleted = jest.fn(async (_event: unknown) => undefined)
jest.mock("@/lib/scheduler/event-integration", () => ({
  emitRunCompleted: (event: unknown) => emitRunCompleted(event),
}))

const node: AgentTeamDeliveryNode = {
  id: "layer-1",
  graphId: "graph-1",
  runId: "run-1",
  repositoryId: "primary",
  title: "Layer 1",
  order: 0,
  dependsOn: [],
  branch: "agent/layer-1",
  baseBranch: "main",
  status: "ci_pending",
  pullRequestNumber: 42,
  pullRequestUrl: "https://github.com/acme/repo/pull/42",
  headSha: "abc",
  approvedHeadSha: "abc",
  approvedBaseBranch: "main",
  createdAt: 1,
  updatedAt: 1,
}

describe("GitHub draft publication recovery", () => {
  it("resumes persisted draft layers after child records have changed", async () => {
    const disable = __enableDbRuntimeForTesting()
    try {
      const db = getDb()
      await createDeliveryGraphService({}).create({
        id: "partial-graph",
        runId: "partial-run",
        repositories: [
          {
            repositoryId: "primary",
            baseBranch: "release",
            layers: [
              { id: "partial-a", branch: "a", title: "A" },
              { id: "partial-b", branch: "b", title: "B" },
            ],
          },
        ],
      })
      await db.agentTeamDeliveryNodes.update("partial-a", {
        pullRequestNumber: 1,
        pullRequestUrl: "https://github.com/acme/repo/pull/1",
        headSha: "sha-a",
        status: "ci_pending",
      })
      await db.agentTeamRuns.put({
        id: "partial-run",
        teamId: "team-1",
        objective: "o",
        status: "running",
        priority: 0,
        decisionVersion: 1,
        createdAt: 1,
        updatedAt: 1,
      } as never)
      const { ensureAgentTeamExecutionRun } = await import("@/lib/execution/agent-team-bridge")
      await ensureAgentTeamExecutionRun((await db.agentTeamRuns.get("partial-run"))!)
      const request = jest.fn(async (route: string) =>
        route.startsWith("GET")
          ? { status: 200, headers: {}, data: [] }
          : {
              status: 201,
              headers: {},
              data: {
                number: 2,
                html_url: "https://github.com/acme/repo/pull/2",
                head: { sha: "sha-b" },
              },
            }
      )
      const recordParent = jest.fn(async () => {})
      const team = {
        config: { workingDir: "/repo", githubDeliveryPolicy: STACKED_DELIVERY_DEFAULTS },
      } as AgentTeam
      await expect(
        prepareAndPublishGithubStack(team, "partial-run", {
          resolveTeamRepo: async () => ({
            fullName: "acme/repo",
            remote: "origin",
            defaultBranch: "main",
            defaultBranchExists: true,
          }),
          resolveOctokit: async () => ({ request }),
          recordParent,
          pushLayers: async () => {},
          validateLayers: async () => [
            {
              branch: "a",
              parent: "release",
              head: "sha-a",
              containsParent: true,
              checkedOutIn: null,
            },
            { branch: "b", parent: "a", head: "sha-b", containsParent: true, checkedOutIn: null },
          ],
        })
      ).resolves.toBe("partial-graph")
      expect(request).toHaveBeenCalledWith(
        "POST /repos/{owner}/{repo}/pulls",
        expect.objectContaining({ head: "b", base: "a" })
      )
      expect(recordParent).toHaveBeenCalledWith("/repo", "a", "release")
      expect((await db.agentTeamDeliveryGraphs.get("partial-graph"))?.status).toBe("running")
    } finally {
      await getDb().delete()
      __resetDbForTesting()
      disable()
    }
  })
})

describe("GitHub stacked delivery adapter", () => {
  it("uses GitHub pull request, retarget, update and merge endpoints", async () => {
    const request = jest.fn(async (route: string, _params: unknown) => {
      if (route === "GET /repos/{owner}/{repo}/pulls/{pull_number}")
        return { status: 200, headers: {}, data: { head: { sha: "abc" }, base: { ref: "main" } } }
      if (route.startsWith("GET")) return { status: 200, headers: {}, data: [] }
      if (route.startsWith("POST")) {
        return {
          status: 201,
          headers: {},
          data: { number: 42, html_url: node.pullRequestUrl, head: { sha: "abc" } },
        }
      }
      return { status: 200, headers: {}, data: { merged: true, sha: "merge-abc" } }
    })
    const adapter = createGithubDeliveryAdapter({
      octokit: { request },
      repositories: { primary: "acme/repo" },
      observePullRequest: async () => ({
        ci: "passing",
        approved: true,
        mergeable: true,
        conflict: false,
      }),
    })

    expect(
      await adapter.createPullRequest({
        repositoryId: "primary",
        branch: node.branch,
        baseBranch: "main",
        title: node.title,
        order: 0,
      })
    ).toEqual({ number: 42, url: node.pullRequestUrl, headSha: "abc" })
    await adapter.retarget(node, "main")
    await adapter.updateBranch(node)
    await adapter.merge(node)

    expect(request.mock.calls.map(([route]) => route)).toEqual([
      "GET /repos/{owner}/{repo}/pulls",
      "POST /repos/{owner}/{repo}/pulls",
      "PATCH /repos/{owner}/{repo}/pulls/{pull_number}",
      "PUT /repos/{owner}/{repo}/pulls/{pull_number}/update-branch",
      "GET /repos/{owner}/{repo}/pulls/{pull_number}",
      "PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge",
      // What landed is read back before it is recorded.
      "GET /repos/{owner}/{repo}/pulls/{pull_number}",
    ])
    expect(request).toHaveBeenCalledWith(
      "PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge",
      expect.objectContaining({ sha: "abc" })
    )
  })

  it("reuses an existing matching pull request after an uncertain publish", async () => {
    const request = jest.fn().mockResolvedValue({
      status: 200,
      data: [
        {
          number: 42,
          html_url: node.pullRequestUrl,
          head: { sha: "abc", ref: node.branch, repo: { full_name: "acme/repo" } },
          base: { ref: "main" },
        },
      ],
    })
    const adapter = createGithubDeliveryAdapter({
      octokit: { request },
      repositories: { primary: "acme/repo" },
    })
    await expect(
      adapter.createPullRequest({
        repositoryId: "primary",
        branch: node.branch,
        baseBranch: "main",
        title: "Layer 1",
        order: 0,
      })
    ).resolves.toMatchObject({ number: 42, headSha: "abc" })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it("refuses a merge without an approved matching revision", async () => {
    const request = jest.fn()
    const adapter = createGithubDeliveryAdapter({
      octokit: { request },
      repositories: { primary: "acme/repo" },
    })
    await expect(adapter.merge({ ...node, approvedHeadSha: undefined })).rejects.toThrow(
      /approved.*revision/i
    )
    await expect(adapter.merge({ ...node, headSha: "new" })).rejects.toThrow(/approved.*revision/i)
    expect(request).not.toHaveBeenCalled()
  })

  it("refuses a remotely retargeted pull request before merge", async () => {
    const request = jest.fn().mockResolvedValue({
      status: 200,
      data: { head: { sha: "abc" }, base: { ref: "release" } },
    })
    const adapter = createGithubDeliveryAdapter({
      octokit: { request },
      repositories: { primary: "acme/repo" },
    })
    await expect(adapter.merge(node)).rejects.toThrow(/target.*changed/)
    expect(request).toHaveBeenCalledTimes(1)
    expect(request.mock.calls[0][0]).toBe("GET /repos/{owner}/{repo}/pulls/{pull_number}")
  })

  it("fails before network access for an unknown repository binding", async () => {
    const adapter = createGithubDeliveryAdapter({
      octokit: { request: jest.fn() },
      repositories: {},
    })
    await expect(adapter.observe(node)).rejects.toThrow(/Unknown GitHub repository binding/)
  })
})

describe("stackRootBase", () => {
  it("takes the operator's declared base over anything resolved", () => {
    // A team may be stacking onto a release branch on purpose; the binding is
    // a statement about their repository, not a hint.
    expect(
      stackRootBase("primary", "release/2026.08", {
        fullName: "acme/app",
        remote: "origin",
        defaultBranch: "main",
        defaultBranchExists: true,
      })
    ).toBe("release/2026.08")
  })

  it("falls back to the resolved trunk when it exists", () => {
    expect(
      stackRootBase("primary", undefined, {
        fullName: "acme/app",
        remote: "origin",
        defaultBranch: "develop",
        defaultBranchSource: "remoteHead",
        defaultBranchExists: true,
      })
    ).toBe("develop")
  })

  it("refuses a guessed trunk that does not exist, naming the guess", () => {
    // Publishing onto it would fail at GitHub once per layer with an error
    // about the pull request rather than about the root.
    expect(() =>
      stackRootBase("primary", undefined, {
        fullName: "acme/app",
        remote: "origin",
        defaultBranch: "main",
        defaultBranchSource: "guess",
        defaultBranchExists: false,
      })
    ).toThrow(/guessed `main`, which does not exist/)
  })

  it("refuses when no trunk was resolved at all", () => {
    expect(() =>
      stackRootBase("primary", undefined, { fullName: "acme/app", remote: "origin" })
    ).toThrow(/no resolvable default branch/)
  })

  it("does not silently substitute `main`", () => {
    // The behaviour this replaced: `?? "main"`, which turned an unresolvable
    // trunk into a confident wrong answer.
    for (const resolved of [
      { fullName: "acme/app", remote: "origin" },
      { fullName: "acme/app", remote: "origin", defaultBranch: "main", defaultBranchExists: false },
    ]) {
      expect(() => stackRootBase("primary", undefined, resolved)).toThrow()
    }
  })
})

describe("assertPublishableStack", () => {
  const stack: Stack = {
    id: "primary",
    repositoryRoot: "/repos/app",
    trunk: "main",
    model: "branchPerLayer",
    layers: [
      { id: "one", branch: "agent/one", title: "one", order: 0 },
      { id: "two", branch: "agent/two", title: "two", order: 1 },
    ],
  }

  function layerState(over: Partial<GitStackLayerState> & { branch: string }): GitStackLayerState {
    return {
      parent: null,
      head: "0".repeat(40),
      containsParent: true,
      checkedOutIn: null,
      ...over,
    }
  }

  it("records the intended parent of every layer before asking git anything", async () => {
    // Without this the run's work is invisible to the Stacks panel, and every
    // layer reports `parentUnrecorded` — the one problem writing the pointer
    // is supposed to fix.
    const recordParent = jest.fn(async () => {})
    await assertPublishableStack("/repos/app", stack, {
      recordParent,
      validateLayers: async () => [
        layerState({ branch: "agent/one", parent: "main" }),
        layerState({ branch: "agent/two", parent: "agent/one" }),
      ],
    })
    expect(recordParent.mock.calls).toEqual([
      ["/repos/app", "agent/one", "main"],
      ["/repos/app", "agent/two", "agent/one"],
    ])
  })

  it("refuses a chain that is only an order of completion, naming the layer", async () => {
    // Two agents that branched off the trunk in parallel produce exactly the
    // list this function is handed. Publishing it opens a pull request for
    // layer 2 whose diff also contains layer 1.
    await expect(
      assertPublishableStack("/repos/app", stack, {
        recordParent: async () => {},
        validateLayers: async () => [
          layerState({ branch: "agent/one", parent: "main" }),
          layerState({ branch: "agent/two", parent: "agent/one", containsParent: false }),
        ],
      })
    ).rejects.toThrow("agent/two does not contain agent/one")
  })

  it("refuses a layer whose branch never made it to the repository", async () => {
    await expect(
      assertPublishableStack("/repos/app", stack, {
        recordParent: async () => {},
        validateLayers: async () => [
          layerState({ branch: "agent/one", parent: "main" }),
          layerState({ branch: "agent/two", parent: "agent/one", head: null }),
        ],
      })
    ).rejects.toThrow("agent/two does not exist")
  })
})
import "fake-indexeddb/auto"

import { __enableDbRuntimeForTesting, __resetDbForTesting, getDb } from "@/lib/db/schema"
import { createDeliveryGraphService } from "./delivery-graph"
import { STACKED_DELIVERY_DEFAULTS } from "@/lib/stack/team-policy"
import type { AgentTeam } from "@cognia/plugin-contract/types/agent/agent-team"

describe("outbound authorization of the stack publish (ADR-0239 phase 2)", () => {
  const enforce = {
    agentPermissions: { outboundAuthorizationByCategory: { github: "enforce" } },
  }
  let disable: () => void

  beforeEach(() => {
    emitRunCompleted.mockClear()
    disable = __enableDbRuntimeForTesting()
  })
  afterEach(async () => {
    await getDb().delete()
    __resetDbForTesting()
    disable()
  })

  function request() {
    return jest.fn(async (route: string) =>
      route.startsWith("GET")
        ? { status: 200, headers: {}, data: [] }
        : {
            status: 201,
            headers: {},
            data: {
              number: 2,
              html_url: "https://github.com/acme/repo/pull/2",
              head: { sha: "sha-b" },
            },
          }
    )
  }

  async function setup(policy: AgentTeam["config"]["githubDeliveryPolicy"]) {
    await createDeliveryGraphService({}).create({
      id: "graph-1",
      runId: "run-1",
      repositories: [
        {
          repositoryId: "primary",
          baseBranch: "main",
          layers: [
            { id: "layer-a", branch: "a", title: "A" },
            { id: "layer-b", branch: "b", title: "B" },
          ],
        },
      ],
    })
    await getDb().agentTeamRuns.put({
      id: "run-1",
      teamId: "team-1",
      objective: "o",
      status: "needs_input",
      recoveryReason: "delivery_awaiting_approval",
      priority: 0,
      decisionVersion: 1,
      createdAt: 1,
      updatedAt: 1,
    } as never)
    const { ensureAgentTeamExecutionRun } = await import("@/lib/execution/agent-team-bridge")
    await ensureAgentTeamExecutionRun((await getDb().agentTeamRuns.get("run-1"))!)
    const team = {
      id: "team-1",
      name: "Team",
      config: { workingDir: "/repo", githubDeliveryPolicy: policy },
    } as AgentTeam
    const github = request()
    const pushHold = jest.fn(async () => undefined)
    const pushLayers = jest.fn(
      async (
        _root: string,
        _remote: string,
        _branches: string[],
        _expectedHeads: Record<string, string>
      ) => {}
    )
    const options = {
      resolveTeamRepo: async () => ({
        fullName: "acme/repo",
        remote: "origin",
        defaultBranch: "main",
        defaultBranchExists: true,
      }),
      resolveOctokit: async () => ({ request: github }),
      recordParent: async () => {},
      validateLayers: async () => [
        { branch: "a", parent: "main", head: "sha-a", containsParent: true, checkedOutIn: null },
        { branch: "b", parent: "a", head: "sha-b", containsParent: true, checkedOutIn: null },
      ],
      planDeps: { settings: () => enforce },
      pushHold,
      pushLayers,
    }
    return { team, github, pushHold, pushLayers, options }
  }

  /** The run as its own lifecycle publishes it: working, not waiting for a person. */
  const working = () =>
    getDb().agentTeamRuns.update("run-1", { status: "running", recoveryReason: undefined })
  const receipts = () => getDb().actionReviewReceipts.toArray()
  const posted = (github: jest.Mock) =>
    github.mock.calls.filter(([route]) => String(route).startsWith("POST"))

  it("holds a publish nobody consented to, keeps the draft, and pushes it to a person", async () => {
    const { team, github, pushHold, pushLayers, options } = await setup(STACKED_DELIVERY_DEFAULTS)
    await expect(prepareAndPublishGithubStack(team, "run-1", options)).rejects.toEqual(
      new StackPublishHeldError("held")
    )
    expect(pushLayers).not.toHaveBeenCalled()
    expect(posted(github)).toHaveLength(0)
    expect((await getDb().agentTeamDeliveryGraphs.get("graph-1"))?.status).toBe("draft")
    expect(pushHold).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId: "team-delivery:run-1",
        sessionId: "agent-team-run:run-1",
        origin: "agent-team",
        review: expect.objectContaining({
          enforced: true,
          unauthorized: [expect.objectContaining({ recipient: "github:github.com/acme/repo" })],
        }),
      })
    )
    expect((await receipts())[0]).toMatchObject({
      request: {
        subject: { kind: "integration-action", ref: "agent-team:team-1" },
        plan: { outcome: "park", enforced: true },
      },
    })
  })

  it("publishes to a repository a person consented to, on a policy grant", async () => {
    const { team, github, pushHold, options } = await setup({
      ...STACKED_DELIVERY_DEFAULTS,
      consent: { by: "local-user", at: 1, repositoryPaths: ["/repo"] },
    })
    await working()
    await expect(prepareAndPublishGithubStack(team, "run-1", options)).resolves.toBe("graph-1")
    expect(posted(github)).toHaveLength(2)
    expect(pushHold).not.toHaveBeenCalled()
    expect((await receipts())[0]?.decision).toMatchObject({
      outcome: "allow",
      grant: { scope: "policy", policyRef: "team-delivery:team-1" },
    })
  })

  it("pushes every layer together before the first pull request names one (R08)", async () => {
    const { team, github, pushLayers, options } = await setup({
      ...STACKED_DELIVERY_DEFAULTS,
      consent: { by: "local-user", at: 1, repositoryPaths: ["/repo"] },
    })
    await working()
    pushLayers.mockImplementation(async () => {
      expect(posted(github)).toHaveLength(0)
    })
    await prepareAndPublishGithubStack(team, "run-1", options)
    expect(pushLayers.mock.calls).toEqual([
      ["/repo", "origin", ["a", "b"], { a: "sha-a", b: "sha-b" }],
    ])
  })

  it("opens nothing when the push fails, or would go to another repository (R08)", async () => {
    const { team, github, pushLayers, options } = await setup({
      ...STACKED_DELIVERY_DEFAULTS,
      consent: { by: "local-user", at: 1, repositoryPaths: ["/repo"] },
    })
    await working()
    pushLayers.mockRejectedValueOnce(new Error("rejected"))
    await expect(prepareAndPublishGithubStack(team, "run-1", options)).rejects.toThrow("rejected")
    await expect(
      prepareAndPublishGithubStack(team, "run-1", {
        ...options,
        resolveTeamRepo: async () => ({ ...(await options.resolveTeamRepo()), pushMismatch: true }),
      })
    ).rejects.toThrow(/pushes to another repository/)
    expect(posted(github)).toHaveLength(0)
    expect((await getDb().agentTeamDeliveryGraphs.get("graph-1"))?.status).toBe("draft")
  })

  it("orders a run's layers by their place in the stack, not by who finished first (R08)", async () => {
    const { team, options } = await setup({
      ...STACKED_DELIVERY_DEFAULTS,
      consent: { by: "local-user", at: 1, repositoryPaths: ["/repo"] },
    })
    await working()
    await getDb().agentTeamDeliveryGraphs.clear()
    await getDb().agentTeamDeliveryNodes.clear()
    const child = (id: string, branch: string, createdAt: number) => ({
      id,
      runId: "run-1",
      taskId: id,
      teammateId: "m",
      repositoryId: "primary",
      status: "completed",
      branch,
      createdAt,
      updatedAt: createdAt,
    })
    await getDb().agentTeamChildRuns.bulkPut([
      child("late", "agent/run-1/stack/001-late", 9),
      child("early", "agent/run-1/stack/002-early", 1),
    ] as never)
    const asked: string[][] = []
    await prepareAndPublishGithubStack(team, "run-1", {
      ...options,
      validateLayers: async (_root, branches) => {
        asked.push(branches)
        return branches.map((branch, index) => ({
          branch,
          parent: index === 0 ? "main" : branches[index - 1]!,
          head: `sha-${index}`,
          containsParent: true,
          checkedOutIn: null,
        }))
      },
    })
    expect(asked).toEqual([["agent/run-1/stack/001-late", "agent/run-1/stack/002-early"]])
  })

  it("publishes a held stack on a person's approval, and finishes the run", async () => {
    const { team, github, options } = await setup(STACKED_DELIVERY_DEFAULTS)
    await expect(prepareAndPublishGithubStack(team, "run-1", options)).rejects.toThrow(
      /outbound_held/
    )
    await expect(approveAndPublishGithubStack(team, "run-1", options)).resolves.toBe("graph-1")
    expect(posted(github)).toHaveLength(2)
    expect((await getDb().agentTeamDeliveryGraphs.get("graph-1"))?.status).toBe("running")
    expect(await getDb().agentTeamRuns.get("run-1")).toMatchObject({ status: "completed" })
    expect(await getDb().executionRuns.get("execution:team:run-1")).toMatchObject({
      status: "completed",
    })
    expect((await getDb().agentTeamRuns.get("run-1"))?.recoveryReason).toBeUndefined()
    expect((await receipts()).map((r) => r.decision.authority)).toContain("human")
    expect(emitRunCompleted.mock.calls).toEqual([
      [expect.objectContaining({ runId: "run-1", outcome: "success" })],
    ])
  })

  it("tells the end of a held run under the schedule that started it (O19)", async () => {
    const cause = { rootExecutionId: "exec-1", ancestors: ["task-squad"] }
    const { team, options } = await setup(STACKED_DELIVERY_DEFAULTS)
    await getDb().agentTeamRuns.update("run-1", {
      executionConstraints: {
        version: 1,
        origin: "scheduler",
        triggeredFrom: { source: "schedule", cause },
        requirePlanApprovalFloor: false,
      },
    })
    await approveAndPublishGithubStack(team, "run-1", options)
    expect(await getDb().agentTeamRuns.get("run-1")).toMatchObject({ status: "completed" })
    expect(emitRunCompleted.mock.calls).toEqual([
      [expect.objectContaining({ runId: "run-1", outcome: "success", cause })],
    ])
  })

  it("keeps the run waiting when an approval publishes nothing (R09)", async () => {
    const { team, github, options } = await setup(STACKED_DELIVERY_DEFAULTS)
    const switchedOff = {
      ...team,
      config: { ...team.config, githubDeliveryPolicy: undefined },
    } as AgentTeam
    await expect(approveAndPublishGithubStack(switchedOff, "run-1", options)).rejects.toThrow(
      /Nothing was published/
    )
    expect(posted(github)).toHaveLength(0)
    expect(await getDb().agentTeamRuns.get("run-1")).toMatchObject({
      status: "needs_input",
      recoveryReason: "delivery_awaiting_approval",
    })
  })

  it("writes nothing for a run that no longer waits for the publish (R10)", async () => {
    const { team, github, options } = await setup(STACKED_DELIVERY_DEFAULTS)
    await getDb().agentTeamRuns.update("run-1", { status: "cancelled" })
    await expect(approveAndPublishGithubStack(team, "run-1", options)).rejects.toBeInstanceOf(
      StackPublishNotWantedError
    )
    expect(github).not.toHaveBeenCalled()
    expect(await receipts()).toEqual([])
    expect(await getDb().agentTeamRuns.get("run-1")).toMatchObject({ status: "cancelled" })
  })

  it("stops opening pull requests when the run is stopped mid-publish (R10)", async () => {
    const { team, github, options } = await setup(STACKED_DELIVERY_DEFAULTS)
    const respond = github.getMockImplementation()!
    github.mockImplementation(async (route: string) => {
      if (route.startsWith("POST")) {
        await getDb().agentTeamRuns.update("run-1", { status: "cancelled" })
      }
      return respond(route)
    })
    await expect(approveAndPublishGithubStack(team, "run-1", options)).rejects.toBeInstanceOf(
      StackPublishNotWantedError
    )
    expect(posted(github)).toHaveLength(1)
    expect(await getDb().agentTeamRuns.get("run-1")).toMatchObject({ status: "cancelled" })
  })

  it("publishes once for two approvals at the same time (R10)", async () => {
    const { team, github, options } = await setup(STACKED_DELIVERY_DEFAULTS)
    const [first, second] = await Promise.allSettled([
      approveAndPublishGithubStack(team, "run-1", options),
      approveAndPublishGithubStack(team, "run-1", options),
    ])
    expect(first).toMatchObject({ status: "fulfilled", value: "graph-1" })
    expect(second).toMatchObject({ status: "rejected" })
    expect(posted(github)).toHaveLength(2)
    expect(await getDb().agentTeamRuns.get("run-1")).toMatchObject({ status: "completed" })
  })

  it("round 4: rolls back durable completion when execution settlement cannot commit", async () => {
    const { team, options } = await setup(STACKED_DELIVERY_DEFAULTS)
    await expect(prepareAndPublishGithubStack(team, "run-1", options)).rejects.toThrow(
      /outbound_held/
    )
    const db = getDb()
    const refuseProjection = () => {
      throw new Error("execution projection unavailable")
    }
    db.executionRuns.hook("updating", refuseProjection)
    try {
      await expect(approveAndPublishGithubStack(team, "run-1", options)).rejects.toThrow(
        "execution projection unavailable"
      )
    } finally {
      db.executionRuns.hook("updating").unsubscribe(refuseProjection)
    }
    expect(await db.agentTeamRuns.get("run-1")).toMatchObject({ status: "needs_input" })
    expect(await db.executionRuns.get("execution:team:run-1")).toMatchObject({ status: "running" })
    expect(
      await db.executionRunEvents.where("runId").equals("execution:team:run-1").toArray()
    ).not.toEqual(expect.arrayContaining([expect.objectContaining({ type: "run.completed" })]))
  })

  it("fences the repositories after a person refuses, until a person approves", async () => {
    const { team, github, options } = await setup(STACKED_DELIVERY_DEFAULTS)
    await declineGithubStackPublish(team, "run-1", [repositoryTarget("acme/repo")!])
    expect(await getDb().agentTeamRuns.get("run-1")).toMatchObject({
      status: "needs_input",
      recoveryReason: "delivery_refused",
    })
    await expect(prepareAndPublishGithubStack(team, "run-1", options)).rejects.toEqual(
      new StackPublishHeldError("refused")
    )
    expect(posted(github)).toHaveLength(0)
    await expect(approveAndPublishGithubStack(team, "run-1", options)).resolves.toBe("graph-1")
    expect(posted(github)).toHaveLength(2)
  })

  it("changes nothing in shadow mode but records what enforcement would have held", async () => {
    const { team, github, pushHold, options } = await setup(STACKED_DELIVERY_DEFAULTS)
    await working()
    await expect(
      prepareAndPublishGithubStack(team, "run-1", {
        ...options,
        planDeps: { settings: () => ({ agentPermissions: {} }) },
      })
    ).resolves.toBe("graph-1")
    expect(posted(github)).toHaveLength(2)
    expect(pushHold).not.toHaveBeenCalled()
    expect((await receipts())[0]).toMatchObject({
      request: { plan: { outcome: "park", enforced: false } },
    })
  })

  it("withholds a publish whose run carries undisclosed personal marks with zero GitHub writes", async () => {
    const { team, github, pushHold, options } = await setup({
      ...STACKED_DELIVERY_DEFAULTS,
      consent: { by: "local-user", at: 1, repositoryPaths: ["/repo"] },
    })
    const resolveOctokit = jest.fn(options.resolveOctokit)
    await getDb().executionRuns.update("execution:team:run-1", {
      personalMarks: [{ person: { kind: "local-person" }, source: "lark-user", markedAt: 1 }],
    })
    await expect(
      prepareAndPublishGithubStack(team, "run-1", {
        ...options,
        resolveOctokit,
      })
    ).rejects.toMatchObject({
      code: "personal_sink_withheld",
      reason: "audience-unproven",
    })
    expect(resolveOctokit).not.toHaveBeenCalled()
    expect(github).not.toHaveBeenCalled()
    expect(pushHold).not.toHaveBeenCalled()
  })
})

describe("approveAndMergeGithubStack records the person's merge (ADR-0239 phase 2)", () => {
  let disable: () => void

  beforeEach(() => {
    disable = __enableDbRuntimeForTesting()
  })
  afterEach(async () => {
    await getDb().delete()
    __resetDbForTesting()
    disable()
  })

  it("files a human receipt naming every repository before GitHub is written", async () => {
    await getDb().agentTeamDeliveryGraphs.put({
      id: "graph-m",
      runId: "run-m",
      status: "running",
      createdAt: 1,
      updatedAt: 1,
    })
    const github = jest.fn()
    const recordWrite = jest.fn(async () => {
      expect(github).not.toHaveBeenCalled()
    })
    const team = {
      id: "team-1",
      name: "Team",
      config: {
        repositories: [
          { id: "web", path: "/web" },
          { id: "api", path: "/api" },
        ],
      },
    } as AgentTeam
    const resolveOctokit = jest.fn(async () => ({ request: github }) as never)
    await approveAndMergeGithubStack(team, "graph-m", [], {
      resolveTeamRepo: async (path) =>
        path === "/web"
          ? { fullName: "acme/web", remote: "origin", host: { id: "github.com" } as never }
          : { fullName: "acme/api", remote: "origin", host: { id: "ghe.corp.io" } as never },
      resolveOctokit,
      recordWrite,
    })
    expect(resolveOctokit).toHaveBeenCalledWith("acme/web", undefined, {
      localAuthorization: LOCAL_PERSON_RUN,
    })
    expect(recordWrite).toHaveBeenCalledWith({
      targets: [repositoryTarget("acme/web"), repositoryTarget("ghe.corp.io/acme/api")],
      operation: "github.mergeStack",
      surface: "agent-team-operations",
    })
  })

  it("records no merge for a stack that changed since it was reviewed (D21)", async () => {
    await getDb().agentTeamDeliveryGraphs.put({
      id: "graph-s",
      runId: "run-s",
      status: "running",
      createdAt: 1,
      updatedAt: 1,
    })
    await getDb().agentTeamDeliveryNodes.put({
      id: "layer",
      graphId: "graph-s",
      runId: "run-s",
      repositoryId: "primary",
      title: "A",
      order: 0,
      dependsOn: [],
      branch: "a",
      baseBranch: "main",
      status: "ci_pending",
      pullRequestNumber: 4,
      headSha: "now",
      createdAt: 1,
      updatedAt: 1,
    })
    jest.mocked(fetchPrObservation).mockResolvedValueOnce({
      fetched: true,
      pr: { headSha: "now", merged: false },
      ci: { headSha: "now", summary: "passing" },
      review: { decision: "approved" },
      mergeability: { mergeable: true, conflict: false },
    } as never)
    const recordWrite = jest.fn()
    const team = { id: "t", name: "T", config: { workingDir: "/repo" } } as AgentTeam
    await expect(
      approveAndMergeGithubStack(
        team,
        "graph-s",
        [{ nodeId: "layer", pullRequestNumber: 4, headSha: "seen", baseBranch: "main" }],
        {
          resolveTeamRepo: async () => ({ fullName: "acme/repo", remote: "origin" }),
          resolveOctokit: async () => ({ request: jest.fn() }) as never,
          recordWrite,
        }
      )
    ).rejects.toThrow(/review it again/)
    expect(recordWrite).not.toHaveBeenCalled()
  })

  it("records nothing when a repository cannot be resolved", async () => {
    const recordWrite = jest.fn()
    const team = { id: "t", name: "T", config: { workingDir: "/repo" } } as AgentTeam
    await expect(
      approveAndMergeGithubStack(team, "graph-x", [], {
        resolveTeamRepo: async () => null,
        resolveOctokit: async () => ({ request: jest.fn() }) as never,
        recordWrite,
      })
    ).rejects.toThrow("has no GitHub remote")
    expect(recordWrite).not.toHaveBeenCalled()
  })

  it("registers stack.delivery.respond notification command and refuses stale or malformed clicks", async () => {
    const { installStackDeliveryNotificationActions, STACK_DELIVERY_RESPOND_COMMAND } =
      await import("./github-delivery-adapter")
    const { dispatchNotificationCommand } = await import("@/lib/notifications/action-registry")
    const dispose = installStackDeliveryNotificationActions()
    try {
      const badArgs = await dispatchNotificationCommand({
        notificationId: "ntf_1",
        command: STACK_DELIVERY_RESPOND_COMMAND,
        args: { teamId: "t1", runId: 123, decision: "approve" },
      })
      expect(badArgs.ok).toBe(false)

      const stale = await dispatchNotificationCommand({
        notificationId: "ntf_2",
        command: STACK_DELIVERY_RESPOND_COMMAND,
        args: { teamId: "t1", runId: "run_already_settled", decision: "approve" },
      })
      expect(stale).toMatchObject({ ok: false, reason: "already-handled" })
    } finally {
      dispose()
    }
  })
})
