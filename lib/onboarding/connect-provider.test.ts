const setActiveAccount = jest.fn(async (_provider: string, _accountId: string) => undefined)
const setProviderDefaultAccount = jest.fn(
  async (_provider: string, _accountId: string) => undefined
)
jest.mock("@/lib/subscription/core/transport", () => ({
  setActiveAccount: (provider: string, accountId: string) => setActiveAccount(provider, accountId),
}))
jest.mock("@/lib/subscription/core/account-lifecycle", () => ({
  setProviderDefaultAccount: (provider: string, accountId: string) =>
    setProviderDefaultAccount(provider, accountId),
}))

const getBuiltInProviderReadiness = jest.fn((..._args: unknown[]) => ({
  readiness: "configured" as string,
}))
jest.mock("@/components/settings/provider/provider-readiness", () => ({
  getBuiltInProviderReadiness: (...args: unknown[]) => getBuiltInProviderReadiness(...args),
}))

import { connectSubscriptionAccount, saveBuiltInProviderKey } from "./connect-provider"
import type { Account } from "@cognia/plugin-contract/types/subscription/index"
import type { UserProviderSettings } from "@cognia/provider-types/provider"

/** The vault's own shape: the identity lives on the credential, not the row. */
const ACCOUNT = {
  id: "acc-1",
  credential: { provider: "codex", email: "a@b.c", chatgptPlanType: "pro" },
} as unknown as Account

beforeEach(() => {
  jest.clearAllMocks()
  getBuiltInProviderReadiness.mockReturnValue({ readiness: "configured" })
})

describe("connectSubscriptionAccount", () => {
  it("writes all three pointers, because three consumers read three places", () => {
    // Dropping the last one is the bug this function exists to make
    // unrepeatable: `build-options` falls through to its literal "anthropic",
    // so a user who connected ChatGPT had their first run sent to Anthropic.
    const setDefaultProvider = jest.fn().mockResolvedValue(undefined)
    return connectSubscriptionAccount({ account: ACCOUNT, setDefaultProvider }).then(() => {
      expect(setActiveAccount).toHaveBeenCalledWith("codex", "acc-1")
      expect(setProviderDefaultAccount).toHaveBeenCalledWith("codex", "acc-1")
      expect(setDefaultProvider).toHaveBeenCalledWith("codex")
    })
  })

  it("returns the summary the caller shows, so it needs no second lookup", async () => {
    const summary = await connectSubscriptionAccount({
      account: ACCOUNT,
      setDefaultProvider: jest.fn().mockResolvedValue(undefined),
    })
    expect(summary.provider).toBe("codex")
    expect(summary.email).toBe("a@b.c")
  })

  it("propagates a failure rather than reporting a half-connected account", async () => {
    setProviderDefaultAccount.mockRejectedValueOnce(new Error("vault locked"))
    await expect(
      connectSubscriptionAccount({
        account: ACCOUNT,
        setDefaultProvider: jest.fn().mockResolvedValue(undefined),
      })
    ).rejects.toThrow("vault locked")
  })
})

