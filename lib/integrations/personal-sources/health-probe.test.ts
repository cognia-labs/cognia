jest.mock("@/lib/mcp/sync-coordinator", () => ({
  __esModule: true,
  scheduleMcpSyncDrain: jest.fn(),
}))

import type { KeyringStore } from "@/lib/credentials/keyring-store"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import type { PersonalCredentialContext } from "@/lib/execution/personal-credential"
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
    const credentialContext: PersonalCredentialContext = {
      localAuthorization: LOCAL_PERSON_RUN,
    }
    const discover = jest.fn(async () => ({
      ok: false,
      toolCount: 0,
      tools: [],
      resources: [],
      prompts: [],
      durationMs: 4,
      error: "spawn nonexistent-personal-source-binary-test ENOENT",
    }))
    const unreachable = await probePersonalDataSource("outlook", {
      credentialStore: store,
      credentialContext,
      discoverMcpServer: discover,
    })
    // Whose login this is travels along, as it does for a real call.
    expect(discover).toHaveBeenCalledWith(
      expect.objectContaining({ id: server.id }),
      undefined,
      expect.objectContaining({ credentialContext })
    )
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
      missingTools: ["get-calendar-view", "list-todo-task-lists", "list-todo-tasks"],
    })

    // Handshake with all required read-only tools returns `ready` and persists discovered names to mcpCapabilityCache (F6/F7).
    const ready = await probePersonalDataSource("outlook", {
      credentialStore: store,
      discoverMcpServer: async () => ({
        ok: true,
        toolCount: 4,
        tools: [
          { name: "list-mail-messages" },
          { name: "list-calendar-events" },
          { name: "list-todo-task-lists" },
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
      verifiedTools: [
        "list-mail-messages",
        "list-calendar-events",
        "list-todo-task-lists",
        "list-todo-tasks",
      ],
    })
    const cached = await getDb().mcpCapabilityCache.where("serverId").equals(server.id).toArray()
    expect(cached[0]?.tools.map((t) => t.name)).toContain("list-todo-task-lists")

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

  it("does not misclassify Gmail autoauth package errors or EACCES as reauth_required, preserves resources/prompts, and propagates AbortError (B5)", async () => {
    const { store } = makeMemoryKeyring()
    await upsertPersonalSourceMcpServer({
      sourceId: "gmail",
      enabled: true,
      credentialStore: store,
    })
    const spawnFail = await probePersonalDataSource("gmail", {
      credentialStore: store,
      discoverMcpServer: async () => ({
        ok: false,
        toolCount: 0,
        tools: [],
        resources: [],
        prompts: [],
        durationMs: 5,
        error: "spawn npx -y @gongrzhe/server-gmail-autoauth-mcp ENOENT",
      }),
    })
    expect(spawnFail.status).toBe("unreachable")

    const eacces = await probePersonalDataSource("gmail", {
      credentialStore: store,
      discoverMcpServer: async () => ({
        ok: false,
        toolCount: 0,
        tools: [],
        resources: [],
        prompts: [],
        durationMs: 5,
        error: "EACCES: permission denied, open /usr/local/bin/npx",
      }),
    })
    expect(eacces.status).toBe("unreachable")

    const ready = await probePersonalDataSource("gmail", {
      credentialStore: store,
      discoverMcpServer: async () => ({
        ok: true,
        toolCount: 2,
        tools: [{ name: "search_emails" }, { name: "read_email" }],
        resources: [{ uri: "gmail://labels", name: "Labels" }],
        prompts: [{ name: "triage" }],
        durationMs: 10,
      }),
    })
    expect(ready.status).toBe("ready")
    const cached = await getDb().mcpCapabilityCache.toArray()
    expect(cached[0]?.resources).toHaveLength(1)
    expect(cached[0]?.prompts).toHaveLength(1)

    const ac = new AbortController()
    ac.abort("user-cancelled")
    await expect(
      probePersonalDataSource("gmail", {
        credentialStore: store,
        signal: ac.signal,
        discoverMcpServer: async () => {
          const err = new Error("Aborted")
          err.name = "AbortError"
          throw err
        },
      })
    ).rejects.toThrow(/Aborted|user-cancelled/)
  })

  it("scrubs bearer tokens and email PII from subprocess error details (Wave 6)", async () => {
    const res = await probePersonalDataSource("lark", {
      hostAvailable: true,
      runLarkCli: async () => ({
        exitCode: 1,
        stdout: "",
        stderr:
          "401 Unauthorized for alice@corp.com Authorization: Bearer ya29.supersecretoken987654321",
        notFound: false,
      }),
    })
    expect(res.status).toBe("reauth_required")
    expect(res.detail).not.toContain("alice@corp.com")
    expect(res.detail).not.toContain("ya29.supersecretoken987654321")
  })

  it("scrubs JSON-quoted Google/Lark tokens without Bearer prefix in probe details (Wave 7)", async () => {
    const res = await probePersonalDataSource("lark", {
      hostAvailable: true,
      runLarkCli: async () => ({
        exitCode: 1,
        stdout: "",
        stderr: `{"error":"invalid_grant","access_token":"ya29.a0AfH6SMB_real_google_oauth_token_123456","tenant_access_token":"t-g1041234567890abcdef1234567890"}`,
        notFound: false,
      }),
    })
    expect(res.detail).not.toContain("ya29.a0AfH6SMB_real_google_oauth_token_123456")
    expect(res.detail).not.toContain("t-g1041234567890abcdef1234567890")
  })

  const VERSION = {
    stdout: "lark-cli version 1.0.98",
    stderr: "",
    exitCode: 0,
    notFound: false,
    timedOut: false,
  }

  // B04: "sign in again" does not help when it is the caller who may not use the login.
  it("tells a login the caller may not use from one that expired", async () => {
    const found = await probePersonalDataSource("lark", {
      runLarkCli: async () => VERSION,
      resolveLarkAuth: async () => ({
        ok: false,
        reason: "personal_access_refused",
        message: "refused",
        adapterId: "lark-main",
      }),
    })
    expect(found).toMatchObject({ status: "access_refused", detail: "refused" })
  })

  // B13
  it("reads nothing of the person's to see whether Lark is set up", async () => {
    const execLarkCli = jest.fn()
    const resolveLarkAuth = jest.fn()
    const look = (selection: object) =>
      probePersonalDataSource("lark", {
        passive: true,
        runLarkCli: async () => VERSION,
        resolveLarkAdapter: async () => selection as never,
        resolveLarkAuth,
        execLarkCli,
      })
    expect(await look({ ok: true, adapter: {} })).toMatchObject({
      status: "unverified",
      detectedVersion: "1.0.98",
    })
    expect(await look({ ok: false, reason: "no_adapter", message: "none" })).toMatchObject({
      status: "unconfigured",
    })
    expect(resolveLarkAuth).not.toHaveBeenCalled()
    expect(execLarkCli).not.toHaveBeenCalled()
  })

  // B05
  it("is not ready when Lark answers with something that cannot be read", async () => {
    const found = await probePersonalDataSource("lark", {
      runLarkCli: async () => VERSION,
      resolveLarkAuth: async () => ({ ok: true, adapterId: "a", identity: "user", env: {} }),
      execLarkCli: async () => ({
        status: "ok",
        adapterId: "a",
        identity: "user",
        data: "Update available",
        stderr: "",
        durationMs: 1,
      }),
    })
    expect(found).toMatchObject({
      status: "unreachable",
      missingTools: ["lark.calendar.agenda_today", "lark.task.list_my_tasks"],
    })
  })

  // B08: found is not allowed. A report cannot answer a question either.
  it.each(["deny", "ask"] as const)("is not ready when a rule says %s", async (decision) => {
    const server = await upsertPersonalSourceMcpServer({ sourceId: "gmail" })
    await getDb().mcpServers.update(server.id, {
      toolPermissionRules: [{ name: "search_emails", decision }],
    })
    const found = await probePersonalDataSource("gmail", {
      discoverMcpServer: async () => ({
        ok: true,
        tools: [{ name: "search_emails" }, { name: "read_email" }],
        toolCount: 2,
        resources: [],
        prompts: [],
        durationMs: 1,
      }),
      persistCapabilities: async () => undefined,
    })
    expect(found).toMatchObject({
      status: "read_blocked",
      detail: expect.stringContaining("search_emails"),
    })
    // Finding out does not relax the rule.
    expect((await getDb().mcpServers.get(server.id))?.toolPermissionRules).toEqual([
      { name: "search_emails", decision },
    ])
  })
})
