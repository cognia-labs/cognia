import { once } from "node:events"
import { createConnection, Server } from "node:net"
import type { Page } from "@playwright/test"
import {
  DEFAULT_WORKFLOW_SETTINGS,
  type WorkflowRunRow,
} from "@cognia/plugin-contract/types/workflow/visual"
import { companionConfigSecureStorage, waitForPairedHost } from "../mobile/companion-fixture"
import {
  createMockCompanionServer,
  mirrorDelta,
  MOCK_COMPANION_HOST_ID,
} from "../mobile/mock-v2-server"

jest.mock("@playwright/test", () => ({
  expect: { poll: (read: () => Promise<unknown>) => expect(read()).resolves },
}))

it.each([
  { seeded: "office", expected: "office" },
  { seeded: undefined, expected: MOCK_COMPANION_HOST_ID },
])(
  "does not accept another Host's database when waiting for $expected",
  async ({ seeded, expected }) => {
    const original = Object.getOwnPropertyDescriptor(globalThis, "window")
    const accountId = "acct_e2e_seed_account"
    const owner = (targetId: string) => ({
      accountId,
      targetId,
      databaseName: `cognia-account-${accountId}-target-${targetId}-encrypted-v1`,
    })
    const runtime = jest
      .fn()
      .mockResolvedValueOnce(owner("studio"))
      .mockResolvedValue(owner(expected))
    const page = {
      evaluate: async (callback: (argument: unknown) => unknown, argument: unknown) =>
        callback(argument),
    } as unknown as Page
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        __cogniaCapMock: { seededHostId: () => seeded },
        __cogniaE2ECompanion: { runtime },
      },
    })
    try {
      await expect(waitForPairedHost(page)).rejects.toThrow()
      await expect(waitForPairedHost(page)).resolves.toBeUndefined()
    } finally {
      if (original) Object.defineProperty(globalThis, "window", original)
      else Reflect.deleteProperty(globalThis, "window")
    }
  }
)

it("keeps each paired device separate and selects the first Host in each account", () => {
  const config = (id: string, accountId = "local") => ({
    accountId,
    baseUrl: "http://127.0.0.1",
    targetId: id,
    deviceId: `phone-${accountId}-${id}`,
    devicePrivateKeyJwk: { kty: "EC", d: `fixture-${accountId}-${id}` },
    deviceKeyThumbprint: id,
    serverVersion: "fixture",
  })
  const storage = companionConfigSecureStorage(
    config("studio"),
    config("home"),
    config("studio", "second")
  )
  const publicBook = storage["cognia.companion.hosts.v2"]
  expect(publicBook).not.toContain("fixture-")
  const { active, hosts } = JSON.parse(publicBook)
  expect(active).toEqual({ local: "local:studio", second: "second:studio" })
  expect(Object.keys(hosts).sort()).toEqual(["local:home", "local:studio", "second:studio"])
  for (const key of Object.keys(hosts)) {
    const id = key.replace(":", "-")
    expect(hosts[key].deviceId).toBe(`phone-${id}`)
    expect(JSON.parse(storage[`companion-host:${key}:device-private-jwk`]).d).toBe(`fixture-${id}`)
  }
})

const twins = [
  { id: "t1", name: "Release", createdAt: 10, updatedAt: 20 },
  { id: "t2", name: "Support", createdAt: 10, updatedAt: 30 },
]

it("mirrors only rows newer than the requesting phone's table watermark", () => {
  const fixture = { twins }
  expect(mirrorDelta(fixture, "twins", 20)).toEqual({
    rows: [twins[1]],
    deleted_ids: [],
    next_since: 30,
  })
  expect(mirrorDelta(fixture, "twins", 30)).toEqual({ rows: [], deleted_ids: [], next_since: 30 })
  expect(mirrorDelta(fixture, "twins", 0)).toEqual({ rows: twins, deleted_ids: [], next_since: 30 })
})

it("never returns another table or regresses an empty pull", () => {
  expect(mirrorDelta({ twins }, "workflows", 100)).toEqual({
    rows: [],
    deleted_ids: [],
    next_since: 100,
  })
  expect(mirrorDelta({}, "twins", 0)).toEqual({ rows: [], deleted_ids: [], next_since: 0 })
})

