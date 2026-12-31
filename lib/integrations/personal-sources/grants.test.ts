jest.mock("@/lib/mcp/sync-coordinator", () => ({
  __esModule: true,
  scheduleMcpSyncDrain: jest.fn(),
}))

import type { AdapterInstanceRow } from "@/lib/db/connector-types"
import { getDb } from "@/lib/db/schema"
import { saveSettings } from "@/lib/db/settings"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { DEFAULT_RADAR_SETTINGS } from "@cognia/plugin-contract/types/radar/index"
import type { RadarExternalSourcesSettings } from "@cognia/plugin-contract/types/radar/index"
import {
  holdsPersonalSourceGrants,
  personalSourceGrantTables,
  readPersonalSourceGrants,
} from "./grants"
import { setPersonalSourceEnabled, upsertPersonalSourceMcpServer } from "./presets"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

const switchOn = (externalSources: RadarExternalSourcesSettings) =>
  saveSettings({ attentionRadar: { ...DEFAULT_RADAR_SETTINGS, externalSources } })
const lark = (id: string, connectedUser?: object) =>
  ({
    id,
    type: "lark",
    displayName: id,
    enabled: true,
    settings: connectedUser ? { connectedUser } : {},
    createdAt: 1,
    updatedAt: 1,
  }) as unknown as AdapterInstanceRow

it("names what is on, and the connection of what can be used", async () => {
  await switchOn({ gmail: true, outlook: true, lark: false })
  const server = await upsertPersonalSourceMcpServer({ sourceId: "gmail" })
  expect(await readPersonalSourceGrants(getDb())).toEqual({
    sources: { gmail: true, outlook: true },
    connections: { gmail: expect.stringContaining(server.id) },
  })
})

// B02
describe("no longer holds", () => {
  const holdsAfter = async (change: () => Promise<unknown>) => {
    const db = getDb()
    const before = await readPersonalSourceGrants(db)
    expect(await holdsPersonalSourceGrants(db, before)).toBe(true)
    await change()
    return db.transaction("r", personalSourceGrantTables(db), () =>
      holdsPersonalSourceGrants(db, before)
    )
  }

  it("when the source is switched off for reports, or its server disabled", async () => {
    await switchOn({ gmail: true })
    await upsertPersonalSourceMcpServer({ sourceId: "gmail" })
    expect(await holdsAfter(() => switchOn({ gmail: false }))).toBe(false)
    await switchOn({ gmail: true })
    expect(await holdsAfter(() => setPersonalSourceEnabled("gmail", false))).toBe(false)
  })

  it("when Lark is connected to somebody else", async () => {
    await switchOn({ lark: true })
    const { adapterInstances } = getDb()
    await adapterInstances.put(lark("a", { openId: "ou_1", authorizationEpoch: "1" }))
    expect(
      await holdsAfter(() =>
        adapterInstances.put(lark("a", { openId: "ou_2", authorizationEpoch: "2" }))
      )
    ).toBe(false)
    expect(await holdsAfter(() => adapterInstances.put(lark("b")))).toBe(false)
  })

  it("but it does through a change to something else", async () => {
    await switchOn({ gmail: true })
    await upsertPersonalSourceMcpServer({ sourceId: "gmail" })
    expect(await holdsAfter(() => saveSettings({ theme: "dark" } as never))).toBe(true)
  })
})
