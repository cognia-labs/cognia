import { publishGithubReview, type GithubReviewRequest } from "./review"

it("shares exact-head and inline retry reconciliation across transports", async () => {
  const comment = { path: "a.ts", line: 2, side: "RIGHT", body: "Fix" }
  const request = jest
    .fn()
    .mockResolvedValueOnce({ data: { state: "open", head: { sha: "abc" } } })
    .mockResolvedValueOnce({
      data: [{ id: 5, body: "", commit_id: "abc", state: "COMMENTED", user: { id: 17 } }],
    })
    .mockResolvedValueOnce({ data: { id: 17 } })
    .mockResolvedValueOnce({ data: [comment] })
  await expect(
    publishGithubReview(
      {
        repoFullName: "owner/repo",
        prNumber: 42,
        commitId: "abc",
        comments: [comment],
      },
      request as GithubReviewRequest
    )
  ).resolves.toMatchObject({ id: 5 })
  expect(request).toHaveBeenCalledTimes(4)
  expect(request.mock.calls.every(([, method]) => method !== "POST")).toBe(true)
})

it("refuses a cached inline review with different content instead of suppressing the new feedback", async () => {
  const request = jest
    .fn()
    .mockResolvedValueOnce({ data: { state: "open", head: { sha: "abc" } } })
    .mockResolvedValueOnce({
      data: [{ id: 5, body: "", commit_id: "abc", state: "COMMENTED", user: { id: 17 } }],
    })
    .mockResolvedValueOnce({ data: { id: 17 } })
    .mockResolvedValueOnce({ data: [{ path: "a.ts", line: 2, side: "RIGHT", body: "Old" }] })
  await expect(
    publishGithubReview(
      {
        repoFullName: "owner/repo",
        prNumber: 42,
        commitId: "abc",
        comments: [{ path: "a.ts", line: 2, side: "RIGHT", body: "New" }],
      },
      request as GithubReviewRequest
    )
  ).rejects.toThrow(/content differs/)
})

describe("whose review a match is", () => {
  const publish = (review: {
    event: string
    body: string
    theirs: Record<string, unknown>
    viewer?: Record<string, unknown>
  }) => {
    const request = jest.fn(async (path: string, method = "GET") => ({
      data:
        method === "POST"
          ? { id: 99 }
          : path === "/user"
            ? (review.viewer ?? { id: 17 })
            : path.includes("/reviews?")
              ? [{ id: 5, body: review.body, commit_id: "abc", ...review.theirs }]
              : { state: "open", head: { sha: "abc" }, user: { id: 2 } },
    }))
    const result = publishGithubReview(
      {
        repoFullName: "owner/repo",
        prNumber: 42,
        commitId: "abc",
        event: review.event,
        body: review.body,
      },
      request as unknown as GithubReviewRequest
    )
    const posted = () => request.mock.calls.filter(([, method]) => method === "POST").length
    return { result, posted }
  }

  it.each([
    ["APPROVE", "APPROVED"],
    ["REQUEST_CHANGES", "CHANGES_REQUESTED"],
    ["COMMENT", "COMMENTED"],
  ])("gives each person a %s of their own, also with equal words", async (event, state) => {
    const theirs = publish({ event, body: "LGTM", theirs: { state, user: { id: 33 } } })
    await expect(theirs.result).resolves.toEqual({ id: 99 })
    expect(theirs.posted()).toBe(1)
    const mine = publish({ event, body: "LGTM", theirs: { state, user: { id: 17 } } })
    await expect(mine.result).resolves.toMatchObject({ id: 5 })
    expect(mine.posted()).toBe(0)
  })

  it("does not take a review for its own when the credential names nobody", async () => {
    const unnamed = publish({
      event: "COMMENT",
      body: "LGTM",
      theirs: { state: "COMMENTED", user: { id: 33 } },
      viewer: {},
    })
    await expect(unnamed.result).rejects.toThrow("Cannot verify review actor identity")
    expect(unnamed.posted()).toBe(0)
  })

  it("knows a marked review without asking who is signed in", async () => {
    const marked = publish({
      event: "COMMENT",
      body: "Looks fine\n\n<!-- cognia-command:v1:a-1 -->",
      theirs: { state: "COMMENTED", user: null },
      viewer: {},
    })
    await expect(marked.result).resolves.toMatchObject({ id: 5 })
    expect(marked.posted()).toBe(0)
  })
})

it("rejects an empty review body before any request goes out", async () => {
  const request = jest.fn()
  await expect(
    publishGithubReview({ repoFullName: "owner/repo", prNumber: 42, body: " " }, request)
  ).rejects.toThrow("A review requires a body")
  expect(request).not.toHaveBeenCalled()
})
