/** @jest-environment jsdom */

// What the runner does with a GitHub write whose answer it never read, over
// the shipped GitHub Delivery plugin and a fetch-level fake GitHub.
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { claimIntegrationActionJob, createIntegrationAccount } from "@/lib/db/integrations"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { createGithubIssue, runGithubWriteback } from "@/lib/issues/github-writeback"
import { __resetAuthRegistryForTesting, getSession } from "@/lib/plugin/auth/auth-provider-registry"
import { loadBuiltinArtifactExports } from "@/lib/plugin/core/builtin-artifact-fixture"
import type { PluginIntegrationDef } from "@cognia/plugin-contract/types/plugin/plugin-integration"
import { drainIntegrationActionJobs } from "./action-runner"
import { registerGithubIntegrationAuthProviders } from "./github-auth"
import { looksUpEarlierWrite } from "./github-write-lookup"
import { __resetIntegrationRegistryForTesting, registerIntegrationDefinitions } from "./registry"

const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
afterAll(fixture.dispose)

interface Answer {
  status: number
  body: string
  headers?: Record<string, string>
}

const COMMENTS = "/repos/acme/web/issues/7/comments"
const json = (data: unknown, status = 200, headers?: Record<string, string>): Answer => ({
  status,
  body: JSON.stringify(data),
  headers,
})

let writes: Array<{ method: string; path: string; body: Record<string, unknown> }>
let comments: Array<{ id: number; body: string; created_at: string }>
/** Answers for the next writes, in order; each is applied by GitHub first unless it refuses. */
let answers: Array<Answer | "lost">
let tokenStatus: number
let readStatus: number
let dispose: () => void
const originalFetch = global.fetch

beforeEach(async () => {
  await fixture.restore()
  __resetAuthRegistryForTesting()
  __resetIntegrationRegistryForTesting()
  writes = []
  comments = []
  answers = []
  tokenStatus = 201
  readStatus = 200
  const respond = ({ status, body, headers }: Answer) =>
    new Response(body, { status, headers: { "content-type": "application/json", ...headers } })
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    const method = (init?.method ?? "GET").toUpperCase()
    if (url.pathname.endsWith("/access_tokens"))
      return respond(
        json(
          { token: "installation", expires_at: new Date(Date.now() + 3_600_000).toISOString() },
          tokenStatus
        )
      )
    if (method === "GET")
      return respond(json(url.pathname === COMMENTS ? comments : [], readStatus))
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
    writes.push({ method, path: url.pathname, body })
    const answer = answers.shift() ?? json({ id: 9000 + writes.length }, 201)
    if (answer === "lost" || answer.status < 400)
      if (url.pathname === COMMENTS)
        comments.push({
          id: 9000 + writes.length,
          body: String(body.body),
          created_at: new Date().toISOString(),
        })
    if (answer === "lost") throw new TypeError("socket hang up")
    return respond(answer)
  }) as typeof globalThis.fetch
  global.fetch = fetch
  const secrets = new Map<string, string>()
  dispose = registerGithubIntegrationAuthProviders({
    store: {
      save: async (key, value) => void secrets.set(key, value),
      load: async (key) => secrets.get(key) ?? null,
      delete: async (key) => void secrets.delete(key),
    },
    fetch,
    createAppJwt: async () => "app-jwt",
    listAccountSessionIds: async () => [],
  })
  const plugin = await loadBuiltinArtifactExports("github-delivery")
  const definition = plugin.githubIntegration as PluginIntegrationDef
  registerIntegrationDefinitions({
    pluginId: "github-delivery",
    definitions: [definition],
    handlers: Object.fromEntries(
      definition.actions.map((action) => [`github:${action.id}`, plugin[action.handler]])
    ) as never,
    normalizers: { github: plugin.normalizeGithub as never },
    resourceProviders: { github: plugin.listGithubResources as never },
    accountStatusProviders: { github: plugin.checkGithubHealth as never },
  })
  const session = await getSession("github-app", [], {
    createIfNone: true,
    forceNewSession: true,
    configuration: { appId: 1, installationId: 42, privateKey: "key", accountLabel: "acme" },
  })
  await createIntegrationAccount("github-delivery", {
    integrationId: "github",
    providerId: "github-app",
    authSessionId: session!.id,
    remoteAccountId: "42",
    label: "acme",
  })
})

afterEach(() => {
  global.fetch = originalFetch
  dispose()
})

const TRUNCATED: Answer = { status: 201, body: '{"id":' }
const writeback = (action: Parameters<typeof runGithubWriteback>[0]["action"]) =>
  runGithubWriteback(
    {
      credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
      target: { repoFullName: "acme/web", number: 7 },
      action,
      approval: "user-confirmed",
    },
    { track: () => {} }
  )
