import {
  buildCredentialsFile,
  gatherCredentials,
  pushCredentialsToCli,
  PUSH_CREDENTIALS_MAX_ATTEMPTS,
} from "./push-credentials"
import type { AppSettings } from "@cognia/agent-config-types"

const isTauriMock = jest.fn(() => true)
jest.mock("@/lib/tauri", () => ({ isTauri: () => isTauriMock() }))

const getActiveAccount = jest.fn()
const getAccount = jest.fn()
jest.mock("@/lib/subscription/core/transport", () => ({
  getActiveAccount: (...a: unknown[]) => getActiveAccount(...a),
  getAccount: (...a: unknown[]) => getAccount(...a),
}))

beforeEach(() => {
  jest.clearAllMocks()
  isTauriMock.mockReturnValue(true)
})

type ProviderSettings = NonNullable<AppSettings["providerSettings"]>

function ps(map: Record<string, Partial<ProviderSettings[string]>>): ProviderSettings {
  const out: ProviderSettings = {}
  for (const [id, v] of Object.entries(map)) {
    out[id] = { providerId: id, defaultModel: "m", enabled: true, ...v }
  }
  return out
}

describe("buildCredentialsFile", () => {
  it("trims secrets and drops providers with nothing usable", () => {
    const file = buildCredentialsFile({
      anthropic: { apiKey: "  sk-ant  ", authToken: "tok" },
      openai: { apiKey: "   " },
      empty: {},
    })
    expect(file).toEqual({
      providers: { anthropic: { apiKey: "sk-ant", authToken: "tok" } },
    })
  })

  it("returns null when no provider has a secret", () => {
    expect(buildCredentialsFile({ openai: { apiKey: " " } })).toBeNull()
    expect(buildCredentialsFile({})).toBeNull()
  })
})

