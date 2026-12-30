/** @jest-environment node */
import { getAuthConnection } from "@/lib/db/auth-connections"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import { getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { GITHUB_DOT_COM } from "@/lib/github/host"
import { GithubPausedError } from "@/lib/github/rate-limit"
import { __resetAuthRegistryForTesting } from "@/lib/plugin/auth/auth-provider-registry"
import { ConnectionKeyUnavailable } from "@/lib/plugin/auth/connection-keys"
import { getConnectionManager } from "@/lib/plugin/auth/connection-manager"
import {
  forgetGithubInstallation,
  GithubInstallationUnavailable,
  GithubRepositoryNotInstalled,
} from "./github-app-tokens"
import {
  createGithubAccountFetch,
  githubGitTarget,
  githubWaitUntil,
  openGithubCredential,
} from "./github-request"
import {
  connectScriptedApp,
  installGithubHost,
  installGithubPlugin,
  scriptedGithubApp,
  type ScriptedAnswer,
} from "./github-test-support"

const API = "https://api.github.com"
const PERMISSIONS = {
  contents: "write",
  issues: "write",
  pull_requests: "write",
  checks: "read",
  workflows: "write",
}
const restoreDb = setupDbTestFixture({ seeded: false })
let host: ReturnType<typeof installGithubHost>
let github: ReturnType<typeof scriptedGithubApp>
let account: IntegrationAccountRow
let now: number
let send: ReturnType<typeof createGithubAccountFetch>

beforeEach(async () => {
  await restoreDb()
  __resetAuthRegistryForTesting()
  now = Date.now()
  github = scriptedGithubApp({ 42: { owner: "acme", permissions: PERMISSIONS } })
  host = installGithubHost({ fetch: github.fetch, now: () => now })
  installGithubPlugin()
  account = await connectScriptedApp(github)
  github.appRequests.length = 0
  send = createGithubAccountFetch(account, {}, { host: GITHUB_DOT_COM, fetch: github.fetch })
})
afterEach(() => {
  jest.useRealTimers()
  host.dispose()
})

const connection = async () => (await getAuthConnection(account.connectionId!))!
const post = (path: string, body: object = {}) =>
  send(`${API}${path}`, { method: "POST", body: JSON.stringify(body) })
const exchanges = () => github.appRequests.filter(({ url }) => url.endsWith("/access_tokens"))

describe("a token for one request", () => {
  it("names the repository and what the request needs, and nothing else", async () => {
    await send(`${API}/repos/acme/web/issues/7`)
    await post("/repos/acme/web/issues/7/comments", { body: "hi" })
    expect(github.issued).toEqual([
      expect.objectContaining({
        repositories: ["web"],
        permissions: { metadata: "read", issues: "read", pull_requests: "read" },
      }),
      expect.objectContaining({
        repositories: ["web"],
        permissions: { metadata: "read", issues: "write", pull_requests: "write" },
      }),
    ])
    expect(github.requests.map(({ token }) => token)).toEqual(["ghs_1", "ghs_2"])
  })

  it("serves the next request that needs the same, until it is about to end", async () => {
    await Promise.all([
      send(`${API}/repos/acme/web/issues/7`),
      send(`${API}/repos/acme/web/issues/8`),
    ])
    await send(`${API}/repos/acme/web/issues?state=open`)
    expect(github.issued).toHaveLength(1)
    await send(`${API}/repos/acme/docs/issues`)
    expect(github.issued).toHaveLength(2)
    now += 56 * 60_000
    await send(`${API}/repos/acme/web/issues/7`)
    expect(github.issued).toHaveLength(3)
  })

  it("asks for no more than the owner allowed", async () => {
    github.installations[42].permissions = { issues: "read" }
    forgetGithubInstallation(account.connectionId!)
    await post("/repos/acme/web/issues", { title: "t" })
    expect(github.issued.at(-1)!.permissions).toEqual({ metadata: "read", issues: "read" })
  })

  it("keeps to the request's level where its needs are not known", async () => {
    await send(`${API}/repos/acme/web/codespaces`)
    expect(github.issued.at(-1)).toMatchObject({
      repositories: ["web"],
      permissions: { contents: "read", issues: "read", pull_requests: "read", checks: "read" },
    })
    expect(github.issued.at(-1)!.permissions).not.toHaveProperty("workflows")
  })

  it("may clone, or push with workflow files", async () => {
    await openGithubCredential(account, githubGitTarget("acme/web", "read"), {})
    await openGithubCredential(account, githubGitTarget("acme/web", "write"), {})
    expect(github.issued.map(({ permissions }) => permissions)).toEqual([
      { metadata: "read", contents: "read" },
      { metadata: "read", contents: "write", workflows: "write" },
    ])
  })

  it("reads somebody else's repository as far as everybody can, and never writes there", async () => {
    await send(`${API}/repos/other/public/issues/1`)
    expect(github.issued.at(-1)).toMatchObject({ permissions: { metadata: "read" } })
    expect(github.issued.at(-1)!.repositories).toBeUndefined()
    await expect(post("/repos/other/public/issues")).rejects.toBeInstanceOf(
      GithubRepositoryNotInstalled
    )
    expect(github.requests).toHaveLength(1)
  })

  it("never is the private key itself", async () => {
    await send(`${API}/repos/acme/web`)
    const sent = JSON.stringify([...github.requests, ...github.appRequests])
    expect(sent).not.toContain("PRIVATE KEY")
    expect(JSON.stringify(await connection())).not.toContain("PRIVATE KEY")
  })
})

describe("when GitHub will not make the token asked for", () => {
  it("asks for what the owner allows now", async () => {
    await send(`${API}/repos/acme/web/issues/7`)
    github.installations[42].permissions = { issues: "read" }
    now += 56 * 60_000
    await expect(send(`${API}/repos/acme/web/issues/7`)).resolves.toMatchObject({ status: 200 })
    expect(github.issued.at(-1)!.permissions).toEqual({ metadata: "read", issues: "read" })
  })

  it("reads a repository that goes by another name now, and does not write to it", async () => {
    github.installations[42].repositories = ["web"]
    await expect(send(`${API}/repos/acme/old-name/issues/7`)).resolves.toMatchObject({
      status: 200,
    })
    expect(github.issued.at(-1)).toMatchObject({
      permissions: { metadata: "read", issues: "read", pull_requests: "read" },
    })
    expect(github.issued.at(-1)!.repositories).toBeUndefined()
    await expect(post("/repos/acme/old-name/issues")).rejects.toBeInstanceOf(
      GithubRepositoryNotInstalled
    )
  })

  it("waits as long as GitHub says", async () => {
    github.asApp = () => ({ status: 429, headers: { "retry-after": "120" } })
    const failure = await send(`${API}/repos/acme/web`).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(GithubPausedError)
    expect(githubWaitUntil(failure)).toBe(now + 120_000)
    expect((await connection()).pausedUntil).toBe(now + 120_000)
  })

  it("stops using a key GitHub does not accept, until a person acts", async () => {
    github.asApp = () => ({ status: 401, body: { message: "Bad credentials" } })
    await expect(send(`${API}/repos/acme/web`)).rejects.toMatchObject({ reason: "key-rejected" })
    expect(await connection()).toMatchObject({
      status: "needs-reauth",
      keys: [{ status: "rejected" }],
    })
    const asked = github.appRequests.length
    await expect(send(`${API}/repos/acme/web`)).rejects.toBeInstanceOf(Error)
    expect(github.appRequests).toHaveLength(asked)
  })

  it.each([
    ["revoked", undefined],
    ["suspended", expect.any(Number)],
  ] as const)("says that the installation is %s", async (state, waits) => {
    if (state === "revoked") delete github.installations[42]
    else github.installations[42].suspended = true
    const failure = (await send(`${API}/repos/acme/web`).catch(
      (error: unknown) => error
    )) as GithubInstallationUnavailable
    expect(failure).toBeInstanceOf(GithubInstallationUnavailable)
    expect(failure.installation).toBe(state)
    // A removed installation does not come back; a suspended one may.
    expect(githubWaitUntil(failure)).toEqual(waits)
    expect(await getDb().integrationAccounts.get(account.id)).toMatchObject({
      installation: state,
    })
    // The key is as good as before.
    expect((await connection()).status).toBe("connected")
  })

  it("goes on by itself when a suspension ended without a word", async () => {
    github.installations[42].suspended = true
    await send(`${API}/repos/acme/web`).catch(() => undefined)
    github.installations[42].suspended = false
    await expect(send(`${API}/repos/acme/web`)).resolves.toMatchObject({ status: 200 })
    expect((await getDb().integrationAccounts.get(account.id))!.installation).toBeUndefined()
  })

  it("keeps quiet about a failure that says nothing about the account", async () => {
    github.asApp = () => ({ offline: true })
    await expect(send(`${API}/repos/acme/web`)).rejects.toMatchObject({ problem: "offline" })
    github.asApp = () => undefined
    await expect(send(`${API}/repos/acme/web`)).resolves.toMatchObject({ status: 200 })
  })
})

describe("when GitHub refuses the request", () => {
  const answers = (...given: ScriptedAnswer[]) => {
    github.answer = () => given.shift() ?? { body: { ok: true } }
  }
  const settled = async () => {
    // Older than the moment GitHub needs to know a new token everywhere.
    await send(`${API}/repos/acme/web`)
    now += 10_000
    github.requests.length = 0
  }
  const REFUSED: ScriptedAnswer = { status: 401, body: { message: "Bad credentials" } }

  beforeEach(() => jest.spyOn(Date, "now").mockImplementation(() => now))
  afterEach(() => jest.restoreAllMocks())

  it("sends it once more with a new token", async () => {
    await settled()
    answers(REFUSED)
    await expect(send(`${API}/repos/acme/web`)).resolves.toMatchObject({ status: 200 })
    expect(github.requests.map(({ token }) => token)).toEqual(["ghs_1", "ghs_2"])
    expect((await connection()).status).toBe("connected")
  })

  it("stops after a second refusal until a person acts", async () => {
    await settled()
    answers(REFUSED, REFUSED)
    now += 10_000
    const real = globalThis.setTimeout
    jest
      .spyOn(globalThis, "setTimeout")
      .mockImplementation(((run: () => void) => real(run, 0)) as typeof setTimeout)
    await expect(send(`${API}/repos/acme/web`)).resolves.toMatchObject({ status: 200 })
    answers(REFUSED, REFUSED, REFUSED, REFUSED)
    now += 10_000
    await expect(send(`${API}/repos/acme/web`)).resolves.toMatchObject({ status: 401 })
    expect((await connection()).status).toBe("needs-reauth")
  })

  it("gives a token that was just made a moment", async () => {
    answers(REFUSED)
    const started = performance.now()
    await expect(send(`${API}/repos/acme/web`)).resolves.toMatchObject({ status: 200 })
    expect(performance.now() - started).toBeGreaterThan(900)
    expect(github.requests.map(({ token }) => token)).toEqual(["ghs_1", "ghs_1"])
  })

  const lacks = (accepted: string): ScriptedAnswer => ({
    status: 403,
    body: { message: "Resource not accessible by integration" },
    headers: { "x-accepted-github-permissions": accepted },
  })

  it("adds a permission the address did not tell, for this request alone", async () => {
    answers(lacks("checks=read"))
    await expect(send(`${API}/repos/acme/web/issues/7`)).resolves.toMatchObject({ status: 200 })
    expect(github.issued.at(-1)!.permissions).toMatchObject({ issues: "read", checks: "read" })
    await send(`${API}/repos/acme/docs/issues/7`)
    expect(github.issued.at(-1)!.repositories).toEqual(["docs"])
    expect(github.issued.at(-1)!.permissions).not.toHaveProperty("checks")
  })

  it("takes the choice the owner allowed when GitHub accepts several", async () => {
    answers(lacks("checks=write; contents=write"))
    await expect(post("/repos/acme/web/issues")).resolves.toMatchObject({ status: 200 })
    expect(github.issued.at(-1)!.permissions).toMatchObject({ contents: "write" })
    expect(github.issued.at(-1)!.permissions).not.toHaveProperty("checks")
  })

  it.each([
    ["names a time", { "retry-after": "60" }, "Forbidden"],
    ["only says so", {}, "You have exceeded a secondary rate limit"],
  ])("does not take a request to wait for a lack of permission when GitHub %s", async (...of) => {
    const [, headers, message] = of
    const { headers: accepted } = lacks("checks=read")
    answers({ status: 403, body: { message }, headers: { ...accepted, ...headers } })
    await expect(send(`${API}/repos/acme/web/issues/7`)).resolves.toMatchObject({ status: 403 })
    expect(github.requests).toHaveLength(1)
    expect((await connection()).pausedUntil).toBe(now + 60_000)
  })

  it.each([2, 3])("replaces a token once that %i requests were sent with", async (count) => {
    await settled()
    // All of them are on their way before the first answer comes.
    const arrived: (() => void)[] = []
    const all = new Promise<void>((resolve) => arrived.push(resolve))
    github.answer = ({ token }) => (token === "ghs_1" ? REFUSED : { body: {} })
    const together = createGithubAccountFetch(
      account,
      {},
      {
        host: GITHUB_DOT_COM,
        fetch: async (url, init) => {
          const response = await github.fetch(url, init)
          if (github.requests.length >= count) arrived[0]()
          await all
          return response
        },
      }
    )
    const answered = await Promise.all(
      Array.from({ length: count }, () => together(`${API}/repos/acme/web`))
    )
    expect(answered.map(({ status }) => status)).toEqual(Array(count).fill(200))
    expect(github.issued).toHaveLength(2)
    expect((await connection()).status).toBe("connected")
  })

  it.each([
    ["the owner did not allow it", "codespaces=write"],
    ["the token had it already", "issues=read"],
    ["every token has it", "metadata=read"],
    ["the token had one of the choices", "checks=read; issues=read"],
    ["it is for writing and the request reads", "contents=write"],
    ["GitHub does not say", ""],
  ])("leaves the refusal as it is when %s", async (_name, accepted) => {
    answers(lacks(accepted))
    await expect(send(`${API}/repos/acme/web/issues/7`)).resolves.toMatchObject({ status: 403 })
    expect(github.requests).toHaveLength(1)
    expect((await connection()).status).toBe("connected")
  })
})

it("fails for everybody who waited for the same token, and once", async () => {
  await send(`${API}/repos/acme/web`)
  now += 56 * 60_000
  github.asApp = ({ url }) => (url.endsWith("/access_tokens") ? { status: 500 } : undefined)
  const before = exchanges().length
  const outcomes = await Promise.allSettled(
    [1, 2, 3].map(() => send(`${API}/repos/acme/web/issues`))
  )
  expect(outcomes.map(({ status }) => status)).toEqual(["rejected", "rejected", "rejected"])
  expect(exchanges()).toHaveLength(before + 1)
})

describe("while GitHub asks to wait", () => {
  const pause = () =>
    getConnectionManager().pauseConnection(account.connectionId as never, now + 3_600_000)

  it("makes no token, not even to clone, and goes on using one that is there", async () => {
    await pause()
    const clone = () => openGithubCredential(account, githubGitTarget("acme/web", "read"), {})
    await expect(clone()).rejects.toBeInstanceOf(GithubPausedError)
    expect(github.appRequests).toEqual([])
    now += 3_600_000
    const { token } = await clone()
    await pause()
    const asked = github.appRequests.length
    await expect(clone()).resolves.toMatchObject({ token })
    expect(github.appRequests).toHaveLength(asked)
  })
})

it("serves a request whose token was forgotten while it waited for it", async () => {
  let release = () => {}
  const held = new Promise<void>((resolve) => (release = resolve))
  host.dispose()
  host = installGithubHost({
    now: () => now,
    fetch: (async (url: string, init: RequestInit) => {
      const response = await github.fetch(url, init)
      if (url.endsWith("/access_tokens")) await held
      return response
    }) as typeof fetch,
  })
  installGithubPlugin()
  account = await connectScriptedApp(github)
  const pending = [send(`${API}/repos/acme/web/issues`)]
  while (!exchanges().length) await new Promise((resolve) => setTimeout(resolve, 5))
  pending.push(send(`${API}/repos/acme/web/issues`))
  // Long enough to find the token that is being made.
  await new Promise((resolve) => setTimeout(resolve, 50))
  forgetGithubInstallation(account.connectionId!)
  release()
  for (const { status } of await Promise.all(pending)) expect(status).toBe(200)
})

it("asks once about a repository it does not cover, and keeps the other tokens", async () => {
  github.installations[42].repositories = ["web"]
  for (let round = 0; round < 5; round += 1)
    for (const name of ["web", "old", "older"]) await send(`${API}/repos/acme/${name}/issues`)
  // The installation; "web"; then for each of the others: refused, asked again, made without a name.
  expect(github.issued).toHaveLength(2)
  expect(github.appRequests.length).toBeLessThanOrEqual(8)
  github.installations[42].repositories = ["web", "old"]
  await expect(post("/repos/acme/old/issues")).resolves.toMatchObject({ status: 200 })
})

it("goes by how long a token lasts, not by what time it is elsewhere", async () => {
  now += 2 * 3_600_000
  await send(`${API}/repos/acme/web/issues/7`)
  await send(`${API}/repos/acme/web/issues/8`)
  expect(github.issued).toHaveLength(1)
  now += 56 * 60_000
  await send(`${API}/repos/acme/web/issues/7`)
  expect(github.issued).toHaveLength(2)
})

it("hands nothing out while no App exchange is there to make a token", async () => {
  host.dispose()
  await expect(
    getConnectionManager().getCredentials(account.connectionId as never, {
      target: { access: "read" },
    })
  ).rejects.not.toBeInstanceOf(ConnectionKeyUnavailable)
})
