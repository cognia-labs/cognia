import { getAuthConnection } from "@/lib/db/auth-connections"
import { getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { GITHUB_DOT_COM } from "@/lib/github/host"
import { GithubPausedError } from "@/lib/github/rate-limit"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import { connectGithubToken } from "./github-connection"
import {
  assertGithubNotPaused,
  createGithubAccountFetch,
  createGithubOctokitFetch,
  type GithubAuthority,
  githubGitTarget,
  githubRequestTarget,
  openGithubCredential,
} from "./github-request"
import {
  fineGrained,
  githubUser,
  installGithubHost,
  installGithubPlugin,
  scriptedGithub,
} from "./github-test-support"

const api = GITHUB_DOT_COM.apiBaseUrl
const own = fineGrained("own")
const team = fineGrained("team")
const person: GithubAuthority = { credentialContext: { localAuthorization: LOCAL_PERSON_RUN } }

describe("githubRequestTarget", () => {
  const target = (path: string, method = "GET", body?: string, about?: string) =>
    githubRequestTarget(`${api}${path}`, { method, body }, GITHUB_DOT_COM, about)
  const graphql = (query: string, about?: string) =>
    target("/graphql", "POST", JSON.stringify({ query }), about)

  it.each([
    [
      target("/repos/Acme/app/issues"),
      {
        access: "read",
        owner: "Acme",
        need: { repository: "Acme/app", permissions: { issues: "read" } },
      },
    ],
    [
      target("/repos/acme/app/issues", "post"),
      {
        access: "write",
        owner: "acme",
        need: { repository: "acme/app", permissions: { issues: "write" } },
      },
    ],
    [target("/repos/acme/app/new-feature"), { owner: "acme", need: { repository: "acme/app" } }],
    [target("/orgs/acme/repos"), { access: "read", owner: "acme" }],
    [
      target("/search/issues?q=is%3Aopen+repo%3AAcme%2Fapp"),
      { access: "read", owner: "acme", need: { repository: "acme/app" } },
    ],
    [target("/search/issues?q=repo:acme/app+repo:acme/web"), { access: "read", owner: "acme" }],
    [target("/user/repos", "GET", undefined, "acme/app"), { access: "read", owner: "acme" }],
    [
      graphql("query { viewer { login } }", "acme/app"),
      { access: "read", owner: "acme", need: { repository: "acme/app" } },
    ],
    [graphql("mutation { x }", "acme"), { access: "write", owner: "acme", need: {} }],
  ])("reads %j", (found, expected) => {
    expect(found).toMatchObject(expected)
  })

  it("names no owner and no repository when the address is about several", () => {
    const everywhere = target("/search/issues?q=org:acme+org:globex")
    expect(everywhere).not.toHaveProperty("owner")
    expect(everywhere.need).not.toHaveProperty("repository")
    const two = target("/search/issues?q=repo:acme/app+repo:acme/web")
    expect(two.need).not.toHaveProperty("repository")
    // The caller's repository says nothing about this address either.
    const listed = target("/user/repos", "GET", undefined, "acme/app")
    expect(listed.need).not.toHaveProperty("repository")
  })

  it.each([
    ["\n  mutation Close { closeIssue }", "write"],
    ["fragment F on Issue { id }\nmutation { closeIssue }", "write"],
    ["{ viewer { login } } # not a mutation", "read"],
    ['{ search(query: "mutation \\" testing") { nodes } }', "read"],
    [undefined, "write"],
  ])("knows whether GraphQL changes something: %j", (query, access) => {
    expect(target("/graphql", "POST", JSON.stringify({ query }))).toEqual({ access, need: {} })
  })

  it("takes a GraphQL request it cannot read for a write", () => {
    expect(target("/graphql", "POST", "{")).toEqual({ access: "write", need: {} })
  })

  it("looks behind the API path of an Enterprise server", () => {
    expect(
      githubRequestTarget(
        "https://ghe.example.com/api/v3/repos/acme/app",
        {},
        { apiBaseUrl: "https://ghe.example.com/api/v3" }
      )
    ).toEqual({
      access: "read",
      owner: "acme",
      need: { repository: "acme/app", permissions: {} },
    })
  })

  it("asks Git for the contents of one repository", () => {
    expect(githubGitTarget("acme/app", "read")).toEqual({
      access: "read",
      owner: "acme",
      need: { repository: "acme/app", permissions: { contents: "read" } },
    })
    expect(githubGitTarget("acme/app", "write").need?.permissions).toMatchObject({
      contents: "write",
    })
  })
})

describe("requests with a connected account", () => {
  const restoreDb = setupDbTestFixture({ seeded: false })
  let host: ReturnType<typeof installGithubHost>
  let github: ReturnType<typeof scriptedGithub>
  let account: IntegrationAccountRow
  let ref: string
  beforeEach(async () => {
    await restoreDb()
    host = installGithubHost()
    installGithubPlugin()
    github = scriptedGithub({ [own]: githubUser(42, "octo"), [team]: githubUser(42, "octo") })
    const connected = await connectGithubToken({ token: own }, { fetch: github.fetch })
    account = connected.account
    ref = connected.connectionRef
    github.requests.length = 0
  })
  afterEach(() => host.dispose())

  const addTeam = () =>
    connectGithubToken(
      { token: team, reach: { kind: "owner", owner: "acme" } },
      { fetch: github.fetch }
    ).then((connected) => {
      github.requests.length = 0
      return connected
    })
  const send = (options: { about?: string } = {}) =>
    createGithubAccountFetch(account, person, {
      ...options,
      host: GITHUB_DOT_COM,
      fetch: github.fetch as never,
    })
  const tokens = () => github.requests.map((request) => request.token)

  it("signs each request with the token of the repository's owner", async () => {
    await addTeam()
    const request = send()
    await request(`${api}/repos/acme/app`)
    await request(`${api}/repos/octo/notes/issues`, { method: "POST" })
    await request(`${api}/repos/elsewhere/public`)
    expect(tokens()).toEqual([team, own, own])
  })

  it("does not send a write no token is for, and names the owner", async () => {
    await expect(
      send()(`${api}/repos/globex/app/issues`, { method: "POST" })
    ).rejects.toMatchObject({ reason: "no-key-for-owner", target: { owner: "globex" } })
    expect(github.requests).toHaveLength(0)
  })

  it("stops using a token at its first 401, without trying another", async () => {
    await addTeam()
    github.answer = () => ({ status: 401, body: { message: "Bad credentials" } })
    const request = send()
    expect((await request(`${api}/repos/acme/app`)).status).toBe(401)
    await expect(request(`${api}/repos/acme/app`)).rejects.toMatchObject({
      reason: "key-rejected",
    })
    expect(tokens()).toEqual([team])
    expect((await getAuthConnection(ref))?.status).toBe("connected")
  })

  it("lets every request wait after a limit, also for another repository and window", async () => {
    await addTeam()
    github.answer = () => ({
      status: 403,
      headers: { "retry-after": "90" },
      body: { message: "You have exceeded a secondary rate limit." },
    })
    await send()(`${api}/repos/acme/app`)
    const failure = await send()(`${api}/repos/octo/notes`).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(GithubPausedError)
    expect((failure as GithubPausedError).retryAfterMs).toBeGreaterThan(80_000)
    expect(github.requests).toHaveLength(1)
    await expect(assertGithubNotPaused(ref, Date.now() + 91_000)).resolves.toBeUndefined()
  })

  it("does not take one closed repository for a limit or a bad token", async () => {
    github.answer = () => ({
      status: 403,
      headers: { "x-ratelimit-remaining": "4000" },
      body: { message: "Resource not accessible by personal access token" },
    })
    await send()(`${api}/repos/acme/secret`)
    const row = await getAuthConnection(ref)
    expect(row).toMatchObject({ status: "connected", keys: [{ status: "valid" }] })
    expect(row?.pausedUntil).toBeUndefined()
    expect((await getDb().integrationAccounts.get(account.id))?.health).toBe("healthy")
  })

  it("waits before the request that would be refused", async () => {
    const reset = Math.ceil(Date.now() / 1000) + 600
    github.answer = () => ({
      headers: {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-resource": "core",
        "x-ratelimit-reset": String(reset),
      },
    })
    expect((await send()(`${api}/repos/octo/notes`)).status).toBe(200)
    await expect(send()(`${api}/repos/octo/notes`)).rejects.toMatchObject({ until: reset * 1000 })
  })

  it("never signs a request to another server", async () => {
    await expect(send()("https://evil.example.com/repos/octo/notes")).rejects.toThrow("own")
    expect(github.requests).toHaveLength(0)
  })

  it("asks who a run acts for before it hands out a token", async () => {
    const target = { access: "read" as const }
    await expect(openGithubCredential(account, target, {})).rejects.toThrow("missing-identity")
    await expect(openGithubCredential(account, target, person)).resolves.toMatchObject({
      token: own,
      host: { id: "github.com" },
    })
  })

  it("does not use an account whose token was never checked", async () => {
    await expect(
      openGithubCredential({ id: "old" }, { access: "read" }, person)
    ).rejects.toMatchObject({ name: "GithubAccountUnverified" })
  })

  // Jest maps Octokit to a stub, so this checks what Octokit is handed: it
  // retries 5xx answers and thrown errors, and never 401 or 403.
  describe("as Octokit's fetch", () => {
    const fetchOf = () =>
      createGithubOctokitFetch(account, person, {
        about: "octo/notes",
        host: GITHUB_DOT_COM,
        fetch: github.fetch as never,
      })
    const notes = `${api}/repos/octo/notes`

    it("uses a renewed token without a new client", async () => {
      const request = fetchOf()
      await request(notes)
      const renewed = fineGrained("renewed")
      github.users[renewed] = githubUser(42, "octo")
      await connectGithubToken({ token: renewed, connectionRef: ref }, { fetch: github.fetch })
      github.requests.length = 0
      await request(new URL(notes))
      expect(tokens()).toEqual([renewed])
    })

    it("answers for GitHub when a token is out of use or missing", async () => {
      github.answer = () => ({ status: 401 })
      const request = fetchOf()
      expect((await request(notes)).status).toBe(401)
      const refused = await request(notes)
      expect(refused.status).toBe(401)
      expect(await refused.json()).toEqual({ message: expect.stringContaining("was refused") })
      const missing = await request(`${api}/repos/globex/app/issues`, { method: "POST" })
      expect([missing.status, missing.headers.get("retry-after")]).toEqual([401, null])
      expect(github.requests).toHaveLength(1)
    })

    it("answers a wait with the time that is left", async () => {
      github.answer = () => ({ status: 429, headers: { "retry-after": "60" } })
      const request = fetchOf()
      expect((await request(notes)).status).toBe(429)
      const waiting = await request(notes)
      expect(waiting.status).toBe(403)
      expect(waiting.headers.get("retry-after")).toMatch(/^(59|60)$/)
      expect(github.requests).toHaveLength(1)
    })

    it("passes on a failure that is not a refusal", async () => {
      github.answer = () => ({ offline: true })
      await expect(fetchOf()(notes)).rejects.toThrow("Failed to fetch")
    })
  })
})
