import type { ExecutionRunInterrupt } from "@cognia/plugin-contract/types/execution/run"
import type { IntegrationWriteDecision } from "@/lib/policy/action-review/plan-integration"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { GITHUB_DOT_COM } from "@/lib/github/host"
import type { HeldIntegrationJobPush } from "@/lib/integrations/outbound-hold"
import type { GitPushTarget } from "@cognia/plugin-contract/types/git/index"
import type { OctokitLike } from "@/lib/github/pr-observe/types"

import type { ScmHost } from "./host"
import {
  approveChangesetFromAcceptance,
  branchOfRef,
  changesetBranch,
  mergeChangesetPullRequest,
  openBranchPullRequest,
  publishChangesetPullRequest,
  pullRequestTextOf,
  type BranchPullRequestDeps,
  type ChangesetPullRequestDeps,
} from "./pull-request"
import type {
  AgentChangeset,
  EligibilityGap,
  RecordChangesetPullRequest,
  RecordChangesetPullRequestMerge,
} from "./types"

const LIST = "GET /repos/{owner}/{repo}/pulls"
const CREATE = "POST /repos/{owner}/{repo}/pulls"
const READ = "GET /repos/{owner}/{repo}/pulls/{pull_number}"
const MERGE = "PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge"
const REF = "GET /repos/{owner}/{repo}/git/ref/{ref}"

function changeset(over: Partial<AgentChangeset> = {}): AgentChangeset {
  return {
    changesetId: "cs1",
    runId: null,
    taskId: null,
    sessionId: null,
    agentId: null,
    agentKind: null,
    ownerRef: null,
    workspaceId: "ws1",
    executionRoot: "/exec",
    repoCommonDir: "/repo/.git",
    sourceRoot: "/repo",
    targetRef: "refs/heads/main",
    baseSha: "base",
    headSha: "head-1",
    changeRef: "refs/cognia/changesets/cs1",
    title: "Fix the parser",
    files: [],
    dependsOn: [],
    state: "approved",
    review: null,
    checks: [],
    requiredChecks: ["unit"],
    approval: null,
    pullRequest: null,
    integrationId: null,
    mergedSha: null,
    version: 3,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  }
}

/** A Host that keeps one changeset and enforces what the Rust record does. */
function fakeHost(initial: AgentChangeset, gaps: EligibilityGap[] = []) {
  const state = { current: initial, gaps }
  const host = {
    getChangeset: jest.fn(async (id: string) =>
      id === state.current.changesetId ? state.current : null
    ),
    changesetEligibility: jest.fn(async () => ({
      eligible: state.gaps.length === 0,
      gaps: state.gaps,
    })),
    recordChangesetPullRequest: jest.fn(async (_id: string, input: RecordChangesetPullRequest) => {
      if (input.headSha !== state.current.headSha) throw { code: "stale_head", message: "stale" }
      state.current = {
        ...state.current,
        version: state.current.version + 1,
        pullRequest: {
          receiptId: `pull-request:${input.number}:${input.headSha}`,
          ...input,
          publishedAt: 10,
          merge: null,
        },
      }
      return state.current
    }),
    approveChangeset: jest.fn(async (_id: string, headSha: string, approver: string) => {
      if (headSha !== state.current.headSha) throw { code: "stale_head", message: "stale" }
      state.current = {
        ...state.current,
        version: state.current.version + 1,
        approval: { headSha, approver, approvedAt: 30 },
      }
      return state.current
    }),
    recordChangesetPullRequestMerge: jest.fn(
      async (_id: string, input: RecordChangesetPullRequestMerge) => {
        const pull = state.current.pullRequest
        if (!pull || pull.headSha !== input.headSha) throw { code: "stale_head", message: "stale" }
        state.current = {
          ...state.current,
          state: "merged",
          mergedSha: input.mergeSha,
          pullRequest: {
            ...pull,
            merge: {
              receiptId: `pull-request-merge:${input.number}:${input.mergeSha}`,
              headSha: input.headSha,
              mergeSha: input.mergeSha,
              mergedBy: input.mergedBy,
              mergedAt: 20,
            },
          },
        }
        return state.current
      }
    ),
  }
  return { host: host as unknown as ScmHost & typeof host, state }
}

type Answer = { status: number; data: unknown } | Error

const ISSUE_COMMENTS = "GET /repos/{owner}/{repo}/issues/{issue_number}/comments"
const REVIEW_COMMENTS = "GET /repos/{owner}/{repo}/pulls/{pull_number}/comments"
const REVIEWS = "GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews"
const OPINIONS = new Set([ISSUE_COMMENTS, REVIEW_COMMENTS, REVIEWS])
const NO_OPINIONS: Answer = { status: 200, data: [] }
const NO_BRANCH: Answer = Object.assign(new Error("Not Found"), { status: 404 })
const branchAt = (sha: string): Answer => ({ status: 200, data: { object: { sha } } })

/**
 * An Octokit whose answers are keyed by route, consumed in order. Unless told,
 * nobody commented and no branch was published.
 */
function octokit(routes: Record<string, Answer[]>) {
  const request = jest.fn<
    ReturnType<OctokitLike["request"]>,
    [route: string, params?: Record<string, unknown>]
  >(async (route) => {
    const next =
      routes[route]?.shift() ??
      (OPINIONS.has(route) ? NO_OPINIONS : route === REF ? NO_BRANCH : undefined)
    if (!next) throw new Error(`unexpected ${route}`)
    if (next instanceof Error) throw next
    return { headers: {}, ...next }
  })
  return { request }
}

function pullRow(head: string, number = 7) {
  return {
    number,
    html_url: `https://github.com/acme/repo/pull/${number}`,
    head: { sha: head, ref: changesetBranch("cs1"), repo: { full_name: "acme/repo" } },
    base: { ref: "main" },
  }
}

const proceed: IntegrationWriteDecision = {
  action: "proceed",
  outbound: { ownerRef: "plugin:acme.delivery" },
}

