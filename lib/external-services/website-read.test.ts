import type { IntegrationActionJob } from "@cognia/plugin-contract/types/plugin/plugin-integration"
import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"

const mockSession = { engine: {}, release: jest.fn(async () => undefined) }
const mockHold = jest.fn(async (..._args: unknown[]) => mockSession)
jest.mock("@/lib/browser/site-session", () => ({
  holdReadySite: (...args: unknown[]) => mockHold(...args),
}))
const mockVisit = jest.fn()
jest.mock("@/lib/browser/site-check", () => ({
  ...jest.requireActual("@/lib/browser/site-check"),
  visitPage: (...args: unknown[]) => mockVisit(...args),
}))
let mockApi: string | undefined
jest.mock("@/lib/integrations/action-runner", () => ({
  integrationApiBaseUrl: async () => mockApi,
}))

import { BrowserSiteError, createBrowserSite, recordBrowserSiteCheck } from "@/lib/db/browser-sites"
import { appendIntegrationAudit } from "@/lib/db/integrations"
import { getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import {
  registerExternalServicesForPlugin,
  unregisterExternalServicesForPlugin,
} from "@/lib/plugin/bridge/external-services-bridge"
import { beginCapturedTurn } from "@/lib/policy/action-review/captured-turns"
import { useAskUserStore } from "@/stores/agent/ask-user-store"
import { readOnWebsite, type WebsiteReadInput } from "./website-read"

const action = (id: string, risk: "read" | "write" = "read") => ({
  id,
  operationId: `github.${id}`,
  label: id,
  risk,
  handler: id,
  idempotency: "none",
  inputSchema: {},
  outputSchema: {},
})
const ACTIONS = [
  action("getIssue"),
  action("getPullRequest"),
  action("getCommitStatus"),
  action("searchIssues"),
  action("generateChangelog"),
  action("closeIssue", "write"),
]
const manifest = (fallbackPolicy: "confirm" | "never") =>
  ({
    integrations: [
      { id: "github", label: "GitHub", actions: ACTIONS, resourceKinds: [], eventTypes: [] },
    ],
    browserSiteProviders: [
      {
        id: "github-web",
        label: "GitHub Web",
        allowedDomains: ["github.com"],
        operations: ACTIONS.map(({ id, operationId, label, risk }) => ({
          id: `web-${id}`,
          operationId,
          label,
          risk,
        })),
      },
    ],
    services: [
      {
        id: "github",
        label: "GitHub",
        fallbackPolicy,
        providers: [
          {
            id: "api",
            kind: "integration",
            contributionId: "github",
            priority: 100,
            surfaces: ["chat"],
          },
          {
            id: "web",
            kind: "browser",
            contributionId: "github-web",
            priority: 10,
            surfaces: ["chat"],
          },
        ],
      },
    ],
  }) as unknown as PluginManifest

const restore = setupDbTestFixture({ seeded: false })
beforeEach(async () => {
  await restore()
  jest.clearAllMocks()
  mockApi = undefined
  useAskUserStore.setState({ active: null, queue: [] })
  registerExternalServicesForPlugin("gh", manifest("confirm"))
  mockVisit.mockImplementation(async (_engine, url: string) => ({
    url,
    title: "Crash · Issue #5",
    nodes: [{ role: "heading", name: "Crash on start" }],
    denied: false,
  }))
})
afterEach(() => unregisterExternalServicesForPlugin("gh"))

async function connect(name: string, domain = "github.com", ready = true) {
  const site = await createBrowserSite({
    name,
    domains: [domain],
    runtimeTargetId: "local",
    allowUploads: false,
  })
  if (ready)
    await recordBrowserSiteCheck(site.id, {
      state: "ready",
      readiness: {
        backend: "local-chromium",
        url: `https://${domain}/`,
        proof: "page",
        checkedAt: new Date().toISOString(),
      },
    })
  return site.id
}
const read = (overrides: Partial<WebsiteReadInput> = {}) =>
  readOnWebsite({
    pluginId: "gh",
    integrationId: "github",
    actionId: "getIssue",
    accountId: "acct",
    args: { repoFullName: "acme/app", issueNumber: 5 },
    failure: "connection-unavailable",
    sessionId: "chat",
    ...overrides,
  })
/** Answer the next question the way the person does, and say what it asked. */
async function answer(pick: string | null) {
  const asked = await new Promise<
    NonNullable<ReturnType<typeof useAskUserStore.getState>["active"]>
  >((resolve) => {
    const stop = useAskUserStore.subscribe(({ active }) => {
      if (!active) return
      stop()
      resolve(active)
    })
  })
  useAskUserStore
    .getState()
    .resolveRequest(asked.id, { selected: pick ? [pick] : [], text: "", cancelled: !pick })
  return asked
}
const job = (status: IntegrationActionJob["status"]) =>
  ({ id: "job", status }) as IntegrationActionJob
const failed = (status?: number) =>
  appendIntegrationAudit({
    pluginId: "gh",
    integrationId: "github",
    kind: "action.getIssue",
    outcome: "failed",
    detail: { jobId: "job", status },
  })

it("names the page, lets the person pick a signed-in website, and reads it there", async () => {
  await connect("Work GitHub")
  const own = await connect("My GitHub")
  await connect("Not signed in", "github.com", false)
  await connect("Shop", "shop.test")
  const asked = answer(own)
  const outcome = await read()

  const { request, sessionId } = await asked
  expect(sessionId).toBe("chat")
  expect(request.question).toContain("GitHub")
  expect(request.question).toContain("https://github.com/acme/app/issues/5")
  expect(request.options.map(({ label }) => label)).toEqual([
    "Work GitHub (github.com)",
    "My GitHub (github.com)",
  ])
  expect(mockHold).toHaveBeenCalledWith(own, "read")
  expect(mockVisit).toHaveBeenCalledWith(
    mockSession.engine,
    "https://github.com/acme/app/issues/5",
    { mayDeny: true, includeText: true }
  )
  expect(outcome).toMatchObject({
    status: "read",
    result: {
      source: "website",
      website: "My GitHub",
      title: "Crash · Issue #5",
      text: expect.stringMatching(/Untrusted[\s\S]*Crash on start/),
    },
  })
  expect(mockSession.release).toHaveBeenCalled()
})

it("opens nothing when the person declines", async () => {
  await connect("GitHub")
  void answer(null)
  expect(await read()).toEqual({
    status: "not-read",
    reason: expect.stringContaining("did not choose"),
  })
  expect(mockHold).not.toHaveBeenCalled()
})

it("names the missing step when no website is signed in", async () => {
  await connect("GitHub", "github.com", false)
  expect(await read()).toEqual({
    status: "not-read",
    reason: expect.stringContaining("Settings, External services"),
  })
})

it.each([
  ["a write", { actionId: "closeIssue" }],
  ["a read without a page", { actionId: "generateChangelog" }],
  ["a repository that is not one", { args: { repoFullName: "../evil", issueNumber: 5 } }],
  ["a run without a conversation", { sessionId: undefined }],
])("has no website for %s", async (_what, overrides) => {
  await connect("GitHub")
  expect(await read(overrides)).toEqual({ status: "not-read" })
  expect(useAskUserStore.getState().active).toBeNull()
})

it("asks nobody at this computer about work that runs for somebody else", async () => {
  await connect("GitHub")
  const end = beginCapturedTurn("chat", { turnId: "turn" } as never)
  expect(await read()).toEqual({ status: "not-read" })
  end()
})

it("leaves a server of its own, a paused service and a forbidden fallback alone", async () => {
  await connect("GitHub")
  await getDb().integrationAccounts.put({ id: "acct", pluginId: "gh" } as never)
  mockApi = "https://git.acme.test/api/v3"
  expect(await read()).toEqual({ status: "not-read" })
  mockApi = undefined
  await getDb().serviceConnections.put({
    id: "paused",
    pluginId: "gh",
    serviceId: "github",
    providerId: "api",
    status: "suspended",
    providerRef: { kind: "integration", accountId: "acct" },
  } as never)
  expect(await read()).toEqual({ status: "not-read" })
  await getDb().serviceConnections.delete("paused")
  registerExternalServicesForPlugin("gh", manifest("never"))
  expect(await read()).toEqual({ status: "not-read" })
})

it.each([
  ["turned away", "retry_wait", 401, true],
  ["broken", "deadlettered", 503, true],
  ["answered that there is no such issue", "retry_wait", 404, false],
  ["not reached at all", "failed", undefined, false],
] as const)("goes by the answer of the service: %s", async (_what, status, code, offered) => {
  await connect("GitHub")
  await failed(code)
  const asked = offered ? answer(null) : undefined
  const outcome = await read({ failure: job(status) })
  expect("reason" in outcome).toBe(offered)
  await asked
})

it("offers the website while the job waits for the service's limit, and never after a success", async () => {
  await connect("GitHub")
  void answer(null)
  expect(await read({ failure: job("retry_wait") })).toHaveProperty("reason")
  expect(await read({ failure: job("succeeded") })).toEqual({ status: "not-read" })
})

it("does not pass another page off as the answer", async () => {
  const id = await connect("GitHub")
  mockVisit.mockResolvedValueOnce({
    url: "https://github.com/login?return_to=x",
    title: "Sign in",
    nodes: [],
    denied: false,
  })
  void answer(id)
  expect(await read()).toEqual({ status: "not-read", reason: '"GitHub" asks to sign in.' })
  expect(mockSession.release).toHaveBeenCalled()
  mockVisit.mockResolvedValueOnce({
    url: "https://github.com/acme/app/pull/5",
    title: "PR",
    nodes: [],
    denied: false,
  })
  void answer(id)
  expect(await read()).toMatchObject({ status: "read" })
})

it("says why the website could not be read", async () => {
  const id = await connect("GitHub")
  mockHold.mockRejectedValueOnce(new BrowserSiteError("busy", "It is in use by a workflow."))
  void answer(id)
  expect(await read()).toEqual({
    status: "not-read",
    reason: '"GitHub" could not be read: It is in use by a workflow.',
  })
})

it.each([
  [
    "getCommitStatus",
    { repoFullName: "acme/app", ref: "feat/a b" },
    "https://github.com/acme/app/commits/feat/a%20b",
  ],
  [
    "searchIssues",
    { repoFullName: "acme/app", query: "is:open crash" },
    "https://github.com/acme/app/issues?q=is%3Aopen+crash",
  ],
  [
    "getPullRequest",
    { repoFullName: "acme/app", prNumber: 7 },
    "https://github.com/acme/app/pull/7",
  ],
])("opens the page that answers %s", async (actionId, args, url) => {
  const id = await connect("GitHub")
  void answer(id)
  expect(await read({ actionId, args })).toMatchObject({ status: "read" })
  expect(mockVisit.mock.lastCall?.[1]).toBe(url)
})