describe("gatherCredentials", () => {
  it("collects provider apiKeys and the Anthropic subscription bearer", async () => {
    const secrets = await gatherCredentials(
      { providerSettings: ps({ openai: { apiKey: "sk-oai" }, anthropic: {} }) },
      { readAnthropicAuthToken: async () => "bearer-123" }
    )
    expect(secrets.openai).toEqual({ apiKey: "sk-oai", baseURL: null })
    expect(secrets.anthropic).toEqual({ authToken: "bearer-123" })
  })

  it("merges an Anthropic apiKey with its subscription bearer", async () => {
    const secrets = await gatherCredentials(
      { providerSettings: ps({ anthropic: { apiKey: "sk-ant" } }) },
      { readAnthropicAuthToken: async () => "bearer" }
    )
    expect(secrets.anthropic).toEqual({ apiKey: "sk-ant", baseURL: null, authToken: "bearer" })
  })

  it("omits the bearer when none is available", async () => {
    const secrets = await gatherCredentials(
      { providerSettings: ps({ openai: { apiKey: "sk-oai" } }) },
      { readAnthropicAuthToken: async () => null }
    )
    expect(secrets.anthropic).toBeUndefined()
  })

  it("uses an API-key Codex vault credential when provider settings have none", async () => {
    const secrets = await gatherCredentials(
      { providerSettings: ps({}) },
      {
        readAnthropicAuthToken: async () => null,
        readCodexVaultCredential: async () => ({
          apiKey: "  sk-codex-vault  ",
          baseURL: "https://api.openai.com/v1",
        }),
      }
    )
    expect(secrets.codex).toEqual({ apiKey: "sk-codex-vault", baseURL: null })
  })

  it("does not serialize ChatGPT-login Codex credentials", async () => {
    const secrets = await gatherCredentials(
      { providerSettings: ps({}) },
      {
        readAnthropicAuthToken: async () => null,
        readCodexVaultCredential: async () => ({
          apiKey: "chatgpt-access-token",
          baseURL: "https://chatgpt.com/backend-api/codex",
          headers: { "ChatGPT-Account-Id": "acct-1" },
        }),
      }
    )
    expect(secrets.codex).toBeUndefined()
  })

  it("keeps the configured Codex API key without probing the vault", async () => {
    const readCodexVaultCredential = jest.fn()
    const secrets = await gatherCredentials(
      { providerSettings: ps({ codex: { apiKey: "sk-settings" } }) },
      { readAnthropicAuthToken: async () => null, readCodexVaultCredential }
    )
    expect(secrets.codex).toEqual({ apiKey: "sk-settings", baseURL: null })
    expect(readCodexVaultCredential).not.toHaveBeenCalled()
  })

  const noAccounts = {
    readAnthropicAuthToken: async () => null,
    readCodexVaultCredential: async () => null,
  }

  it("sends a relay's address and headers with its key", async () => {
    const secrets = await gatherCredentials(
      {
        providerSettings: ps({
          openai: {
            apiKey: "sk-relay",
            baseURL: "https://relay.corp.test/v1",
            customHeaders: { "X-Tenant": "acme" },
          },
          // The address the catalog ships, stored by an older settings page.
          groq: { apiKey: "sk-groq", baseURL: "https://api.groq.com/openai/v1/" },
        }),
      },
      noAccounts
    )
    expect(secrets).toEqual({
      openai: {
        apiKey: "sk-relay",
        baseURL: "https://relay.corp.test/v1",
        headers: { "X-Tenant": "acme" },
      },
      groq: { apiKey: "sk-groq", baseURL: null },
    })
  })

  it("leaves out a switched-off provider and a key whose address no request can reach", async () => {
    const secrets = await gatherCredentials(
      {
        providerSettings: ps({
          deepseek: { apiKey: "sk-off", enabled: false },
          openai: { apiKey: "sk-relay", baseURL: "relay.corp.test/v1" },
        }),
      },
      noAccounts
    )
    expect(secrets).toEqual({})
  })

  it("sends the key a pool would use", async () => {
    const secrets = await gatherCredentials(
      {
        providerSettings: ps({ groq: { apiKeys: ["sk-pool-1", "sk-pool-2"], currentKeyIndex: 1 } }),
      },
      noAccounts
    )
    expect(secrets.groq).toEqual({ apiKey: "sk-pool-2", baseURL: null })
  })

  it("sends a vault key for Codex with the relay its account names", async () => {
    const secrets = await gatherCredentials(
      { providerSettings: ps({}) },
      {
        ...noAccounts,
        readCodexVaultCredential: async () => ({
          apiKey: "sk-codex-relay",
          baseURL: "https://codex-relay.test/v1",
        }),
      }
    )
    expect(secrets.codex).toEqual({
      apiKey: "sk-codex-relay",
      baseURL: "https://codex-relay.test/v1",
    })
  })

  it("follows a chat turn's order between a relay, the Claude account and the row's key", async () => {
    const row = ps({ anthropic: { apiKey: "sk-relay", baseURL: "https://relay.corp.test" } })
    const deps = { ...noAccounts, readAnthropicAuthToken: async () => "bearer" }
    expect((await gatherCredentials({ providerSettings: row }, deps)).anthropic).toEqual({
      authToken: "bearer",
    })
    expect(
      (
        await gatherCredentials(
          {
            providerSettings: row,
            activeProviderId: "ccswitch:claude:one",
            apiKey: "sk-relay",
            apiBaseUrl: "https://relay.corp.test",
          },
          deps
        )
      ).anthropic
    ).toEqual({ apiKey: "sk-relay", baseURL: "https://relay.corp.test" })
  })
})

