import type { KeyringStore } from "@/lib/credentials/keyring-store"
import type { McpServer } from "@cognia/agent-config-types"

import {
  adoptForeignMcpSecretRefs,
  deleteMcpCredentials,
  purgeWebMcpCredentialsForAccount,
  externalizeMcpSecrets,
  isMcpSecretRef,
  redactMcpServerForExport,
  resolveMcpSecrets,
} from "./credentials"

function memoryStore(): KeyringStore {
  const values = new Map<string, string>()
  return {
    save: async (key, value) => void values.set(key, value),
    load: async (key) => values.get(key) ?? null,
    delete: async (key) => void values.delete(key),
  }
}

const base = (config: Record<string, unknown>): McpServer =>
  ({
    id: "mcp_a",
    name: "github",
    transport: "stdio",
    config,
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
  }) as McpServer

describe("MCP credential externalization", () => {
  it("moves sensitive env values to stable server-id keyring references", async () => {
    const store = memoryStore()
    const result = await externalizeMcpSecrets(
      base({ command: "node", env: { GITHUB_TOKEN: "top-secret", LOG_LEVEL: "debug" } }),
      store
    )
    expect(result.migrated).toBe(1)
    expect(result.server.config).toEqual({
      command: "node",
      env: {
        GITHUB_TOKEN: { secretRef: "mcp/mcp_a/env/GITHUB_TOKEN" },
        LOG_LEVEL: "debug",
      },
    })
    await expect(resolveMcpSecrets(result.server.config, store)).resolves.toEqual({
      command: "node",
      env: { GITHUB_TOKEN: "top-secret", LOG_LEVEL: "debug" },
    })
  })

  it("detects authorization headers, sensitive args, and credential-bearing URLs", async () => {
    const store = memoryStore()
    const http = base({
      url: "https://user:pass@example.com/mcp?access_token=abc",
      headers: { Authorization: "Bearer abc", Accept: "application/json" },
    })
    http.transport = "http"
    const remote = await externalizeMcpSecrets(http, store)
    expect(remote.migrated).toBe(2)

    const stdio = await externalizeMcpSecrets(
      base({ command: "tool", args: ["--token=abc", "--verbose"] }),
      store
    )
    expect(stdio.migrated).toBe(1)
  })

  it("vaults vendor-prefixed API key names in URLs, args, env and headers", async () => {
    // Stagehand's hosted endpoint takes `?modelApiKey=`, its CLI takes
    // `--modelApiKey`; the segment-bounded patterns alone missed both.
    const store = memoryStore()
    const hosted = base({
      url: "https://mcp.browserbase.com/mcp?modelName=gpt-4o&modelApiKey=sk-secret",
      headers: { browserbaseApiKey: "bb-secret", Accept: "application/json" },
    })
    hosted.transport = "http"
    const remote = await externalizeMcpSecrets(hosted, store)
    expect(remote.migrated).toBe(2)
    expect(remote.server.config).toEqual({
      url: { secretRef: "mcp/mcp_a/url" },
      headers: {
        browserbaseApiKey: { secretRef: "mcp/mcp_a/headers/browserbaseApiKey" },
        Accept: "application/json",
      },
    })

    const stdio = await externalizeMcpSecrets(
      base({
        command: "npx",
        args: ["-y", "@browserbasehq/mcp", "--modelApiKey", "sk-a", "--model-api-key=sk-b"],
        env: { modelApiKey: "sk-c", MODEL_NAME: "gpt-4o" },
      }),
      store
    )
    expect(stdio.migrated).toBe(3)
    expect(stdio.server.config).toEqual({
      command: "npx",
      args: [
        "-y",
        "@browserbasehq/mcp",
        "--modelApiKey",
        { secretRef: "mcp/mcp_a/args/3" },
        { secretRef: "mcp/mcp_a/args/4" },
      ],
      env: { modelApiKey: { secretRef: "mcp/mcp_a/env/modelApiKey" }, MODEL_NAME: "gpt-4o" },
    })
  })

  it("keeps non-secret neighbours of key-like names in place", async () => {
    const result = await externalizeMcpSecrets(
      base({
        command: "tool",
        args: ["--apikeys-file", "keys.txt", "--keyboard", "us"],
        env: { API_KEY_ID_HINT: "x", KEYBOARD: "us" },
      }),
      memoryStore()
    )
    // `API_KEY_ID_HINT` still carries the bounded `API_KEY` segment and stays
    // vaulted, exactly as before this pattern was widened.
    expect(result.server.config).toEqual({
      command: "tool",
      args: ["--apikeys-file", "keys.txt", "--keyboard", "us"],
      env: { API_KEY_ID_HINT: { secretRef: "mcp/mcp_a/env/API_KEY_ID_HINT" }, KEYBOARD: "us" },
    })
  })

  it("externalizes the value after a separated sensitive CLI flag", async () => {
    const store = memoryStore()
    const result = await externalizeMcpSecrets(
      base({ command: "tool", args: ["--token", "top-secret", "--verbose"] }),
      store
    )

    expect(result.migrated).toBe(1)
    expect(result.server.config).toEqual({
      command: "tool",
      args: ["--token", { secretRef: "mcp/mcp_a/args/1" }, "--verbose"],
    })
    await expect(resolveMcpSecrets(result.server.config, store)).resolves.toEqual({
      command: "tool",
      args: ["--token", "top-secret", "--verbose"],
    })
  })

  it("fails resolution when a referenced credential is unavailable", async () => {
    await expect(
      resolveMcpSecrets(
        { command: "node", env: { TOKEN: { secretRef: "mcp/missing" } } },
        memoryStore()
      )
    ).rejects.toThrow("credential is unavailable")
  })

  it("redacts unmigrated legacy values in backups and emits a missing-credential manifest", () => {
    const result = redactMcpServerForExport(
      base({ command: "tool", env: { API_KEY: "raw-secret", COLOR: "blue" } })
    )
    expect(result.server.config).toEqual({
      command: "tool",
      env: { API_KEY: { secretRef: "mcp/mcp_a/env/API_KEY" }, COLOR: "blue" },
    })
    expect(result.references).toEqual(["mcp/mcp_a/env/API_KEY"])
  })

  it("redacts separated CLI secret values without replacing their flags", () => {
    const result = redactMcpServerForExport(
      base({ command: "tool", args: ["--api-key", "raw-secret", "--verbose"] })
    )

    expect(result.server.config).toEqual({
      command: "tool",
      args: ["--api-key", { secretRef: "mcp/mcp_a/args/1" }, "--verbose"],
    })
    expect(result.references).toEqual(["mcp/mcp_a/args/1"])
  })

  it("deletes every referenced credential during terminal cleanup", async () => {
    const store = memoryStore()
    const externalized = await externalizeMcpSecrets(
      base({ command: "tool", env: { API_KEY: "secret" }, args: ["--token", "other"] }),
      store
    )
    await expect(deleteMcpCredentials(externalized.server, store)).resolves.toBe(2)
    await expect(resolveMcpSecrets(externalized.server.config, store)).rejects.toThrow(
      /unavailable/
    )
  })

  it("deletes only the credentials in the server's own namespace", async () => {
    const store = memoryStore()
    await store.save("mcp/mcp_original/headers/Authorization", "Bearer original")
    await store.save("mcp/mcp_a/env/API_KEY", "own")
    const borrowing = base({
      command: "tool",
      env: { API_KEY: { secretRef: "mcp/mcp_a/env/API_KEY" } },
      args: [{ secretRef: "mcp/mcp_original/headers/Authorization" }],
    })

    await expect(deleteMcpCredentials(borrowing, store)).resolves.toBe(1)
    await expect(store.load("mcp/mcp_a/env/API_KEY")).resolves.toBeNull()
    await expect(store.load("mcp/mcp_original/headers/Authorization")).resolves.toBe(
      "Bearer original"
    )
  })

  it("copies borrowed credentials into the server's own namespace", async () => {
    const store = memoryStore()
    await store.save("mcp/mcp_original/headers/Authorization", "Bearer original")
    await store.save("mcp/mcp_original/url", "https://u:p@example.com/mcp")
    const clone = {
      ...base({}),
      transport: "http",
      config: {
        url: { secretRef: "mcp/mcp_original/url" },
        headers: {
          Authorization: { secretRef: "mcp/mcp_original/headers/Authorization" },
          "X-Trace": "on",
        },
      },
    } as McpServer

    const adopted = await adoptForeignMcpSecretRefs(clone, store)

    expect(adopted.migrated).toBe(2)
    expect(adopted.server.config).toEqual({
      url: { secretRef: "mcp/mcp_a/url" },
      headers: {
        Authorization: { secretRef: "mcp/mcp_a/headers/Authorization" },
        "X-Trace": "on",
      },
    })
    expect(adopted.server.credentialVersion).toBe(1)
    await expect(store.load("mcp/mcp_a/headers/Authorization")).resolves.toBe("Bearer original")
    // The original keeps its own entry; the two rows no longer share one.
    await deleteMcpCredentials(adopted.server, store)
    await expect(store.load("mcp/mcp_original/headers/Authorization")).resolves.toBe(
      "Bearer original"
    )
  })

  it("leaves a definition that only references its own namespace untouched", async () => {
    const store = memoryStore()
    const own = base({ command: "tool", env: { API_KEY: { secretRef: "mcp/mcp_a/env/API_KEY" } } })
    const adopted = await adoptForeignMcpSecretRefs(own, store)
    expect(adopted.migrated).toBe(0)
    expect(adopted.server).toBe(own)
  })

  it("refuses to adopt a borrowed credential whose value is gone", async () => {
    const store = memoryStore()
    await expect(
      adoptForeignMcpSecretRefs(
        base({ command: "tool", args: ["--token", { secretRef: "mcp/mcp_gone/args/1" }] }),
        store
      )
    ).rejects.toThrow("MCP credential is unavailable: mcp/mcp_gone/args/1")
  })

  it("resolves externalized secrets across independent default Web store instances (F12)", async () => {
    const result = await externalizeMcpSecrets(
      base({ command: "node", env: { GITHUB_TOKEN: "web-session-secret" } })
    )
    expect(result.migrated).toBe(1)
    await expect(resolveMcpSecrets(result.server.config)).resolves.toEqual({
      command: "node",
      env: { GITHUB_TOKEN: "web-session-secret" },
    })
  })

  it("purgeWebMcpCredentialsForAccount returns 0 cleanly when IndexedDB is absent (F5)", async () => {
    await expect(purgeWebMcpCredentialsForAccount("local_acct_a")).resolves.toBe(0)
  })

  it("externalizes explicit compound credential args while leaving non-secret neighboring flags untouched (Wave 7 Decision 3)", async () => {
    const store = memoryStore()
    const result = await externalizeMcpSecrets(
      base({
        command: "mcp-cli",
        args: [
          "--access-token",
          "tok-access-1",
          "--oauth-token=tok-oauth-2",
          "--client-secret",
          "sec-client-3",
          "--bearer",
          "tok-bearer-4",
          "--token-limit",
          "4096",
          "--max-token",
          "1000",
          "--stop-token",
          "END",
          "--bearer-mode",
          "strict",
          "--secret-file",
          "/etc/secrets.json",
          "--password-file",
          "/etc/pw.txt",
          "--no-password",
          "positional-arg",
          "--credential-path",
          "/Users/alice/gcp-oauth.keys.json",
        ],
      }),
      store
    )
    expect(result.migrated).toBe(4)
    const args = (result.server.config as { args: unknown[] }).args
    expect(isMcpSecretRef(args[1])).toBe(true)
    expect(isMcpSecretRef(args[2])).toBe(true)
    expect(isMcpSecretRef(args[4])).toBe(true)
    expect(isMcpSecretRef(args[6])).toBe(true)
    // Non-secret neighboring flags MUST stay plain strings
    expect(args.slice(7)).toEqual([
      "--token-limit",
      "4096",
      "--max-token",
      "1000",
      "--stop-token",
      "END",
      "--bearer-mode",
      "strict",
      "--secret-file",
      "/etc/secrets.json",
      "--password-file",
      "/etc/pw.txt",
      "--no-password",
      "positional-arg",
      "--credential-path",
      "/Users/alice/gcp-oauth.keys.json",
    ])
  })
})
