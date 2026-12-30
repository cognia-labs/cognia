/** @jest-environment jsdom */
/** Queued and direct work through a connected GitHub user (ADR-0287). */
import type { IntegrationActionHandler } from "@cognia/plugin-contract/types/plugin/plugin-integration"
import { getIntegrationAccount, updateIntegrationActionJob } from "@/lib/db/integrations"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import { getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { proxyFetch } from "@/lib/network/proxy-fetch"
import * as botBinding from "@/lib/plugin/api/bot-integration-binding"
import {
  authenticatedIntegrationRequest,
  executeIntegrationAction,
  runIntegrationActionJob,
} from "./action-runner"
import { setGithubAccess } from "./github-access"
import { connectGithubToken, refuseGithubToken } from "./github-connection"
import {
  fineGrained,
  githubUser,
  installGithubHost,
  installGithubPlugin,
  scriptedGithub,
} from "./github-test-support"

// Who may see what is decided elsewhere; the Bot run here is not a stored one.
jest.mock("@/lib/execution/personal-sink", () => ({
  ...jest.requireActual("@/lib/execution/personal-sink"),
  assertPersonalSink: jest.fn(async () => {}),
}))
jest.mock("@/lib/network/proxy-fetch", () => ({ proxyFetch: jest.fn() }))
jest.mock("@/lib/plugin/api/bot-integration-binding", () => ({
  ...jest.requireActual("@/lib/plugin/api/bot-integration-binding"),
  assertBotIntegrationAction: jest.fn(),
  resolveBotIntegrationBinding: jest.fn(),
}))
jest.mock("./runtime-owner", () => ({ isIntegrationRuntimeOwner: jest.fn(async () => true) }))

const own = fineGrained("own")
const api = "https://api.github.com"
const restoreDb = setupDbTestFixture({ seeded: false })
let host: ReturnType<typeof installGithubHost>
let github: ReturnType<typeof scriptedGithub>
let account: IntegrationAccountRow
let ref: string

/** What the GitHub plugin does: one request, and its own error for anything but success. */
const request =
  (path: string, method = "GET"): IntegrationActionHandler =>
  async (input, context) => {
    const { repoFullName = "octo/notes" } = input as { repoFullName?: string }
    const answer = await context.authenticatedRequest<{ message?: string }>(
      `${api}/repos/${repoFullName}${path}`,
      { method, ...(method === "GET" ? {} : { body: "{}" }) }
    )
    if (answer.status >= 300)
      throw Object.assign(new Error(`GitHub API failure: ${answer.data.message}`), {
        retryAfter: answer.headers["retry-after"],
      })
    return { ok: true }
  }

beforeEach(async () => {
  await restoreDb()
  host = installGithubHost()
  installGithubPlugin({
    handlers: { getIssue: request("/issues/1"), createIssue: request("/issues", "POST") },
  })
  github = scriptedGithub({ [own]: githubUser(42, "octo") })
  jest.mocked(proxyFetch).mockImplementation(github.fetch as never)
  const connected = await connectGithubToken({ token: own })
  account = connected.account
  ref = connected.connectionRef
  await setGithubAccess(account, "write")
  github.requests.length = 0
})
afterEach(() => host.dispose())

/** A Bot bound to this account; its reads need no approval, and it holds no person's content. */
const run = (actionId = "getIssue", input: Record<string, unknown> = {}) =>
  executeIntegrationAction("github-delivery", {
    integrationId: "github",
    accountId: account.id,
    actionId,
    input,
    binding: { runId: "bot-run", slotId: "github" },
  })
/** The drain takes a waiting job up again once its time has come. */
const due = async (id: string) => {
  await updateIntegrationActionJob(id, { nextAttemptAt: new Date(0).toISOString() })
  return runIntegrationActionJob(id)
}
const sent = () => github.requests.map(({ method, token }) => [method, token])
const health = async () => (await getIntegrationAccount("github-delivery", account.id))!.health

describe("work through a connected account", () => {
  beforeEach(() => {
    const bound = { account, installation: { id: "bot" } } as never
    jest.mocked(botBinding.assertBotIntegrationAction).mockResolvedValue(bound)
    jest.mocked(botBinding.resolveBotIntegrationBinding).mockResolvedValue(bound)
  })

  it("signs a job with the token of the repository's owner", async () => {
    const team = fineGrained("team")
    github.users[team] = githubUser(42, "octo")
    await connectGithubToken({ token: team, reach: { kind: "owner", owner: "acme" } })
    github.requests.length = 0
    await expect(run("createIssue", { repoFullName: "acme/app" })).resolves.toMatchObject({
      status: "succeeded",
    })
    expect(sent()).toEqual([["POST", team]])
  })

  it("sends nothing for a write no token is for, and does not try again", async () => {
    const job = await run("createIssue", { repoFullName: "acme/app" })
    expect(job).toMatchObject({
      status: "failed",
      error: 'No connected token may write repositories of "acme"',
    })
    expect(sent()).toEqual([])
    expect(await health()).toBe("healthy")
  })

  it("keeps a refused account's work until a person renews the token", async () => {
    github.answer = () => ({ status: 401, body: { message: "Bad credentials" } })
    const refused = await run()
    expect(refused.status).toBe("retry_wait")
    expect(sent()).toEqual([["GET", own]])
    expect(await health()).toBe("revoked")

    // Nobody signed in yet: it waits on, asks GitHub nothing and uses up no attempt.
    const waiting = await due(refused.id)
    expect(waiting).toMatchObject({
      status: "retry_wait",
      attempts: refused.attempts,
      error: expect.stringContaining("was refused"),
    })
    expect(Date.parse(waiting.nextAttemptAt!)).toBeGreaterThan(Date.now() + 10 * 60_000)
    expect(github.requests).toHaveLength(1)

    github.answer = () => ({ body: {} })
    const renewed = fineGrained("renewed")
    github.users[renewed] = githubUser(42, "octo")
    const [key] = (await getDb().authConnections.get(ref))!.keys!
    await connectGithubToken({ token: renewed, connectionRef: ref, replaceKeyId: key.id })
    github.requests.length = 0
    // Renewing woke it, so the next drain runs it without anybody asking.
    await expect(runIntegrationActionJob(refused.id)).resolves.toMatchObject({
      status: "succeeded",
    })
    expect(sent()).toEqual([["GET", renewed]])
  })

  it("believes an answer that came while another request ended the token", async () => {
    github.answer = () => ({ status: 201, body: { number: 7 } })
    const answer = github.fetch
    jest.mocked(proxyFetch).mockImplementationOnce((async (url: string, init: object) => {
      const accepted = await answer(url, init)
      const [key] = (await getDb().authConnections.get(ref))!.keys!
      await refuseGithubToken(ref, { id: key.id, revision: key.revision })
      return accepted
    }) as never)
    await expect(run("createIssue")).resolves.toMatchObject({ status: "succeeded" })
    expect(sent()).toEqual([["POST", own]])
    expect(await health()).toBe("revoked")
  })

  it("lets every job of the person wait for a limit, at no attempt's cost", async () => {
    github.answer = () => ({ status: 403, headers: { "retry-after": "120" }, body: {} })
    const limited = await run()
    expect(limited).toMatchObject({ status: "retry_wait", attempts: 1 })
    const { pausedUntil } = (await getDb().authConnections.get(ref))!
    expect(await health()).toBe("healthy")

    const other = await run("createIssue")
    expect(other).toMatchObject({
      status: "retry_wait",
      attempts: 0,
      nextAttemptAt: new Date(pausedUntil!).toISOString(),
    })
    expect(github.requests).toHaveLength(1)
  })

  it("does not take one repository's refusal for the account's", async () => {
    github.answer = () => ({ status: 403, body: { message: "Resource not accessible" } })
    await run()
    expect(await health()).toBe("healthy")
    github.answer = () => ({ body: {} })
    await expect(run("getIssue", { repoFullName: "octo/other" })).resolves.toMatchObject({
      status: "succeeded",
    })
  })
})

describe("a plugin's own request", () => {
  const ask = (path = "/repos/octo/notes", init?: { method: string }) =>
    authenticatedIntegrationRequest<{ message?: string }>(
      "github-delivery",
      account.id,
      `${api}${path}`,
      init
    )

  it("reads what a refusal means as GitHub would have said it", async () => {
    github.answer = () => ({ status: 403, headers: { "retry-after": "60" }, body: {} })
    await ask()
    const limited = await ask()
    expect(limited.status).toBe(403)
    expect(Number(limited.headers["retry-after"])).toBeGreaterThan(50)

    await getDb().authConnections.update(ref, { pausedUntil: undefined })
    github.answer = () => ({ status: 401, body: { message: "Bad credentials" } })
    await ask()
    github.requests.length = 0
    await expect(ask()).resolves.toMatchObject({
      status: 401,
      data: { message: expect.stringContaining("was refused") },
    })
    expect(github.requests).toEqual([])
  })

  it("needs a grant for the operation", async () => {
    await setGithubAccess(account, "read")
    await expect(ask("/repos/octo/notes/issues", { method: "POST" })).rejects.toThrow()
    expect(github.requests).toEqual([])
  })

  it("does nothing for an account GitHub was never asked about", async () => {
    await getDb().integrationAccounts.update(account.id, { connectionId: undefined })
    await expect(ask()).resolves.toMatchObject({
      status: 401,
      data: { message: expect.stringContaining("has not been checked") },
    })
    expect(github.requests).toEqual([])
  })
})