describe("pushCredentialsToCli", () => {
  it("writes a 0600 credentials.json and returns the provider count", async () => {
    const write = jest.fn(async (_fileName: string, _content: string, _secret: boolean) => {})
    const count = await pushCredentialsToCli(
      { providerSettings: ps({ openai: { apiKey: "sk-oai" } }) },
      { readAnthropicAuthToken: async () => "bearer", write }
    )
    expect(count).toBe(2)
    const [fileName, content, secret] = write.mock.calls[0]
    expect(fileName).toBe("credentials.json")
    expect(secret).toBe(true)
    const parsed = JSON.parse(content)
    expect(parsed.providers.openai).toEqual({ apiKey: "sk-oai", baseURL: null })
    expect(parsed.providers.anthropic).toEqual({ authToken: "bearer" })
  })

  it("returns 0 and does not write when there are no secrets and nothing previously managed", async () => {
    const write = jest.fn(async () => {})
    const count = await pushCredentialsToCli(
      { providerSettings: ps({}) },
      {
        resolveHome: async () => "/cli-home",
        read: async () => null,
        readAnthropicAuthToken: async () => null,
        write,
      }
    )
    expect(count).toBe(0)
    expect(write).not.toHaveBeenCalled()
  })

  it("preserves CLI named accounts, CLI-only providers, and searchProviders on push (F24)", async () => {
    const files = new Map<string, string>([
      [
        "/cli-home/credentials.json",
        JSON.stringify({
          providers: {
            openai: {
              apiKey: "sk-old-desktop",
              accounts: { work: { apiKey: "sk-cli-work" } },
            },
            deepseek: { apiKey: "sk-cli-only-deepseek" },
          },
          searchProviders: {
            tavily: { apiKey: "tvly-cli-search" },
          },
        }),
      ],
      ["/cli-home/desktop-managed-providers.json", JSON.stringify({ openai: ["apiKey"] })],
    ])
    const write = jest.fn(async (fileName: string, content: string) => {
      files.set(`/cli-home/${fileName}`, content)
    })
    const count = await pushCredentialsToCli(
      { providerSettings: ps({ openai: { apiKey: "sk-new-desktop" } }) },
      {
        resolveHome: async () => "/cli-home",
        read: async (absPath) => files.get(absPath) ?? null,
        readAnthropicAuthToken: async () => null,
        write,
      }
    )
    expect(count).toBe(1)
    const merged = JSON.parse(files.get("/cli-home/credentials.json")!)
    expect(merged).toEqual({
      providers: {
        openai: {
          apiKey: "sk-new-desktop",
          baseURL: null,
          accounts: { work: { apiKey: "sk-cli-work" } },
        },
        deepseek: { apiKey: "sk-cli-only-deepseek" },
      },
      searchProviders: {
        tavily: { apiKey: "tvly-cli-search" },
      },
    })
  })

  it("removes the last desktop-managed key from credentials.json while keeping CLI accounts (F24)", async () => {
    const files = new Map<string, string>([
      [
        "/cli-home/credentials.json",
        JSON.stringify({
          providers: {
            openai: {
              apiKey: "sk-last-desktop",
              accounts: { work: { apiKey: "sk-cli-work" } },
            },
          },
          searchProviders: { tavily: { apiKey: "tvly-cli" } },
        }),
      ],
      ["/cli-home/desktop-managed-providers.json", JSON.stringify({ openai: ["apiKey"] })],
    ])
    const write = jest.fn(async (fileName: string, content: string) => {
      files.set(`/cli-home/${fileName}`, content)
    })
    const count = await pushCredentialsToCli(
      { providerSettings: ps({}) },
      {
        resolveHome: async () => "/cli-home",
        read: async (absPath) => files.get(absPath) ?? null,
        readAnthropicAuthToken: async () => null,
        write,
      }
    )
    expect(count).toBe(0)
    expect(write).toHaveBeenCalled()
    const merged = JSON.parse(files.get("/cli-home/credentials.json")!)
    expect(merged).toEqual({
      providers: {
        openai: { accounts: { work: { apiKey: "sk-cli-work" } } },
      },
      searchProviders: { tavily: { apiKey: "tvly-cli" } },
    })
    expect(JSON.parse(files.get("/cli-home/desktop-managed-providers.json")!)).toEqual({})
  })

  it("replaces and removes a key together with its address and headers", async () => {
    const files = new Map<string, string>()
    const push = (row: Partial<ProviderSettings[string]>) =>
      pushCredentialsToCli(
        { providerSettings: ps({ openai: row }) },
        {
          resolveHome: async () => "/cli-home",
          read: async (absPath) => files.get(absPath) ?? null,
          readAnthropicAuthToken: async () => null,
          write: async (fileName, content) => void files.set(`/cli-home/${fileName}`, content),
        }
      )
    const stored = () => JSON.parse(files.get("/cli-home/credentials.json")!)

    await push({
      apiKey: "sk-relay",
      baseURL: "https://relay.corp.test/v1",
      customHeaders: { "X-Tenant": "acme" },
    })
    expect(stored().providers.openai).toEqual({
      apiKey: "sk-relay",
      baseURL: "https://relay.corp.test/v1",
      headers: { "X-Tenant": "acme" },
    })
    await push({ apiKey: "sk-vendor" })
    expect(stored().providers.openai).toEqual({ apiKey: "sk-vendor", baseURL: null })
    await push({ apiKey: "sk-vendor", enabled: false })
    expect(stored()).toEqual({})
  })

  it("refuses to overwrite corrupt credentials.json without leaking secrets (F23/F24)", async () => {
    const sentinel = "sk-DO-NOT-ECHO"
    const write = jest.fn(async () => {})
    await expect(
      pushCredentialsToCli(
        { providerSettings: ps({ openai: { apiKey: "sk-new" } }) },
        {
          resolveHome: async () => "/cli-home",
          read: async (absPath) =>
            absPath.endsWith("credentials.json")
              ? `{"providers":{"x":{"apiKey":${sentinel}}}}`
              : null,
          readAnthropicAuthToken: async () => null,
          write,
        }
      )
    ).rejects.toThrow(/invalid JSON syntax/)
    expect(write).not.toHaveBeenCalled()
  })
})