function deps(
  host: ScmHost,
  client: ReturnType<typeof octokit> | null,
  over: Partial<ChangesetPullRequestDeps> = {}
) {
  return {
    host,
    resolveRepository: jest.fn(async () => ({
      remote: "origin",
      fullName: "acme/repo",
      host: GITHUB_DOT_COM,
    })),
    octokitFor: jest.fn(async () => client),
    pushHead: jest.fn(async () => undefined),
    planWrite: jest.fn(async () => proceed),
    pushHold: jest.fn(async () => undefined),
    recordReceipt: jest.fn(async () => undefined),
    recordHumanWrite: jest.fn(async () => undefined),
    listDecisions: jest.fn(async () => [] as ExecutionRunInterrupt[]),
    scopeRevisionOf: jest.fn(async () => undefined as number | undefined),
    voidAcceptance: jest.fn(async () => undefined),
    ...over,
  }
}

const PLUGIN = { kind: "plugin", pluginId: "acme.delivery" } as const
const RUN = { executionRunId: "root-1" }
const PUBLISH = { authorization: PLUGIN, credentialContext: RUN }
const ROOT = { rootRunId: "root-1", credentialContext: RUN }

describe("changeset branch names", () => {
  it("publishes every head of a changeset to its own branch, into the target's branch", () => {
    expect(changesetBranch("cs1")).toBe("cognia/changesets/cs1")
    expect(branchOfRef("refs/heads/release/2")).toBe("release/2")
    expect(branchOfRef("main")).toBe("main")
  })
})

