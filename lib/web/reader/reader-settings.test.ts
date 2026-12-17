import {
  freshInstallWebReader,
  normalizeWebReaderSettings,
  readerPolicyFromSettings,
  resolveVendorReaderCredential,
  toReaderPolicy,
  WEB_READER_MIN_TIMEOUT_MS,
} from "./reader-settings"
import type { AppSettings } from "@cognia/agent-config-types"

describe("starting profiles", () => {
  it("fresh installs keep every remote recipient off", () => {
    const fresh = freshInstallWebReader()
    expect(fresh.externalFallback).toBe("off")
    expect(fresh.distillation).toBe("off")
    expect(fresh.readers.direct?.enabled).toBe(true)
    expect(fresh.readers.platform?.enabled).toBe(true)
    for (const id of ["fxtwitter", "jina", "tavily", "exa", "deepseek", "tinyfish"] as const) {
      expect(fresh.readers[id]?.enabled).toBe(false)
    }
  })
})

describe("normalizeWebReaderSettings", () => {
  it("gives an absent or malformed record the fresh profile", () => {
    for (const raw of [undefined, null, "x", []]) {
      const r = normalizeWebReaderSettings(raw)
      expect(r.source).toBe("fresh")
      expect(r.effective).toEqual(freshInstallWebReader())
    }
  })

  it("treats an explicit record as authoritative and fills unlisted readers as off", () => {
    const r = normalizeWebReaderSettings({
      version: 1,
      defaultReader: "tavily",
      readers: { tavily: { enabled: true, priority: 3 } },
      externalFallback: "configured",
      distillation: "best-effort",
      timeoutMs: 1,
      maxAttempts: 99,
    })
    expect(r.source).toBe("explicit")
    expect(r.effective.defaultReader).toBe("tavily")
    expect(r.effective.distillation).toBe("best-effort")
    expect(r.effective.readers.tavily).toEqual({ enabled: true, priority: 3 })
    expect(r.effective.readers.jina?.enabled).toBe(false)
    expect(r.effective.readers.direct?.enabled).toBe(true)
    expect(r.effective.timeoutMs).toBe(WEB_READER_MIN_TIMEOUT_MS)
    expect(r.effective.maxAttempts).toBe(3)
  })

  it("rejects unknown enum values instead of activating them", () => {
    const r = normalizeWebReaderSettings({
      version: 1,
      defaultReader: "carrier-pigeon",
      distillation: "always",
      externalFallback: "yes",
    })
    expect(r.effective.defaultReader).toBe("auto")
    expect(r.effective.distillation).toBe("off")
    expect(r.effective.externalFallback).toBe("off")
  })

  it("preserves an unknown future version verbatim but never activates it", () => {
    const future = { version: 2, magic: true }
    const r = normalizeWebReaderSettings(future)
    expect(r.source).toBe("unsupported-version")
    expect(r.preserved).toBe(future)
    expect(r.effective).toEqual(freshInstallWebReader())
  })
})

describe("toReaderPolicy", () => {
  it("orders external readers by priority and excludes the platform-class FxTwitter", () => {
    const settings = freshInstallWebReader()
    settings.readers.exa = { enabled: true, priority: 1 }
    settings.readers.jina = { enabled: true, priority: 5 }
    settings.readers.fxtwitter = { enabled: true, priority: 0 }
    const policy = toReaderPolicy(settings)
    expect(policy.externalOrder).toEqual(["exa", "jina"])
    expect(policy.enabled.has("fxtwitter")).toBe(true)
  })

  it("changes its revision whenever routing could change", () => {
    const a = toReaderPolicy(freshInstallWebReader())
    const settings = freshInstallWebReader()
    settings.distillation = "required"
    expect(toReaderPolicy(settings).revision).not.toBe(a.revision)
  })

  it("reads a settings snapshot without a reader profile as the fresh profile", () => {
    const policy = readerPolicyFromSettings({ webTools: { enabled: true } } as AppSettings)
    expect(policy).toEqual(toReaderPolicy(freshInstallWebReader()))
    expect(policy.enabled.has("jina")).toBe(false)
  })

  it("resolveVendorReaderCredential rotates round-robin only on advance:true and skips quarantined keys", async () => {
    const { recordKeyFailure, resetRotationState } = await import("@cognia/web-search/key-rotation")
    resetRotationState()
    const settings = {
      searchProviders: {
        tavily: {
          providerId: "tavily",
          apiKey: "",
          apiKeys: ["tvly-backup"],
          enabled: true,
          priority: 1,
        },
        exa: {
          providerId: "exa",
          apiKey: "exa-primary",
          apiKeys: ["exa-backup"],
          apiKeyRotationEnabled: true,
          apiKeyRotationStrategy: "round-robin",
          enabled: true,
          priority: 2,
        },
      },
    } as unknown as AppSettings
    expect(resolveVendorReaderCredential(settings, "tavily")).toBe("tvly-backup")
    // Pure availability probes do NOT advance round-robin cursor.
    expect(resolveVendorReaderCredential(settings, "exa")).toBe("exa-primary")
    expect(resolveVendorReaderCredential(settings, "exa")).toBe("exa-primary")
    // Actual reads pass `{ advance: true }` and cycle across the pool.
    expect(resolveVendorReaderCredential(settings, "exa", { advance: true })).toBe("exa-primary")
    expect(resolveVendorReaderCredential(settings, "exa", { advance: true })).toBe("exa-backup")
    expect(resolveVendorReaderCredential(settings, "exa", { advance: true })).toBe("exa-primary")
    // Quarantining primary immediately skips to backup.
    recordKeyFailure("exa", "exa-primary", "rate-limit", { cooldownMs: 60_000 })
    expect(resolveVendorReaderCredential(settings, "exa")).toBe("exa-backup")
    expect(resolveVendorReaderCredential(settings, "deepseek")).toBeUndefined()
    resetRotationState()
  })
})
