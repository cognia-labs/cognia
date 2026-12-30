/** @jest-environment node */

import {
  ACP_REGISTRY_URL,
  resetAcpRegistryCacheForTests,
  type AcpRegistryAgent,
} from "@cognia/agent-acp/registry"
import {
  discoverRegistryAgents,
  matchRegistryAgentToPresetId,
  normalizeRegistryPlatformKey,
} from "./registry-discovery"

function agent(overrides: Partial<AcpRegistryAgent> = {}): AcpRegistryAgent {
  return {
    id: "example-agent",
    name: "Example Agent",
    version: "1.2.3",
    description: "An agent",
    website: "https://example.test",
    distribution: {
      binary: {
        "darwin-aarch64": {
          archive: "https://example.test/agent-1.2.3.tar.gz",
          cmd: "./bin/agent",
        },
      },
    },
    ...overrides,
  }
}

function respondWith(agents: AcpRegistryAgent[]): typeof fetch {
  return (async () =>
    new Response(JSON.stringify({ version: "1.0.0", agents }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch
}

beforeEach(() => {
  resetAcpRegistryCacheForTests()
})

describe("discoverRegistryAgents", () => {
  const npx = agent({ id: "npx-only", distribution: { npx: { package: "@example/agent" } } })
  const uvx = agent({ id: "uvx-only", distribution: { uvx: { package: "example-agent" } } })

  it.each([
    // Tauri's spelling, Node's spelling, and a computer the archive is not for.
    ["macos-aarch64", [true, true, true]],
    ["darwin-arm64", [true, true, true]],
    ["linux-x64", [false, true, true]],
    // A phone runs no agent, so "nothing for this computer" would be wrong.
    ["android-aarch64", [null, null, null]],
    ["unknown-unknown", [null, null, null]],
  ])("says what %s can run", async (platformKey, expected) => {
    const result = await discoverRegistryAgents({
      platformKey,
      fetcher: respondWith([agent(), npx, uvx]),
    })
    expect(result.entries.map((entry) => entry.hasRelease)).toEqual(expected)
  })

  it("lists every entry with its preset and its own site", async () => {
    const result = await discoverRegistryAgents({
      platformKey: "darwin-arm64",
      fetcher: respondWith([
        agent({ id: "kimi-code" }),
        agent({ website: undefined, repository: "https://github.com/example/agent" }),
      ]),
    })
    expect(result).toMatchObject({ registryVersion: "1.0.0", sourceUrl: ACP_REGISTRY_URL })
    expect(result.entries).toMatchObject([
      { agent: { id: "kimi-code" }, presetId: "kimi", docsUrl: "https://example.test" },
      { presetId: null, docsUrl: "https://github.com/example/agent" },
    ])
  })

  it("propagates a fetch failure rather than showing an empty listing", async () => {
    const failing = (async () => {
      throw new Error("network down")
    }) as unknown as typeof fetch

    // An empty listing and an unreachable registry look identical to a user.
    await expect(
      discoverRegistryAgents({ platformKey: "darwin-arm64", fetcher: failing })
    ).rejects.toThrow()
  })
})

describe("normalizeRegistryPlatformKey and preset matching", () => {
  it("normalizes Tauri and Node platform strings to ACP Registry triples", () => {
    expect(normalizeRegistryPlatformKey("macos-aarch64")).toBe("darwin-aarch64")
    expect(normalizeRegistryPlatformKey("darwin-arm64")).toBe("darwin-aarch64")
    expect(normalizeRegistryPlatformKey("linux-x64")).toBe("linux-x86_64")
    expect(normalizeRegistryPlatformKey("win32-x64")).toBe("windows-x86_64")
    expect(normalizeRegistryPlatformKey("darwin-aarch64")).toBe("darwin-aarch64")
  })

  it("matches official ACP Registry entries to shipped Cognia presets", () => {
    expect(matchRegistryAgentToPresetId("minimax-code")).toBe("minimax-code")
    expect(matchRegistryAgentToPresetId("codebuddy-code")).toBe("codebuddy")
    expect(matchRegistryAgentToPresetId("kimi-code")).toBe("kimi")
    expect(matchRegistryAgentToPresetId("muse-code")).toBe("muse")
    expect(matchRegistryAgentToPresetId("glm-acp-agent")).toBe("glm-acp")
    expect(matchRegistryAgentToPresetId("qoder")).toBe("qoder")
    expect(matchRegistryAgentToPresetId("qwen-code")).toBe("qwen-code")
    expect(matchRegistryAgentToPresetId("unknown-third-party-agent")).toBeNull()
  })
})