describe("publishChangesetPullRequest (ADR-0264 §6)", () => {
  it("pushes the verified head, opens the pull request once, and records it", async () => {
    const { host, state } = fakeHost(changeset())
    const client = octokit({
      [LIST]: [{ status: 200, data: [] }],
      [CREATE]: [{ status: 201, data: pullRow("head-1") }],
    })
    const d = deps(host, client)
    const result = await publishChangesetPullRequest(
      { changesetId: "cs1", ...PUBLISH, body: "Closes MERC-1" },
      d
    )
    expect(result).toMatchObject({
      outcome: "published",
      pullRequest: {
        number: 7,
        headSha: "head-1",
        branch: "cognia/changesets/cs1",
        baseBranch: "main",
        repository: "acme/repo",
        host: "github.com",
        forge: "github",
      },
    })
    expect(d.planWrite).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: "github.openPr",
        authorization: PLUGIN,
        targets: [expect.objectContaining({ kind: "repository" })],
      })
    )
    expect(d.pushHead).toHaveBeenCalledWith({
      repoPath: "/repo",
      remote: "origin",
      headSha: "head-1",
      branch: "cognia/changesets/cs1",
    })
    expect(client.request).toHaveBeenCalledWith(
      CREATE,
      expect.objectContaining({
        head: "cognia/changesets/cs1",
        base: "main",
        title: "Fix the parser",
        body: "Closes MERC-1",
      })
    )
    expect(state.current.pullRequest?.number).toBe(7)
  })

  const RECORDED = {
    receiptId: "pull-request:7:head-1",
    forge: "github",
    host: "github.com",
    repository: "acme/repo",
    number: 7,
    url: "https://github.com/acme/repo/pull/7",
    branch: "cognia/changesets/cs1",
    baseBranch: "main",
    headSha: "head-1",
    publishedAt: 5,
    merge: null,
  } as const
  const onGithub = (over: Record<string, unknown> = {}): Answer => ({
    status: 200,
    data: { state: "open", merged: false, head: { sha: "head-1" }, base: { ref: "main" }, ...over },
  })

  it("returns the recorded pull request without pushing or asking again", async () => {
    const { host } = fakeHost(changeset({ pullRequest: RECORDED }))
    const d = deps(host, octokit({ [READ]: [onGithub()] }))
    expect(await publishChangesetPullRequest({ changesetId: "cs1", ...PUBLISH }, d)).toMatchObject({
      outcome: "published",
      pullRequest: { number: 7 },
    })
    expect(d.pushHead).not.toHaveBeenCalled()
    expect(d.planWrite).not.toHaveBeenCalled()
    expect(host.recordChangesetPullRequest).not.toHaveBeenCalled()
  })

  it("replaces a recorded pull request that was closed, rather than returning it again", async () => {
    const { host, state } = fakeHost(changeset({ pullRequest: RECORDED }))
    const client = octokit({
      [READ]: [onGithub({ state: "closed" })],
      // The branch went with the pull request.
      [LIST]: [{ status: 200, data: [] }],
      [CREATE]: [{ status: 201, data: pullRow("head-1", 8) }],
    })
    const d = deps(host, client)
    expect(await publishChangesetPullRequest({ changesetId: "cs1", ...PUBLISH }, d)).toMatchObject({
      outcome: "published",
      pullRequest: { number: 8 },
    })
    // A lease on the old tip would be refused: there is no such branch now.
    expect(d.pushHead).toHaveBeenCalledWith({
      repoPath: "/repo",
      remote: "origin",
      headSha: "head-1",
      branch: "cognia/changesets/cs1",
    })
    expect(state.current.pullRequest?.number).toBe(8)
  })

  it.each([
    ["head_moved", { head: { sha: "somebody-else" } }],
    ["base_moved", { base: { ref: "release" } }],
  ])("says so when the recorded pull request has %s", async (reason, over) => {
    const { host } = fakeHost(changeset({ pullRequest: RECORDED }))
    const d = deps(host, octokit({ [READ]: [onGithub(over)] }))
    expect(await publishChangesetPullRequest({ changesetId: "cs1", ...PUBLISH }, d)).toEqual({
      outcome: "refused",
      reason,
    })
    expect(d.pushHead).not.toHaveBeenCalled()
  })

  it("does not push a head the branch already has", async () => {
    const { host } = fakeHost(changeset())
    const d = deps(
      host,
      octokit({ [REF]: [branchAt("head-1")], [LIST]: [{ status: 200, data: [pullRow("head-1")] }] })
    )
    expect(await publishChangesetPullRequest({ changesetId: "cs1", ...PUBLISH }, d)).toMatchObject({
      outcome: "published",
    })
    expect(d.pushHead).not.toHaveBeenCalled()
  })

  it("leaves somebody else's commit on the branch alone", async () => {
    const { host } = fakeHost(
      changeset({ headSha: "head-2", pullRequest: { ...RECORDED, headSha: "head-1" } })
    )
    const client = octokit({ [REF]: [branchAt("theirs"), branchAt("theirs")] })
    const d = deps(host, client, {
      pushHead: jest.fn(async () => {
        throw new Error("non-fast-forward")
      }),
    })
    expect(await publishChangesetPullRequest({ changesetId: "cs1", ...PUBLISH }, d)).toEqual({
      outcome: "refused",
      reason: "head_moved",
    })
    expect(d.pushHead).toHaveBeenCalledWith(
      expect.not.objectContaining({ expectedRemoteOid: expect.anything() })
    )
  })

  it("reports a push that failed for another reason as what it is", async () => {
    const { host } = fakeHost(changeset())
    const d = deps(host, octokit({}), {
      pushHead: jest.fn(async () => {
        throw new Error("could not resolve host")
      }),
    })
    await expect(
      publishChangesetPullRequest({ changesetId: "cs1", ...PUBLISH }, d)
    ).rejects.toThrow("could not resolve host")
  })

  it("uses the GitHub access of whoever the run acts for", async () => {
    const { host } = fakeHost(changeset())
    const d = deps(host, octokit({ [LIST]: [{ status: 200, data: [pullRow("head-1")] }] }))
    await publishChangesetPullRequest({ changesetId: "cs1", ...PUBLISH }, d)
    expect(d.octokitFor).toHaveBeenCalledWith("acme/repo", GITHUB_DOT_COM, RUN)
  })

  describe("a publish held for a person", () => {
    const parked = {
      action: "park",
      outbound: { ownerRef: "plugin:acme.delivery" },
      review: { enforced: true, targets: [] },
    } as unknown as IntegrationWriteDecision
    /** The policy holds the plugin, and lets a person go ahead. */
    const held = () =>
      jest.fn(async (plan: { authorization: { kind: string } }) =>
        plan.authorization.kind === "person" ? proceed : parked
      )
    const answerOf = (d: ReturnType<typeof deps>, call = 0) =>
      ((d.pushHold as jest.Mock).mock.calls as [HeldIntegrationJobPush][])[call]![0].onAnswer

    it("says once that the person refused, then asks again when it is published again", async () => {
      const { host } = fakeHost(changeset({ changesetId: "cs-denied" }))
      const d = deps(host, octokit({}), { planWrite: held() as never })
      const input = { changesetId: "cs-denied", ...PUBLISH }
      expect(await publishChangesetPullRequest(input, d)).toMatchObject({ outcome: "held" })
      await answerOf(d)({ kind: "denied" })
      expect(await publishChangesetPullRequest(input, d)).toEqual({
        outcome: "refused",
        reason: "denied",
      })
      expect(await publishChangesetPullRequest(input, d)).toMatchObject({ outcome: "held" })
      expect(d.pushHead).not.toHaveBeenCalled()
    })

    it("publishes what was approved, and nothing that came after it", async () => {
      const { host, state } = fakeHost(changeset({ changesetId: "cs-moved" }))
      const d = deps(host, octokit({}), { planWrite: held() as never })
      const input = { changesetId: "cs-moved", ...PUBLISH }
      await publishChangesetPullRequest(input, d)
      state.current = { ...state.current, headSha: "head-2" }
      await answerOf(d)({ kind: "approved" })
      expect(d.pushHead).not.toHaveBeenCalled()
      // The new head is its own question.
      expect(d.pushHold).toHaveBeenCalledTimes(2)
    })

    it("asks again when the publish would go to another repository", async () => {
      const { host } = fakeHost(changeset({ changesetId: "cs-repo" }))
      const d = deps(host, octokit({}), { planWrite: held() as never })
      const input = { changesetId: "cs-repo", ...PUBLISH }
      await publishChangesetPullRequest(input, d)
      ;(d.resolveRepository as jest.Mock).mockResolvedValue({
        remote: "origin",
        fullName: "other/repo",
        host: GITHUB_DOT_COM,
      })
      await answerOf(d)({ kind: "approved" })
      expect(d.pushHead).not.toHaveBeenCalled()
      expect(d.pushHold).toHaveBeenCalledTimes(2)
    })

    it("does not ask for the same approval twice when the approved publish failed", async () => {
      const { host } = fakeHost(changeset({ changesetId: "cs-retry" }))
      const client = octokit({
        [LIST]: [
          {
            status: 200,
            data: [
              {
                ...pullRow("head-1"),
                head: {
                  sha: "head-1",
                  ref: changesetBranch("cs-retry"),
                  repo: { full_name: "acme/repo" },
                },
              },
            ],
          },
        ],
      })
      const d = deps(host, client, {
        planWrite: held() as never,
        pushHead: jest
          .fn<Promise<undefined>, []>()
          .mockRejectedValueOnce(new Error("offline"))
          .mockResolvedValue(undefined) as never,
      })
      const input = { changesetId: "cs-retry", ...PUBLISH }
      await publishChangesetPullRequest(input, d)
      await expect(answerOf(d)({ kind: "approved" })).rejects.toThrow("offline")
      expect(await publishChangesetPullRequest(input, d)).toMatchObject({ outcome: "published" })
      expect(d.pushHold).toHaveBeenCalledTimes(1)
    })
  })

  it("resolves a create whose answer was lost by finding the pull request", async () => {
    const { host } = fakeHost(changeset())
    const client = octokit({
      [LIST]: [
        { status: 200, data: [] },
        { status: 200, data: [pullRow("head-1")] },
      ],
      [CREATE]: [new Error("socket hang up")],
    })
    const result = await publishChangesetPullRequest(
      { changesetId: "cs1", ...PUBLISH },
      deps(host, client)
    )
    expect(result).toMatchObject({ outcome: "published", pullRequest: { number: 7 } })
    expect(host.recordChangesetPullRequest).toHaveBeenCalledTimes(1)
  })

  it("records nothing while GitHub reports another head", async () => {
    const { host } = fakeHost(changeset())
    const client = octokit({ [LIST]: [{ status: 200, data: [pullRow("older-head")] }] })
    const result = await publishChangesetPullRequest(
      { changesetId: "cs1", ...PUBLISH },
      deps(host, client)
    )
    expect(result).toMatchObject({
      outcome: "refused",
      reason: "head_mismatch",
      opened: { number: 7, headSha: "older-head" },
    })
    expect(host.recordChangesetPullRequest).not.toHaveBeenCalled()
  })

  it("publishes a re-captured head to the same branch and pull request", async () => {
    const { host, state } = fakeHost(
      changeset({
        headSha: "head-2",
        pullRequest: {
          receiptId: "pull-request:7:head-1",
          forge: "github",
          host: "github.com",
          repository: "acme/repo",
          number: 7,
          url: "https://github.com/acme/repo/pull/7",
          branch: "cognia/changesets/cs1",
          baseBranch: "main",
          headSha: "head-1",
          publishedAt: 5,
          merge: null,
        },
      })
    )
    const client = octokit({
      [REF]: [branchAt("head-1")],
      [LIST]: [{ status: 200, data: [pullRow("head-2")] }],
    })
    const d = deps(host, client)
    const result = await publishChangesetPullRequest({ changesetId: "cs1", ...PUBLISH }, d)
    expect(result).toMatchObject({ outcome: "published", pullRequest: { headSha: "head-2" } })
    expect(d.pushHead).toHaveBeenCalledWith(
      expect.objectContaining({ headSha: "head-2", expectedRemoteOid: "head-1" })
    )
    expect(state.current.pullRequest?.receiptId).toBe("pull-request:7:head-2")
  })

  it("refuses publishing when the remote pushUrl targets a different repository", async () => {
    const { host } = fakeHost(changeset())
    const d = deps(host, octokit({}), {
      resolveRepository: jest.fn(async () => ({
        remote: "origin",
        fullName: "acme/repo",
        host: GITHUB_DOT_COM,
        pushMismatch: true,
      })),
    })
    const result = await publishChangesetPullRequest({ changesetId: "cs1", ...PUBLISH }, d)
    expect(result).toEqual({ outcome: "refused", reason: "push_repository_mismatch" })
    expect(d.pushHead).not.toHaveBeenCalled()
    expect(d.planWrite).not.toHaveBeenCalled()
  })

  it.each([
    ["a missing changeset", "cs-other", changeset(), [], "not_found"],
    ["a merged changeset", "cs1", changeset({ state: "merged" }), [], "terminal"],
    ["a draft", "cs1", changeset({ state: "draft" }), [], "not_approved"],
    [
      "a head with a failed check",
      "cs1",
      changeset(),
      [{ kind: "checkNotPassed", profile: "unit", outcome: "failed" }],
      "not_eligible",
    ],
  ] as const)("refuses %s before any write", async (_label, id, record, gaps, reason) => {
    const { host } = fakeHost(record, [...gaps])
    const d = deps(host, octokit({}))
    const result = await publishChangesetPullRequest({ changesetId: id, ...PUBLISH }, d)
    expect(result).toMatchObject({ outcome: "refused", reason })
    expect(d.planWrite).not.toHaveBeenCalled()
    expect(d.pushHead).not.toHaveBeenCalled()
  })

  it("refuses a checkout with no GitHub repository, and a repository without credentials", async () => {
    const { host } = fakeHost(changeset())
    expect(
      await publishChangesetPullRequest(
        { changesetId: "cs1", ...PUBLISH },
        deps(host, octokit({}), { resolveRepository: async () => null })
      )
    ).toMatchObject({ outcome: "refused", reason: "no_repository" })
    const d = deps(host, null)
    expect(await publishChangesetPullRequest({ changesetId: "cs1", ...PUBLISH }, d)).toMatchObject({
      outcome: "refused",
      reason: "no_credentials",
    })
    expect(d.pushHead).not.toHaveBeenCalled()
  })

  it("waits for a person when the outbound policy holds the write, and records why", async () => {
    const { host } = fakeHost(changeset())
    const review = { enforced: true, targets: [] }
    const receipt = { request: { requestId: "r1" }, decision: {} }
    const d = deps(host, octokit({}), {
      planWrite: jest.fn(
        async () =>
          ({
            action: "park",
            outbound: { ownerRef: "plugin:acme.delivery" },
            review,
            receipt,
          }) as unknown as IntegrationWriteDecision
      ),
    })
    const result = await publishChangesetPullRequest({ changesetId: "cs1", ...PUBLISH }, d)
    expect(result).toEqual({ outcome: "held", review })
    expect(d.recordReceipt).toHaveBeenCalledWith(receipt)
    expect(d.pushHold).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId: "changeset-publish:cs1:head-1:github.com:acme/repo:refs/heads/main",
        review,
      })
    )
    expect(d.pushHead).not.toHaveBeenCalled()
  })

  it("refuses a write the policy denies", async () => {
    const { host } = fakeHost(changeset())
    const d = deps(host, octokit({}), {
      planWrite: jest.fn(
        async () =>
          ({
            action: "deny",
            outbound: { ownerRef: "plugin:acme.delivery" },
            receipt: { request: {}, decision: {} },
          }) as unknown as IntegrationWriteDecision
      ),
    })
    expect(await publishChangesetPullRequest({ changesetId: "cs1", ...PUBLISH }, d)).toEqual({
      outcome: "refused",
      reason: "denied",
    })
    expect(d.pushHead).not.toHaveBeenCalled()
  })

  it("reports a changeset that moved while the pull request was opened", async () => {
    const { host, state } = fakeHost(changeset())
    const client = octokit({ [LIST]: [{ status: 200, data: [pullRow("head-1")] }] })
    host.recordChangesetPullRequest.mockImplementationOnce(async () => {
      state.current = { ...state.current, headSha: "head-2" }
      throw { code: "stale_head", message: "stale changeset head" }
    })
    expect(
      await publishChangesetPullRequest({ changesetId: "cs1", ...PUBLISH }, deps(host, client))
    ).toEqual({ outcome: "refused", reason: "stale_head" })
  })
})

