import { GITHUB_DOT_COM } from "./host"
import {
  dequeuePullRequest,
  enqueuePullRequest,
  markReadyForReview,
  pullRequestTodos,
  readBranchPullRequest,
  replyToThread,
  requestReview,
  searchReviewers,
  setThreadResolved,
  submitReview,
  type BranchPullRequest,
} from "./branch-pull-request"

const HEAD = "a".repeat(40)
const OLD = "b".repeat(40)

const comment = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  body: `says ${id}`,
  createdAt: "2027-01-01T10:00:00Z",
  url: `https://github.com/acme/app/pull/12#${id}`,
  author: { login: "ann" },
  ...over,
})

const thread = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  isResolved: false,
  isOutdated: false,
  path: "src/app.ts",
  line: 7,
  originalLine: 5,
  viewerCanReply: true,
  viewerCanResolve: true,
  viewerCanUnresolve: false,
  first: { nodes: [{ diffHunk: "@@ -1 +1 @@\n+new" }] },
  comments: { totalCount: 1, nodes: [comment(`${id}-1`)] },
  ...over,
})

const run = (name: string, over: Record<string, unknown> = {}) => ({
  __typename: "CheckRun",
  name,
  status: "COMPLETED",
  conclusion: "SUCCESS",
  detailsUrl: `https://ci/${name}`,
  startedAt: "2027-01-01T10:00:00Z",
  isRequired: false,
  checkSuite: { app: { name: "GitHub Actions" }, workflowRun: { workflow: { name: "CI" } } },
  ...over,
})

const pull = (over: Record<string, unknown> = {}) => ({
  id: "PR_12",
  number: 12,
  title: "Add the thing",
  url: "https://github.com/acme/app/pull/12",
  body: "Why",
  state: "OPEN",
  isDraft: false,
  mergeable: "MERGEABLE",
  mergeStateStatus: "CLEAN",
  reviewDecision: null,
  headRefOid: HEAD,
  headRefName: "feature",
  baseRefName: "main",
  additions: 3,
  deletions: 1,
  changedFiles: 2,
  viewerDidAuthor: false,
  viewerCanUpdate: true,
  author: { login: "ann" },
  latestReviews: { nodes: [] },
  suggestedReviewers: [],
  reviews: { totalCount: 0, nodes: [] },
  comments: { totalCount: 0, nodes: [] },
  reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] },
  ...over,
})

const row = (number: number, state = "open", from = "acme/app") => ({
  number,
  state,
  head: { repo: { full_name: from } },
})

interface World {
  /** The pull requests of each repository. */
  proposed?: Record<string, unknown[] | Error>
  parent?: string
  pull?: unknown
  moreThreads?: unknown[]
  checks?: (after: string | null) => unknown
  /** From before merge queues. */
  oldServer?: boolean
  requested?: unknown
}

/** GitHub, by the name of the query it is asked. */
function github(world: World = {}) {
  const asked: { name: string; variables: Record<string, unknown> }[] = []
  const threadPages = [...(world.moreThreads ?? [])]
  const request = jest.fn(async (route: string, params: Record<string, unknown> = {}) => {
    const ok = (data: unknown) => ({ status: 200, headers: {}, data })
    if (route === "GET /repos/{owner}/{repo}/pulls") {
      const rows = (world.proposed ?? { "acme/app": [row(12)] })[`${params.owner}/${params.repo}`]
      if (rows instanceof Error) throw rows
      return ok(rows ?? [])
    }
    if (route === "GET /repos/{owner}/{repo}") {
      return ok(world.parent ? { parent: { full_name: world.parent } } : {})
    }
    if (route !== "POST /graphql") return ok(world.requested ?? { users: [], teams: [] })
    const name = /(?:query|mutation) (\w+)/.exec(String(params.query))![1]
    const variables = params.variables as Record<string, unknown>
    asked.push({ name, variables })
    const answer = (data: unknown) =>
      ok((data as { errors?: unknown })?.errors ? data : { data: data ?? null })
    switch (name) {
      case "BranchPullRequest":
        if (world.oldServer && String(params.query).includes("isMergeQueueEnabled")) {
          return answer({ errors: [{ message: "x", extensions: { code: "undefinedField" } }] })
        }
        return answer({
          repository: { nameWithOwner: "acme/app", pullRequest: world.pull ?? pull() },
        })
      case "MoreThreads":
        return answer({ node: { reviewThreads: threadPages.shift() } })
      case "PullRequestChecks":
        return answer(
          world.checks?.(variables.after as string | null) ?? {
            repository: { pullRequest: { commits: { nodes: [] } } },
          }
        )
      case "ReviewerSearch":
        return answer({
          repository: { assignableUsers: { nodes: [{ login: "bob" }, null] } },
        })
      default:
        return answer({})
    }
  })
  return { client: { octokit: { request }, host: GITHUB_DOT_COM }, request, asked }
}

