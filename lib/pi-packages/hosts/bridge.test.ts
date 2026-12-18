import {
  AGENT_EXTENSION_INVENTORY_COMMAND,
  parseAgentExtensionInventory,
  readAgentExtensionInventory,
} from "./bridge"

const wireHost = (host: string, extra: Record<string, unknown> = {}) => ({
  host,
  status: "ok",
  error: null,
  manifestKind: "claude-plugin",
  configPaths: ["/h/.claude/plugins/installed_plugins.json"],
  packages: [],
  warnings: [],
  ...extra,
})

describe("readAgentExtensionInventory", () => {
  it("answers desktop-required off the desktop without calling anything", async () => {
    const call = jest.fn()
    await expect(
      readAgentExtensionInventory("/p", { isDesktop: () => false, call })
    ).resolves.toEqual({ ok: false, reason: "desktop-required" })
    expect(call).not.toHaveBeenCalled()
  })

  it("calls the local command with a trimmed project root", async () => {
    const call = jest.fn(async () => ({ hosts: [wireHost("claude-code")] }))
    const result = await readAgentExtensionInventory("  /p  ", { isDesktop: () => true, call })
    expect(call).toHaveBeenCalledWith(AGENT_EXTENSION_INVENTORY_COMMAND, { projectRoot: "/p" })
    expect(result.ok).toBe(true)
    await readAgentExtensionInventory("   ", { isDesktop: () => true, call })
    expect(call).toHaveBeenLastCalledWith(AGENT_EXTENSION_INVENTORY_COMMAND, { projectRoot: null })
  })

  it("reports a failed call as failed, not as an empty inventory", async () => {
    const result = await readAgentExtensionInventory(null, {
      isDesktop: () => true,
      call: async () => {
        throw new Error("ipc down")
      },
    })
    expect(result).toEqual({ ok: false, reason: "failed", error: "ipc down" })
  })
})

describe("parseAgentExtensionInventory", () => {
  it("validates packages and fills hosts the payload omitted", () => {
    const inventory = parseAgentExtensionInventory({
      hosts: [
        wireHost("claude-code", {
          packages: [
            {
              id: "review@acme",
              name: "review",
              version: "1.0.0",
              description: "PR review",
              scope: "project",
              enabled: true,
              source: {
                kind: "marketplace",
                spec: "review@acme",
                marketplace: { kind: "github", spec: "acme/plugins" },
              },
              path: "/x",
              contributes: { commands: ["review", 3], mcpServers: ["gh"] },
              contextChars: 12,
              contextText: "Review a PR",
            },
            { name: "no id" },
          ],
        }),
        wireHost("gemini-cli", { status: "bogus" }),
        wireHost("not-a-host"),
        wireHost("claude-code", { status: "unparseable" }),
      ],
    })
    expect(inventory.hosts.map((h) => h.host)).toEqual([
      "claude-code",
      "codex",
      "gemini-cli",
      "opencode",
      "cursor",
    ])
    const claude = inventory.hosts[0]
    // The first entry for a host wins.
    expect(claude.status).toBe("ok")
    expect(claude.packages).toHaveLength(1)
    expect(claude.packages[0]).toMatchObject({
      scope: "project",
      enabled: true,
      source: { marketplace: { kind: "github", spec: "acme/plugins" } },
      contributes: {
        commands: ["review"],
        mcpServers: ["gh"],
        hooks: [],
        skills: [],
        agents: [],
        tools: [],
      },
      contextChars: 12,
    })
    expect(inventory.hosts[1]).toMatchObject({ status: "unparseable", packages: [] })
    expect(inventory.hosts[1].error).toMatch(/did not report/)
    expect(inventory.hosts[2].status).toBe("unparseable")
  })

  it("coerces loose fields to their safe defaults", () => {
    const inventory = parseAgentExtensionInventory({
      hosts: [
        wireHost("codex", {
          manifestKind: 1,
          packages: [
            {
              id: "x",
              name: "x",
              scope: "weird",
              enabled: "yes",
              source: { marketplace: { kind: 1 } },
              contextChars: Number.NaN,
            },
          ],
        }),
      ],
    })
    const codex = inventory.hosts[1]
    expect(codex.manifestKind).toBe("")
    expect(codex.packages[0]).toMatchObject({
      scope: "user",
      enabled: null,
      version: null,
      path: null,
      source: { kind: "unknown", spec: "", marketplace: null },
      contextChars: 0,
      contextText: "",
    })
    expect(parseAgentExtensionInventory(null).hosts.every((h) => h.status === "unparseable")).toBe(
      true
    )
  })
})