/**
 * A CLI home that behaves like `write_cli_home_file`: a write carrying
 * `expected` is refused with `cli_home_file_changed` (rejected as a string,
 * the way Tauri rejects) unless the file still holds what was read.
 */
function fakeCliHome(initial: Record<string, string>, opts: { unreadable?: Set<string> } = {}) {
  const files = new Map<string, string>(
    Object.entries(initial).map(([name, text]) => [`/cli-home/${name}`, text])
  )
  const beforeWrite: Array<(fileName: string) => void> = []
  const read = jest.fn(async (absPath: string) => {
    if (opts.unreadable?.has(absPath)) throw new Error(`read ${absPath}: Permission denied`)
    const text = files.get(absPath)
    if (text === undefined) throw new Error(`read ${absPath}: No such file or directory`)
    return text
  })
  const write = jest.fn(
    async (
      fileName: string,
      content: string,
      _secret: boolean,
      expected?: { content: string | null }
    ) => {
      for (const hook of beforeWrite.splice(0)) hook(fileName)
      const absPath = `/cli-home/${fileName}`
      if (expected && (files.get(absPath) ?? null) !== expected.content) {
        throw `cli_home_file_changed: ${fileName} changed since it was read`
      }
      files.set(absPath, content)
    }
  )
  return {
    files,
    read,
    write,
    /** Run `hook` right before the next write reaches the file. */
    beforeNextWrite: (hook: (fileName: string) => void) => beforeWrite.push(hook),
    json: (name: string) => JSON.parse(files.get(`/cli-home/${name}`)!),
  }
}