const onlyJob = async () => (await getDb().integrationActionJobs.toArray())[0]!
/** Runs what is waiting, as if its time had come. */
async function drainLater(): Promise<void> {
  await getDb()
    .integrationActionJobs.where("status")
    .equals("retry_wait")
    .modify({ nextAttemptAt: new Date(0).toISOString() })
  await drainIntegrationActionJobs()
}

it("finds a comment whose answer was cut short instead of posting it again", async () => {
  answers = [TRUNCATED]
  const pending = await writeback({ kind: "comment", body: "Fixed in main" })
  expect(pending).toMatchObject({ status: "retry_wait", remoteOutcome: "unknown" })
  await drainLater()
  expect(await onlyJob()).toMatchObject({ status: "succeeded", output: { id: 9001 } })
  expect((await onlyJob()).remoteOutcome).toBeUndefined()
  expect(writes).toHaveLength(1)
  expect(comments).toHaveLength(1)
})

it.each([
  ["a cut answer", TRUNCATED],
  ["a lost answer", "lost"],
  ["a server error", json({ message: "Bad gateway" }, 502)],
] as const)("leaves a write nothing can look up to a person after %s", async (_name, answer) => {
  answers = [answer]
  await expect(writeback({ kind: "label", labels: ["bug"] })).rejects.toMatchObject({
    code: "unknown-outcome",
  })
  expect(await onlyJob()).toMatchObject({ status: "failed", remoteOutcome: "unknown" })
  await drainLater()
  expect(writes).toHaveLength(1)
})

it("sends once after an attempt that failed before its request left", async () => {
  tokenStatus = 500
  const pending = await writeback({ kind: "label", labels: ["bug"] })
  expect(pending).toMatchObject({ status: "retry_wait" })
  expect(pending.remoteOutcome).toBeUndefined()
  expect(writes).toHaveLength(0)
  tokenStatus = 201
  await drainLater()
  expect(await onlyJob()).toMatchObject({ status: "succeeded" })
  expect(writes).toHaveLength(1)
})

it("waits as long as GitHub asks after a rate limit, then sends again", async () => {
  answers = [json({ message: "slow down" }, 429, { "retry-after": "120" })]
  const pending = await writeback({ kind: "label", labels: ["bug"] })
  expect(pending).toMatchObject({ status: "retry_wait" })
  expect(pending.remoteOutcome).toBeUndefined()
  expect(Date.parse(pending.nextAttemptAt!) - Date.now()).toBeGreaterThan(110_000)
  await drainIntegrationActionJobs()
  expect(writes).toHaveLength(1)
  await drainLater()
  expect(await onlyJob()).toMatchObject({ status: "succeeded" })
  expect(writes).toHaveLength(2)
})

it("keeps the outcome unknown while the lookup fails, and clears it once GitHub refuses", async () => {
  answers = ["lost", json({ message: "locked" }, 403)]
  await writeback({ kind: "comment", body: "Fixed" })
  readStatus = 502
  await drainLater()
  expect(await onlyJob()).toMatchObject({ status: "retry_wait", remoteOutcome: "unknown" })
  expect(writes).toHaveLength(1)

  // The thread is readable again and the first comment never arrived.
  readStatus = 200
  comments = []
  await drainLater()
  expect(writes).toHaveLength(2)
  expect((await onlyJob()).remoteOutcome).toBeUndefined()
})

it("does not open an issue again once the plugin's lookup window has passed", async () => {
  answers = ["lost"]
  const input = { repoFullName: "acme/web", title: "Crash", idempotencyKey: "publish:1" }
  await expect(
    createGithubIssue({ ...input, credentialContext: { localAuthorization: LOCAL_PERSON_RUN } })
  ).rejects.toMatchObject({ code: "unknown-outcome" })
  await getDb()
    .integrationActionJobs.toCollection()
    .modify({ remoteWriteStartedAt: new Date(Date.now() - 3_600_000).toISOString() })
  await drainLater()
  expect(await onlyJob()).toMatchObject({ status: "failed", remoteOutcome: "unknown" })
  expect(writes).toHaveLength(1)
})

it("recovers a marked comment from a host that stopped after sending it", async () => {
  answers = ["lost"]
  await writeback({ kind: "comment", body: "Fixed" })
  const job = await onlyJob()
  await getDb().integrationActionJobs.update(job.id, { nextAttemptAt: new Date(0).toISOString() })
  await claimIntegrationActionJob(
    job.id,
    { owner: "stopped", leaseMs: 1, looksUpEarlierWrite },
    Date.now() - 1_000
  )
  await getDb().integrationActionJobs.update(job.id, {
    remoteWriteStartedAt: new Date().toISOString(),
  })
  await drainIntegrationActionJobs()
  expect(await onlyJob()).toMatchObject({ status: "succeeded" })
  expect(writes).toHaveLength(1)
})
