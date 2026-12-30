/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import type { BotInstallationAccess } from "@cognia/plugin-contract/types/bot/api"
import type { PluginBotDef } from "@cognia/plugin-contract/types/plugin/plugin-bot"
import type { BotInstallationRow } from "@/lib/db/bot-types"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import { getDb } from "@/lib/db/schema"
import { listBotInstallationAccess, watchBotInstallationAccess } from "./installation-access"

const BOTS = [
  {
    id: "radar",
    configSchema: { properties: { repository: { default: "o/default" } } },
    requires: { credentials: [{ id: "github", label: "GitHub" }] },
  },
] as unknown as PluginBotDef[]

const installation = (overrides: Partial<BotInstallationRow> = {}): BotInstallationRow => ({
  id: "bot-1",
  definitionId: "acme:radar",
  definitionSource: "plugin",
  pinnedVersion: "1.0.0",
  scope: { kind: "account" },
  status: "enabled",
  config: { repository: "o/r" },
  credentialBindings: { github: { integrationAccountId: "account-a" } },
  createdAt: 1,
  updatedAt: 1,
  ...overrides,
})

const account = (id: string, overrides: Partial<IntegrationAccountRow> = {}) =>
  ({
    id,
    pluginId: "github",
    integrationId: "github",
    providerId: "github-pat",
    connectionId: `connection-${id}`,
    authSessionId: `session-${id}`,
    remoteAccountId: `remote-${id}`,
    label: id,
    enabled: true,
    health: "healthy",
    createdAt: "2026-01-01",
    updatedAt: "2026-01-01",
    ...overrides,
  }) as IntegrationAccountRow

const list = () => listBotInstallationAccess("acme", BOTS)
const slot = async () => (await list())[0].credentialSlots[0]

beforeEach(async () => {
  const db = getDb()
  await Promise.all(db.tables.map((table) => table.clear()))
  await db.integrationAccounts.bulkPut([account("account-a"), account("account-b")])
  await db.botInstallations.put(installation())
})

describe("listBotInstallationAccess", () => {
  it("describes an idle Bot without naming its account", async () => {
    const rows = await list()
    expect(rows).toEqual([
      {
        id: "bot-1",
        definitionId: "acme:radar",
        status: "enabled",
        paused: false,
        scope: { kind: "account" },
        config: { repository: "o/r" },
        credentialSlots: [
          { id: "github", bound: true, usable: true, revision: expect.any(String) },
        ],
      },
    ])
    expect(JSON.stringify(rows)).not.toMatch(/account-a|session-|remote-/)
  })

  it("keeps to this plugin's own Bots on this Host", async () => {
    await getDb().botInstallations.bulkPut([
      installation({ id: "other", definitionId: "acme-pro:radar" }),
      installation({ id: "mirror", syncedFromHost: true }),
      installation({ id: "local-def", definitionSource: "local" as never }),
    ])
    expect((await list()).map(({ id }) => id)).toEqual(["bot-1"])
  })

  it("tells a switch to another account from the same one", async () => {
    const before = await slot()
    expect((await slot()).revision).toBe(before.revision)
    await getDb().botInstallations.update("bot-1", {
      credentialBindings: { github: { integrationAccountId: "account-b" } },
    })
    const after = await slot()
    expect(after).toMatchObject({ bound: true, usable: true })
    expect(after.revision).not.toBe(before.revision)
    // The same stored account, signed in to as somebody else.
    await getDb().integrationAccounts.update("account-b", { remoteAccountId: "somebody-else" })
    expect((await slot()).revision).not.toBe(after.revision)
  })

  it.each([
    ["switched off", { enabled: false }],
    ["revoked", { health: "revoked" as const }],
    ["a GitHub user nobody checked yet", { connectionId: undefined }],
    ["uninstalled at the service", { installation: "revoked" as const }],
    ["suspended at the service", { installation: "suspended" as const }],
  ])("reports an account that is %s as no longer usable", async (_name, change) => {
    await getDb().integrationAccounts.update("account-a", change)
    expect(await slot()).toMatchObject({ bound: true, usable: false })
  })

  it("does not call a removed account usable, though the slot still names it", async () => {
    await getDb().integrationAccounts.delete("account-a")
    expect(await slot()).toMatchObject({ bound: true, usable: false })
  })

  it("covers a slot that holds a connector adapter", async () => {
    await getDb().adapterInstances.put({ id: "im-1", enabled: true } as never)
    await getDb().botInstallations.update("bot-1", {
      credentialBindings: { github: { adapterId: "im-1" } },
    })
    expect(await slot()).toMatchObject({ bound: true, usable: true })
    await getDb().adapterInstances.update("im-1", { enabled: false })
    expect(await slot()).toMatchObject({ bound: true, usable: false })
  })

  it("shows an empty slot, a paused Bot and the default settings", async () => {
    await getDb().botInstallations.put(
      installation({ credentialBindings: {}, status: "needs_setup", paused: true, config: {} })
    )
    expect((await list())[0]).toMatchObject({
      status: "needs_setup",
      paused: true,
      config: { repository: "o/default" },
      credentialSlots: [{ id: "github", bound: false, usable: false }],
    })
  })
})

describe("watchBotInstallationAccess", () => {
  let seen: BotInstallationAccess[][]
  let stop: () => void
  const next = async (count: number) => {
    for (let i = 0; i < 200 && seen.length < count; i += 1)
      await new Promise((resolve) => setTimeout(resolve, 5))
    expect(seen).toHaveLength(count)
    return seen[count - 1]
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 60))

  beforeEach(() => {
    seen = []
    stop = watchBotInstallationAccess("acme", BOTS, (rows) => {
      seen.push(rows)
    })
  })
  afterEach(() => stop())

  it("reports the current state, then every loss of access, with no run", async () => {
    const db = getDb()
    const [first] = await next(1)
    expect(first.credentialSlots[0]).toMatchObject({ usable: true })

    await db.botInstallations.update("bot-1", {
      credentialBindings: { github: { integrationAccountId: "account-b" } },
    })
    const [switched] = await next(2)
    expect(switched.credentialSlots[0].revision).not.toBe(first.credentialSlots[0].revision)

    await db.integrationAccounts.update("account-b", { health: "revoked" })
    expect((await next(3))[0].credentialSlots[0]).toMatchObject({ usable: false })

    await db.botInstallations.update("bot-1", { status: "disabled" })
    expect((await next(4))[0]).toMatchObject({ status: "disabled" })

    await db.botInstallations.delete("bot-1")
    expect(await next(5)).toEqual([])
  })

  it("stays quiet for a write that changes nothing here", async () => {
    await next(1)
    await getDb().botInstallations.update("bot-1", { updatedAt: 2, monitor: { lastSuccessAt: 5 } })
    await getDb().integrationAccounts.update("account-a", { health: "degraded", label: "New" })
    await settle()
    expect(seen).toHaveLength(1)
  })

  it("says nothing after it was stopped", async () => {
    await next(1)
    stop()
    await getDb().botInstallations.delete("bot-1")
    await settle()
    expect(seen).toHaveLength(1)
  })

  it("goes on after a listener that fails", async () => {
    let calls = 0
    const stopFailing = watchBotInstallationAccess("acme", BOTS, () => {
      calls += 1
      throw new Error("listener failed")
    })
    await next(1)
    await settle()
    await getDb().botInstallations.update("bot-1", { status: "disabled" })
    await next(2)
    await settle()
    expect(calls).toBe(2)
    stopFailing()
  })
})
