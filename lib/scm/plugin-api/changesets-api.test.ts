/**
 * `ctx.changesets`: ownership through the root, the view without local
 * paths, and what each method hands the Host's pipeline. The pipeline itself
 * is pinned by `lib/scm/pull-request.test.ts` and the review's own suites.
 */
import type { AgentChangeset, ChangesetState, EligibilityGap } from "../types"
import type {
  ApproveChangesetResult,
  MergeChangesetRefusal,
  PublishChangesetRefusal,
} from "../pull-request"
import type {
  PluginChangesetApproveResult,
  PluginChangesetEligibilityGap,
  PluginChangesetMergeRefusal,
  PluginChangesetPublishResult,
  PluginChangesetState,
} from "./changesets-api"

/** True only when the two types name exactly the same values. */
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false

const guarded = jest.fn()
jest.mock("@/lib/plugin/security/permission-guard", () => ({
  createGuardedAPI: (_id: string, api: unknown, map: Record<string, unknown>) => {
    guarded(map)
    return api
  },
}))
const ROOTS: Record<string, { id: string; status: string; projectId?: string }> = {
  "root-1": { id: "root-1", status: "running", projectId: "w1" },
  "root-2": { id: "root-2", status: "running" },
}
const mockBundle = jest.fn(async (_rootId: string): Promise<unknown> => undefined)
jest.mock("@/lib/plugin/api/execution-roots-api", () => ({
  getOwnedExecutionRoot: async (_plugin: string, rootId: string) => ROOTS[rootId],
  requireOwnedExecutionRoot: async (_plugin: string, rootId: string) => {
    if (!ROOTS[rootId]) throw new Error(`'${rootId}' is not one of this plugin's execution roots`)
    return ROOTS[rootId]
  },
  rootWorkspaceBundle: (rootId: string) => mockBundle(rootId),
}))
const mockHost = {
  getChangeset: jest.fn(async (_id: string): Promise<AgentChangeset | null> => null),
  listChangesets: jest.fn(async (_filter: unknown): Promise<AgentChangeset[]> => []),
  captureChangeset: jest.fn(async (_input: unknown): Promise<AgentChangeset> => changeset()),
  changesetEligibility: jest.fn(async (_id: string) => ({
    eligible: false,
    gaps: [{ kind: "missingHumanApproval" }],
  })),
  abandonChangeset: jest.fn(async (_id: string) => changeset({ state: "abandoned" })),
}
jest.mock("../host", () => ({ createScmHost: () => mockHost }))
const mockReview = jest.fn(async (_id: string, _signal: AbortSignal) => ({
  changeset: changeset({ state: "approved" }),
}))
const mockRuntimeInput = jest.fn()
jest.mock("../runtime", () => ({
  createScmRuntime: (input: unknown) => {
    mockRuntimeInput(input)
    return { review: (id: string, signal: AbortSignal) => mockReview(id, signal) }
  },
}))
const mockApprove = jest.fn(async (_input: unknown): Promise<unknown> => undefined)
const mockPublish = jest.fn(async (_input: unknown): Promise<unknown> => undefined)
const mockMerge = jest.fn(async (_input: unknown): Promise<unknown> => undefined)
const mockVerify = jest.fn(async (_id: unknown): Promise<unknown> => undefined)
jest.mock("../pull-request", () => ({
  approveChangesetFromAcceptance: (input: unknown) => mockApprove(input),
  publishChangesetPullRequest: (input: unknown) => mockPublish(input),
  mergeChangesetPullRequest: (input: unknown) => mockMerge(input),
  verifyChangesetPullRequest: (id: unknown) => mockVerify(id),
}))

import { withPluginExecutionContext } from "@/lib/plugin/core/invocation-identity"
import { createChangesetsAPI, pluginChangesetView } from "./changesets-api"

