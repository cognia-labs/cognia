import type { McpServer } from "@cognia/agent-config-types"

import { PersonalCredentialRefusedError } from "@/lib/execution/personal-credential"
import { callMcpToolViaSidecar, discoverMcpServerViaSidecar } from "./discovery"
import { fingerprintMcpDefinition } from "./server-definition"

describe("sidecar MCP discovery wrapper", () => {
  const trustedServer: McpServer = {
    id: "srv-1",
    name: "docs",
    transport: "http",
    config: { url: "https://mcp.example/rpc", headers: { authorization: { secretRef: "token" } } },
    enabled: true,
    trust: { state: "trusted" },
    createdAt: 1,
    updatedAt: 1,
  }

  it("resolves secrets only before the ephemeral sidecar request and writes content-free audit", async () => {
    const requests: unknown[] = []
    const audits: unknown[] = []
    const result = await discoverMcpServerViaSidecar(trustedServer, undefined, {
      now: (() => {
        const values = [100, 108]
        return () => values.shift() ?? 108
      })(),
      resolveSecrets: async () => ({
        url: "https://mcp.example/rpc",
        headers: { authorization: "Bearer ephemeral" },
      }),
      requestResult: async (request) => {
        requests.push(request)
        return {
          ok: true,
          toolCount: 1,
          tools: [{ name: "search" }],
          resources: [],
          prompts: [],
          durationMs: 8,
        }
      },
      appendAudit: async (draft) => {
        audits.push(draft)
        return { id: "audit", ...draft }
      },
    })

    expect(result.ok).toBe(true)
    expect(requests).toEqual([
      expect.objectContaining({
        operation: "mcp-discover",
        mcpServer: expect.objectContaining({
          id: "srv-1",
          config: expect.objectContaining({
            headers: { authorization: "Bearer ephemeral" },
          }),
        }),
      }),
    ])
    await Promise.resolve()
    expect(JSON.stringify(audits)).not.toContain("ephemeral")
    expect(audits).toEqual([
      expect.objectContaining({ serverId: "srv-1", phase: "discover", allowed: true }),
    ])
  })

  it("fails closed before resolution or dispatch for pending trust", async () => {
    const requestResult = jest.fn()
    const resolveSecrets = jest.fn()
    const appendAudit = jest.fn(async (draft) => ({ id: "audit", ...draft }))
    const result = await discoverMcpServerViaSidecar(
      { ...trustedServer, trust: { state: "pending" } },
      undefined,
      { requestResult, resolveSecrets, appendAudit, now: () => 100 }
    )

    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("pending") })
    expect(requestResult).not.toHaveBeenCalled()
    expect(resolveSecrets).not.toHaveBeenCalled()
    expect(appendAudit).toHaveBeenCalledWith(
      expect.objectContaining({ allowed: false, decision: "deny", errorCode: "policy-denied" })
    )
  })

  // M07: a test used to send the saved config alone, so a server that only has
  // an OAuth sign-in failed its test and then worked in a chat.
  it("signs in the way a real call does, under the caller's own proof", async () => {
    const requestResult = jest.fn(async (_request: unknown) => ({ ok: true, toolCount: 0 }))
    const resolveCredential = jest.fn(async (server: McpServer) => ({
      server: { ...server, config: { ...server.config, headers: { Authorization: "Bearer o" } } },
    }))
    const resolveSecrets = jest.fn(async (config: Record<string, unknown>) => config)
    const credentialContext = { sessionId: "s", executionRunId: "r" }
    await discoverMcpServerViaSidecar(trustedServer, undefined, {
      credentialContext,
      resolveCredential,
      resolveSecrets,
      requestResult,
      appendAudit: async (draft) => ({ id: "audit", ...draft }),
    })
    expect(resolveCredential).toHaveBeenCalledWith(trustedServer, { credentialContext })
    expect(requestResult).toHaveBeenCalledWith(
      expect.objectContaining({
        mcpServer: expect.objectContaining({
          config: expect.objectContaining({ headers: { Authorization: "Bearer o" } }),
        }),
      }),
      undefined
    )
  })

  it("says so when the sign-in may not be used, and sends nothing", async () => {
    const requestResult = jest.fn()
    const appendAudit = jest.fn(async (draft) => ({ id: "audit", ...draft }))
    const result = await discoverMcpServerViaSidecar(trustedServer, undefined, {
      resolveCredential: async () => {
        throw new PersonalCredentialRefusedError({
          ok: false,
          source: "mcp-oauth",
          reason: "missing-identity",
        })
      },
      requestResult,
      appendAudit,
    })
    expect(result).toMatchObject({ ok: false, refusal: "identity-refused" })
    expect(requestResult).not.toHaveBeenCalled()
    expect(appendAudit).toHaveBeenCalledWith(
      expect.objectContaining({ allowed: false, errorCode: "identity-refused" })
    )
  })

  it("invokes stdio MCP tools through the sidecar mcp-call-tool feature call (A3)", async () => {
    const requestResult = jest.fn(async () => ({
      isError: false,
      content: [{ type: "text", text: "ok" }],
      structuredContent: { items: [{ id: "1" }] },
    }))
    const resolveSecrets = jest.fn(async (cfg: Record<string, unknown>) => cfg)
    const appendAudit = jest.fn(async (draft) => ({ id: "audit", ...draft }))
    const res = await callMcpToolViaSidecar(
      trustedServer,
      "list-events",
      { calendarId: "primary" },
      { surface: "workflow", interactive: false },
      { requestResult, resolveSecrets, appendAudit, now: () => 200 }
    )
    expect(res).toEqual({
      isError: false,
      content: [{ type: "text", text: "ok" }],
      structuredContent: { items: [{ id: "1" }] },
    })
    expect(requestResult).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: "mcp-call-tool",
        mcpToolName: "list-events",
        mcpToolArgs: { calendarId: "primary" },
      }),
      undefined
    )
  })

  it("enforces per-tool deny/ask rules, honors pending grants, forwards timeoutMs, and supports skipAudit (Wave 6 #1/#8/#9)", async () => {
    const requestResult = jest.fn(async () => ({
      isError: false,
      content: [{ type: "text", text: "ok" }],
    }))
    const resolveSecrets = jest.fn(async (cfg: Record<string, unknown>) => cfg)
    const appendAudit = jest.fn(async (draft) => ({ id: "audit", ...draft }))

    // Per-tool deny rule blocks even on a trusted server.
    const deniedServer = {
      ...trustedServer,
      toolPermissionRules: [{ name: "send-mail", decision: "deny" as const }],
    }
    await expect(
      callMcpToolViaSidecar(
        deniedServer,
        "send-mail",
        {},
        { surface: "workflow", interactive: false },
        { requestResult, resolveSecrets, appendAudit, now: () => 300 }
      )
    ).rejects.toThrow(/denied/)
    expect(requestResult).not.toHaveBeenCalled()

    // Non-interactive ask rule is refused on workflow surface.
    const askServer = {
      ...trustedServer,
      toolPermissionRules: [{ name: "send-mail", decision: "ask" as const }],
    }
    await expect(
      callMcpToolViaSidecar(
        askServer,
        "send-mail",
        {},
        { surface: "workflow", interactive: false },
        { requestResult, resolveSecrets, appendAudit, now: () => 300 }
      )
    ).rejects.toThrow(/requires approval/)

    // Valid fingerprint grant allows pending server and forwards timeoutMs + skipAudit.
    const pendingServer = { ...trustedServer, trust: { state: "pending" as const } }
    const grant = {
      serverId: pendingServer.id,
      fingerprint: fingerprintMcpDefinition(pendingServer),
      grantedAt: 100,
      expiresAt: 10_000,
    }
    appendAudit.mockClear()
    await callMcpToolViaSidecar(
      pendingServer,
      "list-events",
      {},
      {
        surface: "workflow",
        interactive: false,
        grant,
        timeoutMs: 42_000,
        skipAudit: true,
      },
      { requestResult, resolveSecrets, appendAudit, now: () => 300 }
    )
    expect(requestResult).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: "mcp-call-tool",
        mcpServer: expect.objectContaining({
          config: expect.objectContaining({ timeout: 42_000 }),
        }),
      }),
      undefined
    )
    expect(appendAudit).not.toHaveBeenCalled()
  })

  it("rejects pre-aborted signals and non-positive timeoutMs without invoking sidecar (Wave 7 #1c/#7)", async () => {
    const requestResult = jest.fn()
    const resolveSecrets = jest.fn(async (cfg: Record<string, unknown>) => cfg)
    const ac = new AbortController()
    ac.abort()
    await expect(
      callMcpToolViaSidecar(
        trustedServer,
        "list-events",
        {},
        { abortSignal: ac.signal, skipAudit: true },
        { requestResult, resolveSecrets }
      )
    ).rejects.toThrow(/aborted/i)
    await expect(
      callMcpToolViaSidecar(
        trustedServer,
        "list-events",
        {},
        { timeoutMs: 0, skipAudit: true },
        { requestResult, resolveSecrets }
      )
    ).rejects.toThrow(/timed out/i)
    expect(requestResult).not.toHaveBeenCalled()
  })
})
