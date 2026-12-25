import type { McpServer } from "@cognia/agent-config-types"

import { evaluateMcpPolicy, validateMcpRemoteEgress } from "./policy"

const server = (trust: "legacy" | "pending" | "trusted" | "blocked"): McpServer =>
  ({
    id: "mcp_a",
    name: "a",
    transport: "stdio",
    config: { command: "node" },
    enabled: true,
    trust: { state: trust },
    createdAt: 1,
    updatedAt: 1,
  }) as McpServer

describe("MCP policy", () => {
  it("keeps legacy definitions compatible but blocks pending non-interactive execution", () => {
    expect(
      evaluateMcpPolicy({ server: server("legacy"), surface: "chat", interactive: false })
    ).toMatchObject({ decision: "allow" })
    expect(
      evaluateMcpPolicy({ server: server("pending"), surface: "workflow", interactive: false })
    ).toMatchObject({ decision: "deny" })
    expect(
      evaluateMcpPolicy({ server: server("pending"), surface: "settings", interactive: true })
    ).toMatchObject({ decision: "ask" })
  })

  it("honors fingerprint-scoped non-interactive grants", () => {
    expect(
      evaluateMcpPolicy({
        server: server("pending"),
        surface: "workflow",
        interactive: false,
        grant: { serverId: "mcp_a", fingerprint: "fp", tools: ["read"] },
        fingerprint: "fp",
        toolName: "read",
      })
    ).toMatchObject({ decision: "allow" })
  })

  it("lets only the origin the user confirmed be private", () => {
    const origin = "http://127.0.0.1:7001"
    expect(validateMcpRemoteEgress(`${origin}/mcp`, false, origin).href).toBe(`${origin}/mcp`)
    expect(() => validateMcpRemoteEgress("http://127.0.0.1:7002/mcp", false, origin)).toThrow()
    expect(() => validateMcpRemoteEgress("https://127.0.0.1:7001/mcp", false, origin)).toThrow(
      "private"
    )
  })

  it("requires HTTPS and blocks private/reserved destinations by default", () => {
    expect(() => validateMcpRemoteEgress("http://example.com/mcp", false)).toThrow("HTTPS")
    for (const url of [
      "https://127.0.0.1/mcp",
      "https://169.254.169.254/latest/meta-data",
      "https://10.0.0.2/mcp",
      "https://[::1]/mcp",
      "https://[::ffff:7f00:1]/mcp",
      "https://service.local/mcp",
      "https://192.0.2.10/mcp",
      "https://198.18.0.1/mcp",
      "https://198.51.100.20/mcp",
      "https://203.0.113.2/mcp",
    ]) {
      expect(() => validateMcpRemoteEgress(url, false)).toThrow("private")
    }
    expect(validateMcpRemoteEgress("https://example.com/mcp", false).href).toBe(
      "https://example.com/mcp"
    )
    // Public domains starting with IPv6 ULA/multicast hex prefixes must NOT be misclassified.
    for (const url of [
      "https://ffmpeg.org/mcp",
      "https://fdic.gov/mcp",
      "https://fc2.com/mcp",
      "https://fe80.example.com/mcp",
    ]) {
      expect(validateMcpRemoteEgress(url, false).href).toBe(url)
    }
    // Actual IPv6 ULA/link-local/multicast literals remain blocked.
    for (const url of [
      "https://[fc00::1]/mcp",
      "https://[fd12::1]/mcp",
      "https://[fe80::1]/mcp",
      "https://[ff02::1]/mcp",
      "https://[64:ff9b::127.0.0.1]/mcp",
      "https://[100::1]/mcp",
      "https://localhost./mcp",
    ]) {
      expect(() => validateMcpRemoteEgress(url, false)).toThrow("private")
    }
  })

  it("allows an explicitly reviewed private-network exception only over http(s)", () => {
    expect(validateMcpRemoteEgress("http://127.0.0.1:8787/mcp", true).hostname).toBe("127.0.0.1")
    expect(() => validateMcpRemoteEgress("ftp://127.0.0.1/mcp", true)).toThrow("HTTP(S)")
    expect(() => validateMcpRemoteEgress("file://localhost/etc/passwd", true)).toThrow("HTTP(S)")
  })
})