const contexts = (nodes: unknown[], endCursor: string | null = null) => {
  const pageInfo = { hasNextPage: endCursor !== null, endCursor }
  const commit = { statusCheckRollup: { contexts: { pageInfo, nodes } } }
  return { repository: { pullRequest: { commits: { nodes: [{ commit }] } } } }
}

const read = (world?: World) =>
  readBranchPullRequest(github(world).client, { repository: "acme/app", branch: "feature" })

describe("finding the pull request", () => {
  const where = { repository: "me/app", branch: "feature" }
  const asks = async (world: World) => {
    const { client, asked, request } = github(world)
    const found = await readBranchPullRequest(client, where)
    return { found, request, number: asked[0]?.variables.number, in: asked[0]?.variables.owner }
  }

  it("finds the one proposed from a fork into its origin", async () => {
    const { request, ...found } = await asks({
      parent: "acme/app",
      // Another fork of the same owner has a branch of the same name.
      proposed: { "acme/app": [row(3, "open", "me/app-2"), row(12, "open", "Me/App")] },
    })
    expect(found).toMatchObject({ number: 12, in: "acme" })
    expect(request).toHaveBeenCalledWith(
      "GET /repos/{owner}/{repo}/pulls",
      expect.objectContaining({ owner: "acme", repo: "app", head: "me:feature", state: "all" })
    )
  })

  it("prefers an open one over the last that was merged", async () => {
    const proposed = {
      "me/app": [row(9, "closed", "me/app")],
      "acme/app": [row(12, "open", "me/app")],
    }
    expect(await asks({ parent: "acme/app", proposed })).toMatchObject({ number: 12 })
    expect(await asks({ proposed })).toMatchObject({ number: 9 })
  })

  it("answers null when the branch was never proposed", async () => {
    expect((await asks({ proposed: {} })).found).toBeNull()
  })

  it("does without an origin that may not be read, but not without an answer", async () => {
    const failing = (status: number) => ({
      parent: "acme/app",
      proposed: { "acme/app": Object.assign(new Error(`${status}`), { status }) },
    })
    expect((await asks(failing(404))).found).toBeNull()
    await expect(asks(failing(502))).rejects.toThrow("502")
  })
})