describe("mergeChangesetPullRequest (ADR-0264 §6)", () => {
  const published = (over: Partial<AgentChangeset> = {}) =>
    changeset({
      pullRequest: {
        receiptId: "pull-request:7:head-1",
        forge: "github",
        host: "github.com",
        repository: "acme/repo",
        number: 7,
        url: "https://github.com/acme/repo/pull/7",
        branch: "cognia/changesets/cs1",
        baseBranch: "main",
        headSha: "head-1",
        publishedAt: 5,
        merge: null,
      },
      ...over,
    })

  function acceptance(over: Partial<NonNullable<ExecutionRunInterrupt["deliveryDecision"]>> = {}) {
    return {
      id: "decision-1",
      runId: "root-1",
      type: "delivery_decision",
      status: "approved",
      createdAt: 1,
      deliveryDecision: {
        kind: "acceptance",
        subject: { kind: "changeset", id: "cs1" },
        subjectRevision: "head-1",
        outcome: { outcome: "approve", at: 2, by: { remoteUserId: "dana" } },
        ...over,
      },
    } as unknown as ExecutionRunInterrupt
  }

  const openPull = (over: Record<string, unknown> = {}) => ({
    status: 200,
    data: { state: "open", merged: false, head: { sha: "head-1" }, base: { ref: "main" }, ...over },
  })

  it("merges at the accepted head as the person who accepted, and records it", async () => {
    const { host, state } = fakeHost(published())
    const client = octokit({
      [READ]: [openPull(), openPull()],
      [MERGE]: [{ status: 200, data: { merged: true, sha: "merge-1" } }],
    })
    const d = deps(host, client, { listDecisions: jest.fn(async () => [acceptance()]) })
    const result = await mergeChangesetPullRequest({ changesetId: "cs1", ...ROOT }, d)
    expect(result).toMatchObject({
      outcome: "merged",
      merge: { mergeSha: "merge-1", mergedBy: "dana", headSha: "head-1" },
      receipt: { kind: "pull-request-merge", ref: "cs1/pull-request-merge:7:merge-1" },
    })
    expect(d.listDecisions).toHaveBeenCalledWith("root-1")
    expect(d.recordHumanWrite).toHaveBeenCalledWith(
      expect.objectContaining({ operation: "github.mergePr", surface: "delivery-acceptance" })
    )
    expect(client.request).toHaveBeenCalledWith(
      MERGE,
      expect.objectContaining({ pull_number: 7, sha: "head-1", merge_method: "squash" })
    )
    expect(state.current.state).toBe("merged")
  })

  it.each([
    ["another head", { subjectRevision: "head-0" }],
    ["another changeset", { subject: { kind: "changeset", id: "cs2" } }],
    ["a plan decision", { kind: "plan" }],
    ["a revise", { outcome: { outcome: "revise", at: 2, text: "redo" } }],
  ] as const)("refuses an acceptance of %s", async (_label, over) => {
    const { host } = fakeHost(published())
    const client = octokit({})
    const result = await mergeChangesetPullRequest(
      { changesetId: "cs1", ...ROOT },
      deps(host, client, {
        listDecisions: jest.fn(async () => [acceptance(over as never)]),
      })
    )
    expect(result).toMatchObject({ outcome: "refused", reason: "not_accepted" })
    expect(client.request).not.toHaveBeenCalled()
  })

  it("refuses the same head once someone commented after the acceptance, and voids it", async () => {
    const { host, state } = fakeHost(published())
    const client = octokit({
      [READ]: [openPull()],
      [ISSUE_COMMENTS]: [
        {
          status: 200,
          data: [
            {
              id: 1,
              body: "This also has to work offline",
              html_url: "https://github.com/acme/repo/pull/7#issuecomment-1",
              created_at: "2026-12-23T00:00:00Z",
              updated_at: "2026-12-23T00:00:00Z",
              user: { login: "lee", type: "User" },
              author_association: "MEMBER",
            },
          ],
        },
      ],
    })
    const d = deps(host, client, { listDecisions: jest.fn(async () => [acceptance()]) })
    const result = await mergeChangesetPullRequest({ changesetId: "cs1", ...ROOT }, d)
    expect(result).toMatchObject({ outcome: "refused", reason: "not_accepted" })
    expect(d.voidAcceptance).toHaveBeenCalledWith(
      "decision-1",
      expect.objectContaining({ login: "lee" })
    )
    expect(client.request).not.toHaveBeenCalledWith(MERGE, expect.anything())
    expect(d.recordHumanWrite).not.toHaveBeenCalled()
    expect(state.current.state).toBe("approved")
  })

  it("refuses an acceptance whose issue scope moved, before or while GitHub answers", async () => {
    const { host } = fakeHost(published())
    const before = octokit({})
    const listDecisions = jest.fn(async () => [acceptance()])
    expect(
      await mergeChangesetPullRequest(
        { changesetId: "cs1", ...ROOT },
        deps(host, before, { listDecisions, scopeRevisionOf: jest.fn(async () => 1) })
      )
    ).toMatchObject({ outcome: "refused", reason: "not_accepted" })
    expect(before.request).not.toHaveBeenCalled()

    const during = octokit({ [READ]: [openPull()] })
    const scopeRevisionOf = jest.fn(async () => 1).mockResolvedValueOnce(0)
    expect(
      await mergeChangesetPullRequest(
        { changesetId: "cs1", ...ROOT },
        deps(host, during, { listDecisions, scopeRevisionOf })
      )
    ).toMatchObject({ outcome: "refused", reason: "not_accepted" })
    expect(during.request).not.toHaveBeenCalledWith(MERGE, expect.anything())
  })

  it("does not merge when the pull request's comments cannot be read", async () => {
    const { host } = fakeHost(published())
    const client = octokit({ [READ]: [openPull()], [REVIEWS]: [new Error("rate limited")] })
    await expect(
      mergeChangesetPullRequest(
        { changesetId: "cs1", ...ROOT },
        deps(host, client, { listDecisions: jest.fn(async () => [acceptance()]) })
      )
    ).rejects.toThrow("rate limited")
    expect(client.request).not.toHaveBeenCalledWith(MERGE, expect.anything())
  })

  it("uses the named decision only", async () => {
    const { host } = fakeHost(published())
    const result = await mergeChangesetPullRequest(
      { changesetId: "cs1", ...ROOT, decisionInterruptId: "decision-9" },
      deps(host, octokit({}), { listDecisions: jest.fn(async () => [acceptance()]) })
    )
    expect(result).toMatchObject({ outcome: "refused", reason: "not_accepted" })
  })

  it("refuses an unpublished changeset and a receipt for an older head", async () => {
    const unpublished = fakeHost(changeset())
    expect(
      await mergeChangesetPullRequest(
        { changesetId: "cs1", ...ROOT },
        deps(unpublished.host, octokit({}))
      )
    ).toMatchObject({ outcome: "refused", reason: "not_published" })
    const moved = fakeHost(published({ headSha: "head-2" }))
    expect(
      await mergeChangesetPullRequest(
        { changesetId: "cs1", ...ROOT },
        deps(moved.host, octokit({}), { listDecisions: jest.fn(async () => [acceptance()]) })
      )
    ).toMatchObject({ outcome: "refused", reason: "stale_publication" })
  })

  it("checks eligibility before GitHub merges anything", async () => {
    const { host } = fakeHost(published(), [{ kind: "missingCheck", profile: "unit" }])
    const client = octokit({})
    const result = await mergeChangesetPullRequest(
      { changesetId: "cs1", ...ROOT },
      deps(host, client, { listDecisions: jest.fn(async () => [acceptance()]) })
    )
    expect(result).toMatchObject({ outcome: "refused", reason: "not_eligible" })
    expect(client.request).not.toHaveBeenCalled()
  })

  it("refuses a pull request whose head moved on GitHub, and records nothing", async () => {
    const { host } = fakeHost(published())
    const client = octokit({
      [READ]: [
        openPull({ head: { sha: "pushed-later" } }),
        openPull({ head: { sha: "pushed-later" } }),
      ],
    })
    const result = await mergeChangesetPullRequest(
      { changesetId: "cs1", ...ROOT },
      deps(host, client, { listDecisions: jest.fn(async () => [acceptance()]) })
    )
    expect(result).toMatchObject({ outcome: "refused", reason: "head_moved" })
    expect(host.recordChangesetPullRequestMerge).not.toHaveBeenCalled()
  })

  it("records a merge GitHub already made when the first answer was lost", async () => {
    const { host } = fakeHost(published())
    const client = octokit({
      [READ]: [
        openPull({ state: "closed", merged: true, merge_commit_sha: "merge-0" }),
        openPull({ state: "closed", merged: true, merge_commit_sha: "merge-0" }),
      ],
    })
    const result = await mergeChangesetPullRequest(
      { changesetId: "cs1", ...ROOT },
      deps(host, client, { listDecisions: jest.fn(async () => [acceptance()]) })
    )
    expect(result).toMatchObject({ outcome: "merged", merge: { mergeSha: "merge-0" } })
  })

  it("returns a recorded merge without reaching GitHub", async () => {
    const { host } = fakeHost(
      published({
        state: "merged",
        pullRequest: {
          ...published().pullRequest!,
          merge: {
            receiptId: "pull-request-merge:7:merge-1",
            headSha: "head-1",
            mergeSha: "merge-1",
            mergedBy: "dana",
            mergedAt: 20,
          },
        },
      })
    )
    const d = deps(host, octokit({}))
    expect(await mergeChangesetPullRequest({ changesetId: "cs1", ...ROOT }, d)).toMatchObject({
      outcome: "merged",
      receipt: { ref: "cs1/pull-request-merge:7:merge-1" },
    })
    expect(d.octokitFor).not.toHaveBeenCalled()
  })

  it("returns merged_receipt_pending when GitHub merged but recording the receipt failed", async () => {
    const { host } = fakeHost(published())
    host.recordChangesetPullRequestMerge.mockRejectedValueOnce(
      Object.assign(new Error("store busy"), { code: "store" })
    )
    const client = octokit({
      [READ]: [openPull(), openPull()],
      [MERGE]: [{ status: 200, data: { merged: true, sha: "merge-1" } }],
    })
    const result = await mergeChangesetPullRequest(
      { changesetId: "cs1", ...ROOT },
      deps(host, client, { listDecisions: jest.fn(async () => [acceptance()]) })
    )
    expect(result).toMatchObject({
      outcome: "merged_receipt_pending",
      number: 7,
      headSha: "head-1",
      mergeSha: "merge-1",
      error: "store busy",
    })
  })

  it("refuses a pre-publish approval (changeset-publish) as merge authorization", async () => {
    const { host } = fakeHost(published())
    const client = octokit({})
    const publishOnlyApproval = acceptance({
      subject: { kind: "changeset-publish", id: "cs1" },
    })
    const result = await mergeChangesetPullRequest(
      { changesetId: "cs1", ...ROOT },
      deps(host, client, { listDecisions: jest.fn(async () => [publishOnlyApproval]) })
    )
    expect(result).toMatchObject({ outcome: "refused", reason: "not_accepted" })
    expect(client.request).not.toHaveBeenCalled()
  })

  it("refuses merging when recorded pull request baseBranch diverges from changeset targetRef", async () => {
    const { host } = fakeHost(published({ targetRef: "refs/heads/release" }))
    const client = octokit({})
    const result = await mergeChangesetPullRequest(
      { changesetId: "cs1", ...ROOT },
      deps(host, client, { listDecisions: jest.fn(async () => [acceptance()]) })
    )
    expect(result).toMatchObject({ outcome: "refused", reason: "base_moved" })
    expect(client.request).not.toHaveBeenCalled()
  })
})

