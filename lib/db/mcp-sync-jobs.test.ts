import type { McpServer } from "@cognia/agent-config-types"
import type { ServiceConnection } from "@cognia/plugin-contract/types/external-service"

const scheduleMcpSyncDrain = jest.fn()
jest.mock("@/lib/mcp/sync-coordinator", () => ({
  scheduleMcpSyncDrain: () => scheduleMcpSyncDrain(),
}))

import {
  enqueueSyncJobsForConnectionChange,
  enqueueSyncJobsForTransition,
  wakeSyncCoordinator,
} from "./mcp-sync-jobs"
import { getDb } from "./schema"
import { createDbTestFixture } from "./test-fixture"

const fixture = createDbTestFixture({ seeded: false })
beforeAll(fixture.initialize)
beforeEach(fixture.restore)
afterAll(fixture.dispose)

const owner = {
  pluginId: "design",
  serviceId: "design",
  providerId: "desktop",
  contributionId: "design-desktop",
  sourceVersion: "1",
  specFingerprint: "fp",
}
const server = (overrides: Partial<McpServer> = {}): McpServer => ({
  id: "managed",
  name: "managed",
  transport: "http",
  config: { url: "https://design.example.test/mcp" },
  enabled: true,
  trust: { state: "trusted" },
  appsEnabled: { "claude-code": true, cline: true } as McpServer["appsEnabled"],
  managedBy: owner,
  createdAt: 1,
  updatedAt: 1,
  ...overrides,
})
const connection = (overrides: Partial<ServiceConnection> = {}): ServiceConnection => ({
  id: "connection",
  pluginId: "design",
  serviceId: "design",
  providerId: "desktop",
  runtimeTargetId: "local",
  status: "pending",
  providerFingerprint: "fp",
  providerRef: { kind: "mcp", serverId: "managed" },
  enabledSurfaces: ["chat"],
  createdAt: "",
  updatedAt: "",
  ...overrides,
})

const jobs = async () =>
  Object.fromEntries((await getDb().mcpSyncJobs.toArray()).map((job) => [job.id, job.tombstones]))

describe("enqueueSyncJobsForTransition", () => {
  const unmanaged = server({ managedBy: undefined })

  it("queues only agents Cognia can write", async () => {
    await enqueueSyncJobsForTransition(unmanaged.appsEnabled, 1, null, { server: unmanaged })
    expect(await jobs()).toEqual({ "claude-code": [] })
  })

  it("names the old key after a rename, and stops naming it when it comes back", async () => {
    const renamed = { ...unmanaged, name: "Managed" }
    const apps = unmanaged.appsEnabled
    await enqueueSyncJobsForTransition(apps, 2, { server: unmanaged }, { server: renamed })
    expect(await jobs()).toEqual({ "claude-code": ["managed"] })
    await enqueueSyncJobsForTransition(apps, 3, { server: renamed }, { server: unmanaged })
    expect(await jobs()).toEqual({ "claude-code": ["Managed"] })
  })

  it("claims nothing of a managed server that was never written", async () => {
    const paused = connection({ status: "suspended" })
    await enqueueSyncJobsForTransition(
      server().appsEnabled,
      1,
      { server: server(), connection: paused },
      null
    )
    expect(await jobs()).toEqual({ "claude-code": [] })
  })
})

describe("enqueueSyncJobsForConnectionChange", () => {
  it("withdraws the entry on a pause and restores it on a resume", async () => {
    const db = getDb()
    await db.mcpServers.put(server())
    const paused = connection({ status: "suspended" })
    await enqueueSyncJobsForConnectionChange([{ before: connection(), after: paused }], db)
    expect(await jobs()).toEqual({ "claude-code": ["managed"] })
    await enqueueSyncJobsForConnectionChange([{ before: paused, after: connection() }], db)
    expect(await jobs()).toEqual({ "claude-code": [] })
  })

  it("withdraws the entry when the connection goes away before its server", async () => {
    const db = getDb()
    await db.mcpServers.put(server())
    await enqueueSyncJobsForConnectionChange([{ before: connection() }], db)
    expect(await jobs()).toEqual({ "claude-code": ["managed"] })
  })

  it("queues nothing for changes that leave other apps as they are", async () => {
    const db = getDb()
    await db.mcpServers.put(server())
    await enqueueSyncJobsForConnectionChange(
      [
        { before: connection(), after: connection({ status: "connected", updatedAt: "later" }) },
        {
          before: connection({ providerRef: { kind: "integration", accountId: "work" } }),
        },
        { before: connection({ providerRef: { kind: "mcp", serverId: "gone" } }) },
      ],
      db
    )
    expect(await jobs()).toEqual({})
  })
})

it("asks the coordinator to drain", async () => {
  wakeSyncCoordinator()
  await new Promise((resolve) => setTimeout(resolve, 0))
  await jest.requireMock("@/lib/mcp/sync-coordinator")
  expect(scheduleMcpSyncDrain).toHaveBeenCalled()
})
