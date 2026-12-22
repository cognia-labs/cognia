import type { OctokitLike } from "@/lib/github/pr-observe/types"
import { readPullRequestOpinions } from "./pull-request-opinions"

const PULL = "GET /repos/{owner}/{repo}/pulls/{pull_number}"
const COMMENTS = "GET /repos/{owner}/{repo}/issues/{issue_number}/comments"
const INLINE = "GET /repos/{owner}/{repo}/pulls/{pull_number}/comments"
const REVIEWS = "GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews"

const SINCE = Date.parse("2026-12-23T10:00:00Z")
const AFTER = "2026-12-23T10:05:00Z"
const BEFORE = "2026-12-23T09:55:00Z"

type Answer = { status?: number; data: unknown; headers?: Record<string, string> }

function octokit(routes: Record<string, Answer | Answer[]>) {
  const request = jest.fn<
    ReturnType<OctokitLike["request"]>,
    [route: string, params?: Record<string, unknown>]
  >(async (route, params) => {
    const answer = routes[route] ?? { data: route === PULL ? { merged: false } : [] }
    const picked = Array.isArray(answer) ? answer[Number(params?.page ?? 1) - 1] : answer
    return { status: 200, headers: {}, ...picked } as never
  })
  return { request }
}

const person = (over: Record<string, unknown> = {}) => ({
  id: 1,
  body: "Please also cover the empty state",
  html_url: "https://github.com/acme/repo/pull/7#c1",
  created_at: AFTER,
  updated_at: AFTER,
  user: { login: "lee", type: "User" },
  author_association: "MEMBER",
  ...over,
})

const read = (client: ReturnType<typeof octokit>, now = SINCE + 600_000) =>
  readPullRequestOpinions(client, { repoFullName: "acme/repo", number: 7, since: SINCE, now })

describe("readPullRequestOpinions", () => {
  it("finds comments, inline comments and reviews written since, oldest first", async () => {
    const client = octokit({
      [COMMENTS]: { data: [person({ updated_at: "2026-12-23T10:07:00Z" })] },
      [INLINE]: { data: [person({ user: { login: "ana", type: "User" } })] },
      [REVIEWS]: {
        data: [
          person({
            state: "CHANGES_REQUESTED",
            body: "",
            submitted_at: "2026-12-23T10:06:00Z",
            user: { login: "kim", type: "User" },
          }),
        ],
      },
    })
    expect((await read(client)).map((opinion) => opinion.login)).toEqual(["ana", "kim", "lee"])
    expect(client.request).toHaveBeenCalledWith(
      COMMENTS,
      expect.objectContaining({ since: "2026-12-23T10:00:00.000Z", per_page: 100 })
    )
  })

  it.each([
    ["an older comment", COMMENTS, person({ created_at: BEFORE, updated_at: BEFORE })],
    ["a bot", COMMENTS, person({ user: { login: "ci[bot]", type: "Bot" } })],
    ["someone outside the repository", COMMENTS, person({ author_association: "NONE" })],
    ["a comment Cognia signed", COMMENTS, person({ body: "Done\n<!-- cognia-github-devin:1 -->" })],
    ["an approving review", REVIEWS, person({ state: "APPROVED", submitted_at: AFTER })],
    ["a dismissed review", REVIEWS, person({ state: "DISMISSED", submitted_at: AFTER })],
    [
      "a review that only carries inline comments",
      REVIEWS,
      person({ state: "COMMENTED", body: "", submitted_at: AFTER }),
    ],
  ])("ignores %s", async (_label, route, row) => {
    expect(await read(octokit({ [route]: { data: [row] } }))).toEqual([])
  })

  it("counts an old comment edited since", async () => {
    const client = octokit({ [COMMENTS]: { data: [person({ created_at: BEFORE })] } })
    expect(await read(client)).toHaveLength(1)
  })

  it("compares on GitHub's clock when this device's runs ahead", async () => {
    // This device says 10:10 while GitHub says 10:00, so "10:00" here was 09:50 there.
    const client = octokit({
      [PULL]: { data: { merged: false }, headers: { date: "Wed, 23 Dec 2026 10:00:00 GMT" } },
      [COMMENTS]: { data: [person({ created_at: BEFORE, updated_at: BEFORE })] },
    })
    expect(await read(client)).toHaveLength(1)
  })

  it("has nothing to hold back once the pull request is merged", async () => {
    const client = octokit({ [PULL]: { data: { merged: true } }, [COMMENTS]: { data: [person()] } })
    expect(await read(client)).toEqual([])
    expect(client.request).toHaveBeenCalledTimes(1)
  })

  it("reads every page, and refuses to answer when it cannot", async () => {
    const next = { link: '<https://api.github.com/x?page=2>; rel="next"' }
    const client = octokit({
      [REVIEWS]: [
        { data: [], headers: next },
        { data: [person({ state: "COMMENTED", submitted_at: AFTER })] },
      ],
    })
    expect(await read(client)).toHaveLength(1)

    await expect(read(octokit({ [COMMENTS]: { data: [], headers: next } }))).rejects.toThrow(
      /more comments/
    )
    await expect(read(octokit({ [INLINE]: { status: 502, data: null } }))).rejects.toThrow(/502/)
  })
})
