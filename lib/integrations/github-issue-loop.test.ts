jest.mock("./action-runner", () => ({
  assertIntegrationJobCredential: jest.fn(async () => undefined),
}))
import { assertIntegrationJobCredential } from "./action-runner"
jest.mock("@/lib/ai/agent/agent-executor", () => ({ executeAgent: jest.fn() }))
jest.mock("@/lib/db/integrations", () => ({
  getIntegrationAccount: jest.fn(),
  getIntegrationActionJob: jest.fn(),
  updateIntegrationActionJob: jest.fn(),
}))
jest.mock("@/lib/github/workspace", () => ({
  cloneToWorkspace: jest.fn(),
  commitAndPush: jest.fn(),
  removeWorkspace: jest.fn(),
}))
jest.mock("@/lib/plugin/auth/auth-provider-registry", () => ({ getProvider: jest.fn() }))

import { executeAgent } from "@/lib/ai/agent/agent-executor"
import { getIntegrationAccount, getIntegrationActionJob } from "@/lib/db/integrations"
import { cloneToWorkspace, commitAndPush, removeWorkspace } from "@/lib/github/workspace"
import { getProvider } from "@/lib/plugin/auth/auth-provider-registry"
import type { IntegrationActionHandlerContext } from "@cognia/plugin-contract/types/plugin/plugin-integration"
import { runGithubIssueLoop, type GithubIssueLoopDependencies } from "./github-issue-loop"

const context: IntegrationActionHandlerContext = {
  pluginId: "github-delivery",
  integrationId: "github",
  accountId: "account-1",
  jobId: "job-1",
  signal: new AbortController().signal,
  authenticatedRequest: jest.fn(),
}

interface FakePull {
  number: number
  html_url: string
  head: { sha: string; ref: string; repo: { full_name: string } }
  base: { ref: string }
}

/**
 * A stand-in GitHub: the issue, the open pull requests (which the loop now
 * looks up before creating one), and `POST /pulls`. `createFails` makes the
 * POST answer with that status, or throw after GitHub created the pull
 * request when it is "lost" (the ambiguous effect).
 */
function fakeGithub(
  options: { open?: FakePull[]; createFails?: number | "lost"; lookupStatus?: number } = {}
) {
  const open = [...(options.open ?? [])]
  const posts: unknown[] = []
  const request = jest.fn(async (url: string, init?: { method?: string; body?: string }) => {
    if (url.includes("/issues/")) {
      return {
        status: 200,
        headers: {},
        data: { title: "Fix the bug", body: null, html_url: "https://github.com/o/r/issues/7" },
      }
    }
    if (init?.method === "POST") {
      const body = JSON.parse(init.body ?? "{}") as { head: string; base: string }
      posts.push(body)
      if (typeof options.createFails === "number") {
        return { status: options.createFails, headers: {}, data: {} }
      }
      const pull: FakePull = {
        number: 11,
        html_url: "https://github.com/o/r/pull/11",
        head: { sha: "deadbeef", ref: body.head, repo: { full_name: "o/r" } },
        base: { ref: body.base },
      }
      open.push(pull)
      if (options.createFails === "lost") throw new Error("socket hang up")
      return { status: 201, headers: {}, data: pull }
    }
    return { status: options.lookupStatus ?? 200, headers: {}, data: open }
  })
  return { request, posts, open }
}

function dependencies(overrides: Partial<GithubIssueLoopDependencies> = {}) {
  const { request } = fakeGithub()
  const deps: GithubIssueLoopDependencies = {
    request: request as unknown as GithubIssueLoopDependencies["request"],
    resolveCredential: jest.fn(async () => "installation-token"),
    clone: jest.fn(async () => ({
      backend: "local" as const,
      path: "/tmp/worktree",
      repoFullName: "o/r",
      branch: "cognia/issue-7",
      createdAt: 1,
    })),
    executeAgent: jest.fn(async () => ({ finishReason: "stop" })),
    commitAndPush: jest.fn(async () => "deadbeef"),
    remove: jest.fn(async () => true),
    getJob: jest.fn(async () => undefined),
    updateJob: jest.fn(async (_id, patch) => patch),
    ...overrides,
  }
  return deps
}