describe("whose GitHub access merges", () => {
  it.each([
    ["the person at this Host", undefined, { localAuthorization: LOCAL_PERSON_RUN }],
    ["the run, for somebody else's decision", { remoteUserId: "dana" }, RUN],
  ])("is that of %s", async (_label, by, context) => {
    const { host } = fakeHost(
      changeset({
        pullRequest: {
          receiptId: "pull-request:7:head-1",
          forge: "github",
          host: "github.com",
          repository: "acme/repo",
          number: 7,
          url: "https://github.com/acme/repo/pull/7",
          branch: "cognia/changesets/cs1",
          baseBranch: "main",
          headSha: "head-1",
          publishedAt: 5,
          merge: null,
        },
      })
    )
    const d = deps(host, null, {
      listDecisions: jest.fn(async () => [
        {
          id: "decision-1",
          runId: "root-1",
          type: "delivery_decision",
          status: "approved",
          createdAt: 1,
          deliveryDecision: {
            kind: "acceptance",
            subject: { kind: "changeset", id: "cs1" },
            subjectRevision: "head-1",
            outcome: { outcome: "approve", at: 2, ...(by ? { by } : {}) },
          },
        } as unknown as ExecutionRunInterrupt,
      ]),
    })
    expect(await mergeChangesetPullRequest({ changesetId: "cs1", ...ROOT }, d)).toMatchObject({
      reason: "no_credentials",
    })
    expect(d.octokitFor).toHaveBeenCalledWith("acme/repo", GITHUB_DOT_COM, context)
  })
})

