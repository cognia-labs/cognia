jest.mock("@/lib/mcp/sync-coordinator", () => ({
  __esModule: true,
  scheduleMcpSyncDrain: jest.fn(),
}))

import type { KeyringStore } from "@/lib/credentials/keyring-store"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { probeAllPersonalDataSources, probePersonalDataSource } from "./health-probe"
import { setPersonalSourceEnabled, upsertPersonalSourceMcpServer } from "./presets"

const dbFixture = createDbTestFixture()

function makeMemoryKeyring(): { store: KeyringStore; values: Map<string, string> } {
  const values = new Map<string, string>()
  return {
    values,
    store: {
      save: async (key, value) => {
        values.set(key, value)
      },
      load: async (key) => values.get(key) ?? null,
      delete: async (key) => {
        values.delete(key)
      },
    },
  }
}

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
})
afterAll(dbFixture.dispose)

describe("personal-sources health-probe (F7)", () => {
  it("reports desktop_required when no runtime host is available", async () => {
    const all = await probeAllPersonalDataSources({ hostAvailable: false, now: 1_000 })
    expect(all.lark.status).toBe("desktop_required")
    expect(all.gmail.status).toBe("desktop_required")
    expect(all["google-calendar"].status).toBe("desktop_required")
    expect(all.outlook.status).toBe("desktop_required")
  })

  it("verifies Lark CLI version, user OAuth auth bridge, and read-only calendar/task probes (F7)", async () => {
    const missing = await probePersonalDataSource("lark", {
      runLarkCli: async () => ({
        stdout: "",
        stderr: "command not found",
        exitCode: 127,
        notFound: true,
        timedOut: false,
      }),
    })
    expect(missing.status).toBe("unconfigured")

    // CLI `--version` alone must NEVER report `ready` when Lark user OAuth is missing.
    const noUserAuth = await probePersonalDataSource("lark", {
      runLarkCli: async () => ({
        stdout: "lark-cli version 1.0.98",
        stderr: "",
        exitCode: 0,
        notFound: false,
        timedOut: false,
      }),
      resolveLarkAuth: async () => ({
        ok: false,
        reason: "user_not_authorized",
        message: "user_not_authorized: connect Lark user OAuth",
        adapterId: "lark-main",
      }),
    })
    expect(noUserAuth).toMatchObject({
      status: "reauth_required",
      detectedVersion: "1.0.98",
      accountLabel: "lark-main",
    })

    // Missing scope on a read-only probe returns `reauth_required` with missingTools.
    const missingScope = await probePersonalDataSource("lark", {
      runLarkCli: async () => ({
        stdout: "lark-cli version 1.0.98",
        stderr: "",
        exitCode: 0,
        notFound: false,
        timedOut: false,
      }),
      resolveLarkAuth: async () => ({
        ok: true,
        adapterId: "lark-main",
        identity: "user",
        env: {},
      }),
      execLarkCli: async ({ args }) =>
        args[0] === "calendar"
          ? {
              status: "ok",
              adapterId: "lark-main",
              identity: "user",
              data: [],
              stderr: "",
              durationMs: 10,
            }
          : {
              status: "error",
              reason: "non_zero_exit",
              message: "permission denied: missing task:task:readonly scope",
              exitCode: 1,
            },
    })
    expect(missingScope).toMatchObject({
      status: "reauth_required",
      detectedVersion: "1.0.98",
      missingTools: ["lark.task.list_my_tasks"],
    })

    // Only when CLI version + user OAuth + both read-only probes succeed is Lark `ready`.
    const execLarkCli = jest.fn(async () => ({
      status: "ok" as const,
      adapterId: "lark-main",
      identity: "user" as const,
      data: [],
      stderr: "",
      durationMs: 5,
    }))
    const ready = await probePersonalDataSource("lark", {
      runLarkCli: async () => ({
        stdout: "lark-cli version 1.0.98",
        stderr: "",
        exitCode: 0,
        notFound: false,
        timedOut: false,
      }),
      resolveLarkAuth: async () => ({
        ok: true,
        adapterId: "lark-main",
        identity: "user",
        env: {},
      }),
      execLarkCli,
    })
    expect(execLarkCli).toHaveBeenCalledTimes(2)
    expect(ready).toMatchObject({
      status: "ready",
      detectedVersion: "1.0.98",
      accountLabel: "lark-main",
      verifiedTools: ["lark.calendar.agenda_today", "lark.task.list_my_tasks"],
    })
  })

  it("verifies real MCP handshake and required read-only tools before reporting Ready (F7)", async () => {
    const { store, values } = makeMemoryKeyring()

    const initial = await probePersonalDataSource("outlook", { credentialStore: store })
    expect(initial.status).toBe("unconfigured")

    const server = await upsertPersonalSourceMcpServer({
      sourceId: "outlook",
      command: "nonexistent-personal-source-binary-test",
      secretValue: "ms365-secret-val",
      enabled: true,
      credentialStore: store,
    })

    // Nonexistent binary / failed handshake must NEVER report `ready`.
    const unreachable = await probePersonalDataSource("outlook", {
      credentialStore: store,
      discoverMcpServer: async () => ({
        ok: false,
        toolCount: 0,
        tools: [],
        resources: [],
        prompts: [],
        durationMs: 4,
        error: "spawn nonexistent-personal-source-binary-test ENOENT",
      }),
    })
    expect(unreachable).toMatchObject({
      status: "unreachable",
      serverId: server.id,
      detail: expect.stringContaining("ENOENT"),
    })

    // Handshake with missing required read-only tools returns `missing_tools`.
    const missingTools = await probePersonalDataSource("outlook", {
      credentialStore: store,
      discoverMcpServer: async () => ({
        ok: true,
        toolCount: 1,
        tools: [{ name: "list-mail-messages" }],
        resources: [],
        prompts: [],
        durationMs: 12,
      }),
    })
    expect(missingTools).toMatchObject({
      status: "missing_tools",
      serverId: server.id,
      verifiedTools: ["list-mail-messages"],
      missingTools: ["list-calendar-events", "list-todo-tasks"],
    })

    // Handshake with all required read-only tools returns `ready`.
    const ready = await probePersonalDataSource("outlook", {
      credentialStore: store,
      discoverMcpServer: async () => ({
        ok: true,
        toolCount: 3,
        tools: [
          { name: "list-mail-messages" },
          { name: "list-calendar-events" },
          { name: "list-todo-tasks" },
        ],
        resources: [],
        prompts: [],
        durationMs: 15,
      }),
    })
    expect(ready).toMatchObject({
      status: "ready",
      serverId: server.id,
      verifiedTools: ["list-mail-messages", "list-calendar-events", "list-todo-tasks"],
    })

    // Handshake failing with 401/auth error classifies as `reauth_required`.
    const authRejected = await probePersonalDataSource("outlook", {
      credentialStore: store,
      discoverMcpServer: async () => ({
        ok: false,
        toolCount: 0,
        tools: [],
        resources: [],
        prompts: [],
        durationMs: 8,
        error: "HTTP 401 Unauthorized: token expired",
      }),
    })
    expect(authRejected.status).toBe("reauth_required")

    // Simulate evicted keyring secret -> reauth_required before handshake.
    values.clear()
    const evicted = await probePersonalDataSource("outlook", {
      credentialStore: store,
      discoverMcpServer: jest.fn(),
    })
    expect(evicted.status).toBe("reauth_required")

    await setPersonalSourceEnabled("outlook", false)
    const disabled = await probePersonalDataSource("outlook", { credentialStore: store })
    expect(disabled.status).toBe("disabled")
  })
})