describe("saveBuiltInProviderKey", () => {
  const deps = (stored?: Partial<UserProviderSettings>) => {
    const saved = jest.fn((..._write: unknown[]) => Promise.resolve())
    return {
      stored,
      saved,
      // The store works the patch out from the stored row; so does this.
      setProviderConfig: jest.fn(
        (id: string, patch: (row: UserProviderSettings | undefined) => unknown) =>
          saved(id, patch(stored as UserProviderSettings | undefined))
      ),
      setDefaultProvider: jest.fn().mockResolvedValue(undefined),
    }
  }

  it("writes the provider config before pushing the default", async () => {
    // `setDefaultProvider` pushes the sidecar env; doing it first pushes a null
    // key and restarts twice.
    const d = deps()
    const order: string[] = []
    d.saved.mockImplementation(async () => void order.push("config"))
    d.setDefaultProvider.mockImplementation(async () => void order.push("default"))

    await saveBuiltInProviderKey({
      draft: {
        providerId: "openai",
        apiKey: "sk-x",
        baseURL: "",
        requiresCredential: true,
        requiresBaseUrl: false,
      },
      ...d,
    })
    expect(order).toEqual(["config", "default"])
  })

  it("keeps the default when it is not this device's to move", async () => {
    const { setDefaultProvider: _shared, ...d } = deps()
    await expect(
      saveBuiltInProviderKey({
        draft: {
          providerId: "openai",
          apiKey: "sk-x",
          baseURL: "",
          requiresCredential: true,
          requiresBaseUrl: false,
        },
        ...d,
      })
    ).resolves.toEqual({ ok: true })
    expect(d.saved).toHaveBeenCalledWith("openai", { apiKey: "sk-x", enabled: true })
  })

  it("trims what it persists", async () => {
    const d = deps()
    await saveBuiltInProviderKey({
      draft: {
        providerId: "openai",
        apiKey: "  sk-x  ",
        baseURL: "",
        requiresCredential: true,
        requiresBaseUrl: false,
      },
      ...d,
    })
    expect(d.saved).toHaveBeenCalledWith("openai", { apiKey: "sk-x", enabled: true })
  })

  it("omits the fields the provider does not need", async () => {
    // A local server needs a base URL and no key; sending an empty `apiKey`
    // would make the readiness rules judge a field the provider never asked for.
    const d = deps()
    await saveBuiltInProviderKey({
      draft: {
        providerId: "ollama",
        apiKey: "",
        baseURL: "http://localhost:11434",
        requiresCredential: false,
        requiresBaseUrl: true,
      },
      ...d,
    })
    expect(d.saved).toHaveBeenCalledWith("ollama", {
      baseURL: "http://localhost:11434",
      enabled: true,
    })
  })

  it("refuses a draft the Settings page would call unconfigured, and writes nothing", async () => {
    // One opinion about what "enough" means per provider, not two.
    getBuiltInProviderReadiness.mockReturnValue({ readiness: "unconfigured" })
    const d = deps()
    const result = await saveBuiltInProviderKey({
      draft: {
        providerId: "openai",
        apiKey: "",
        baseURL: "",
        requiresCredential: true,
        requiresBaseUrl: false,
      },
      ...d,
    })
    expect(result).toEqual({ ok: false, reason: "incomplete" })
    expect(d.setProviderConfig).not.toHaveBeenCalled()
    expect(d.setDefaultProvider).not.toHaveBeenCalled()
  })

  it("refuses an address no request can be sent to", async () => {
    getBuiltInProviderReadiness.mockImplementation(
      jest.requireActual<typeof import("@cognia/provider-core/providers/readiness")>(
        "@cognia/provider-core/providers/readiness"
      ).getBuiltInProviderReadiness as never
    )
    const d = deps()
    const draft = {
      providerId: "ollama",
      apiKey: "",
      baseURL: "bad url",
      requiresCredential: false,
      requiresBaseUrl: true,
    }
    await expect(saveBuiltInProviderKey({ draft, ...d })).resolves.toEqual({
      ok: false,
      reason: "incomplete",
    })
    expect(d.setProviderConfig).not.toHaveBeenCalled()
    expect(d.setDefaultProvider).not.toHaveBeenCalled()
    await expect(
      saveBuiltInProviderKey({ draft: { ...draft, baseURL: "http://localhost:11434" }, ...d })
    ).resolves.toEqual({ ok: true })
  })

  it("counts what the stored row holds besides the form's fields", async () => {
    getBuiltInProviderReadiness.mockImplementation(
      jest.requireActual<typeof import("@cognia/provider-core/providers/readiness")>(
        "@cognia/provider-core/providers/readiness"
      ).getBuiltInProviderReadiness as never
    )
    const draft = {
      providerId: "openai",
      apiKey: "",
      baseURL: "",
      requiresCredential: true,
      requiresBaseUrl: true,
    }
    const stored = { apiKeys: ["fake-a", "fake-b"], apiKeyRotationEnabled: true }
    await expect(saveBuiltInProviderKey({ draft, ...deps(stored) })).resolves.toEqual({ ok: true })
    await expect(saveBuiltInProviderKey({ draft, ...deps() })).resolves.toMatchObject({ ok: false })
  })

  describe("over a row that has an address of its own", () => {
    const relayRow: Partial<UserProviderSettings> = {
      apiKey: "FAKE-RELAY",
      apiKeys: ["FAKE-RELAY", "FAKE-RELAY-2"],
      apiKeyRotationEnabled: true,
      baseURL: "https://relay.test/v1",
      customHeaders: { "X-Relay": "FAKE-TOKEN" },
      defaultModel: "claude-sonnet-5-5",
    }
    const draft = {
      providerId: "anthropic",
      apiKey: "FAKE-NEW",
      baseURL: "",
      requiresCredential: true,
      requiresBaseUrl: false,
    }
    const rowAfter = async (over: Partial<typeof draft>) => {
      const d = deps(relayRow)
      await saveBuiltInProviderKey({ draft: { ...draft, ...over }, ...d })
      return { ...relayRow, ...(d.saved.mock.calls[0]?.[1] as object) }
    }
    const vendorRow = {
      apiKey: "FAKE-NEW",
      baseURL: "",
      defaultModel: "claude-sonnet-5-5",
      enabled: true,
    }

    it("returns to the vendor when the form showed no address", async () => {
      expect(await rowAfter({})).toEqual(vendorRow)
    })

    it("goes where the form says, leaving behind what the old address held", async () => {
      expect(await rowAfter({ requiresBaseUrl: true })).toEqual(vendorRow)
      expect(await rowAfter({ requiresBaseUrl: true, baseURL: " https://b.test/v1 " })).toEqual({
        ...vendorRow,
        baseURL: "https://b.test/v1",
      })
    })

    it("keeps the headers and the pool while the server stays the same", async () => {
      expect(await rowAfter({ requiresBaseUrl: true, baseURL: "https://relay.test/v2" })).toEqual({
        ...relayRow,
        apiKey: "FAKE-NEW",
        baseURL: "https://relay.test/v2",
        enabled: true,
      })
    })
  })

  it("keeps an unfinished draft only when asked, without turning the provider on", async () => {
    getBuiltInProviderReadiness.mockReturnValue({ readiness: "unconfigured" })
    const d = deps()
    const draft = {
      providerId: "openai",
      apiKey: "",
      baseURL: "https://gateway.test/v1",
      requiresCredential: true,
      requiresBaseUrl: true,
    }
    await expect(
      saveBuiltInProviderKey({ draft, keepIncomplete: true, ...d })
    ).resolves.toMatchObject({ ok: false })
    expect(d.saved.mock.calls).toEqual([
      ["openai", { apiKey: "", baseURL: "https://gateway.test/v1" }],
    ])
    expect(d.setDefaultProvider).not.toHaveBeenCalled()
  })
})
