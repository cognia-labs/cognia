import type { CustomProviderSettings, UserProviderSettings } from "@cognia/provider-types/provider"
import { isLocalProvider, isProviderUsable, resolveProviderState } from "./provider-state"

const row = (providerId: string, over: Partial<UserProviderSettings> = {}) =>
  ({ providerId, enabled: true, defaultModel: "", ...over }) as UserProviderSettings

const custom = (over: Partial<CustomProviderSettings>) =>
  ({ id: "mine", name: "Mine", enabled: true, ...over }) as CustomProviderSettings

describe("resolveProviderState", () => {
  const ready = () => "ready" as const

  it("puts what the settings say before what a check says", () => {
    const sources = {
      providerSettings: {
        openai: row("openai"),
        groq: row("groq", { enabled: false }),
        "gone-plugin:api": row("gone-plugin:api"),
      },
      customProviders: [custom({}), custom({ id: "off", enabled: false })],
    }
    expect(resolveProviderState("openai", sources, ready)).toBe("ready")
    expect(resolveProviderState("mine", sources, ready)).toBe("ready")
    expect(resolveProviderState("groq", sources, ready)).toBe("disabled")
    expect(resolveProviderState("off", sources, ready)).toBe("disabled")
    expect(resolveProviderState("gone-plugin:api", sources, ready)).toBe("missing")
    expect(resolveProviderState("removed-custom", sources, ready)).toBe("missing")
  })

  it("hands on the check's own answer for a provider that is on", () => {
    expect(resolveProviderState("openai", {}, () => "needs_setup")).toBe("needs_setup")
    expect(resolveProviderState("openai", {}, () => "unknown")).toBe("unknown")
  })

  it("lets a request go to a provider nobody could check", () => {
    expect(
      (["ready", "unknown", "needs_setup", "disabled", "missing"] as const).filter(isProviderUsable)
    ).toEqual(["ready", "unknown"])
  })
})

describe("isLocalProvider", () => {
  const at = (providerId: string, baseURL?: string) =>
    isLocalProvider(providerId, {
      providerSettings: { [providerId]: row(providerId, { baseURL }) },
    })
  const customAt = (baseURL?: string) =>
    isLocalProvider("mine", { customProviders: [custom({ baseURL })] })

  it("reads the address of a local engine, not its name", () => {
    expect(at("ollama")).toBe(true)
    expect(isLocalProvider("ollama", {})).toBe(true)
    expect(at("ollama", "http://192.168.1.20:11434")).toBe(true)
    expect(at("ollama", "http://gpu-box:11434")).toBe(true)
    expect(at("ollama", "https://ollama.example.com")).toBe(false)
    expect(at("ollama", "https://203.0.113.9:11434")).toBe(false)
  })

  it("counts a custom provider that runs on this machine", () => {
    expect(customAt("http://127.0.0.1:8000/v1")).toBe(true)
    expect(customAt("http://localhost:8000/v1")).toBe(true)
    expect(customAt("https://api.example.com/v1")).toBe(false)
    // Starts like a private address and is somebody's public host.
    expect(customAt("https://10.example.com/v1")).toBe(false)
  })

  it("never counts a cloud provider or a relay that forwards", () => {
    expect(at("openai", "http://127.0.0.1:9000/v1")).toBe(false)
    expect(at("cliproxyapi", "http://127.0.0.1:8317")).toBe(false)
  })

  it("does not call an address it cannot read local", () => {
    expect(customAt(undefined)).toBe(false)
    expect(customAt("not a url")).toBe(false)
    expect(isLocalProvider("nobody", {})).toBe(false)
  })
})
