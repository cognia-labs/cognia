import { assertMcpWireConfig } from "./server-definition"
import type { McpServer } from "@cognia/agent-config-types"

import {
  McpDefinitionError,
  assertUniqueMcpNamespace,
  canRunMcpServer,
  fingerprintMcpDefinition,
  isMcpServerTrusted,
  isProjectedToAgent,
  isValidMcpClientMetadataUrl,
  isValidMcpNamespace,
  mcpPromptSlashCommand,
  mcpResourceMention,
  mcpResourceMentionPrefix,
  normalizeMcpNamespace,
  toMcpServerSummary,
  validateMcpDefinition,
} from "./server-definition"

const server = (over: Partial<McpServer> = {}): McpServer => ({
  id: "mcp_a",
  name: "github",
  displayName: "GitHub",
  transport: "stdio",
  config: { command: "npx", args: ["-y", "@modelcontextprotocol/server-github"] },
  enabled: false,
  schemaVersion: 1,
  revision: 1,
  credentialVersion: 0,
  origin: "manual",
  trust: { state: "pending" },
  createdAt: 1,
  updatedAt: 2,
  ...over,
})

describe("MCP server definitions", () => {
  it("validates and fingerprints portable per-tool policies and mirrors them", () => {
    const governed = server({ toolPermissionRules: [{ name: "publish", decision: "ask" }] })
    expect(fingerprintMcpDefinition(governed)).not.toBe(fingerprintMcpDefinition(server()))
    expect(toMcpServerSummary(governed).toolPermissionRules).toEqual(governed.toolPermissionRules)
    expect(fingerprintMcpDefinition(server({ disallowedToolPatterns: ["delete_*"] }))).not.toBe(
      fingerprintMcpDefinition(server())
    )
    expect(() =>
      validateMcpDefinition(server({ toolPermissionRules: [{ name: "", decision: "ask" }] }))
    ).toThrow()
  })

  it("formats chat @mention prefixes and /mcp__ slash commands matching mcp-chat", () => {
    const s = server({ id: "srv-1234567890", name: "GitHub.Prod" })
    expect(mcpResourceMentionPrefix(s)).toBe("github_prod-34567890:")
    expect(mcpResourceMention(s, "github://repo/README.md")).toBe(
      "@github_prod-34567890:github://repo/README.md"
    )
    expect(mcpPromptSlashCommand(s, "Review PR")).toBe("/mcp__github_prod__review_pr")
  })
  it("normalizes namespaces and rejects case-insensitive duplicates", () => {
    expect(normalizeMcpNamespace("  GitHub  ")).toBe("github")
    expect(() => assertUniqueMcpNamespace("GITHUB", [server()])).toThrow(McpDefinitionError)
  })

  it("validates transport-specific required fields", () => {
    expect(() => validateMcpDefinition(server({ config: { command: "" } }))).toThrow("command")
    expect(() =>
      validateMcpDefinition(server({ transport: "http", config: { url: "not a url" } }))
    ).toThrow("URL")
    expect(validateMcpDefinition(server()).name).toBe("github")
  })

  it("accepts only pattern-safe namespaces (the rule the editor and storage share)", () => {
    expect(isValidMcpNamespace("github-copy")).toBe(true)
    expect(isValidMcpNamespace("github copy")).toBe(false)
    expect(isValidMcpNamespace("a".repeat(129))).toBe(false)
    expect(() => validateMcpDefinition(server({ name: "github copy" }))).toThrow(McpDefinitionError)
  })

  it("rejects a stored CIMD URL that the OAuth flow would refuse, and treats empty as absent", () => {
    expect(isValidMcpClientMetadataUrl("https://app.example.com/oauth/client.json")).toBe(true)
    expect(isValidMcpClientMetadataUrl("https://app.example.com/")).toBe(false)
    expect(isValidMcpClientMetadataUrl("http://app.example.com/client.json")).toBe(false)
    const remote = (config: Record<string, unknown>) =>
      server({ transport: "http", config: { url: "https://mcp.example.com/mcp", ...config } })
    expect(() =>
      validateMcpDefinition(remote({ clientMetadataUrl: "http://app.example.com/client.json" }))
    ).toThrow("clientMetadataUrl")
    expect(() => validateMcpDefinition(remote({ scope: 42 }))).toThrow("scope")
    expect(validateMcpDefinition(remote({ clientMetadataUrl: "  " })).name).toBe("github")
    expect(
      validateMcpDefinition(remote({ clientMetadataUrl: "https://app.example.com/c.json" })).name
    ).toBe("github")
  })

  it("runs only enabled servers that are trusted or pre-governance legacy rows", () => {
    expect(canRunMcpServer({ enabled: true, trust: { state: "trusted" } } as McpServer)).toBe(true)
    expect(canRunMcpServer({ enabled: true, trust: undefined })).toBe(true)
    expect(canRunMcpServer({ enabled: true, trust: { state: "pending" } })).toBe(false)
    expect(canRunMcpServer({ enabled: true, trust: { state: "blocked" } })).toBe(false)
    expect(canRunMcpServer({ enabled: false, trust: { state: "legacy" } })).toBe(false)
    // Trust alone, for projections that do not depend on Cognia's own switch.
    expect(isMcpServerTrusted({ trust: { state: "legacy" } } as McpServer)).toBe(true)
    expect(isMcpServerTrusted({ trust: undefined })).toBe(true)
    expect(isMcpServerTrusted({ trust: { state: "pending" } } as McpServer)).toBe(false)
  })

  it("fingerprints executable shape without secret material", () => {
    const first = fingerprintMcpDefinition(
      server({ config: { command: "node", env: { TOKEN: { secretRef: "mcp/mcp_a/env/TOKEN" } } } })
    )
    const rotated = fingerprintMcpDefinition(
      server({
        credentialVersion: 9,
        config: { command: "node", env: { TOKEN: { secretRef: "mcp/mcp_a/env/TOKEN" } } },
      })
    )
    const changed = fingerprintMcpDefinition(server({ config: { command: "python" } }))
    expect(rotated).toBe(first)
    expect(changed).not.toBe(first)
    expect(first).not.toContain("TOKEN")
  })

  it("fingerprints normalized server-level deny rules", () => {
    const base = fingerprintMcpDefinition(server({ disallowedTools: undefined }))
    const empty = fingerprintMcpDefinition(server({ disallowedTools: [] }))
    const denied = fingerprintMcpDefinition(
      server({ disallowedTools: [" browser_run_code_unsafe ", "browser_evaluate"] })
    )
    const reordered = fingerprintMcpDefinition(
      server({ disallowedTools: ["browser_evaluate", "browser_run_code_unsafe"] })
    )

    expect(empty).toBe(base)
    expect(reordered).toBe(denied)
    expect(denied).not.toBe(base)
  })

  it("projects only redacted fields to mobile", () => {
    expect(
      toMcpServerSummary(
        server({ config: { command: "node", env: { TOKEN: { secretRef: "secret" } } } })
      )
    ).toEqual({
      id: "mcp_a",
      displayName: "GitHub",
      transport: "stdio",
      enabled: false,
      trustState: "pending",
      updatedAt: 2,
    })
  })
})

