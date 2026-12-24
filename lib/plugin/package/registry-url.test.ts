import { configuredPluginRegistryUrl, parsePluginRegistryUrl } from "./registry-url"

describe("parsePluginRegistryUrl", () => {
  it("accepts an HTTPS base URL and drops its trailing slash", () => {
    expect(parsePluginRegistryUrl(" https://plugins.example.com/api/v1/ ")).toBe(
      "https://plugins.example.com/api/v1"
    )
    expect(parsePluginRegistryUrl("https://plugins.example.com")).toBe(
      "https://plugins.example.com"
    )
  })

  it.each([
    undefined,
    "",
    "  ",
    "plugins.example.com",
    "http://plugins.example.com",
    "https://user:secret@plugins.example.com",
    "https://plugins.example.com?token=1",
    "https://plugins.example.com#a",
  ])("treats %p as no registry", (value) => {
    expect(parsePluginRegistryUrl(value)).toBeNull()
  })
})

describe("configuredPluginRegistryUrl", () => {
  const previous = process.env.NEXT_PUBLIC_COGNIA_PLUGIN_REGISTRY_URL
  afterEach(() => {
    if (previous === undefined) delete process.env.NEXT_PUBLIC_COGNIA_PLUGIN_REGISTRY_URL
    else process.env.NEXT_PUBLIC_COGNIA_PLUGIN_REGISTRY_URL = previous
  })

  // A default host would decide what code gets installed for whoever runs it.
  it("has no default", () => {
    delete process.env.NEXT_PUBLIC_COGNIA_PLUGIN_REGISTRY_URL
    expect(configuredPluginRegistryUrl()).toBeNull()
  })

  it("reads the registry the build names", () => {
    process.env.NEXT_PUBLIC_COGNIA_PLUGIN_REGISTRY_URL = "https://plugins.example.com/api/v1"
    expect(configuredPluginRegistryUrl()).toBe("https://plugins.example.com/api/v1")
  })
})
