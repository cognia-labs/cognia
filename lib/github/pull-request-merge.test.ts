import type { OctokitLike } from "@/lib/github/pr-observe/types"
import {
  mergePullRequestAtHead,
  PullRequestMergeRefusedError,
  type MergePullRequestInput,
} from "./pull-request-merge"

const GET = "GET /repos/{owner}/{repo}/pulls/{pull_number}"
const PUT = "PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge"

const input: MergePullRequestInput = {
  repoFullName: "acme/repo",
  number: 7,
  headSha: "abc",
  baseBranch: "main",
}

function open(over: Record<string, unknown> = {}) {
  return {
    status: 200,
    data: { state: "open", merged: false, head: { sha: "abc" }, base: { ref: "main" }, ...over },
  }
}

const landed = open({ state: "closed", merged: true, merge_commit_sha: "m1" })

function octokit(...answers: Array<unknown | Error>) {
  const queue = [...answers]
  const request = jest.fn<
    ReturnType<OctokitLike["request"]>,
    [route: string, params?: Record<string, unknown>]
  >(async () => {
    const next = queue.shift()
    if (next instanceof Error) throw next
    if (next === undefined) throw new Error("unexpected request")
    return { headers: {}, ...(next as { status: number; data: unknown }) }
  })
  return { request }
}

describe("mergePullRequestAtHead", () => {
  it("re-reads the pull request and merges it at the approved head", async () => {
    const client = octokit(open(), { status: 200, data: { merged: true, sha: "m1" } }, landed)
    await expect(mergePullRequestAtHead(client, input)).resolves.toEqual({
      mergeSha: "m1",
      alreadyMerged: false,
    })
    expect(client.request.mock.calls.map(([route]) => route)).toEqual([GET, PUT, GET])
    expect(client.request).toHaveBeenCalledWith(PUT, {
      owner: "acme",
      repo: "repo",
      pull_number: 7,
      merge_method: "squash",
      sha: "abc",
    })
  })

  it("uses the merge method it is given", async () => {
    const client = octokit(open(), { status: 200, data: { merged: true, sha: "m1" } }, landed)
    await mergePullRequestAtHead(client, { ...input, mergeMethod: "rebase" })
    expect(client.request).toHaveBeenCalledWith(
      PUT,
      expect.objectContaining({ merge_method: "rebase" })
    )
  })

  it.each([
    ["base_moved", { base: { ref: "release" } }],
    ["head_moved", { head: { sha: "pushed-later" } }],
  ])("refuses a pull request whose %s, before merging", async (reason, moved) => {
    const client = octokit(open(moved))
    const refusal = mergePullRequestAtHead(client, input)
    await expect(refusal).rejects.toBeInstanceOf(PullRequestMergeRefusedError)
    await expect(mergePullRequestAtHead(octokit(open(moved)), input)).rejects.toMatchObject({
      reason,
    })
    expect(client.request).toHaveBeenCalledTimes(1)
  })

  it("refuses a pull request closed without merging", async () => {
    const client = octokit(open({ state: "closed" }))
    await expect(mergePullRequestAtHead(client, input)).rejects.toMatchObject({ reason: "closed" })
    expect(client.request).toHaveBeenCalledTimes(1)
  })

  it("returns a merge already done at the approved head without merging again", async () => {
    const client = octokit(open({ state: "closed", merged: true, merge_commit_sha: "m0" }))
    await expect(mergePullRequestAtHead(client, input)).resolves.toEqual({
      mergeSha: "m0",
      alreadyMerged: true,
    })
    expect(client.request).toHaveBeenCalledTimes(1)
  })

  it("resolves a merge whose response was lost by reading the pull request again", async () => {
    const client = octokit(
      open(),
      new Error("socket hang up"),
      open({ state: "closed", merged: true, merge_commit_sha: "m2" })
    )
    await expect(mergePullRequestAtHead(client, input)).resolves.toEqual({
      mergeSha: "m2",
      alreadyMerged: true,
    })
    expect(client.request.mock.calls.map(([route]) => route)).toEqual([GET, PUT, GET])
  })

  it("surfaces a refused merge that did not happen", async () => {
    const client = octokit(
      open(),
      { status: 200, data: { merged: false, message: "Required status check is failing" } },
      open()
    )
    await expect(mergePullRequestAtHead(client, input)).rejects.toThrow(/status check/)
  })

  it("reads the merge commit back when GitHub's answer omits it", async () => {
    const client = octokit(
      open(),
      { status: 200, data: { merged: true } },
      open({ state: "closed", merged: true, merge_commit_sha: "m3" })
    )
    await expect(mergePullRequestAtHead(client, input)).resolves.toEqual({
      mergeSha: "m3",
      alreadyMerged: false,
    })
  })

  it("refuses an input without the approved head or base", async () => {
    const client = octokit()
    await expect(mergePullRequestAtHead(client, { ...input, headSha: " " })).rejects.toThrow(
      /approved head/
    )
    expect(client.request).not.toHaveBeenCalled()
  })

  it("does not treat a merge into a different base branch as alreadyMerged", async () => {
    const client = octokit(
      open(),
      new Error("socket hang up"),
      open({ state: "closed", merged: true, merge_commit_sha: "m2", base: { ref: "release" } })
    )
    await expect(mergePullRequestAtHead(client, input)).rejects.toMatchObject({
      reason: "merged_elsewhere",
      message: expect.stringMatching(/merged into release as m2, not into main/),
    })
  })

  it("reports a pull request that was retargeted while GitHub merged it", async () => {
    const client = octokit(
      open(),
      { status: 200, data: { merged: true, sha: "m1" } },
      open({ state: "closed", merged: true, merge_commit_sha: "m1", base: { ref: "release" } })
    )
    await expect(mergePullRequestAtHead(client, input)).rejects.toMatchObject({
      reason: "merged_elsewhere",
      message: expect.stringMatching(/release as m1, not into main/),
    })
  })

  it("keeps a merge GitHub confirmed when only the read-back fails", async () => {
    const client = octokit(
      open(),
      { status: 200, data: { merged: true, sha: "m1" } },
      new Error("socket hang up")
    )
    await expect(mergePullRequestAtHead(client, input)).resolves.toEqual({
      mergeSha: "m1",
      alreadyMerged: false,
    })
  })

  it.each([
    [405, "Pull request must be merged via a merge queue", "merge_queue_required"],
    [405, "Required status check 'ci' is expected", "checks_required"],
    [409, "Head branch was modified. Review and try the merge again.", "head_moved"],
    [405, "Pull Request is not mergeable", "not_mergeable"],
  ] as const)("classifies HTTP %i (%s) as %s", async (status, message, reason) => {
    const httpError = Object.assign(new Error(message), { status })
    const client = octokit(open(), httpError, open())
    await expect(mergePullRequestAtHead(client, input)).rejects.toMatchObject({ reason })
  })
})
