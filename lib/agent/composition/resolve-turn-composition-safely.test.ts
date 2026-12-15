const mockResolve = jest.fn()
const mockHostPresentations = jest.fn()
jest.mock("@/lib/ai/code-mode/host-capability", () => ({
  readCodeHostToolPresentations: () => mockHostPresentations(),
}))
jest.mock("@/lib/agent/composition/resolve-turn-composition", () => ({
  resolveTurnComposition: (...args: unknown[]) => mockResolve(...args),
  toolSurfaceFromNames: (names: string[]) =>
    names.map((name) => ({ name, schema: null, visibility: "native" })),
}))

import { resolveTurnCompositionSafely } from "./resolve-turn-composition-safely"

beforeEach(() => mockResolve.mockReset())

describe("resolveTurnCompositionSafely", () => {
  it("passes the session, prompt, tools and fingerprint through", async () => {
    mockResolve.mockResolvedValue({ presetId: "standard" })
    await resolveTurnCompositionSafely({
      sessionId: "s1",
      prompt: { systemPrompt: "sys", appendSystemPrompt: "tail" },
      toolNames: ["read", "grep"],
      executionFingerprint: "fp_1",
    })
    expect(mockResolve).toHaveBeenCalledWith({
      sessionId: "s1",
      prompt: { systemPrompt: "sys", appendSystemPrompt: "tail" },
      tools: [
        { name: "read", schema: null, visibility: "native" },
        { name: "grep", schema: null, visibility: "native" },
      ],
      executionFingerprint: "fp_1",
      selection: undefined,
      supportedToolPresentations: expect.any(Function),
    })
  })

  // CM-01: the send path must hand the resolver the execution Host's answer,
  // or a Code / Both selection reaches the sidecar as `native`.
  it("hands the resolver the execution Host query", async () => {
    mockResolve.mockResolvedValue({ presetId: "standard" })
    mockHostPresentations.mockResolvedValue({
      presentations: ["native", "code", "both"],
      unavailableReason: null,
    })
    await resolveTurnCompositionSafely({ sessionId: "s1" })
    const query = mockResolve.mock.calls[0][0].supportedToolPresentations as () => Promise<string[]>
    await expect(query()).resolves.toEqual(["native", "code", "both"])
  })

  it("prefers an injected Host query", async () => {
    mockResolve.mockResolvedValue({ presetId: "standard" })
    const injected = jest.fn()
    await resolveTurnCompositionSafely({ hostToolPresentations: injected })
    expect(mockResolve).toHaveBeenCalledWith(
      expect.objectContaining({ supportedToolPresentations: injected })
    )
  })

  // The seam that stops an IM turn composing from the desktop's localStorage:
  // without a forwarded selection `resolveTurnComposition` reads the session
  // store, which for a connector turn is a value nobody chose.
  it("forwards a pre-resolved selection instead of letting the store decide", async () => {
    mockResolve.mockResolvedValue({ presetId: "standard" })
    const selection = {
      presetId: "standard",
      orchestration: "team" as const,
      orchestrationRef: "team-1",
      engagement: "background" as const,
      autonomy: "suggest" as const,
    }
    await resolveTurnCompositionSafely({ sessionId: "s1", selection })
    expect(mockResolve).toHaveBeenCalledWith(expect.objectContaining({ selection }))
  })

  it("returns the resolved composition", async () => {
    mockResolve.mockResolvedValue({ presetId: "minimal" })
    await expect(resolveTurnCompositionSafely({})).resolves.toEqual({ presetId: "minimal" })
  })

  // The send path never fails over spec stamping, and an absent composition
  // means the sidecar keeps the native surface it always had — the safe
  // direction, not a surface nobody authorised.
  it("degrades to undefined rather than failing the send", async () => {
    mockResolve.mockRejectedValue(new Error("digest failed"))
    await expect(resolveTurnCompositionSafely({ sessionId: "s1" })).resolves.toBeUndefined()
  })

  it("treats a missing tool list as an empty surface", async () => {
    mockResolve.mockResolvedValue({ presetId: "standard" })
    await resolveTurnCompositionSafely({})
    expect(mockResolve).toHaveBeenCalledWith(expect.objectContaining({ tools: [] }))
  })
})

it("includes offered plugin schemas and MCP tools without passing server configuration", async () => {
  const manifest = {
    name: "graph",
    pluginId: "p",
    description: "plot",
    jsonSchema: { type: "object" },
  }
  const surface = {
    pluginTools: [manifest],
    mcpServers: { search: { command: "private-command" } },
    mcpToolAllowlist: { search: ["query"] },
    mcpCachedTools: {
      search: [{ name: "query", inputSchema: { type: "string" } }, { name: "other" }],
    },
  }
  await resolveTurnCompositionSafely({ surface })
  const { tools } = mockResolve.mock.calls[0][0]
  expect(tools).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: "graph", schema: manifest.jsonSchema }),
      expect.objectContaining({ name: "mcp__search__query", schema: { type: "string" } }),
    ])
  )
  expect(JSON.stringify(tools)).not.toMatch(/private-command|__other/)
})

it("stamps the same Host reason that downgraded Code to native", async () => {
  mockHostPresentations.mockResolvedValueOnce({
    presentations: ["native"],
    unavailableReason: "unreachable",
  })
  mockResolve.mockImplementationOnce(async (input) => {
    await input.supportedToolPresentations()
    return {
      toolPresentation: "native",
      warnings: [{ reason: "presentation-unavailable", applied: "native", requested: "code" }],
    }
  })
  const resolved = await resolveTurnCompositionSafely({})
  expect(resolved?.warnings[0]).toMatchObject({ codeUnavailableReason: "unreachable" })
})
