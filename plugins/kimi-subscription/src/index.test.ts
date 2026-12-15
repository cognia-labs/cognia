import { readFileSync } from "node:fs"
import { join } from "node:path"
import { validatePluginManifest } from "@cognia/plugin-sdk/manifest"
import { expandPluginSubscriptionProviders, type PluginManifest } from "@cognia/plugin-sdk"

const readManifest = () =>
  JSON.parse(readFileSync(join(__dirname, "../plugin.json"), "utf8")) as PluginManifest

// Registration through the host bridge, the model pickers and host-version
// compatibility are pinned by lib/plugin/core/kimi-subscription-plugin.test.ts.

test("the shipped manifest passes the installer validator without warnings", () => {
  const result = validatePluginManifest(readManifest(), { governanceMode: "warn" })
  expect(result.errors).toEqual([])
  expect(result.warnings).toEqual([])
  expect(result.valid).toBe(true)
})

test("the example uses a multi-variant subscription family, stable defaults, and no secret permissions", () => {
  const manifest = readManifest()
  expect(manifest.capabilities).toEqual(["subscription-provider"])
  expect(manifest.permissions).toEqual([])
  expect(manifest.subscriptionProviders).toHaveLength(1)

  const expanded = manifest.subscriptionProviders!.flatMap((entry) =>
    expandPluginSubscriptionProviders(entry)
  )
  expect(expanded).toHaveLength(4)
  expect(expanded[0]).toMatchObject({
    id: "kimi-code",
    groupLocalId: "kimi-code-family",
    protocol: "openai",
    apiFlavor: "chat",
    icon: "assets/icon.png",
    brandColor: "#1783ff",
    modelApi: { list: true, retrieve: false },
    baseUrl: "https://api.kimi.com/coding/v1",
    apiKeyUrl: "https://www.kimi.com/code/console",
    usageUrl: "https://www.kimi.com/code/console",
  })
  expect(expanded[0].models.map((model) => (typeof model === "string" ? model : model.id))).toEqual(
    ["kimi-for-coding", "k3-256k", "k3", "kimi-for-coding-highspeed"]
  )
  expect(expanded[0]).not.toHaveProperty("headers")
  expect(expanded[0]).not.toHaveProperty("apiKey")
  expect(expanded[1]).toMatchObject({
    id: "kimi-code-anthropic",
    protocol: "anthropic",
    baseUrl: "https://api.kimi.com/coding/",
    modelApi: { list: true, retrieve: false },
    models: expanded[0].models,
  })
})

test("the module and installed JSON have identical contributions", async () => {
  const pluginModule = await import("./index")
  expect(pluginModule.manifest).toEqual(readManifest())
  expect(pluginModule.default.manifest).toEqual(readManifest())
  await expect(Promise.resolve(pluginModule.default.activate({} as never))).resolves.toBeUndefined()
})

test("Kimi entries identify subscription billing and declare pure usage parser with region-specific hosts", () => {
  const expanded = (readManifest().subscriptionProviders ?? []).flatMap((entry) =>
    expandPluginSubscriptionProviders(entry)
  )
  for (const provider of expanded) {
    expect(provider.billingMode).toBe("subscription")
    expect(provider.brandId).toBe("kimi")
    expect(provider.icon).toBe("assets/icon.png")
    expect(provider.relatedProviderIds).toEqual(["moonshot"])
    expect(provider.usage).toMatchObject({
      request: { path: "/coding/v1/usages", useBaseUrlOrigin: true },
      parser: { entry: "dist/usage-parser.js", export: "parseUsage" },
    })
  }
})
