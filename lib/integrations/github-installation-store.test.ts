import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import {
  reportGithubInstallation,
  saveGithubDeliveryCatchUp,
  setSubscribedRepositoriesReachable,
} from "./github-installation-store"
import {
  createIntegrationAccount,
  createIntegrationSubscription,
  updateIntegrationSubscription,
} from "@/lib/db/integrations"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"

const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
beforeEach(fixture.restore)
afterAll(fixture.dispose)

const PLUGIN = "github-delivery"
const add = async (remoteAccountId = "42") =>
  (
    await createIntegrationAccount(PLUGIN, {
      integrationId: "github",
      providerId: "github-app",
      authSessionId: remoteAccountId,
      remoteAccountId,
      label: remoteAccountId,
    })
  ).id
const load = async (id: string): Promise<IntegrationAccountRow> =>
  (await getDb().integrationAccounts.get(id))!
const subscribe = async (accountId: string, resourceId?: string) =>
  (
    await createIntegrationSubscription(PLUGIN, {
      integrationId: "github",
      accountId,
      resourceId,
      eventTypes: ["issues.closed"],
    })
  ).id
const removed = async (id: string) =>
  (await getDb().integrationSubscriptions.get(id))!.resourceRemoved

describe("reportGithubInstallation", () => {
  it("writes the report over the stored account and keeps the person's switch", async () => {
    const id = await add()
    await getDb().integrationAccounts.update(id, { enabled: false })
    await reportGithubInstallation(id, (account) => {
      expect(account.enabled).toBe(false)
      return { installation: "suspended", status: { health: "error", code: "x" } as never }
    })
    expect(await load(id)).toMatchObject({
      enabled: false,
      installation: "suspended",
      health: "error",
      status: { code: "x" },
    })
    await reportGithubInstallation(id, () => ({}))
    expect(await load(id)).not.toHaveProperty("installation")
    expect(await load(id)).toMatchObject({ health: "error" })
  })

  it("does not bring a removed account back", async () => {
    await reportGithubInstallation("gone", () => ({ installation: "revoked" }))
    expect(await getDb().integrationAccounts.count()).toBe(0)
  })
})

it("keeps an App's delivery progress on every account of it", async () => {
  const ids = [await add("42"), await add("43")]
  const other = await add("44")
  const progress = { unread: [], settledGuids: ["g"], missed: [] }
  await saveGithubDeliveryCatchUp([...ids, "gone"], progress)
  for (const id of ids) expect((await load(id)).deliveryCatchUp).toEqual(progress)
  expect(await load(other)).not.toHaveProperty("deliveryCatchUp")
})

describe("setSubscribedRepositoriesReachable", () => {
  it("marks the named repositories, whatever their case, and nobody else's subscriptions", async () => {
    const account = await add("42")
    const mine = await subscribe(account, "acme/App")
    const all = await subscribe(account)
    const elsewhere = await subscribe(await add("43"), "acme/app")
    await updateIntegrationSubscription(PLUGIN, mine, { enabled: false })

    await setSubscribedRepositoriesReachable(account, new Set(["Acme/app"]), false)
    expect(await removed(mine)).toBe(true)
    expect(await removed(all)).toBeUndefined()
    expect(await removed(elsewhere)).toBeUndefined()

    await setSubscribedRepositoriesReachable(account, "all", true)
    const row = await getDb().integrationSubscriptions.get(mine)
    expect(row).not.toHaveProperty("resourceRemoved")
    expect(row).toMatchObject({ enabled: false })
  })
})