describe("pushCredentialsToCli checked writes", () => {
  const cliAccounts = JSON.stringify({
    providers: { openai: { accounts: { work: { apiKey: "sk-cli-work" } } } },
    searchProviders: { tavily: { apiKey: "tvly-cli" } },
  })

  it("never replaces an existing credentials.json it could not read", async () => {
    const home = fakeCliHome(
      { "credentials.json": cliAccounts },
      { unreadable: new Set(["/cli-home/credentials.json"]) }
    )
    await expect(
      pushCredentialsToCli(
        { providerSettings: ps({ openai: { apiKey: "sk-desktop" } }) },
        {
          resolveHome: async () => "/cli-home",
          read: home.read,
          readAnthropicAuthToken: async () => null,
          write: home.write,
        }
      )
    ).rejects.toThrow(/credentials\.json: could not be read \(.*Permission denied\)/)
    expect(home.files.get("/cli-home/credentials.json")).toBe(cliAccounts)
    expect(home.write).toHaveBeenCalledTimes(1)
    expect(home.write.mock.calls[0][3]).toEqual({ content: null })
  })

  it("creates credentials.json when the failed read was a missing file", async () => {
    const home = fakeCliHome({})
    const count = await pushCredentialsToCli(
      { providerSettings: ps({ openai: { apiKey: "sk-desktop" } }) },
      {
        resolveHome: async () => "/cli-home",
        read: home.read,
        readAnthropicAuthToken: async () => null,
        write: home.write,
      }
    )
    expect(count).toBe(1)
    expect(home.json("credentials.json")).toEqual({
      providers: { openai: { apiKey: "sk-desktop", baseURL: null } },
    })
    expect(home.json("desktop-managed-providers.json")).toEqual({ openai: ["apiKey"] })
  })

  it("merges again when the CLI changes credentials.json between the read and the write", async () => {
    const home = fakeCliHome({ "credentials.json": cliAccounts })
    // `cognia-agent auth login --account personal` lands after the desktop read.
    home.beforeNextWrite(() => {
      const current = home.json("credentials.json")
      current.providers.openai.accounts.personal = { apiKey: "sk-cli-personal" }
      home.files.set("/cli-home/credentials.json", JSON.stringify(current))
    })
    const count = await pushCredentialsToCli(
      { providerSettings: ps({ openai: { apiKey: "sk-desktop" } }) },
      {
        resolveHome: async () => "/cli-home",
        read: home.read,
        readAnthropicAuthToken: async () => null,
        write: home.write,
      }
    )
    expect(count).toBe(1)
    expect(home.json("credentials.json")).toEqual({
      providers: {
        openai: {
          apiKey: "sk-desktop",
          baseURL: null,
          accounts: {
            work: { apiKey: "sk-cli-work" },
            personal: { apiKey: "sk-cli-personal" },
          },
        },
      },
      searchProviders: { tavily: { apiKey: "tvly-cli" } },
    })
    // Refused once, then read and merged again.
    expect(home.read.mock.calls.filter(([p]) => p.endsWith("credentials.json"))).toHaveLength(2)
  })

  it("gives up after repeated changes instead of writing a stale merge", async () => {
    const home = fakeCliHome({ "credentials.json": cliAccounts })
    let logins = 0
    const churn = () => {
      logins += 1
      const current = home.json("credentials.json")
      current.providers.openai.accounts[`acct${logins}`] = { apiKey: `sk-${logins}` }
      home.files.set("/cli-home/credentials.json", JSON.stringify(current))
      home.beforeNextWrite(churn)
    }
    home.beforeNextWrite(churn)
    await expect(
      pushCredentialsToCli(
        { providerSettings: ps({ openai: { apiKey: "sk-desktop" } }) },
        {
          resolveHome: async () => "/cli-home",
          read: home.read,
          readAnthropicAuthToken: async () => null,
          write: home.write,
        }
      )
    ).rejects.toThrow(/credentials\.json: kept changing/)
    expect(home.write).toHaveBeenCalledTimes(PUSH_CREDENTIALS_MAX_ATTEMPTS)
    expect(home.json("credentials.json").providers.openai.apiKey).toBeUndefined()
  })

  it("keeps an unreadable manifest and reports it, after a merge that drops no CLI key", async () => {
    const manifest = JSON.stringify({ openai: ["apiKey"] })
    const home = fakeCliHome(
      { "credentials.json": cliAccounts, "desktop-managed-providers.json": manifest },
      { unreadable: new Set(["/cli-home/desktop-managed-providers.json"]) }
    )
    await expect(
      pushCredentialsToCli(
        { providerSettings: ps({ openai: { apiKey: "sk-desktop" } }) },
        {
          resolveHome: async () => "/cli-home",
          read: home.read,
          readAnthropicAuthToken: async () => null,
          write: home.write,
        }
      )
    ).rejects.toThrow(/desktop-managed-providers\.json: could not be read/)
    expect(home.files.get("/cli-home/desktop-managed-providers.json")).toBe(manifest)
    expect(home.json("credentials.json")).toEqual({
      providers: {
        openai: {
          apiKey: "sk-desktop",
          baseURL: null,
          accounts: { work: { apiKey: "sk-cli-work" } },
        },
      },
      searchProviders: { tavily: { apiKey: "tvly-cli" } },
    })
  })
})

