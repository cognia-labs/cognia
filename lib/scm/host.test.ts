import {
  SCM_HOST_COMMANDS,
  bindScmHostToOrigin,
  createScmHost,
  scmErrorCode,
  scmHostForOrigin,
} from "./host"

jest.mock("@/lib/task-workspace/user-action", () => ({
  approvalAwareTransport: { call: jest.fn(async () => "via-transport") },
}))

describe("createScmHost", () => {
  it("maps every method to its host command with named arguments", async () => {
    const call = jest.fn(async () => ({}))
    const host = createScmHost(call as never)
    await host.captureChangeset({ workspaceId: "ws", title: "t" })
    await host.recordChangesetReview("cs", { verdict: "approve" } as never)
    await host.approveChangeset("cs", "sha", "user")
    await host.analyzeIntegration(["a", "b"])
    await host.publishIntegration("int", "cand", ["unit"])
    await host.listChangesets()
    expect(call.mock.calls).toEqual([
      ["task_workspace_changeset_capture", { input: { workspaceId: "ws", title: "t" } }],
      [
        "task_workspace_changeset_record_review",
        { changesetId: "cs", review: { verdict: "approve" } },
      ],
      ["task_workspace_changeset_approve", { changesetId: "cs", headSha: "sha", approver: "user" }],
      ["task_workspace_integration_analyze", { changesetIds: ["a", "b"], targetRef: null }],
      [
        "task_workspace_integration_publish",
        { integrationId: "int", candidateSha: "cand", requiredChecks: ["unit"] },
      ],
      ["task_workspace_changeset_list", { filter: {} }],
    ])
  })

  it("records a pull request and its merge under named arguments (ADR-0264 §6)", async () => {
    const call = jest.fn(async () => ({}))
    const host = createScmHost(call as never)
    const pullRequest = {
      forge: "github",
      host: "github.com",
      repository: "acme/repo",
      number: 7,
      url: "https://github.com/acme/repo/pull/7",
      branch: "cognia/changesets/cs",
      baseBranch: "main",
      headSha: "sha",
    }
    const merge = { number: 7, headSha: "sha", mergeSha: "m", mergedBy: "dana" }
    await host.recordChangesetPullRequest("cs", pullRequest)
    await host.recordChangesetPullRequestMerge("cs", merge)
    expect(call.mock.calls).toEqual([
      ["task_workspace_changeset_record_pull_request", { changesetId: "cs", pullRequest }],
      ["task_workspace_changeset_record_pull_request_merge", { changesetId: "cs", merge }],
    ])
  })

  it("sends the executor hold and the stop confirmation only when given", async () => {
    const call = jest.fn(async () => ({}))
    const host = createScmHost(call as never)
    const check = { profileId: "unit" } as never
    await host.recordIntegrationCheck("int", "cand", check)
    await host.recordIntegrationCheck("int", "cand", check, { executorStopUnprovenUntil: 9 })
    await host.abortIntegration("int")
    await host.abortIntegration("int", { executorStopped: false })
    await host.abortIntegration("int", { executorStopped: true })
    expect(call.mock.calls).toEqual([
      [
        "task_workspace_integration_record_check",
        { integrationId: "int", candidateSha: "cand", check },
      ],
      [
        "task_workspace_integration_record_check",
        { integrationId: "int", candidateSha: "cand", check, executorStopUnprovenUntil: 9 },
      ],
      ["task_workspace_integration_abort", { integrationId: "int" }],
      ["task_workspace_integration_abort", { integrationId: "int" }],
      ["task_workspace_integration_abort", { integrationId: "int", executorStopped: true }],
    ])
  })

  it("drops the hold and the confirmation only for a Host whose contract predates them", async () => {
    const olderHost = Object.assign(new Error("contract"), { code: "contract_input_violation" })
    const call = jest.fn(async (..._args: unknown[]) => ({}))
    const host = createScmHost(call as never)
    const check = { profileId: "unit" } as never
    call.mockRejectedValueOnce(olderHost)
    await host.recordIntegrationCheck("int", "cand", check, { executorStopUnprovenUntil: 9 })
    call.mockRejectedValueOnce(olderHost)
    await host.abortIntegration("int", { executorStopped: true })
    expect(call.mock.calls).toEqual([
      [
        "task_workspace_integration_record_check",
        { integrationId: "int", candidateSha: "cand", check, executorStopUnprovenUntil: 9 },
      ],
      [
        "task_workspace_integration_record_check",
        { integrationId: "int", candidateSha: "cand", check },
      ],
      ["task_workspace_integration_abort", { integrationId: "int", executorStopped: true }],
      ["task_workspace_integration_abort", { integrationId: "int" }],
    ])
    // Any other refusal is the Host's answer: a held run must not be aborted around it.
    call.mockRejectedValueOnce({ code: "executor_stop_unproven", message: "held" })
    await expect(host.abortIntegration("int", { executorStopped: true })).rejects.toMatchObject({
      code: "executor_stop_unproven",
    })
    expect(call).toHaveBeenCalledTimes(5)
  })

  it("goes through the approval-aware transport by default", async () => {
    await expect(createScmHost().getIntegration("int")).resolves.toBe("via-transport")
  })

  it("names every command once, in the task_workspace family", () => {
    const names = Object.values(SCM_HOST_COMMANDS)
    expect(new Set(names).size).toBe(names.length)
    for (const name of names)
      expect(name).toMatch(/^task_workspace_(changeset|integration)_[a-z_]+$/)
  })
})

describe("scmErrorCode", () => {
  it("reads the code of a structured host error and nothing else", () => {
    expect(scmErrorCode({ code: "target_moved", message: "m", retryable: false })).toBe(
      "target_moved"
    )
    expect(scmErrorCode(new Error("target moved"))).toBeNull()
    expect(scmErrorCode("target moved")).toBeNull()
    expect(scmErrorCode({ code: 3 })).toBeNull()
    expect(scmErrorCode(null)).toBeNull()
  })
})

describe("bindScmHostToOrigin", () => {
  it("binds a host that follows the selection to the operation's Host and keeps a caller's own", async () => {
    // Postfix review P05: a check's changeset calls stayed on whichever Host
    // was selected at each call.
    const { approvalAwareTransport } = jest.requireMock("@/lib/task-workspace/user-action") as {
      approvalAwareTransport: { call: jest.Mock }
    }
    approvalAwareTransport.call.mockClear()
    const origin = { kind: "remote" as const, hostId: "A" }
    const bound = bindScmHostToOrigin(createScmHost(), origin)
    await bound.getChangeset("cs")
    expect(approvalAwareTransport.call).toHaveBeenCalledWith(
      "task_workspace_changeset_get",
      { changesetId: "cs" },
      origin
    )
    const own = createScmHost(jest.fn(async () => ({})) as never)
    expect(bindScmHostToOrigin(own, origin)).toBe(own)
    await scmHostForOrigin(origin).abortIntegration("int")
    expect(approvalAwareTransport.call).toHaveBeenLastCalledWith(
      "task_workspace_integration_abort",
      { integrationId: "int" },
      origin
    )
  })
})
