import { readFileSync } from "node:fs"
import { join } from "node:path"
import { validatePluginManifest } from "@cognia/plugin-sdk/manifest"
import { expandPluginSubscriptionProviders, type PluginManifest } from "@cognia/plugin-sdk"

const readManifest = () =>
  JSON.parse(readFileSync(join(__dirname, "../plugin.json"), "utf8")) as PluginManifest

test("the installable manifest validates and separates Volcengine Ark and BytePlus into distinct brand families", () => {
  const manifest = readManifest()
  const result = validatePluginManifest(manifest, { governanceMode: "warn" })
  expect(result.errors).toEqual([])
  expect(result.warnings).toEqual([])
  expect(manifest.capabilities).toEqual(["subscription-provider"])
  expect(manifest.permissions).toEqual([])
  expect(manifest.subscriptionProviders).toHaveLength(2)
  expect(
    manifest.subscriptionProviders?.map((entry) => ({ id: entry.id, icon: entry.icon }))
  ).toEqual([
    { id: "volcengine-ark-family", icon: "assets/icon.png" },
    { id: "byteplus-modelark-family", icon: "assets/byteplus.svg" },
  ])

  const expanded = manifest.subscriptionProviders!.flatMap((entry) =>
    expandPluginSubscriptionProviders(entry)
  )
  expect(expanded).toHaveLength(8)
  expect(new Set(expanded.map((provider) => provider.id)).size).toBe(8)
  for (const provider of expanded) {
    expect(provider.billingMode).toBe("subscription")
    expect(provider.relatedProviderIds).toEqual(["volcengine", "doubao"])
    expect(provider.usage).toEqual(
      expect.objectContaining({
        adapter: "volcengine-ark",
        product: expect.stringMatching(/^(agent-plan|coding-plan|agent-plan-team)$/),
      })
    )
    expect(provider.credentials?.extra?.map((f) => f.id)).toEqual(
      provider.id.includes("-team")
        ? ["accessKeyId", "secretAccessKey", "seatId"]
        : ["accessKeyId", "secretAccessKey"]
    )
    expect(provider.baseUrl).not.toMatch(/\/api\/v3\/?$/)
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

test("published plan endpoints and model lists match Agent Plan, Coding Plan, and BytePlus", () => {
  const providers = readManifest().subscriptionProviders!.flatMap((entry) =>
    expandPluginSubscriptionProviders(entry)
  )
  expect(providers.map((provider) => ({ id: provider.id, baseUrl: provider.baseUrl }))).toEqual([
    { id: "ark-agent-plan", baseUrl: "https://ark.cn-beijing.volces.com/api/plan/v3" },
    { id: "ark-agent-plan-anthropic", baseUrl: "https://ark.cn-beijing.volces.com/api/plan" },
    { id: "ark-coding-plan", baseUrl: "https://ark.cn-beijing.volces.com/api/coding/v3" },
    { id: "ark-coding-plan-anthropic", baseUrl: "https://ark.cn-beijing.volces.com/api/coding" },
    { id: "ark-agent-plan-team", baseUrl: "https://ark.cn-beijing.volces.com/api/plan/v3" },
    { id: "ark-agent-plan-team-anthropic", baseUrl: "https://ark.cn-beijing.volces.com/api/plan" },
    {
      id: "byteplus-coding-plan",
      baseUrl: "https://ark.ap-southeast.bytepluses.com/api/coding/v3",
    },
    {
      id: "byteplus-coding-plan-anthropic",
      baseUrl: "https://ark.ap-southeast.bytepluses.com/api/coding",
    },
  ])
  for (const provider of providers) {
    const ids = provider.models.map((model) => (typeof model === "string" ? model : model.id))
    expect(ids[0]).toBe("ark-code-latest")
    expect(ids).not.toContain("auto")
    if (provider.id.startsWith("ark-agent-plan")) {
      expect(ids).toContain("minimax-m4")
      expect(ids).toContain("doubao-seed-2.1-pro")
    } else if (provider.id.startsWith("ark-coding-plan")) {
      expect(ids).toContain("doubao-seed-2.1-pro")
      expect(ids).not.toContain("minimax-m4")
    } else if (provider.id.startsWith("byteplus-")) {
      expect(ids).toContain("dola-seed-2.0-pro")
      expect(provider.icon).toBe("assets/byteplus.svg")
      expect(provider.brandId).toBeUndefined()
    }
    expect(provider.protocol === "openai" ? provider.apiFlavor : undefined).toBe(
      provider.protocol === "openai" ? "chat" : undefined
    )
    expect(provider.modelApi).toBeUndefined()
  }
})