describe("reading the pull request", () => {
  it("lists checks by what needs attention, and a repeated one once", async () => {
    const found = await read({
      checks: (after) =>
        after === null
          ? contexts(
              [
                run("lint"),
                run("test", { conclusion: "FAILURE", startedAt: "2027-01-01T09:00:00Z" }),
                run("test", { status: "IN_PROGRESS", conclusion: null }),
                run("e2e", { conclusion: "TIMED_OUT", isRequired: true }),
              ],
              "next"
            )
          : contexts([
              {
                __typename: "StatusContext",
                context: "deploy",
                state: "ERROR",
                targetUrl: null,
                isRequired: false,
              },
              run("docs", { conclusion: "SKIPPED" }),
            ]),
    })
    expect(found?.checks?.map(({ name, state }) => [name, state])).toEqual([
      ["e2e", "failed"],
      ["deploy", "failed"],
      ["test", "running"],
      ["lint", "passed"],
      ["docs", "skipped"],
    ])
    expect(found?.checks?.[0]).toMatchObject({ group: "CI", required: true, url: "https://ci/e2e" })
  })

  it("shows the rest when a token may not read checks, and fails for anything else", async () => {
    const found = await read({
      checks: () => ({ data: {}, errors: [{ type: "FORBIDDEN", message: "no" }] }),
    })
    expect(found).toMatchObject({ number: 12, checks: null })
    await expect(
      read({ checks: () => ({ errors: [{ message: "Something went wrong" }] }) })
    ).rejects.toThrow("Something went wrong")
  })

  it("says what each reviewer stands for now", async () => {
    const found = await read({
      pull: pull({
        latestReviews: {
          nodes: [
            { state: "APPROVED", author: { login: "bob" }, commit: { oid: HEAD } },
            { state: "CHANGES_REQUESTED", author: { login: "cat" }, commit: { oid: OLD } },
            { state: "APPROVED", author: { login: "dan" }, commit: { oid: OLD } },
            { state: "PENDING", author: { login: "eve" }, commit: { oid: HEAD } },
          ],
        },
        suggestedReviewers: [{ reviewer: { login: "fay" } }, null],
      }),
      requested: { users: [{ login: "dan" }], teams: [{ slug: "core" }] },
    })
    expect(found?.reviewers).toEqual([
      { name: "bob", kind: "person", state: "approved", outdated: false },
      { name: "cat", kind: "person", state: "changes_requested", outdated: true },
      // Asked again after approving.
      { name: "dan", kind: "person", state: "requested", outdated: false },
      { name: "core", kind: "team", state: "requested", outdated: false },
    ])
    expect(found?.suggestedReviewers).toEqual(["fay"])
  })

  it("reads every discussion, and says where comments are left out", async () => {
    const found = await read({
      pull: pull({
        reviewThreads: {
          pageInfo: { hasNextPage: true, endCursor: "c1" },
          nodes: [thread("T1", { line: null, isOutdated: true })],
        },
      }),
      moreThreads: [
        {
          pageInfo: { hasNextPage: false },
          nodes: [
            thread("T2", {
              isResolved: true,
              comments: { totalCount: 60, nodes: [comment("x", { author: null })] },
            }),
          ],
        },
      ],
    })
    expect(found?.threads).toEqual([
      expect.objectContaining({ id: "T1", line: 5, outdated: true, omittedComments: 0 }),
      expect.objectContaining({
        id: "T2",
        resolved: true,
        omittedComments: 59,
        comments: [expect.objectContaining({ author: "ghost" })],
      }),
    ])
    expect(found?.truncated).toBe(false)
  })

  it("stops at a bound and says that there is more", async () => {
    const endless = {
      pageInfo: { hasNextPage: true, endCursor: "again" },
      nodes: [thread("T")],
    }
    const found = await read({
      pull: pull({ reviewThreads: endless }),
      moreThreads: Array.from({ length: 20 }, () => endless),
    })
    expect(found?.truncated).toBe(true)
    expect(found?.threads).toHaveLength(8)
  })

  it("puts reviews with words and comments in one conversation", async () => {
    const found = await read({
      pull: pull({
        reviews: {
          totalCount: 2,
          nodes: [
            comment("R1", {
              state: "CHANGES_REQUESTED",
              submittedAt: "2027-01-01T12:00:00Z",
              body: "No.",
            }),
            comment("R2", { state: "APPROVED", body: " " }),
          ],
        },
        comments: { totalCount: 1, nodes: [comment("C1")] },
      }),
    })
    expect(found?.remarks.map(({ id, review }) => [id, review])).toEqual([
      ["C1", undefined],
      ["R1", "changes_requested"],
    ])
  })

  it("reads the place in the queue", async () => {
    const queued = pull({
      isMergeQueueEnabled: true,
      mergeQueueEntry: {
        id: "E",
        position: 2,
        state: "AWAITING_CHECKS",
        estimatedTimeToMerge: 300,
      },
    })
    expect((await read({ pull: queued }))?.queue).toEqual({
      entry: { id: "E", position: 2, state: "checking", estimatedSeconds: 300 },
    })
    expect((await read({ pull: pull({ isMergeQueueEnabled: true }) }))?.queue).toEqual({
      entry: null,
    })
    expect((await read())?.queue).toBeNull()
    // Nothing to queue once it is over.
    const merged = pull({ isMergeQueueEnabled: true, state: "MERGED" })
    expect(await read({ pull: merged })).toMatchObject({ state: "merged", queue: null })
  })

  it("does without the queue on a server that has none", async () => {
    await expect(read({ oldServer: true })).resolves.toMatchObject({ number: 12, queue: null })
  })
})

