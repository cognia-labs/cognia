import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import {
  isOutdated,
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

/** Something said in the given minute, with GitHub's own time when `updatedAt` is given. */
const at = (minute: number, updatedAt?: number) => ({
  receivedAt: new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString(),
  ...(updatedAt !== undefined ? { updatedAt } : {}),
})

describe("isOutdated", () => {
  it.each([
    ["nothing is stored", at(1), undefined, false],
    ["the same is said again", at(1, 5), at(1, 5), false],
    ["it arrived first and GitHub gave no time", at(1), at(2), true],
    ["GitHub's times are equal", at(1, 5), at(2, 5), true],
    ["GitHub says it is older although it arrived later", at(3, 4), at(2, 5), true],
    ["GitHub says it is newer although it arrived first", at(1, 6), at(2, 5), false],
  ])("when %s", (_when, said, stored, outdated) => {
    expect(isOutdated(said, stored)).toBe(outdated)
  })
})

describe("reportGithubInstallation", () => {
  it("writes the report over the stored account and keeps the person's switch", async () => {
    const id = await add()
    await getDb().integrationAccounts.update(id, { enabled: false })
    await reportGithubInstallation(id, at(1), (account) => {
      expect(account.enabled).toBe(false)
      return { installation: "suspended", status: { health: "error", code: "x" } as never }
    })
    expect(await load(id)).toMatchObject({
      enabled: false,
      installation: "suspended",
      health: "error",
      status: { code: "x" },
    })
    await reportGithubInstallation(id, at(2), () => ({}))
    expect(await load(id)).not.toHaveProperty("installation")
    expect(await load(id)).toMatchObject({ health: "error" })
  })

  it("keeps the later word, except that a removal is final", async () => {
    const id = await add()
    await reportGithubInstallation(id, at(2), () => ({}))
    await reportGithubInstallation(id, at(1), () => ({ installation: "suspended" }))
    expect(await load(id)).not.toHaveProperty("installation")
    await reportGithubInstallation(id, at(1), () => ({ installation: "revoked" }))
    expect(await load(id)).toMatchObject({ installation: "revoked" })
  })

  it("does not bring a removed account back", async () => {
    await reportGithubInstallation("gone", at(1), () => ({ installation: "revoked" }))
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

    await setSubscribedRepositoriesReachable(account, new Set(["Acme/app"]), false, at(1))
    expect(await removed(mine)).toBe(true)
    expect(await removed(all)).toBeUndefined()
    expect(await removed(elsewhere)).toBeUndefined()

    await setSubscribedRepositoriesReachable(account, "all", true, at(2))
    const row = await getDb().integrationSubscriptions.get(mine)
    expect(row).not.toHaveProperty("resourceRemoved")
    expect(row).toMatchObject({ enabled: false })
  })
})