describe("verifyChangesetPullRequest", () => {
  it("reports closed, head_moved, base_moved, open, and merged states accurately", async () => {
    const baseCs = changeset({
      pullRequest: {
        receiptId: "pull-request:7:head-1",
        forge: "github",
        host: "github.com",
        repository: "acme/repo",
        number: 7,
        url: "https://github.com/acme/repo/pull/7",
        branch: "cognia/changesets/cs1",
        baseBranch: "main",
        headSha: "head-1",
        publishedAt: 5,
        merge: null,
      },
    })
    const { verifyChangesetPullRequest } = await import("./pull-request")
    const closedClient = octokit({
      [READ]: [
        {
          status: 200,
          data: { state: "closed", merged: false, head: { sha: "head-1" }, base: { ref: "main" } },
        },
      ],
    })
    expect(
      await verifyChangesetPullRequest("cs1", RUN, deps(fakeHost(baseCs).host, closedClient))
    ).toEqual({
      outcome: "invalid",
      reason: "closed",
    })
    const mergedClient = octokit({
      [READ]: [
        {
          status: 200,
          data: {
            state: "closed",
            merged: true,
            merge_commit_sha: "m-sha",
            head: { sha: "head-1" },
            base: { ref: "main" },
          },
        },
      ],
    })
    expect(
      await verifyChangesetPullRequest("cs1", RUN, deps(fakeHost(baseCs).host, mergedClient))
    ).toEqual({
      outcome: "valid",
      state: "merged",
      mergeSha: "m-sha",
    })
  })
})

