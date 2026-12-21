import {
  evaluatePluginBinaryTrust,
  isBinaryInsidePluginDir,
  type BinaryTrustPolicyDeps,
} from "./binary-trust-policy"

function makeDeps(overrides: Partial<BinaryTrustPolicyDeps> = {}): BinaryTrustPolicyDeps {
  return {
    findApprovedBinary: jest.fn(async () => undefined),
    hashBinary: jest.fn(async () => "abc123"),
    appendAudit: jest.fn(async () => undefined),
    now: () => 1_700_000_000_000,
    ...overrides,
  }
}

describe("binary-trust-policy", () => {
  it("detects binary containment across slash styles and case", () => {
    expect(isBinaryInsidePluginDir("/plugins/p/bin/tool", "/plugins/p")).toBe(true)
    expect(isBinaryInsidePluginDir("C:\\Plugins\\P\\bin\\tool.exe", "c:/plugins/p/")).toBe(true)
    expect(isBinaryInsidePluginDir("/plugins/p", "/plugins/p")).toBe(false)
    expect(isBinaryInsidePluginDir("/plugins/p2/bin/tool", "/plugins/p")).toBe(false)
  })

  it("allows silently when binary is inside, approved, and SHA-256 matches", async () => {
    const deps = makeDeps({
      findApprovedBinary: jest.fn(async () => ({
        id: "a1",
        pluginId: "p",
        binaryPath: "/plugins/p/bin/tool",
        sha256: "abc123",
        approvedAt: 1,
      })),
    })
    const res = await evaluatePluginBinaryTrust(
      { pluginId: "p", binaryPath: "/plugins/p/bin/tool", pluginPath: "/plugins/p" },
      deps,
      { auditPrefix: "cli", outsideDirReason: "Outside." }
    )
    expect(res.allowed).toBe(true)
    expect(res.requiresPrompt).toBe(false)
    expect(deps.appendAudit).toHaveBeenCalledTimes(1)
  })

  it("prompts on hash mismatch and honors dev override only when explicitly configured", async () => {
    const deps = makeDeps({
      findApprovedBinary: jest.fn(async () => ({
        id: "a1",
        pluginId: "p",
        binaryPath: "/plugins/p/bin/lsp",
        sha256: "expected",
        approvedAt: 1,
      })),
      hashBinary: jest.fn(async () => "actual"),
    })
    const res = await evaluatePluginBinaryTrust(
      { pluginId: "p", binaryPath: "/plugins/p/bin/lsp", pluginPath: "/plugins/p" },
      deps,
      {
        auditPrefix: "lsp",
        outsideDirReason: "Outside.",
        devOverride: { isAllowed: async () => true, reasonPrefix: "Dev-mode." },
      }
    )
    expect(res.allowed).toBe(true)
    expect(res.requiresPrompt).toBe(true)
    expect(res.reason).toContain("Dev-mode.")
  })
})