describe("what is left to do", () => {
  const base = async (over: Partial<BranchPullRequest> = {}) => ({
    ...(await read())!,
    ...over,
  })
  const kinds = (found: BranchPullRequest) => pullRequestTodos(found).map(({ kind }) => kind)

  it("is nothing for one that can be merged, or is over", async () => {
    expect(pullRequestTodos(await base())).toEqual([])
    expect(pullRequestTodos(await base({ state: "merged", draft: true }))).toEqual([])
  })

  it("starts with what the author has to act on", async () => {
    const check = { name: "t", group: null, url: null }
    const found = await base({
      draft: true,
      behind: true,
      blocked: true,
      mergeable: "conflicting",
      decision: "changes_requested",
      reviewers: [{ name: "cat", kind: "person", state: "changes_requested", outdated: true }],
      threads: [
        { resolved: false } as BranchPullRequest["threads"][number],
        { resolved: true } as BranchPullRequest["threads"][number],
      ],
      checks: [
        { ...check, state: "failed", required: true },
        { ...check, state: "failed", required: false },
        { ...check, state: "running", required: true },
      ],
    })
    expect(pullRequestTodos(found)).toEqual([
      { kind: "conflicts" },
      { kind: "changes_requested", by: ["cat"] },
      { kind: "threads", count: 1 },
      { kind: "checks_failed", count: 2, required: 1 },
      { kind: "draft" },
      { kind: "behind" },
      { kind: "checks_running", count: 1 },
    ])
  })

  it("names a block only when nothing else explains it", async () => {
    expect(kinds(await base({ blocked: true }))).toEqual(["blocked"])
    expect(kinds(await base({ blocked: true, decision: "review_required" }))).toEqual([
      "review_required",
    ])
  })
})

describe("writing", () => {
  const sent = async (act: (client: ReturnType<typeof github>["client"]) => Promise<unknown>) => {
    const { client, asked, request } = github()
    await act(client)
    return { asked, request }
  }

  it("names what each change is about", async () => {
    const { asked } = await sent(async (client) => {
      await replyToThread(client, "T1", "Done")
      await setThreadResolved(client, "T1", true)
      await markReadyForReview(client, "PR_12")
      await enqueuePullRequest(client, { id: "PR_12", headSha: HEAD })
      await dequeuePullRequest(client, "PR_12")
    })
    expect(asked).toEqual([
      { name: "Reply", variables: { threadId: "T1", body: "Done" } },
      { name: "Resolve", variables: { threadId: "T1" } },
      { name: "Ready", variables: { id: "PR_12" } },
      { name: "Enqueue", variables: { id: "PR_12", head: HEAD } },
      { name: "Dequeue", variables: { id: "PR_12" } },
    ])
  })

  it("reopens with the other mutation", async () => {
    const { request } = await sent((client) => setThreadResolved(client, "T1", false))
    expect(request.mock.calls[0][1]).toMatchObject({
      query: expect.stringContaining("unresolveReviewThread("),
    })
  })

  it("asks a person or a team for a review", async () => {
    const where = { repository: "acme/app", number: 12 }
    const { request } = await sent(async (client) => {
      await requestReview(client, where, { name: "bob", kind: "person" })
      await requestReview(client, where, { name: "core", kind: "team" })
    })
    expect(request.mock.calls.map(([, params]) => params)).toEqual([
      { owner: "acme", repo: "app", pull_number: 12, reviewers: ["bob"] },
      { owner: "acme", repo: "app", pull_number: 12, team_reviewers: ["core"] },
    ])
  })

  it("searches the people of the repository", async () => {
    await expect(searchReviewers(github().client, "acme/app", "bo")).resolves.toEqual(["bob"])
  })

  it("reviews the commit that was seen, and refuses another", async () => {
    const at = (sha: string) => {
      const request = jest.fn(async (route: string) => ({
        status: 200,
        headers: {},
        data: route.startsWith("POST")
          ? { id: 1 }
          : route.includes("/reviews")
            ? []
            : { head: { sha }, state: "open", user: { id: 1 } },
      }))
      return { request, client: { octokit: { request }, host: GITHUB_DOT_COM } }
    }
    const seen = { repository: "acme/app", number: 12, headSha: HEAD }
    const review = { verdict: "request_changes" as const, body: "No." }
    const same = at(HEAD)
    await submitReview(same.client, seen, review)
    expect(same.request).toHaveBeenLastCalledWith("POST /repos/acme/app/pulls/12/reviews", {
      event: "REQUEST_CHANGES",
      body: "No.",
      commit_id: HEAD,
    })
    const moved = at(OLD)
    await expect(submitReview(moved.client, seen, review)).rejects.toThrow("SHA changed")
    expect(moved.request.mock.calls.some(([route]) => route.startsWith("POST"))).toBe(false)
  })
})