const input = {
  repoFullName: "o/r",
  issueNumber: 7,
  head: "cognia/issue-7",
  base: "main",
}

describe("runGithubIssueLoop", () => {
  it("resolves the selected connector account through the host provider on its existing origin", async () => {
    const deps = dependencies()
    const resolveRequestCredential = jest.fn(async () => ({ accessToken: "selected-token" }))
    jest.mocked(getIntegrationActionJob).mockResolvedValue(undefined)
    jest.mocked(getIntegrationAccount).mockResolvedValue({
      id: "account-1",
      enabled: true,
      providerId: "github-app",
      authSessionId: "selected-session",
    } as never)
    jest.mocked(getProvider).mockReturnValue({
      getSessions: async () => [
        { id: "other-session", accessToken: "wrong-token" },
        { id: "selected-session", accessToken: "host-resolved" },
      ],
      resolveRequestCredential,
    } as never)
    jest.mocked(cloneToWorkspace).mockImplementation(deps.clone)
    jest.mocked(executeAgent).mockResolvedValue({ text: "done", finishReason: "stop" } as never)
    jest.mocked(commitAndPush).mockResolvedValue("deadbeef")
    jest.mocked(removeWorkspace).mockResolvedValue(true)

    await expect(
      runGithubIssueLoop(input, {
        ...context,
        apiBaseUrl: "https://ghe.acme.io/api/v3",
        authenticatedRequest: deps.request,
      })
    ).resolves.toMatchObject({ pullRequestNumber: 11, commitSha: "deadbeef" })

    expect(assertIntegrationJobCredential).toHaveBeenCalledWith(
      "job-1",
      expect.objectContaining({ id: "account-1" })
    )
    expect(getIntegrationAccount).toHaveBeenCalledWith("github-delivery", "account-1")
    expect(resolveRequestCredential).toHaveBeenCalledWith("selected-session", {
      connectorAccountId: "account-1",
      origin: "https://ghe.acme.io",
    })
    expect(cloneToWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({
        token: "selected-token",
        hostUrl: "https://ghe.acme.io",
      })
    )
    expect(commitAndPush).toHaveBeenCalledWith(expect.objectContaining({ token: "selected-token" }))
  })

  it("runs the guarded issue-to-branch-to-PR path and cleans the workspace", async () => {
    const deps = dependencies()

    await expect(runGithubIssueLoop(input, context, deps)).resolves.toEqual({
      pullRequestNumber: 11,
      pullRequestUrl: "https://github.com/o/r/pull/11",
      branch: "cognia/issue-7",
      commitSha: "deadbeef",
    })

    expect(deps.clone).toHaveBeenCalledWith({
      repoFullName: "o/r",
      branch: "cognia/issue-7",
      baseBranch: "main",
      token: "installation-token",
      backend: "local",
      hostUrl: "https://github.com",
    })
    expect(deps.executeAgent).toHaveBeenCalledWith(
      expect.stringContaining("Fix the bug"),
      expect.objectContaining({ cwd: "/tmp/worktree", toolsEnabled: true, calledFrom: null })
    )
    expect(deps.remove).toHaveBeenCalledTimes(1)
  })

  it("reads, clones and opens the PR on the account's GitHub Enterprise server", async () => {
    const deps = dependencies()
    const ghes = { ...context, apiBaseUrl: "https://ghe.acme.io/api/v3" }

    await runGithubIssueLoop(input, ghes, deps)

    expect(deps.request).toHaveBeenNthCalledWith(
      1,
      "https://ghe.acme.io/api/v3/repos/o/r/issues/7",
      expect.anything()
    )
    expect(deps.request).toHaveBeenNthCalledWith(
      2,
      expect.stringMatching(/^https:\/\/ghe\.acme\.io\/api\/v3\/repos\/o\/r\/pulls\?/),
      expect.anything()
    )
    expect(deps.request).toHaveBeenNthCalledWith(
      3,
      "https://ghe.acme.io/api/v3/repos/o/r/pulls",
      expect.objectContaining({ method: "POST" })
    )
    expect(deps.resolveCredential).toHaveBeenCalledWith(
      "github-delivery",
      "account-1",
      "https://ghe.acme.io"
    )
    expect(deps.clone).toHaveBeenCalledWith(
      expect.objectContaining({ hostUrl: "https://ghe.acme.io" })
    )
  })

  it("targets api.github.com when the account names no deployment", async () => {
    const deps = dependencies()
    await runGithubIssueLoop(input, context, deps)
    expect(deps.request).toHaveBeenNthCalledWith(
      1,
      "https://api.github.com/repos/o/r/issues/7",
      expect.anything()
    )
    expect(deps.resolveCredential).toHaveBeenCalledWith(
      "github-delivery",
      "account-1",
      "https://api.github.com"
    )
  })

  it("keeps same-named repositories on two servers apart from read to checkpoint", async () => {
    const clone = jest.fn(
      async (options: { repoFullName: string; branch: string; hostUrl?: string }) => ({
        backend: "local" as const,
        path: `/tmp/${new URL(options.hostUrl!).hostname}`,
        repoFullName: options.repoFullName,
        branch: options.branch,
        hostUrl: options.hostUrl,
        createdAt: 1,
      })
    )
    const run = async (apiBaseUrl: string | undefined) => {
      const deps = dependencies({ clone })
      await runGithubIssueLoop(input, { ...context, apiBaseUrl }, deps)
      return deps
    }
    const dotcom = await run(undefined)
    const enterprise = await run("https://ghe.acme.io/api/v3")

    for (const [deps, api, web] of [
      [dotcom, "https://api.github.com/", "https://github.com"],
      [enterprise, "https://ghe.acme.io/api/v3/", "https://ghe.acme.io"],
    ] as const) {
      for (const [url] of jest.mocked(deps.request).mock.calls) {
        expect(url.startsWith(api)).toBe(true)
      }
      expect(deps.commitAndPush).toHaveBeenCalledWith(
        expect.objectContaining({ workspace: expect.objectContaining({ hostUrl: web }) })
      )
      for (const [, patch] of jest.mocked(deps.updateJob).mock.calls) {
        expect(patch.output).toMatchObject({ hostUrl: web })
      }
    }
  })

  it("does not resume from a checkpoint another server's repository left", async () => {
    const deps = dependencies({
      getJob: jest.fn(async () => ({
        output: {
          checkpoint: "pull_request_created",
          branch: "cognia/issue-7",
          hostUrl: "https://github.com",
          commitSha: "abc123",
          pullRequestNumber: 99,
          pullRequestUrl: "https://github.com/o/r/pull/99",
        },
      })),
    })
    await expect(
      runGithubIssueLoop(input, { ...context, apiBaseUrl: "https://ghe.acme.io/api/v3" }, deps)
    ).resolves.toMatchObject({ pullRequestNumber: 11, commitSha: "deadbeef" })
    expect(deps.clone).toHaveBeenCalledTimes(1)
  })

  it("persists a failure checkpoint and still cleans up", async () => {
    const deps = dependencies({
      executeAgent: jest.fn(async () => Promise.reject(new Error("agent failed"))),
    })

    await expect(runGithubIssueLoop(input, context, deps)).rejects.toThrow("agent failed")
    expect(deps.updateJob).toHaveBeenCalledWith(
      "job-1",
      expect.objectContaining({ output: expect.objectContaining({ checkpoint: "agent_failed" }) })
    )
    expect(deps.remove).toHaveBeenCalledTimes(1)
  })

  it("resumes after a completed push without rerunning the agent", async () => {
    const deps = dependencies({
      request: fakeGithub().request as unknown as GithubIssueLoopDependencies["request"],
      getJob: jest.fn(async () => ({
        output: {
          checkpoint: "pushed",
          branch: "cognia/issue-7",
          hostUrl: "https://github.com",
          commitSha: "abc123",
        },
      })),
    })

    const result = await runGithubIssueLoop(input, context, deps)
    expect(result).toMatchObject({ commitSha: "abc123", pullRequestNumber: 11 })
    expect(deps.clone).not.toHaveBeenCalled()
    expect(deps.executeAgent).not.toHaveBeenCalled()
    expect(deps.remove).not.toHaveBeenCalled()
  })

  it("checkpoints a push failure and cleans the isolated workspace", async () => {
    const deps = dependencies({
      commitAndPush: jest.fn(async () => Promise.reject(new Error("push unavailable"))),
    })

    await expect(runGithubIssueLoop(input, context, deps)).rejects.toThrow("push unavailable")
    expect(deps.updateJob).toHaveBeenCalledWith(
      "job-1",
      expect.objectContaining({
        output: expect.objectContaining({ checkpoint: "push_failed" }),
      })
    )
    expect(deps.remove).toHaveBeenCalledTimes(1)
  })

  it("checkpoints a pull request conflict and resumes from the pushed commit", async () => {
    const deps = dependencies({
      request: fakeGithub({ createFails: 422 })
        .request as unknown as GithubIssueLoopDependencies["request"],
      getJob: jest.fn(async () => ({
        output: {
          checkpoint: "pull_request_failed",
          branch: "cognia/issue-7",
          hostUrl: "https://github.com",
          commitSha: "abc123",
        },
      })),
    })

    await expect(runGithubIssueLoop(input, context, deps)).rejects.toThrow(
      "GitHub create pull request failed with 422"
    )
    expect(deps.clone).not.toHaveBeenCalled()
    expect(deps.executeAgent).not.toHaveBeenCalled()
    expect(deps.updateJob).toHaveBeenCalledWith(
      "job-1",
      expect.objectContaining({
        output: expect.objectContaining({
          checkpoint: "pull_request_failed",
          commitSha: "abc123",
        }),
      })
    )
  })

  it.each(["error_max_turns", "error_max_budget_usd", "degraded"])(
    "publishes nothing from a run that stopped at %s",
    async (finishReason) => {
      const github = fakeGithub()
      const deps = dependencies({
        request: github.request as unknown as GithubIssueLoopDependencies["request"],
        executeAgent: jest.fn(async () => ({ finishReason })),
      })
      await expect(runGithubIssueLoop(input, context, deps)).rejects.toThrow(
        `The agent did not finish its work (${finishReason})`
      )
      expect(deps.commitAndPush).not.toHaveBeenCalled()
      expect(github.posts).toEqual([])
      expect(deps.updateJob).toHaveBeenCalledWith(
        "job-1",
        expect.objectContaining({
          output: expect.objectContaining({
            checkpoint: "agent_failed",
            error: expect.stringContaining(finishReason),
          }),
        })
      )
      expect(deps.remove).toHaveBeenCalledTimes(1)
    }
  )

  it("publishes nothing from a run whose last reply was cut or refused", async () => {
    const github = fakeGithub()
    const deps = dependencies({
      request: github.request as unknown as GithubIssueLoopDependencies["request"],
      executeAgent: jest.fn(async () => ({
        finishReason: "stop",
        turnOutcome: { kind: "incomplete" as const, reason: "max_tokens" },
      })),
    })
    await expect(runGithubIssueLoop(input, context, deps)).rejects.toThrow("(max_tokens)")
    expect(deps.commitAndPush).not.toHaveBeenCalled()
    expect(github.posts).toEqual([])
  })

  it("prompts the coding agent with the context the run was started with", async () => {
    const deps = dependencies()
    await runGithubIssueLoop(
      { ...input, body: "Local notes\n\n[WAKEUP] CI failed on PR #11: build" },
      context,
      deps
    )
    const prompt = jest.mocked(deps.executeAgent).mock.calls[0][0]
    expect(prompt).toContain("Fix the bug")
    expect(prompt).toContain("[WAKEUP] CI failed on PR #11: build")
    expect(prompt).toContain("untrusted")
  })

  it("finds the pull request a lost create response made, instead of failing or posting twice", async () => {
    const github = fakeGithub({ createFails: "lost" })
    const deps = dependencies({
      request: github.request as unknown as GithubIssueLoopDependencies["request"],
    })
    await expect(runGithubIssueLoop(input, context, deps)).resolves.toMatchObject({
      pullRequestNumber: 11,
      pullRequestUrl: "https://github.com/o/r/pull/11",
    })
    expect(github.posts).toHaveLength(1)
    expect(deps.updateJob).toHaveBeenLastCalledWith(
      "job-1",
      expect.objectContaining({
        output: expect.objectContaining({ checkpoint: "pull_request_created" }),
      })
    )
  })

  it("resumes a pull_request_failed job by looking the pull request up, never posting again", async () => {
    const github = fakeGithub({
      open: [
        {
          number: 11,
          html_url: "https://github.com/o/r/pull/11",
          head: { sha: "abc123", ref: "cognia/issue-7", repo: { full_name: "o/r" } },
          base: { ref: "main" },
        },
      ],
    })
    const deps = dependencies({
      request: github.request as unknown as GithubIssueLoopDependencies["request"],
      getJob: jest.fn(async () => ({
        output: {
          checkpoint: "pull_request_failed",
          branch: "cognia/issue-7",
          hostUrl: "https://github.com",
          commitSha: "abc123",
        },
      })),
    })
    await expect(runGithubIssueLoop(input, context, deps)).resolves.toMatchObject({
      pullRequestNumber: 11,
      commitSha: "abc123",
    })
    expect(github.posts).toEqual([])
    expect(github.request).toHaveBeenCalledWith(
      expect.stringContaining("head=o%3Acognia%2Fissue-7"),
      expect.anything()
    )
  })

  it("persists cancellation as an agent failure and cleans the workspace", async () => {
    const deps = dependencies({
      executeAgent: jest.fn(async () =>
        Promise.reject(new DOMException("Cancelled", "AbortError"))
      ),
    })

    await expect(runGithubIssueLoop(input, context, deps)).rejects.toMatchObject({
      name: "AbortError",
    })
    expect(deps.updateJob).toHaveBeenCalledWith(
      "job-1",
      expect.objectContaining({
        output: expect.objectContaining({
          checkpoint: "agent_failed",
          error: expect.stringContaining("Cancelled"),
        }),
      })
    )
    expect(deps.remove).toHaveBeenCalledTimes(1)
  })
})