describe("approveChangesetFromAcceptance (ADR-0264 §6)", () => {
  function acceptance(
    over: Partial<NonNullable<ExecutionRunInterrupt["deliveryDecision"]>> = {},
    row: Partial<ExecutionRunInterrupt> = {}
  ) {
    return {
      id: "decision-1",
      runId: "root-1",
      type: "delivery_decision",
      status: "approved",
      createdAt: 1,
      deliveryDecision: {
        kind: "acceptance",
        subject: { kind: "changeset", id: "cs1" },
        subjectRevision: "head-1",
        outcome: { outcome: "approve", at: 2, by: { remoteUserId: "dana" } },
        ...over,
      },
      ...row,
    } as unknown as ExecutionRunInterrupt
  }

  it("approves the head a person accepted, as that person, once", async () => {
    const { host, state } = fakeHost(changeset({ state: "ready" }))
    const d = deps(host, null, { listDecisions: jest.fn(async () => [acceptance()]) })
    const result = await approveChangesetFromAcceptance({ changesetId: "cs1", ...ROOT }, d)
    expect(result).toMatchObject({ outcome: "approved" })
    expect(host.approveChangeset).toHaveBeenCalledWith("cs1", "head-1", "dana")
    expect(state.current.approval).toEqual({ headSha: "head-1", approver: "dana", approvedAt: 30 })
    expect(d.listDecisions).toHaveBeenCalledWith("root-1")
    // The same acceptance again writes nothing more.
    await approveChangesetFromAcceptance({ changesetId: "cs1", ...ROOT }, d)
    expect(host.approveChangeset).toHaveBeenCalledTimes(1)
  })

  it.each([
    ["no decision", []],
    ["an acceptance of another head", [acceptance({ subjectRevision: "head-0" })]],
    ["a revise", [acceptance({ outcome: { outcome: "revise", at: 2, text: "redo" } })]],
    ["a pending acceptance", [acceptance({ outcome: undefined }, { status: "pending" })]],
    ["a plan decision", [acceptance({ kind: "plan" })]],
  ] as const)("refuses %s", async (_label, decisions) => {
    const { host } = fakeHost(changeset({ state: "ready" }))
    const result = await approveChangesetFromAcceptance(
      { changesetId: "cs1", ...ROOT },
      deps(host, null, { listDecisions: jest.fn(async () => [...decisions]) })
    )
    expect(result).toEqual({ outcome: "refused", reason: "not_accepted", state: "ready" })
    expect(host.approveChangeset).not.toHaveBeenCalled()
  })

  it("uses the named decision only", async () => {
    const { host } = fakeHost(changeset({ state: "ready" }))
    const result = await approveChangesetFromAcceptance(
      { changesetId: "cs1", ...ROOT, decisionInterruptId: "decision-9" },
      deps(host, null, { listDecisions: jest.fn(async () => [acceptance()]) })
    )
    expect(result).toMatchObject({ outcome: "refused", reason: "not_accepted" })
  })

  it("refuses a missing or finished changeset, and one re-captured meanwhile", async () => {
    const { host } = fakeHost(changeset({ state: "abandoned" }))
    expect(
      await approveChangesetFromAcceptance(
        { changesetId: "gone", rootRunId: "root-1" },
        deps(host, null)
      )
    ).toEqual({ outcome: "refused", reason: "not_found" })
    expect(
      await approveChangesetFromAcceptance({ changesetId: "cs1", ...ROOT }, deps(host, null))
    ).toEqual({ outcome: "refused", reason: "terminal", state: "abandoned" })
    const moved = fakeHost(changeset({ state: "ready" }))
    moved.host.approveChangeset.mockRejectedValueOnce({ code: "stale_head", message: "stale" })
    expect(
      await approveChangesetFromAcceptance(
        { changesetId: "cs1", ...ROOT },
        deps(moved.host, null, { listDecisions: jest.fn(async () => [acceptance()]) })
      )
    ).toEqual({ outcome: "refused", reason: "stale_head", state: "ready" })
  })
})

