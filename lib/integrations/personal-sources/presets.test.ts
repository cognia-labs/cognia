jest.mock("@/lib/mcp/sync-coordinator", () => ({
  __esModule: true,
  scheduleMcpSyncDrain: jest.fn(),
}))

import type { KeyringStore } from "@/lib/credentials/keyring-store"
import {
  activateAccountDatabase,
  captureDatabaseScope,
  clearAccountDatabaseSelection,
  DatabaseScopeChangedError,
  getDb,
} from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { isMcpSecretRef } from "@/lib/mcp/credentials"
import { isOutboundToolId } from "@/lib/policy/risk/outbound-tools"
import {
  PERSONAL_DATA_SOURCE_PRESETS,
  findPersonalSourceMcpServer,
  formatCommandArgsLine,
  getPersonalDataSourcePreset,
  parseCommandArgsLine,
  setPersonalSourceEnabled,
  upsertPersonalSourceMcpServer,
  validatePersonalSourcePathValue,
} from "./presets"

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

describe("personal-sources presets (F7)", () => {
  it("defines Lark, Gmail, Google Calendar, and Outlook presets with governed outbound write tools", () => {
    expect(PERSONAL_DATA_SOURCE_PRESETS.map((p) => p.id)).toEqual([
      "lark",
      "gmail",
      "google-calendar",
      "outlook",
    ])
    expect(getPersonalDataSourcePreset("gmail").outboundWriteTools).toContain("send_email")
    expect(getPersonalDataSourcePreset("gmail").configEnvKey).toBe("GMAIL_OAUTH_PATH")
    expect(getPersonalDataSourcePreset("google-calendar").configEnvKey).toBe(
      "GOOGLE_OAUTH_CREDENTIALS"
    )
    expect(getPersonalDataSourcePreset("google-calendar").outboundWriteTools).toContain(
      "mcp__personal-google-calendar__create-event"
    )
    expect(getPersonalDataSourcePreset("outlook").secretEnvKey).toBe("MS365_MCP_OAUTH_TOKEN")
    expect(getPersonalDataSourcePreset("outlook").outboundWriteTools).toContain("send-mail")
    // Every declared outbound write tool across all presets must be governed by ADR-0239 (F24).
    for (const preset of PERSONAL_DATA_SOURCE_PRESETS) {
      for (const toolName of preset.outboundWriteTools) {
        expect(isOutboundToolId(toolName)).toBe(true)
      }
    }
    expect(parseCommandArgsLine("  -y   @cocal/google-calendar-mcp ")).toEqual([
      "-y",
      "@cocal/google-calendar-mcp",
    ])
  })

  it("externalizes Outlook bearer secrets to keyring and persists OAuth credentials path for Google presets (F25)", async () => {
    const { store, values } = makeMemoryKeyring()
    const created = await upsertPersonalSourceMcpServer({
      sourceId: "outlook",
      secretValue: "super-secret-ms365-token",
      enabled: true,
      credentialStore: store,
    })

    expect(created.enabled).toBe(true)
    expect(created.trust?.state).toBe("trusted")
    const env = (created.config as { env?: Record<string, unknown> }).env ?? {}
    expect(isMcpSecretRef(env.MS365_MCP_OAUTH_TOKEN)).toBe(true)
    expect(JSON.stringify(created.config)).not.toContain("super-secret-ms365-token")
    expect([...values.values()]).toContain("super-secret-ms365-token")

    // Updating command/args without re-entering secret preserves the secretRef and enabled state.
    const updated = await upsertPersonalSourceMcpServer({
      sourceId: "outlook",
      command: "uvx",
      args: ["custom-ms365-mcp"],
      enabled: true,
      credentialStore: store,
    })
    expect(updated.enabled).toBe(true)
    expect(updated.trust?.state).toBe("trusted")
    expect((updated.config as { command?: string }).command).toBe("uvx")
    const updatedEnv = (updated.config as { env?: Record<string, unknown> }).env ?? {}
    expect(isMcpSecretRef(updatedEnv.MS365_MCP_OAUTH_TOKEN)).toBe(true)

    // Google Calendar persists GOOGLE_OAUTH_CREDENTIALS file path (not a nonexistent secret env).
    const gcal = await upsertPersonalSourceMcpServer({
      sourceId: "google-calendar",
      configEnvValue: "/Users/me/.config/gcp-oauth.keys.json",
      enabled: true,
      credentialStore: store,
    })
    expect((gcal.config as { env?: Record<string, unknown> }).env?.GOOGLE_OAUTH_CREDENTIALS).toBe(
      "/Users/me/.config/gcp-oauth.keys.json"
    )

    await setPersonalSourceEnabled("outlook", false)
    const afterDisable = await findPersonalSourceMcpServer("outlook")
    expect(afterDisable?.enabled).toBe(false)
  })

  it("rejects pasted JSON/secrets in configEnvValue, cleans legacy *_CLIENT_SECRET keys, supports clearSecret, and preserves cwd/empty args (B1, B2, B6)", async () => {
    expect(() =>
      validatePersonalSourcePathValue('{"installed":{"client_secret":"GOCSPX-abc"}}')
    ).toThrow()
    expect(() => validatePersonalSourcePathValue("GOCSPX-secret123456")).toThrow()
    expect(() => validatePersonalSourcePathValue("/path/line1\nline2")).toThrow()
    expect(validatePersonalSourcePathValue("  /opt/oauth/gcp-oauth.keys.json  ")).toBe(
      "/opt/oauth/gcp-oauth.keys.json"
    )

    const { store, values } = makeMemoryKeyring()
    // Seed a legacy Outlook row with obsolete MS365_CLIENT_SECRET + custom cwd.
    const { getDb } = await import("@/lib/db/schema")
    await store.save("mcp/legacy-out/env/MS365_CLIENT_SECRET", "old-obsolete-val")
    await getDb().mcpServers.put({
      id: "legacy-out",
      name: "personal-outlook",
      displayName: "Outlook",
      schemaVersion: 1,
      revision: 1,
      credentialVersion: 1,
      origin: "manual",
      trust: { state: "trusted" },
      transport: "stdio",
      config: {
        command: "custom-outlook-wrapper",
        args: [],
        cwd: "/opt/my-assistant",
        env: { MS365_CLIENT_SECRET: { secretRef: "mcp/legacy-out/env/MS365_CLIENT_SECRET" } },
      },
      enabled: true,
      appsEnabled: {},
      createdAt: 1,
      updatedAt: 1,
    })

    // Re-saving strips legacy MS365_CLIENT_SECRET, deletes its keyring entry, preserves cwd & explicit empty args, and bumps credentialVersion.
    const migrated = await upsertPersonalSourceMcpServer({
      sourceId: "outlook",
      command: "custom-outlook-wrapper",
      args: [],
      secretValue: "fresh-ms365-token",
      enabled: true,
      credentialStore: store,
    })
    const mCfg = migrated.config as {
      cwd?: string
      args?: unknown[]
      env?: Record<string, unknown>
    }
    expect(mCfg.cwd).toBe("/opt/my-assistant")
    expect(mCfg.args).toEqual([])
    expect(mCfg.env?.MS365_CLIENT_SECRET).toBeUndefined()
    expect(isMcpSecretRef(mCfg.env?.MS365_MCP_OAUTH_TOKEN)).toBe(true)
    expect(values.has("mcp/legacy-out/env/MS365_CLIENT_SECRET")).toBe(false)
    expect(migrated.credentialVersion).toBeGreaterThan(1)

    // Clearing the saved bearer token deletes it from env and keyring so user can return to --login.
    const cleared = await upsertPersonalSourceMcpServer({
      sourceId: "outlook",
      clearSecret: true,
      enabled: true,
      credentialStore: store,
    })
    const cCfg = cleared.config as { env?: Record<string, unknown> }
    expect(cCfg.env?.MS365_MCP_OAUTH_TOKEN).toBeUndefined()
  })

  it("rejects quoted tokens, .env assignments, single-line JSON fragments, zero-width obfuscation, and phone PII in path values (Wave 6)", () => {
    expect(() => validatePersonalSourcePathValue(`"GOCSPX-secret1234567890"`)).toThrow()
    expect(() =>
      validatePersonalSourcePathValue("GMAIL_CLIENT_SECRET=GOCSPX-secret1234567890")
    ).toThrow()
    expect(() => validatePersonalSourcePathValue(`"client_secret": "plain-secret-value"`)).toThrow()
    expect(() =>
      validatePersonalSourcePathValue("Authorization:Bearer supersecrettoken123456")
    ).toThrow()
    expect(() => validatePersonalSourcePathValue("GOCSPX\u200b-1234567890abcdef")).toThrow()
    expect(() =>
      validatePersonalSourcePathValue("/Users/alice/13800138000/gcp-oauth.keys.json")
    ).toThrow()
    expect(validatePersonalSourcePathValue("/Users/alice/.config/gmail/gcp-oauth.keys.json")).toBe(
      "/Users/alice/.config/gmail/gcp-oauth.keys.json"
    )
  })

  it("blocks slash-prefixed tokens, camelCase JSON fragments, and separated phones while allowing timestamp/GCP Project ID paths (Wave 7)", () => {
    expect(() => validatePersonalSourcePathValue("/Users/alice/GOCSPX-secret1234567890")).toThrow()
    expect(() =>
      validatePersonalSourcePathValue("C:\\Users\\alice\\ya29.a0AfH6SMB_real_token_1234567890")
    ).toThrow()
    expect(() =>
      validatePersonalSourcePathValue(`"clientSecret": "plain_secret_value_1234567890"`)
    ).toThrow()
    expect(() =>
      validatePersonalSourcePathValue("/Users/alice/+1-415-555-0199/gcp-oauth.keys.json")
    ).toThrow()
    expect(() =>
      validatePersonalSourcePathValue("/Users/alice/138-0013-8000/gcp-oauth.keys.json")
    ).toThrow()
    // Legitimate paths containing timestamps, dates, or 10-digit GCP project numbers remain allowed.
    expect(validatePersonalSourcePathValue("/Users/alice/1733760000/gcp-oauth.keys.json")).toBe(
      "/Users/alice/1733760000/gcp-oauth.keys.json"
    )
    expect(
      validatePersonalSourcePathValue("/Users/alice/build-2026120901/gcp-oauth.keys.json")
    ).toBe("/Users/alice/build-2026120901/gcp-oauth.keys.json")
    expect(validatePersonalSourcePathValue("/Users/1234567890/gcp-oauth.keys.json")).toBe(
      "/Users/1234567890/gcp-oauth.keys.json"
    )
  })

  // B12
  it("reads back the arguments it wrote on one line", () => {
    for (const args of [
      ["-y", "@cocal/google-calendar-mcp"],
      ["/My Tools/mail.js", "--name", "it's", 'say "hi"', "", `both ' and "`],
      ["C:\\Users\\me\\mail.js"],
    ])
      expect(parseCommandArgsLine(formatCommandArgsLine(args))).toEqual(args)
    expect(formatCommandArgsLine(["-y", "@cocal/google-calendar-mcp"])).toBe(
      "-y @cocal/google-calendar-mcp"
    )
  })

  // B01: the server of the first account appeared in the second, switched on.
  it("does not carry a save over into another account", async () => {
    const { store } = makeMemoryKeyring()
    const db = getDb()
    const first = await upsertPersonalSourceMcpServer({ sourceId: "outlook" })
    try {
      const switching: KeyringStore = {
        ...store,
        save: async (key, value) => {
          await store.save(key, value)
          activateAccountDatabase("acct_sources_b")
        },
      }
      await expect(
        upsertPersonalSourceMcpServer({
          sourceId: "outlook",
          secretValue: "bearer-token-of-the-first",
          credentialStore: switching,
        })
      ).rejects.toThrow(DatabaseScopeChangedError)
      expect(await getDb().mcpServers.toArray()).toEqual([])
      const scope = captureDatabaseScope()
      clearAccountDatabaseSelection()
      await expect(setPersonalSourceEnabled("outlook", false, scope)).rejects.toThrow(
        DatabaseScopeChangedError
      )
      expect((await getDb().mcpServers.get(first.id))?.enabled).toBe(true)
    } finally {
      if (getDb() !== db) clearAccountDatabaseSelection()
    }
  })
})