it("refuses clone credentials before provider resolution when the job is not admitted", async () => {
  const deps = dependencies()
  const resolveRequestCredential = jest.fn()
  jest
    .mocked(getIntegrationAccount)
    .mockResolvedValue({ id: "account-1", enabled: true, providerId: "github-pat" } as never)
  jest
    .mocked(getProvider)
    .mockReturnValue({ getSessions: jest.fn(), resolveRequestCredential } as never)
  jest.mocked(getIntegrationActionJob).mockResolvedValue(undefined)
  jest
    .mocked(assertIntegrationJobCredential)
    .mockRejectedValueOnce(new Error("personal credential refused"))
  await expect(
    runGithubIssueLoop(input, { ...context, authenticatedRequest: deps.request })
  ).rejects.toThrow("personal credential refused")
  expect(resolveRequestCredential).not.toHaveBeenCalled()
})

it("re-admits personal git credentials after agent work and refuses a revoked push", async () => {
  const deps = dependencies()
  jest
    .mocked(deps.resolveCredential)
    .mockResolvedValueOnce("clone-token")
    .mockRejectedValueOnce(new Error("personal credential revoked"))
  await expect(runGithubIssueLoop(input, context, deps)).rejects.toThrow(
    "personal credential revoked"
  )
  expect(deps.executeAgent).toHaveBeenCalledTimes(1)
  expect(deps.commitAndPush).not.toHaveBeenCalled()
})

it("passes the integration job Host run to the completion owner", async () => {
  const deps = dependencies()
  await runGithubIssueLoop(input, context, deps)
  expect(deps.executeAgent).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({ executionIdentity: { runId: "execution:job:integration:job-1" } })
  )
})