describe("openBranchPullRequest", () => {
  const repository = {
    remote: "origin",
    fullName: "acme/repo",
    host: GITHUB_DOT_COM,
    defaultBranch: "main",
  }
  const branchRow = (number = 9) => ({
    number,
    html_url: `https://github.com/acme/repo/pull/${number}`,
    head: { sha: "h1", ref: "feat/login", repo: { full_name: "acme/repo" } },
    base: { ref: "main" },
  })
  function branchDeps(
    client: ReturnType<typeof octokit> | null,
    over: Partial<BranchPullRequestDeps> = {}
  ) {
    const recordHumanWrite = jest.fn(async () => undefined)
    const recordOnSession = jest.fn(async () => undefined)
    const resolveRepository = jest.fn(async () => repository)
    const sleep = jest.fn(async () => undefined)
    const deps: Partial<BranchPullRequestDeps> = {
      resolveRepository,
      sleep,
      octokitFor: async () => client as unknown as OctokitLike | null,
      recordHumanWrite,
      recordOnSession,
      ...over,
    }
    return { deps, recordHumanWrite, recordOnSession, resolveRepository, sleep }
  }
  const pushed = (over: Partial<GitPushTarget> = {}): GitPushTarget => ({
    remote: "origin",
    url: "https://github.com/acme/repo.git",
    remoteId: "id",
    branch: "feat/login",
    sourceOid: "h1",
    targetRef: "refs/heads/feat/login",
    remoteOid: null,
    ...over,
  })
  const input = {
    repoPath: "/repo",
    pushed: pushed(),
    title: "Add login",
    body: "Adds the form.",
    sessionId: "s1",
    surface: "commit-box",
  }

  it("opens the pull request into the trunk and points the conversation at it", async () => {
    const client = octokit({
      [LIST]: [{ status: 200, data: [] }],
      [CREATE]: [{ status: 201, data: branchRow() }],
    })
    const { deps, recordHumanWrite, recordOnSession } = branchDeps(client)
    await expect(openBranchPullRequest(input, deps)).resolves.toEqual({
      outcome: "opened",
      pullRequest: {
        number: 9,
        url: "https://github.com/acme/repo/pull/9",
        headSha: "h1",
        repository: "acme/repo",
        branch: "feat/login",
        baseBranch: "main",
      },
    })
    expect(client.request).toHaveBeenCalledWith(
      CREATE,
      expect.objectContaining({
        head: "feat/login",
        base: "main",
        title: "Add login",
        body: "Adds the form.",
      })
    )
    expect(recordHumanWrite).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: "github.openPr",
        surface: "commit-box",
        sessionId: "s1",
      })
    )
    expect(recordOnSession).toHaveBeenCalledWith("s1", {
      repo: "acme/repo",
      branch: "feat/login",
      number: 9,
      url: "https://github.com/acme/repo/pull/9",
    })
  })

  it("returns the open pull request a retry finds instead of opening another", async () => {
    const client = octokit({ [LIST]: [{ status: 200, data: [branchRow(4)] }] })
    const { deps } = branchDeps(client)
    const { sessionId: _none, ...withoutSession } = input
    const result = await openBranchPullRequest(withoutSession, deps)
    expect(result).toMatchObject({ outcome: "opened", pullRequest: { number: 4 } })
    expect(client.request).not.toHaveBeenCalledWith(CREATE, expect.anything())
  })

  it("opens it where the push went, for the branch it wrote there", async () => {
    // `fork` is where this checkout pushes, and the branch has another name there.
    const row = {
      ...branchRow(),
      head: { sha: "h1", ref: "me/login", repo: { full_name: "me/repo" } },
    }
    const client = octokit({
      [LIST]: [{ status: 200, data: [] }],
      [CREATE]: [{ status: 201, data: row }],
    })
    const resolveRepository = jest.fn(async (_repo: string, remote: string) => ({
      ...repository,
      remote,
      fullName: "me/repo",
    }))
    const { deps } = branchDeps(client, { resolveRepository })
    const result = await openBranchPullRequest(
      { ...input, pushed: pushed({ remote: "fork", targetRef: "refs/heads/me/login" }) },
      deps
    )
    expect(resolveRepository).toHaveBeenCalledWith("/repo", "fork")
    expect(client.request).toHaveBeenCalledWith(
      CREATE,
      expect.objectContaining({ owner: "me", head: "me/login" })
    )
    expect(result).toMatchObject({
      outcome: "opened",
      pullRequest: { repository: "me/repo", branch: "me/login" },
    })
  })

  it("waits for GitHub to notice the push", async () => {
    const at = (sha: string) => ({ ...branchRow(), head: { ...branchRow().head, sha } })
    const client = octokit({
      [LIST]: [
        { status: 200, data: [at("older")] },
        { status: 200, data: [at("older")] },
        { status: 200, data: [at("h1")] },
      ],
    })
    const { deps, sleep } = branchDeps(client)
    expect(await openBranchPullRequest(input, deps)).toMatchObject({
      outcome: "opened",
      pullRequest: { headSha: "h1" },
    })
    expect(sleep).toHaveBeenCalledTimes(2)
  })

  it("does not vouch for a pull request at another commit than the one pushed", async () => {
    const older = { ...branchRow(), head: { ...branchRow().head, sha: "older" } }
    const client = octokit({
      [LIST]: Array.from({ length: 5 }, () => ({ status: 200, data: [older] })),
    })
    const { deps, recordOnSession } = branchDeps(client)
    expect(await openBranchPullRequest(input, deps)).toMatchObject({
      outcome: "refused",
      reason: "head_mismatch",
      opened: { number: 9, headSha: "older" },
    })
    expect(recordOnSession).not.toHaveBeenCalled()
  })

  it("refuses the trunk, a checkout without GitHub, a push mismatch and missing credentials", async () => {
    const client = octokit({})
    await expect(
      openBranchPullRequest(
        { ...input, pushed: pushed({ targetRef: "refs/heads/main" }) },
        branchDeps(client).deps
      )
    ).resolves.toEqual({ outcome: "refused", reason: "default_branch" })
    await expect(
      openBranchPullRequest(input, branchDeps(client, { resolveRepository: async () => null }).deps)
    ).resolves.toEqual({ outcome: "refused", reason: "no_repository" })
    await expect(
      openBranchPullRequest(
        input,
        branchDeps(client, {
          resolveRepository: async () => ({ ...repository, pushMismatch: true }),
        }).deps
      )
    ).resolves.toEqual({ outcome: "refused", reason: "push_repository_mismatch" })
    const noAuth = branchDeps(null)
    await expect(openBranchPullRequest(input, noAuth.deps)).resolves.toEqual({
      outcome: "refused",
      reason: "no_credentials",
    })
    expect(noAuth.recordHumanWrite).not.toHaveBeenCalled()
  })
})

describe("pullRequestTextOf", () => {
  it("takes the subject as the title and the rest as the body", () => {
    expect(pullRequestTextOf("feat: add login\n\nAdds the form.\n")).toEqual({
      title: "feat: add login",
      body: "Adds the form.",
    })
    expect(pullRequestTextOf("  fix typo  ")).toEqual({ title: "fix typo", body: "" })
  })
})