function changeset(over: Partial<AgentChangeset> = {}): AgentChangeset {
  return {
    changesetId: "cs1",
    runId: "run-9",
    taskId: null,
    sessionId: "chat-1",
    agentId: null,
    agentKind: null,
    ownerRef: "root-1",
    workspaceId: "ws-primary",
    executionRoot: "/managed/b1/app",
    repoCommonDir: "/repos/app/.git",
    sourceRoot: "/repos/app",
    targetRef: "refs/heads/main",
    baseSha: "base",
    headSha: "head-1",
    changeRef: "refs/cognia/changesets/cs1",
    title: "Fix the parser",
    files: [
      {
        path: "src/a.ts",
        oldPath: null,
        status: "modified",
        insertions: 3,
        deletions: 1,
        binary: false,
        sensitive: false,
        excluded: false,
      },
    ],
    dependsOn: [],
    state: "ready",
    review: null,
    checks: [
      {
        headSha: "head-1",
        profileId: "unit",
        outcome: "passed",
        tier: null,
        reportDigest: "d1",
        logTail: "ok 12 tests\n/repos/app/src/a.ts",
        ranAt: 5,
      },
    ],
    requiredChecks: ["unit"],
    approval: null,
    pullRequest: null,
    integrationId: null,
    mergedSha: null,
    version: 2,
    createdAt: 1,
    updatedAt: 2,
    ...over,
  }
}

const BUNDLE = {
  bundleId: "b1",
  state: "active",
  leases: [{ role: "primary", workspaceId: "ws-primary", aliasPath: "/managed/b1/app" }],
}

beforeEach(() => {
  jest.clearAllMocks()
  mockHost.getChangeset.mockImplementation(async (id) => (id === "cs1" ? changeset() : null))
  mockBundle.mockResolvedValue(BUNDLE)
})

describe("the contract mirrors the Host's vocabulary exactly", () => {
  it("fails to compile when a state, gap or refusal is added on one side only", () => {
    const parity: [
      Same<ChangesetState, PluginChangesetState>,
      Same<EligibilityGap, PluginChangesetEligibilityGap>,
      Same<MergeChangesetRefusal, PluginChangesetMergeRefusal>,
      Same<
        PublishChangesetRefusal,
        Extract<PluginChangesetPublishResult, { outcome: "refused" }>["reason"]
      >,
      Same<
        Extract<ApproveChangesetResult, { outcome: "refused" }>["reason"],
        Extract<PluginChangesetApproveResult, { outcome: "refused" }>["reason"]
      >,
    ] = [true, true, true, true, true]
    expect(parity.every(Boolean)).toBe(true)
  })
})

describe("pluginChangesetView", () => {
  it("drops every local path and the check logs", () => {
    const view = pluginChangesetView(changeset(), "root-1")
    const text = JSON.stringify(view)
    expect(text).not.toContain("/repos/app")
    expect(text).not.toContain("/managed")
    for (const key of ["sourceRoot", "executionRoot", "repoCommonDir", "changeRef", "sessionId"]) {
      expect(view).not.toHaveProperty(key)
    }
    expect(view.checks[0]).toEqual({
      headSha: "head-1",
      profileId: "unit",
      outcome: "passed",
      tier: null,
      reportDigest: "d1",
      ranAt: 5,
    })
    expect(view).toMatchObject({ id: "cs1", rootId: "root-1", workspaceId: "ws-primary" })
  })
})

