const mockHost = jest.fn()
jest.mock("@/lib/plugin/core/transport", () => ({
  invokePluginHost: (...args: unknown[]) => mockHost(...args),
}))

import {
  canonicalizePaths,
  declareEndpoints,
  endpointTargetText,
  grantEndpoint,
  listEndpointGrants,
  removeEndpointGrant,
} from "./native"

beforeEach(() => mockHost.mockReset().mockResolvedValue(null))

describe("the native endpoint records", () => {
  it("sends one tagged request per operation", async () => {
    const endpoints = [
      { id: "tool", kind: "program" as const, label: "Tool", program: { macos: "tool" } },
    ]
    const binaries = [{ name: "tool", optional: true }]
    await declareEndpoints("demo", { endpoints, requires: { binaries } } as never)
    await declareEndpoints("demo", {})
    await listEndpointGrants()
    await listEndpointGrants("demo")
    await grantEndpoint({
      pluginId: "demo",
      declarationId: "tool",
      target: { kind: "program", entryPath: "/bin/tool" },
      replaces: "one",
    })
    expect(mockHost.mock.calls.map(([command, args]) => [command, args.request])).toEqual([
      ["plugin_endpoint_host", { op: "declare", pluginId: "demo", endpoints, binaries }],
      ["plugin_endpoint_host", { op: "declare", pluginId: "demo", endpoints: [], binaries: [] }],
      ["plugin_endpoint_host", { op: "grants" }],
      ["plugin_endpoint_host", { op: "grants", pluginId: "demo" }],
      [
        "plugin_endpoint_host",
        {
          op: "grant",
          pluginId: "demo",
          declarationId: "tool",
          target: { kind: "program", entryPath: "/bin/tool" },
          replaces: "one",
        },
      ],
    ])
  })

  it("does not ask for no paths, and hides what was removed", async () => {
    await expect(canonicalizePaths([])).resolves.toEqual([])
    expect(mockHost).not.toHaveBeenCalled()
    mockHost.mockResolvedValue({ id: "one" })
    await expect(removeEndpointGrant("demo", "one")).resolves.toBeUndefined()
  })

  it("names a target by its path or address", () => {
    expect(endpointTargetText({ kind: "program", entryPath: "/bin/tool" })).toBe("/bin/tool")
    expect(endpointTargetText({ kind: "http", origin: "http://127.0.0.1:1" })).toBe(
      "http://127.0.0.1:1"
    )
    expect(endpointTargetText({ kind: "mcp", url: "https://a.example/mcp" })).toBe(
      "https://a.example/mcp"
    )
  })
})