it("mirrors Host workflow runs by start or completion without replaying a settled run", () => {
  const run: WorkflowRunRow = {
    id: "host-run",
    workflowId: "published",
    versionId: "v1",
    status: "running",
    startedAt: 30,
    triggerKind: "trigger.manual",
    triggerPayload: {},
    workflowSnapshot: {
      id: "published",
      name: "Host workflow",
      schemaVersion: 2,
      createdAt: 10,
      updatedAt: 20,
      nodes: [],
      edges: [],
      settings: DEFAULT_WORKFLOW_SETTINGS,
    },
  }
  const waiting = { manualWorkflowRun: { ...run, versionId: "v1" } }
  expect(mirrorDelta(waiting, "workflowRuns", 0)).toEqual({
    rows: [],
    deleted_ids: [],
    next_since: 0,
  })
  const fixture = { workflowRuns: [run] }
  expect(mirrorDelta(fixture, "workflowRuns", 20)).toEqual({
    rows: [run],
    deleted_ids: [],
    next_since: 30,
  })
  const completed: WorkflowRunRow = { ...run, status: "succeeded", completedAt: 50 }
  fixture.workflowRuns = [completed]
  expect(mirrorDelta(fixture, "workflowRuns", 30)).toEqual({
    rows: [completed],
    deleted_ids: [],
    next_since: 50,
  })
  expect(mirrorDelta(fixture, "workflowRuns", 50)).toEqual({
    rows: [],
    deleted_ids: [],
    next_since: 50,
  })
})

it.each([
  [{ PLAYWRIGHT_STATIC: "1" }, 3317],
  [{ PLAYWRIGHT_PORT: "3712" }, 3712],
] as const)("allows only the selected port on both loopback names with %j", async (flags, port) => {
  const env = jest.replaceProperty(process, "env", { ...process.env, ...flags })
  delete process.env.PLAYWRIGHT_BASE_URL
  if (!("PLAYWRIGHT_PORT" in flags)) delete process.env.PLAYWRIGHT_PORT
  const server = createMockCompanionServer()
  try {
    await server.start()
    for (const host of ["localhost", "127.0.0.1"]) {
      const origin = `http://${host}:${port}`
      const response = await fetch(`${server.baseUrl}/api/auth/config`, { headers: { origin } })
      expect(response.headers.get("Access-Control-Allow-Origin")).toBe(origin)
      const rejected = await fetch(`${server.baseUrl}/api/auth/config`, {
        headers: { origin: `http://${host}:3000` },
      })
      expect(rejected.status).toBe(403)
    }
  } finally {
    env.restore()
    await server.stop()
  }
})

it("listens only on the advertised loopback address", async () => {
  const listen = jest.spyOn(Server.prototype, "listen")
  const server = createMockCompanionServer()
  try {
    await server.start()
    expect(listen.mock.calls[0]?.slice(0, 2)).toEqual([0, new URL(server.baseUrl).hostname])
  } finally {
    listen.mockRestore()
    await server.stop()
  }
})

it("stops even with an unfinished request and allows a second stop", async () => {
  const server = createMockCompanionServer()
  await server.start()
  const socket = createConnection(server.port, "127.0.0.1")
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    await once(socket, "connect")
    socket.write(
      [
        "POST /api/auth/device/register HTTP/1.1",
        "Host: localhost",
        "Content-Type: application/json",
        "Content-Length: 80",
        "Expect: 100-continue",
        "",
        "",
      ].join("\r\n")
    )
    const [ack] = await once(socket, "data")
    expect(ack.toString()).toContain("100 Continue")
    const stopped = server.stop()
    await Promise.race([
      stopped,
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error("Companion mock did not close")), 1_000)
      }),
    ])
    await server.stop()
  } finally {
    clearTimeout(timeout)
    socket.destroy()
  }
})

it.each(["reset", "stop"] as const)(
  "cancels pending registration waits on %s",
  async (operation) => {
    const server = createMockCompanionServer()
    await server.start()
    try {
      const cancelled = expect(server.waitForRegistration(100)).rejects.toThrow(/cancelled/)
      await server[operation]()
      await cancelled
    } finally {
      await server.stop()
    }
  }
)

it("a timed-out listener cannot swallow the next registration attempt", async () => {
  const server = createMockCompanionServer()
  await server.start()
  server.setPairScenario({ kind: "invalid-invitation" })
  try {
    await expect(server.waitForRegistration(1)).rejects.toThrow(/timed out/)
    const attempt = server.waitForRegistration(1_000)
    const response = await fetch(`${server.baseUrl}/api/auth/device/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId: "new-attempt" }),
    })
    expect(response.status).toBe(403)
    await expect(attempt).resolves.toMatchObject({ deviceId: "new-attempt" })
  } finally {
    await server.stop()
  }
})