describe("createChangesetsAPI", () => {
  it("gates reads on git:read, writes on git:write, delivery on integrations:execute", () => {
    const api = createChangesetsAPI("acme")
    const map = guarded.mock.calls[0][0] as Record<string, string[]>
    expect(Object.keys(map).sort()).toEqual(Object.keys(api).sort())
    for (const permissions of Object.values(map)) expect(permissions).toContain("agent:control")
    expect(map.get).toContain("git:read")
    expect(map.capture).toContain("git:write")
    expect(map.publish).toEqual(expect.arrayContaining(["git:write", "integrations:execute"]))
    expect(map.merge).toEqual(expect.arrayContaining(["git:write", "integrations:execute"]))
  })

  it("captures the root's workspace and hands back a changeset it owns", async () => {
    const view = await createChangesetsAPI("acme").capture({
      rootId: "root-1",
      title: " Fix the parser ",
      targetRef: "refs/heads/main",
      requiredChecks: [" unit "],
    })
    expect(mockHost.captureChangeset).toHaveBeenCalledWith({
      workspaceId: "ws-primary",
      title: "Fix the parser",
      targetRef: "refs/heads/main",
      requiredChecks: ["unit"],
    })
    expect(view).toMatchObject({ id: "cs1", rootId: "root-1" })
  })

  it("re-captures only a changeset of the same root", async () => {
    const api = createChangesetsAPI("acme")
    await api.capture({ rootId: "root-1", title: "Again", changesetId: "cs1" })
    expect(mockHost.captureChangeset.mock.calls[0][0]).toMatchObject({ changesetId: "cs1" })
    await expect(
      api.capture({ rootId: "root-2", title: "Again", changesetId: "cs1" })
    ).rejects.toThrow(/another execution root/)
  })

  it("refuses a root without a live workspace, and a capture another owner ended up with", async () => {
    const api = createChangesetsAPI("acme")
    mockBundle.mockResolvedValueOnce(undefined)
    await expect(api.capture({ rootId: "root-1", title: "x" })).rejects.toThrow(/no workspace/)
    mockBundle.mockResolvedValueOnce({ ...BUNDLE, state: "archived" })
    await expect(api.capture({ rootId: "root-1", title: "x" })).rejects.toThrow(/no workspace/)
    mockHost.captureChangeset.mockResolvedValueOnce(changeset({ ownerRef: "someone-else" }))
    await expect(api.capture({ rootId: "root-1", title: "x" })).rejects.toThrow(/not owned/)
    await expect(api.capture({ rootId: "foreign", title: "x" })).rejects.toThrow(/execution roots/)
    await expect(
      api.capture({ rootId: "root-1", title: "x", requiredChecks: [""] })
    ).rejects.toThrow(/requiredChecks/)
  })

  it("reads only changesets of its own roots", async () => {
    const api = createChangesetsAPI("acme")
    expect(await api.get("cs1")).toMatchObject({ id: "cs1" })
    mockHost.getChangeset.mockResolvedValueOnce(changeset({ ownerRef: "foreign" }))
    expect(await api.get("cs1")).toBeNull()
    mockHost.getChangeset.mockResolvedValueOnce(changeset({ ownerRef: null }))
    expect(await api.get("cs1")).toBeNull()
    expect(await api.get("missing")).toBeNull()
    await expect(api.abandon("missing")).rejects.toThrow(/not a changeset of this plugin/)
  })

  it("lists a root's changesets newest first", async () => {
    mockHost.listChangesets.mockResolvedValueOnce([
      changeset({ changesetId: "old", createdAt: 1 }),
      changeset({ changesetId: "new", createdAt: 9 }),
      changeset({ changesetId: "stray", ownerRef: "root-2" }),
    ])
    const listed = await createChangesetsAPI("acme").list("root-1")
    expect(mockHost.listChangesets).toHaveBeenCalledWith({ ownerRef: "root-1" })
    expect(listed.map((row) => row.id)).toEqual(["new", "old"])
  })

  it("reviews through the Host's runtime for the root's Workspace, without a review agent", async () => {
    const signal = new AbortController().signal
    const view = await createChangesetsAPI("acme").review("cs1", { signal })
    expect(mockRuntimeInput).toHaveBeenCalledWith({ projectId: "w1", appSettings: null })
    expect(mockReview).toHaveBeenCalledWith("cs1", signal)
    expect(view.state).toBe("approved")
  })

  it("reads eligibility", async () => {
    expect(await createChangesetsAPI("acme").eligibility("cs1")).toEqual({
      eligible: false,
      gaps: [{ kind: "missingHumanApproval" }],
    })
  })

  it("approves and merges only on the changeset's own root", async () => {
    const api = createChangesetsAPI("acme")
    mockApprove.mockResolvedValueOnce({ outcome: "approved", changeset: changeset() })
    expect(
      await api.approve({ changesetId: "cs1", rootId: "root-1", decisionId: "d1" })
    ).toMatchObject({ outcome: "approved", changeset: { id: "cs1" } })
    expect(mockApprove).toHaveBeenCalledWith({
      changesetId: "cs1",
      rootRunId: "root-1",
      decisionInterruptId: "d1",
    })
    await expect(api.approve({ changesetId: "cs1", rootId: "root-2" })).rejects.toThrow(
      /another execution root/
    )
    mockApprove.mockResolvedValueOnce({
      outcome: "refused",
      reason: "not_accepted",
      state: "ready",
    })
    expect(await api.approve({ changesetId: "cs1", rootId: "root-1" })).toEqual({
      outcome: "refused",
      reason: "not_accepted",
      state: "ready",
    })
    await expect(
      api.merge({ changesetId: "cs1", rootId: "root-2", mergeMethod: "squash" })
    ).rejects.toThrow(/another execution root/)
    await expect(
      api.merge({ changesetId: "cs1", rootId: "root-1", mergeMethod: "octopus" as never })
    ).rejects.toThrow(/merge method/)
  })

  it("merges and hands back the receipt that closes the obligation", async () => {
    mockMerge.mockResolvedValueOnce({
      outcome: "merged",
      changeset: changeset({ state: "merged" }),
      merge: { receiptId: "m" },
      receipt: { kind: "pull-request-merge", ref: "cs1/m" },
    })
    const result = await createChangesetsAPI("acme").merge({
      changesetId: "cs1",
      rootId: "root-1",
      mergeMethod: "rebase",
    })
    expect(mockMerge).toHaveBeenCalledWith({
      changesetId: "cs1",
      rootRunId: "root-1",
      mergeMethod: "rebase",
      // Called outside a run, it is the delivered root that says who acts.
      credentialContext: { executionRunId: "root-1" },
    })
    expect(result).toEqual({
      outcome: "merged",
      changeset: expect.objectContaining({ state: "merged" }),
      receipt: { kind: "pull-request-merge", ref: "cs1/m" },
    })
  })

  it("publishes as the plugin under the run it was invoked in", async () => {
    const published = changeset({
      state: "approved",
      pullRequest: {
        receiptId: "pull-request:7:head-1",
        forge: "github",
        host: "github.com",
        repository: "acme/app",
        number: 7,
        url: "https://github.com/acme/app/pull/7",
        branch: "cognia/changesets/cs1",
        baseBranch: "main",
        headSha: "head-1",
        publishedAt: 9,
        merge: null,
      },
    })
    mockPublish.mockResolvedValueOnce({ outcome: "published", changeset: published })
    const result = await withPluginExecutionContext("acme", { executionRunId: "bot-run" }, () =>
      createChangesetsAPI("acme").publish({ changesetId: "cs1", body: "Closes MERC-1" })
    )
    expect(mockPublish).toHaveBeenCalledWith({
      changesetId: "cs1",
      authorization: { kind: "plugin", pluginId: "acme", executionRunId: "bot-run" },
      credentialContext: { executionRunId: "bot-run" },
      body: "Closes MERC-1",
    })
    expect(result).toMatchObject({
      outcome: "published",
      pullRequest: { number: 7, url: "https://github.com/acme/app/pull/7" },
    })
    expect(result).not.toHaveProperty("pullRequest.receiptId")
  })

  it("answers a held or refused publish without the policy's internals", async () => {
    const api = createChangesetsAPI("acme")
    mockPublish.mockResolvedValueOnce({ outcome: "held", review: { id: "r1", secret: true } })
    expect(await api.publish({ changesetId: "cs1" })).toEqual({ outcome: "held" })
    mockPublish.mockResolvedValueOnce({
      outcome: "refused",
      reason: "not_eligible",
      gaps: [{ kind: "missingCheck", profile: "unit" }],
    })
    expect(await api.publish({ changesetId: "cs1" })).toEqual({
      outcome: "refused",
      reason: "not_eligible",
      gaps: [{ kind: "missingCheck", profile: "unit" }],
    })
  })

  it("forwards merged_receipt_pending and verifyPullRequest cleanly", async () => {
    const api = createChangesetsAPI("acme")
    mockMerge.mockResolvedValueOnce({
      outcome: "merged_receipt_pending",
      changeset: changeset({ state: "approved" }),
      number: 7,
      headSha: "head-1",
      mergeSha: "m-sha",
      error: "store busy",
    })
    expect(await api.merge({ changesetId: "cs1", rootId: "root-1" })).toMatchObject({
      outcome: "merged_receipt_pending",
      number: 7,
      mergeSha: "m-sha",
      error: "store busy",
    })
    mockVerify.mockResolvedValueOnce({ outcome: "invalid", reason: "closed" })
    expect(await api.verifyPullRequest?.("cs1")).toEqual({
      outcome: "invalid",
      reason: "closed",
    })
  })

  it("abandons its own changeset", async () => {
    expect(await createChangesetsAPI("acme").abandon("cs1")).toMatchObject({ state: "abandoned" })
    expect(mockHost.abandonChangeset).toHaveBeenCalledWith("cs1")
  })
})
