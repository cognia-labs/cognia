import {
  findOpenPullRequest,
  octokitPullRequestTransport,
  openPullRequestOnce,
  type PullRequestTransport,
} from "./pull-request-create"

const INPUT = {
  repoFullName: "acme/app",
  branch: "agent/fix",
  baseBranch: "main",
  title: "Fix it",
  body: "Closes #7",
}

function pull(over: Record<string, unknown> = {}) {
  return {
    number: 12,
    html_url: "https://github.com/acme/app/pull/12",
    head: { sha: "sha-1", ref: "agent/fix", repo: { full_name: "acme/app" } },
    base: { ref: "main" },
    ...over,
  }
}

/** A repository whose `POST /pulls` creates the pull request, then answers as told. */
function repository(answer: "ok" | "lost" | number = "ok", open: unknown[] = []) {
  const state = { open: [...open], posts: 0, lookups: 0 }
  const transport: PullRequestTransport = {
    listOpen: jest.fn(async () => {
      state.lookups += 1
      return { status: 200, data: state.open }
    }),
    create: jest.fn(async () => {
      state.posts += 1
      if (typeof answer === "number") return { status: answer, data: {} }
      const created = pull()
      state.open.push(created)
      if (answer === "lost") throw new Error("socket hang up")
      return { status: 201, data: created }
    }),
  }
  return { transport, state }
}

describe("openPullRequestOnce", () => {
  it("looks the branch up first and creates only when no pull request is open", async () => {
    const { transport, state } = repository()
    await expect(openPullRequestOnce(transport, INPUT)).resolves.toEqual({
      number: 12,
      url: "https://github.com/acme/app/pull/12",
      headSha: "sha-1",
    })
    expect(transport.listOpen).toHaveBeenCalledWith({ head: "acme:agent/fix", base: "main" })
    expect(transport.create).toHaveBeenCalledWith({
      title: "Fix it",
      head: "agent/fix",
      base: "main",
      body: "Closes #7",
    })
    expect(state.posts).toBe(1)
  })

  it("returns the existing pull request without posting", async () => {
    const { transport, state } = repository("ok", [pull({ number: 9 })])
    await expect(openPullRequestOnce(transport, INPUT)).resolves.toMatchObject({ number: 9 })
    expect(state.posts).toBe(0)
  })

  it("recovers the pull request an ambiguous create made", async () => {
    const { transport, state } = repository("lost")
    await expect(openPullRequestOnce(transport, INPUT)).resolves.toMatchObject({ number: 12 })
    expect(state.posts).toBe(1)
    expect(state.lookups).toBe(2)
  })

  it("rethrows a refused create when the second lookup finds nothing", async () => {
    const { transport } = repository(422)
    await expect(openPullRequestOnce(transport, INPUT)).rejects.toThrow(
      "GitHub create pull request failed with 422"
    )
  })

  it("passes a draft flag only when the caller set one", async () => {
    const { transport } = repository()
    await openPullRequestOnce(transport, { ...INPUT, draft: true })
    expect(transport.create).toHaveBeenCalledWith(expect.objectContaining({ draft: true }))
  })
})

describe("findOpenPullRequest", () => {
  it("ignores another fork's branch of the same name and another base", async () => {
    const { transport } = repository("ok", [
      pull({ head: { sha: "x", ref: "agent/fix", repo: { full_name: "fork/app" } } }),
      pull({ base: { ref: "release" } }),
    ])
    await expect(findOpenPullRequest(transport, INPUT)).resolves.toBeUndefined()
  })

  it("refuses to guess between two matching pull requests", async () => {
    const { transport } = repository("ok", [pull(), pull({ number: 13 })])
    await expect(findOpenPullRequest(transport, INPUT)).rejects.toThrow(/Multiple pull requests/)
  })

  it("refuses a failed or malformed lookup", async () => {
    await expect(
      findOpenPullRequest(
        { listOpen: async () => ({ status: 404, data: [] }), create: jest.fn() },
        INPUT
      )
    ).rejects.toThrow("GitHub find pull request failed with 404")
    await expect(
      findOpenPullRequest(
        { listOpen: async () => ({ status: 200, data: {} }), create: jest.fn() },
        INPUT
      )
    ).rejects.toThrow(/invalid response/)
  })
})

describe("octokitPullRequestTransport", () => {
  it("speaks the pulls routes of the bound repository", async () => {
    const request = jest.fn(async () => ({ status: 200, headers: {}, data: [] }))
    const transport = octokitPullRequestTransport({ request }, "acme/app")
    await transport.listOpen({ head: "acme:agent/fix", base: "main" })
    await transport.create({ title: "t", head: "agent/fix", base: "main", body: "b" })
    expect(request).toHaveBeenNthCalledWith(1, "GET /repos/{owner}/{repo}/pulls", {
      owner: "acme",
      repo: "app",
      state: "open",
      head: "acme:agent/fix",
      base: "main",
      per_page: 100,
    })
    expect(request).toHaveBeenNthCalledWith(2, "POST /repos/{owner}/{repo}/pulls", {
      owner: "acme",
      repo: "app",
      title: "t",
      head: "agent/fix",
      base: "main",
      body: "b",
    })
  })
})
