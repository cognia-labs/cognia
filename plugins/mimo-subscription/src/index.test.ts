import { readFileSync } from "node:fs"
import { join } from "node:path"
import { validatePluginManifest } from "@cognia/plugin-sdk/manifest"
import { expandPluginSubscriptionProviders, type PluginManifest } from "@cognia/plugin-sdk"

const readManifest = () =>
  JSON.parse(readFileSync(join(__dirname, "../plugin.json"), "utf8")) as PluginManifest

test("the installable manifest validates and isolates subscription accounts", () => {
  const manifest = readManifest()
  const result = validatePluginManifest(manifest, { governanceMode: "warn" })
  expect(result.errors).toEqual([])
  expect(result.warnings).toEqual([])
  expect(manifest.capabilities).toEqual(["subscription-provider"])
  expect(manifest.permissions).toEqual([])
  expect(manifest.subscriptionProviders).toHaveLength(1)

  const expanded = manifest.subscriptionProviders!.flatMap((entry) =>
    expandPluginSubscriptionProviders(entry)
  )
  expect(expanded).toHaveLength(6)
  expect(new Set(expanded.map((provider) => provider.id)).size).toBe(6)
  for (const provider of expanded) {
    expect(provider.billingMode).toBe("subscription")
    expect(provider.brandId).toBe("xiaomi-mimo")
    expect(provider.icon).toBe("assets/icon.png")
    expect(provider.brandColor).toBe("#ff6900")
    expect(provider.relatedProviderIds).toEqual(["xiaomi-mimo", "xiaomi-mimo-anthropic"])
    expect(provider.usage).toMatchObject({
      request: {
        method: "GET",
        useBaseUrlOrigin: true,
        path: "/v1/platform/token_plan",
      },
    })
    expect(provider).not.toHaveProperty("apiKey")
    expect(provider).not.toHaveProperty("headers")
  }
  expect(manifest.runtimeCompatibility?.browser?.availability).toBe("blocked")
  expect(manifest.runtimeCompatibility?.mobile?.availability).toBe("blocked")
  expect(manifest.runtimeCompatibility?.tauri?.availability).toBe("supported")
})

test("the module exactly matches the install manifest and delegates lifecycle to the host", async () => {
  const plugin = await import("./index")
  expect(plugin.manifest).toEqual(readManifest())
  expect(plugin.default.manifest).toEqual(readManifest())
  await expect(Promise.resolve(plugin.default.activate({} as never))).resolves.toBeUndefined()
})

test("published regional endpoints and fallback models stay isolated from standard API entries", () => {
  const providers = readManifest().subscriptionProviders!.flatMap((entry) =>
    expandPluginSubscriptionProviders(entry)
  )
  expect(providers.map((provider) => provider.baseUrl)).toEqual([
    "https://token-plan-cn.xiaomimimo.com/v1",
    "https://token-plan-cn.xiaomimimo.com/anthropic",
    "https://token-plan-sgp.xiaomimimo.com/v1",
    "https://token-plan-sgp.xiaomimimo.com/anthropic",
    "https://token-plan-ams.xiaomimimo.com/v1",
    "https://token-plan-ams.xiaomimimo.com/anthropic",
  ])
  for (const provider of providers) {
    expect(provider.baseUrl).not.toContain("api.xiaomimimo.com")
    expect(provider.models.map((model) => (typeof model === "string" ? model : model.id))).toEqual([
      "mimo-v2.6-pro",
      "mimo-v2.6-flash",
      "mimo-v2.6-pro-ultraspeed",
    ])
    expect(provider.protocol === "openai" ? provider.apiFlavor : undefined).toBe(
      provider.protocol === "openai" ? "chat" : undefined
    )
    expect(provider.modelApi).toBeUndefined()
  }
})