describe("resolved MCP send configs", () => {
  it("retains valid transport metadata and SDK tool policies", () => {
    const config = {
      type: "http",
      url: "https://example.test/mcp",
      headers: { Authorization: "fixture" },
      tools: [{ name: "read", permission_policy: "always_ask" }],
      timeout: 2000,
      alwaysLoad: true,
    }
    expect(() => assertMcpWireConfig(config)).not.toThrow()
    expect(config.tools).toEqual([{ name: "read", permission_policy: "always_ask" }])
    expect(() =>
      assertMcpWireConfig({
        type: "stdio",
        command: "node",
        args: ["server.js"],
        env: { MODE: "test" },
      })
    ).not.toThrow()
  })
  it("rejects unresolved secrets, missing transport fields and invalid tool policies", () => {
    for (const config of [
      { type: "stdio", command: "node", env: { TOKEN: { secretRef: "vault" } } },
      { type: "stdio", args: [] },
      {
        type: "http",
        url: "https://example.test",
        headers: { Authorization: { secretRef: "vault" } },
      },
      {
        type: "http",
        url: "https://example.test",
        tools: [{ name: "read", permission_policy: "anything" }],
      },
      { type: "sdk", name: "unserializable" },
    ])
      expect(() => assertMcpWireConfig(config)).toThrow(McpDefinitionError)
  })
})

describe("isProjectedToAgent", () => {
  it("projects only rows switched on for the agent and admitted by trust", () => {
    const on = { appsEnabled: { "claude-code": true } }
    expect(isProjectedToAgent(on, "claude-code")).toBe(true)
    expect(
      isProjectedToAgent({ ...on, trust: { state: "legacy" } } as McpServer, "claude-code")
    ).toBe(true)
    expect(
      isProjectedToAgent({ ...on, trust: { state: "pending" } } as McpServer, "claude-code")
    ).toBe(false)
    expect(
      isProjectedToAgent({ ...on, trust: { state: "blocked" } } as McpServer, "claude-code")
    ).toBe(false)
    expect(isProjectedToAgent(on, "cursor")).toBe(false)
    expect(isProjectedToAgent({ appsEnabled: { "claude-code": false } }, "claude-code")).toBe(false)
  })
})