describe("default Anthropic bearer reader (no injected reader)", () => {
  it("returns null off the Tauri desktop", async () => {
    isTauriMock.mockReturnValue(false)
    const secrets = await gatherCredentials({ providerSettings: ps({}) })
    expect(secrets.anthropic).toBeUndefined()
    expect(getActiveAccount).not.toHaveBeenCalled()
  })

  it("reads the active account's accessToken as authToken", async () => {
    getActiveAccount.mockResolvedValue({ activeAccountId: "acct-1" })
    getAccount.mockResolvedValue({ credential: { accessToken: "live-bearer" } })
    const secrets = await gatherCredentials({ providerSettings: ps({}) })
    expect(secrets.anthropic).toEqual({ authToken: "live-bearer" })
  })

  it("returns null when there is no active account", async () => {
    getActiveAccount.mockResolvedValue({ activeAccountId: undefined })
    const secrets = await gatherCredentials({ providerSettings: ps({}) })
    expect(secrets.anthropic).toBeUndefined()
    expect(getAccount).not.toHaveBeenCalled()
  })

  it("returns null when the credential has no accessToken", async () => {
    getActiveAccount.mockResolvedValue({ activeAccountId: "acct-1" })
    getAccount.mockResolvedValue({ credential: { refreshToken: "r" } })
    const secrets = await gatherCredentials({ providerSettings: ps({}) })
    expect(secrets.anthropic).toBeUndefined()
  })

  it("swallows a transport error and returns null", async () => {
    getActiveAccount.mockRejectedValue(new Error("vault locked"))
    const secrets = await gatherCredentials({ providerSettings: ps({}) })
    expect(secrets.anthropic).toBeUndefined()
  })
})

describe("searchProviders desktop → CLI credential push", () => {
  it("merges desktop search provider secrets while preserving CLI-only search credentials", async () => {
    const { gatherSearchCredentials, mergeCredentialsFile } = await import("./push-credentials")
    const incomingSearch = gatherSearchCredentials({
      searchProviders: {
        tavily: {
          providerId: "tavily",
          apiKey: "tvly-desktop",
          apiKeys: ["tvly-backup"],
          enabled: true,
          priority: 1,
        },
        bing: {
          providerId: "bing",
          apiKey: "retired-bing-key",
          enabled: false,
          priority: 7,
        },
      } as never,
    })
    expect(incomingSearch.bing).toBeUndefined()
    expect(incomingSearch.tavily).toEqual({
      apiKey: "tvly-desktop",
      apiKeys: ["tvly-backup"],
    })

    const merged = mergeCredentialsFile(
      { searchProviders: { brave: { apiKey: "cli-only-brave" } } },
      {},
      {},
      incomingSearch
    )
    expect(merged.shouldWrite).toBe(true)
    expect(merged.file.searchProviders).toEqual({
      brave: { apiKey: "cli-only-brave" },
      tavily: { apiKey: "tvly-desktop", apiKeys: ["tvly-backup"] },
    })
    expect(merged.nextManaged["search:tavily"]).toEqual(["apiKey", "apiKeys"])

    // Removing the desktop search key later clears ONLY the desktop-managed
    // slots while keeping CLI-only brave intact.
    const cleared = mergeCredentialsFile(merged.file, {}, merged.nextManaged, {})
    expect(cleared.shouldWrite).toBe(true)
    expect(cleared.file.searchProviders).toEqual({
      brave: { apiKey: "cli-only-brave" },
    })
    expect(cleared.nextManaged["search:tavily"]).toBeUndefined()
  })
})
