/** @jest-environment jsdom */
// Mock Dexie + IPC + tauri detection so the orchestrator can be exercised
// purely in JS-land without a real backend.

jest.mock("@/lib/tauri", () => ({
  isTauri: jest.fn(),
}))

jest.mock("@/lib/db/mcp-servers", () => ({
  bulkImportMcpServers: jest.fn(),
  listMcpServers: jest.fn(),
  updateMcpServer: jest.fn(),
}))

const mockOff = new Set<string>()
jest.mock("@/lib/db/external-services", () => ({
  filterActiveMcpConnections: async (servers: Array<{ name: string }>) =>
    servers.filter(({ name }) => !mockOff.has(name)),
}))

jest.mock("@/lib/native/agent-config", () => ({
  readAgentConfig: jest.fn(),
  writeAgentConfig: jest.fn(),
  readProjectMcpConfig: jest.fn(),
}))

jest.mock("./builtin/runtime-context", () => ({
  getBuiltinMcpRuntimeContext: jest.fn(),
}))

import { bulkImportMcpServers, listMcpServers, updateMcpServer } from "@/lib/db/mcp-servers"
import { isTauri } from "@/lib/tauri"

import { readAgentConfig, readProjectMcpConfig, writeAgentConfig } from "@/lib/native/agent-config"
import { getBuiltinMcpRuntimeContext } from "./builtin/runtime-context"
import {
  importFromAgent,
  importFromProjectMcp,
  previewAgentImport,
  previewProjectMcpImport,
  scheduleSync,
  scheduleSyncForAffectedAgents,
  __resetScheduledSyncsForTesting,
  syncAll,
  syncToAgent,
} from "./agent-config-sync"
import type { AgentReadResult, AgentWriteResult } from "@/lib/native/agent-config"
import type { McpServer } from "@cognia/agent-config-types"
import { A2UI_BRIDGE_SERVER_NAME } from "@cognia/a2ui-core/mcp-tool-schemas"

const mIsTauri = isTauri as jest.Mock
const mList = listMcpServers as jest.Mock
const mRead = readAgentConfig as jest.Mock
const mWrite = writeAgentConfig as jest.Mock
const mBulk = bulkImportMcpServers as jest.Mock
const mUpdate = updateMcpServer as jest.Mock
const mCtx = getBuiltinMcpRuntimeContext as jest.Mock

function mockVerifiedWrite(result: AgentWriteResult): void {
  mWrite.mockImplementationOnce(async (_agentId, tree) => {
    mRead.mockResolvedValueOnce({
      path: result.path,
      exists: true,
      writable: true,
      format: "json",
      raw: "{}",
      parsed: tree,
    })
    return result
  })
}

function makeServer(partial: Partial<McpServer> & { name: string }): McpServer {
  return {
    id: partial.id ?? `mcp_${partial.name}`,
    name: partial.name,
    transport: partial.transport ?? "stdio",
    config: partial.config ?? { command: "x" },
    enabled: partial.enabled ?? true,
    appsEnabled: partial.appsEnabled ?? {},
    ...(partial.trust ? { trust: partial.trust } : {}),
    createdAt: 1,
    updatedAt: 1,
  }
}

beforeEach(() => {
  __resetScheduledSyncsForTesting()
  jest.clearAllMocks()
  mList.mockReset()
  mRead.mockReset()
  mWrite.mockReset()
  mBulk.mockReset()
  mUpdate.mockReset()
  mCtx.mockReset()
  jest.useRealTimers()
  mIsTauri.mockReturnValue(true)
  mCtx.mockResolvedValue(null) // default: skip resolution unless a test opts in
  mWrite.mockImplementation(async (_agentId, tree) => {
    mRead.mockResolvedValueOnce({
      path: "/x.json",
      exists: true,
      writable: true,
      format: "json",
      raw: "{}",
      parsed: tree,
    })
    return { path: "/x.json" }
  })
})

afterEach(() => {
  __resetScheduledSyncsForTesting()
})

describe("syncToAgent — gating", () => {
  it("rejects unsupported Pi SSE without writing or deleting existing configuration", async () => {
    const existing = {
      mcpServers: { events: { url: "https://example.com/sse", httpTransport: "sse" } },
    }
    mList.mockResolvedValue([
      makeServer({
        name: "events",
        transport: "sse",
        config: { url: "https://example.com/sse" },
        appsEnabled: { "pi-mcp-adapter": true },
      }),
    ])
    mRead.mockResolvedValue({
      path: "/pi/mcp.json",
      exists: true,
      writable: true,
      format: "json",
      parsed: existing,
    })
    await expect(syncToAgent("pi-mcp-adapter")).resolves.toMatchObject({
      ok: false,
      skipped: false,
      error: expect.stringContaining("does not support SSE"),
    })
    expect(mWrite).not.toHaveBeenCalled()
    expect(existing.mcpServers.events.httpTransport).toBe("sse")
  })

  it("skips with not-tauri when not running in Tauri", async () => {
    mIsTauri.mockReturnValue(false)
    const r = await syncToAgent("claude-code")
    expect(r).toEqual({ ok: false, skipped: true, reason: "not-tauri" })
    expect(mRead).not.toHaveBeenCalled()
  })

  it("skips with unknown-agent for an id outside the registry", async () => {
    const r = await syncToAgent("nope" as never)
    expect(r).toEqual({ ok: false, skipped: true, reason: "unknown-agent" })
  })

  it("skips with read-only for cline / roo-code", async () => {
    expect(await syncToAgent("cline")).toEqual({
      ok: false,
      skipped: true,
      reason: "read-only",
    })
    expect(await syncToAgent("roo-code")).toEqual({
      ok: false,
      skipped: true,
      reason: "read-only",
    })
  })

  it("returns the readAgentConfig error verbatim when read throws", async () => {
    mList.mockResolvedValueOnce([])
    mRead.mockRejectedValueOnce(new Error("permission denied"))
    const r = await syncToAgent("claude-code")
    expect(r).toEqual({ ok: false, skipped: false, error: "permission denied" })
  })

  it("falls back to String(err) when readAgentConfig rejects with a non-Error", async () => {
    mList.mockResolvedValueOnce([])
    mRead.mockRejectedValueOnce("plain string")
    const r = await syncToAgent("claude-code")
    expect(r).toEqual({ ok: false, skipped: false, error: "plain string" })
  })

  it("skips with no-path-on-os when the agent isn't supported on this OS", async () => {
    mList.mockResolvedValueOnce([])
    const cfg: AgentReadResult = {
      path: null,
      exists: false,
      writable: false,
      format: "json",
      raw: "",
      parsed: null,
    }
    mRead.mockResolvedValueOnce(cfg)
    const r = await syncToAgent("claude-code")
    expect(r).toEqual({ ok: false, skipped: true, reason: "no-path-on-os" })
  })

  it("refuses to overwrite an existing-but-unparseable file instead of wiping unmanaged keys", async () => {
    mList.mockResolvedValueOnce([makeServer({ name: "fs", appsEnabled: { "claude-code": true } })])
    const cfg: AgentReadResult = {
      path: "/home/u/.claude.json",
      exists: true,
      writable: true,
      format: "json",
      raw: "{ broken",
      parsed: null,
      parseError: "json parse: expected value at line 1 column 3",
    }
    mRead.mockResolvedValueOnce(cfg)

    const r = await syncToAgent("claude-code")
    expect(r).toEqual({
      ok: false,
      skipped: false,
      error: expect.stringContaining("refusing to overwrite"),
    })
    // Must NOT write — projecting onto a null tree would collapse to `{}` and
    // silently drop plugins / marketplaces / projects / auth.
    expect(mWrite).not.toHaveBeenCalled()
  })
})

describe("syncToAgent — happy paths", () => {
  it("writes the projected tree and counts only servers flagged for this agent", async () => {
    mList.mockResolvedValueOnce([
      makeServer({ name: "fs", appsEnabled: { "claude-code": true } }),
      makeServer({ name: "skipped", appsEnabled: { cursor: true } }),
    ])
    const cfg: AgentReadResult = {
      path: "/x.json",
      exists: true,
      writable: true,
      format: "json",
      raw: "{}",
      parsed: {},
    }
    mRead.mockResolvedValueOnce(cfg)
    const writeResult: AgentWriteResult = { path: "/x.json" }
    mockVerifiedWrite(writeResult)

    const r = await syncToAgent("claude-code")
    expect(r).toEqual({ ok: true, result: writeResult, count: 1 })
    expect(mWrite).toHaveBeenCalledTimes(1)
    const [agentId, tree] = mWrite.mock.calls[0]
    expect(agentId).toBe("claude-code")
    // The projected tree should contain `fs` but not `skipped`.
    const map = (tree as { mcpServers: Record<string, unknown> }).mcpServers
    expect(map.fs).toBeDefined()
    expect(map.skipped).toBeUndefined()
  })

  it("preserves user-configured same-name servers in Codex and Claude Code when registry row is untargeted or pending (M01)", async () => {
    mList.mockResolvedValueOnce([
      makeServer({ name: "user-gh", appsEnabled: { cursor: true }, trust: { state: "trusted" } }),
      makeServer({ name: "pending-db", appsEnabled: { codex: true }, trust: { state: "pending" } }),
      makeServer({ name: "active-fs", appsEnabled: { codex: true }, trust: { state: "trusted" } }),
    ])
    mRead.mockResolvedValueOnce({
      path: "/home/u/.codex/config.toml",
      exists: true,
      writable: true,
      format: "toml",
      raw: "",
      parsed: {
        mcp_servers: {
          "user-gh": { command: "my-custom-gh" },
          "pending-db": { command: "my-local-db" },
        },
      },
    })
    mockVerifiedWrite({ path: "/home/u/.codex/config.toml" })

    const codexResult = await syncToAgent("codex")
    expect(codexResult.ok).toBe(true)
    const writtenCodex = mWrite.mock.calls[0][1] as { mcp_servers: Record<string, unknown> }
    expect(writtenCodex.mcp_servers["user-gh"]).toEqual({ command: "my-custom-gh" })
    expect(writtenCodex.mcp_servers["pending-db"]).toEqual({ command: "my-local-db" })
    expect(writtenCodex.mcp_servers["active-fs"]).toBeDefined()

    // Sibling check on Claude Code.
    mList.mockResolvedValueOnce([
      makeServer({ name: "user-gh", appsEnabled: { cursor: true }, trust: { state: "trusted" } }),
      makeServer({
        name: "active-fs",
        appsEnabled: { "claude-code": true },
        trust: { state: "trusted" },
      }),
    ])
    mRead.mockResolvedValueOnce({
      path: "/home/u/.claude.json",
      exists: true,
      writable: true,
      format: "json",
      raw: "{}",
      parsed: { mcpServers: { "user-gh": { type: "stdio", command: "my-claude-gh" } } },
    })
    mockVerifiedWrite({ path: "/home/u/.claude.json" })

    const claudeResult = await syncToAgent("claude-code")
    expect(claudeResult.ok).toBe(true)
    const writtenClaude = mWrite.mock.calls[1][1] as { mcpServers: Record<string, unknown> }
    expect(writtenClaude.mcpServers["user-gh"]).toEqual({
      type: "stdio",
      command: "my-claude-gh",
    })
    expect(writtenClaude.mcpServers["active-fs"]).toBeDefined()
  })

  it("rejects Codex SSE and Claude Desktop remote servers before writing (M01)", async () => {
    mList.mockResolvedValueOnce([
      makeServer({
        name: "sse-srv",
        transport: "sse",
        config: { url: "https://example.com/sse" },
        appsEnabled: { codex: true },
      }),
    ])
    mRead.mockResolvedValueOnce({
      path: "/home/u/.codex/config.toml",
      exists: true,
      writable: true,
      format: "toml",
      raw: "",
      parsed: { mcp_servers: { "sse-srv": { command: "existing-user" } } },
    })
    const codexRes = await syncToAgent("codex")
    expect(codexRes).toMatchObject({
      ok: false,
      skipped: false,
      error: expect.stringContaining("SSE"),
    })
    expect(mWrite).not.toHaveBeenCalled()

    mList.mockResolvedValueOnce([
      makeServer({
        name: "http-srv",
        transport: "http",
        config: { url: "https://example.com/mcp" },
        appsEnabled: { "claude-desktop": true },
      }),
    ])
    mRead.mockResolvedValueOnce({
      path: "/home/u/claude_desktop_config.json",
      exists: true,
      writable: true,
      format: "json",
      raw: "{}",
      parsed: { mcpServers: { "http-srv": { command: "existing-user" } } },
    })
    const desktopRes = await syncToAgent("claude-desktop")
    expect(desktopRes).toMatchObject({
      ok: false,
      skipped: false,
      error: expect.stringContaining("stdio"),
    })
    expect(mWrite).not.toHaveBeenCalled()
  })

  it("takes a paused service's entry out, writes it back, and keeps the user's own (M05)", async () => {
    const own = { type: "stdio", command: "mine" }
    const design = makeServer({ name: "design", appsEnabled: { "claude-code": true } })
    mList.mockResolvedValue([design])
    const file = (mcpServers: Record<string, unknown>) =>
      mRead.mockResolvedValueOnce({
        path: "/x.json",
        exists: true,
        writable: true,
        format: "json",
        raw: "{}",
        parsed: { mcpServers },
      })
    const written = () =>
      Object.keys((mWrite.mock.calls.at(-1)![1] as { mcpServers: object }).mcpServers).sort()

    mockOff.add("design")
    try {
      file({ design: { type: "stdio", command: "x" }, own })
      mockVerifiedWrite({ path: "/x.json" })
      await syncToAgent("claude-code", ["design"])
      expect(written()).toEqual(["own"])

      mockOff.clear()
      file({ own })
      mockVerifiedWrite({ path: "/x.json" })
      await syncToAgent("claude-code")
      expect(written()).toEqual(["design", "own"])

      // Without a tombstone the entry is not Cognia's, whatever it is called.
      mockOff.add("design")
      file({ design: own })
      mockVerifiedWrite({ path: "/x.json" })
      await syncToAgent("claude-code")
      expect((mWrite.mock.calls.at(-1)![1] as { mcpServers: object }).mcpServers).toEqual({
        design: own,
      })
    } finally {
      mockOff.clear()
    }
  })

  it("forwards tombstones into managedNames so deleted entries get pruned", async () => {
    mList.mockResolvedValueOnce([makeServer({ name: "fs", appsEnabled: { "claude-code": true } })])
    const cfg: AgentReadResult = {
      path: "/x.json",
      exists: true,
      writable: true,
      format: "json",
      raw: "{}",
      parsed: { mcpServers: { tombed: { type: "stdio", command: "old" } } },
    }
    mRead.mockResolvedValueOnce(cfg)
    mockVerifiedWrite({ path: "/x.json" })

    await syncToAgent("claude-code", ["tombed"])
    const tree = mWrite.mock.calls[0][1] as { mcpServers: Record<string, unknown> }
    expect(tree.mcpServers.tombed).toBeUndefined()
    expect(tree.mcpServers.fs).toBeDefined()
  })

  it("verifies Claude Code root deletions without false failure on same-named project-scoped servers and tolerates re-created targets (M01/M02)", async () => {
    mList.mockResolvedValueOnce([
      makeServer({ name: "recreated", appsEnabled: { "claude-code": true } }),
    ])
    mRead.mockResolvedValueOnce({
      path: "/home/u/.claude.json",
      exists: true,
      writable: true,
      format: "json",
      raw: "{}",
      parsed: {
        mcpServers: { deletedRoot: { type: "stdio", command: "old" } },
        projects: {
          "/repo/a": { mcpServers: { deletedRoot: { type: "stdio", command: "project-local" } } },
        },
      },
    })
    mockVerifiedWrite({ path: "/home/u/.claude.json" })

    const res = await syncToAgent("claude-code", ["deletedRoot", "recreated"])
    expect(res.ok).toBe(true)
    const written = mWrite.mock.calls[0][1] as {
      mcpServers: Record<string, unknown>
      projects: Record<string, { mcpServers: Record<string, unknown> }>
    }
    expect(written.mcpServers.deletedRoot).toBeUndefined()
    expect(written.mcpServers.recreated).toBeDefined()
    expect(written.projects["/repo/a"].mcpServers.deletedRoot).toEqual({
      type: "stdio",
      command: "project-local",
    })
  })

  it("translates 'agent directory missing' into agent-not-installed", async () => {
    mList.mockResolvedValueOnce([])
    const cfg: AgentReadResult = {
      path: "/x.json",
      exists: false,
      writable: true,
      format: "json",
      raw: "",
      parsed: null,
    }
    mRead.mockResolvedValueOnce(cfg)
    mWrite.mockRejectedValueOnce(new Error("agent directory missing"))
    const r = await syncToAgent("claude-code")
    expect(r).toEqual({ ok: false, skipped: true, reason: "agent-not-installed" })
  })

  it("returns a hard error when writeAgentConfig fails for any other reason", async () => {
    mList.mockResolvedValueOnce([])
    const cfg: AgentReadResult = {
      path: "/x",
      exists: true,
      writable: true,
      format: "json",
      raw: "",
      parsed: {},
    }
    mRead.mockResolvedValueOnce(cfg)
    mWrite.mockRejectedValueOnce(new Error("disk full"))
    const r = await syncToAgent("claude-code")
    expect(r).toEqual({ ok: false, skipped: false, error: "disk full" })
  })

  it("falls back to String(err) when write rejects with a non-Error", async () => {
    mList.mockResolvedValueOnce([])
    const cfg: AgentReadResult = {
      path: "/x",
      exists: true,
      writable: true,
      format: "json",
      raw: "",
      parsed: {},
    }
    mRead.mockResolvedValueOnce(cfg)
    mWrite.mockRejectedValueOnce("nope")
    const r = await syncToAgent("claude-code")
    expect(r).toEqual({ ok: false, skipped: false, error: "nope" })
  })
})

describe("syncAll", () => {
  it("kicks off a sync per writable agent and returns a result map", async () => {
    mIsTauri.mockReturnValue(false) // shortcut: every result is "not-tauri"
    const out = await syncAll()
    expect(Object.keys(out).sort()).toEqual(
      [
        "cognia",
        "claude-code",
        "claude-desktop",
        "codex",
        "cursor",
        "gemini",
        "kiro",
        "opencode",
        "pi-mcp-adapter",
        "vscode",
        "windsurf",
        "zed",
      ].sort()
    )
    for (const r of Object.values(out)) {
      expect(r).toEqual({ ok: false, skipped: true, reason: "not-tauri" })
    }
  })
})

describe("scheduleSync (debounced)", () => {
  beforeEach(() => {
    jest.useFakeTimers()
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  it("coalesces back-to-back calls into a single fire", async () => {
    mIsTauri.mockReturnValue(false)
    scheduleSync("claude-code")
    scheduleSync("claude-code")
    scheduleSync("claude-code")
    // Nothing called yet — still debouncing.
    expect(mList).not.toHaveBeenCalled()

    jest.advanceTimersByTime(500)
    // Allow promise queues to drain.
    await Promise.resolve()
    // syncToAgent was invoked once; not-tauri short-circuits before listMcpServers.
    expect(mList).not.toHaveBeenCalled()
  })

  it("accumulates tombstones across calls within the debounce window", async () => {
    mIsTauri.mockReturnValue(true)
    mList.mockResolvedValue([])
    mRead.mockResolvedValue({
      path: "/x",
      exists: true,
      writable: true,
      format: "json",
      raw: "",
      parsed: {},
    } satisfies AgentReadResult)
    mWrite.mockResolvedValue({ path: "/x" } satisfies AgentWriteResult)

    scheduleSync("claude-code", "tomb-1")
    scheduleSync("claude-code", "tomb-2")
    scheduleSync("claude-code") // no extra tombstone

    await jest.advanceTimersByTimeAsync(500)

    expect(mWrite).toHaveBeenCalledTimes(1)
  })

  it("logs but doesn't throw when the underlying sync rejects", async () => {
    mIsTauri.mockReturnValue(true)
    mList.mockRejectedValue(new Error("DB offline"))
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})

    scheduleSync("claude-code")
    await jest.advanceTimersByTimeAsync(500)

    expect(errSpy).toHaveBeenCalled()
    errSpy.mockRestore()
  })
})

describe("scheduleSyncForAffectedAgents", () => {
  it("schedules a sync for every agent any server has flipped on", async () => {
    mList.mockResolvedValueOnce([
      makeServer({
        name: "a",
        appsEnabled: { "claude-code": true, cursor: false },
      }),
      makeServer({ name: "b", appsEnabled: { vscode: true } }),
      makeServer({ name: "c", appsEnabled: { "claude-code": true } }),
      makeServer({ name: "d" }), // no apps map at all
    ])

    jest.useFakeTimers()
    await scheduleSyncForAffectedAgents()
    // We can't easily inspect the internal map, but listMcpServers must have
    // been called and no exceptions thrown — the schedules will fire after
    // the debounce window.
    expect(mList).toHaveBeenCalledTimes(1)
    jest.useRealTimers()
  })

  it("works when all rows have empty appsEnabled", async () => {
    mList.mockResolvedValueOnce([makeServer({ name: "a" })])
    await expect(scheduleSyncForAffectedAgents()).resolves.toBeUndefined()
  })
})

describe("previewAgentImport", () => {
  it("returns an empty preview when not in Tauri", async () => {
    mIsTauri.mockReturnValue(false)
    const r = await previewAgentImport("claude-code")
    expect(r).toEqual({ agent: "claude-code", exists: false, drafts: [] })
  })

  it("delegates to readAgentConfig + adapter.parse", async () => {
    mIsTauri.mockReturnValue(true)
    mRead.mockResolvedValueOnce({
      path: "/x",
      exists: true,
      writable: true,
      format: "json",
      raw: "{}",
      parsed: { mcpServers: { fs: { type: "stdio", command: "x" } } },
    } satisfies AgentReadResult)
    const r = await previewAgentImport("claude-code")
    expect(r.exists).toBe(true)
    expect(r.drafts.map((d) => d.name)).toEqual(["fs"])
  })

  it("propagates parseError", async () => {
    mIsTauri.mockReturnValue(true)
    mRead.mockResolvedValueOnce({
      path: "/x",
      exists: true,
      writable: true,
      format: "json",
      raw: "{",
      parsed: null,
      parseError: "unexpected end of input",
    } satisfies AgentReadResult)
    const r = await previewAgentImport("claude-code")
    expect(r.parseError).toBe("unexpected end of input")
    expect(r.drafts).toEqual([])
  })

  it("throws a clear error for an unknown agent id (via requireAgentAdapter)", async () => {
    await expect(previewAgentImport("nope" as never)).rejects.toThrow(/unknown agent/)
  })
})

describe("importFromAgent", () => {
  it("imports drafts as pending definitions without auto-projecting them", async () => {
    mIsTauri.mockReturnValue(true)
    // preview reads
    mRead.mockResolvedValueOnce({
      path: "/x",
      exists: true,
      writable: true,
      format: "json",
      raw: "{}",
      parsed: {
        mcpServers: {
          fs: { type: "stdio", command: "x" },
          api: { type: "http", url: "https://x/mcp" },
        },
      },
    } satisfies AgentReadResult)
    mBulk.mockResolvedValueOnce({
      created: 1,
      skipped: 1,
      duplicated: 0,
      overwritten: 0,
    })
    const r = await importFromAgent("claude-code")
    expect(r.previewed).toBe(2)
    expect(r.created).toBe(1)
    expect(mBulk).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ name: "fs" })]),
      "skip",
      "agent-import"
    )
    expect(mUpdate).not.toHaveBeenCalled()
  })

  it("uses the supplied strategy", async () => {
    mIsTauri.mockReturnValue(true)
    mRead.mockResolvedValueOnce({
      path: "/x",
      exists: true,
      writable: true,
      format: "json",
      raw: "{}",
      parsed: { mcpServers: { fs: { type: "stdio", command: "x" } } },
    } satisfies AgentReadResult)
    mBulk.mockResolvedValueOnce({ created: 0, skipped: 0, duplicated: 0, overwritten: 1 })
    mList.mockResolvedValueOnce([])
    await importFromAgent("claude-code", "overwrite")
    expect(mBulk).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ name: "fs" })]),
      "overwrite",
      "agent-import"
    )
  })
})

describe("project-scoped .mcp.json import", () => {
  const mProject = readProjectMcpConfig as jest.MockedFunction<typeof readProjectMcpConfig>

  const projectCfg = (parsed: unknown, exists = true): AgentReadResult => ({
    path: "/repo/.mcp.json",
    exists,
    writable: false,
    format: "json",
    raw: "{}",
    parsed,
  })

  it("parses `.mcp.json` with the Claude Code adapter", async () => {
    mIsTauri.mockReturnValue(true)
    mProject.mockResolvedValueOnce(
      projectCfg({ mcpServers: { docs: { type: "stdio", command: "npx", args: ["-y", "docs"] } } })
    )
    const preview = await previewProjectMcpImport("/repo")
    expect(mProject).toHaveBeenCalledWith("/repo")
    expect(preview.exists).toBe(true)
    expect(preview.path).toBe("/repo/.mcp.json")
    expect(preview.drafts).toEqual([expect.objectContaining({ name: "docs", transport: "stdio" })])
  })

  it("uses the active transport off-desktop and skips an empty workspace", async () => {
    mIsTauri.mockReturnValue(false)
    mProject.mockResolvedValueOnce(projectCfg(null, false))
    expect(await previewProjectMcpImport("/repo")).toEqual({
      path: "/repo/.mcp.json",
      exists: false,
      drafts: [],
    })
    expect(mProject).toHaveBeenCalledWith("/repo")
    mProject.mockClear()
    expect(await previewProjectMcpImport("   ")).toEqual({ exists: false, drafts: [] })
    expect(mProject).not.toHaveBeenCalled()
  })

  it("surfaces a missing file as exists:false rather than an error", async () => {
    mIsTauri.mockReturnValue(true)
    mProject.mockResolvedValueOnce(projectCfg(null, false))
    const preview = await previewProjectMcpImport("/repo")
    expect(preview.exists).toBe(false)
    expect(preview.drafts).toEqual([])
  })

  it("reports an IPC failure instead of throwing", async () => {
    mIsTauri.mockReturnValue(true)
    mProject.mockRejectedValueOnce(new Error("permission denied"))
    const preview = await previewProjectMcpImport("/repo")
    expect(preview).toEqual({ exists: false, drafts: [], parseError: "permission denied" })
  })

  it("imports project definitions as pending without writing back", async () => {
    mIsTauri.mockReturnValue(true)
    mProject.mockResolvedValueOnce(
      projectCfg({ mcpServers: { docs: { type: "stdio", command: "npx" } } })
    )
    mBulk.mockResolvedValueOnce({ created: 1, skipped: 0, duplicated: 0, overwritten: 0 })
    mList.mockResolvedValueOnce([
      makeServer({ name: "docs", appsEnabled: {} }),
      makeServer({ name: "other", appsEnabled: {} }),
    ])

    const r = await importFromProjectMcp("/repo", "overwrite")
    expect(r.previewed).toBe(1)
    expect(mBulk).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ name: "docs" })]),
      "overwrite",
      "project-import"
    )
    expect(mUpdate).not.toHaveBeenCalled()
    // The committed file is never written back to.
    expect(mWrite).not.toHaveBeenCalled()
  })

  it("skips servers already marked as claude-code's", async () => {
    mIsTauri.mockReturnValue(true)
    mProject.mockResolvedValueOnce(
      projectCfg({ mcpServers: { docs: { type: "stdio", command: "npx" } } })
    )
    mBulk.mockResolvedValueOnce({ created: 0, skipped: 1, duplicated: 0, overwritten: 0 })
    mList.mockResolvedValueOnce([
      makeServer({ name: "docs", appsEnabled: { "claude-code": true } }),
    ])
    await importFromProjectMcp("/repo")
    expect(mUpdate).not.toHaveBeenCalled()
  })
})

describe("syncToAgent — builtin MCP placeholder resolution", () => {
  const cfg: AgentReadResult = {
    path: "/x.json",
    exists: true,
    writable: true,
    format: "json",
    raw: "{}",
    parsed: {},
  }

  it("rewrites ${COGNIA_SIDECAR_DIR} and stamps COGNIA_BRIDGE_SOCKET on the a2ui-bridge row", async () => {
    let projectedTree: unknown
    mList.mockResolvedValue([
      makeServer({
        id: "builtin:a2ui-bridge",
        name: A2UI_BRIDGE_SERVER_NAME,
        config: {
          command: "node",
          args: ["${COGNIA_SIDECAR_DIR}/a2ui-mcp.mjs"],
          env: {},
        },
        appsEnabled: { "claude-code": true },
      }),
    ])
    mRead.mockResolvedValueOnce(cfg)
    mWrite.mockImplementationOnce(async (_agentId, tree) => {
      projectedTree = tree
      mRead.mockResolvedValueOnce({ ...cfg, parsed: tree })
      return { path: "/x.json" }
    })
    mCtx.mockResolvedValue({
      sidecarDir: "/abs/sidecar",
      socketPath: "/abs/sock",
    })

    await syncToAgent("claude-code")
    const tree = projectedTree as {
      mcpServers: Record<string, { args?: string[]; env?: Record<string, string> }>
    }
    const projected = tree.mcpServers[A2UI_BRIDGE_SERVER_NAME]
    expect(projected).toBeDefined()
    expect(projected.args).toEqual(["/abs/sidecar/a2ui-mcp.mjs"])
    expect(projected.env?.COGNIA_BRIDGE_SOCKET).toBe("/abs/sock")
  })

  it("leaves non-builtin rows untouched even when the runtime context is present", async () => {
    let projectedTree: unknown
    mList.mockResolvedValue([
      makeServer({
        name: "fs",
        config: { command: "node", args: ["server.js"] },
        appsEnabled: { "claude-code": true },
      }),
    ])
    mRead.mockResolvedValueOnce(cfg)
    mWrite.mockImplementationOnce(async (_agentId, tree) => {
      projectedTree = tree
      mRead.mockResolvedValueOnce({ ...cfg, parsed: tree })
      return { path: "/x.json" }
    })
    mCtx.mockResolvedValue({ sidecarDir: "/abs/sidecar", socketPath: "/abs/sock" })

    await syncToAgent("claude-code")
    const tree = projectedTree as {
      mcpServers: Record<string, { args?: string[]; env?: Record<string, string> }>
    }
    expect(tree.mcpServers.fs.env?.COGNIA_BRIDGE_SOCKET).toBeUndefined()
    expect(tree.mcpServers.fs.args).toEqual(["server.js"])
  })

  it("projects unresolved placeholders verbatim when the context fetch returns null", async () => {
    let projectedTree: unknown
    mList.mockResolvedValue([
      makeServer({
        id: "builtin:a2ui-bridge",
        name: A2UI_BRIDGE_SERVER_NAME,
        config: {
          command: "node",
          args: ["${COGNIA_SIDECAR_DIR}/a2ui-mcp.mjs"],
        },
        appsEnabled: { "claude-code": true },
      }),
    ])
    mRead.mockResolvedValueOnce(cfg)
    mWrite.mockImplementationOnce(async (_agentId, tree) => {
      projectedTree = tree
      mRead.mockResolvedValueOnce({ ...cfg, parsed: tree })
      return { path: "/x.json" }
    })
    mCtx.mockResolvedValue(null)

    await syncToAgent("claude-code")
    const tree = projectedTree as {
      mcpServers: Record<string, { args?: string[] }>
    }
    expect(tree.mcpServers[A2UI_BRIDGE_SERVER_NAME].args).toEqual([
      "${COGNIA_SIDECAR_DIR}/a2ui-mcp.mjs",
    ])
  })

  it("returns a hard error when the runtime context fetch throws", async () => {
    mList.mockResolvedValue([])
    mRead.mockResolvedValueOnce(cfg)
    mCtx.mockRejectedValueOnce(new Error("ipc unavailable"))
    const r = await syncToAgent("claude-code")
    expect(r).toEqual({ ok: false, skipped: false, error: "ipc unavailable" })
    expect(mWrite).not.toHaveBeenCalled()
  })

  it("forwards cfg.raw as expectedRaw to writeAgentConfig for optimistic-lock concurrency", async () => {
    const rawSnapshot = '{"mcpServers":{}}'
    mList.mockResolvedValue([
      makeServer({
        id: "srv-lock",
        name: "fs",
        config: { command: "node", args: ["server.js"] },
        appsEnabled: { "claude-code": true },
      }),
    ])
    mRead.mockResolvedValueOnce({ ...cfg, raw: rawSnapshot })
    mWrite.mockImplementationOnce(async (_agentId, tree) => {
      mRead.mockResolvedValueOnce({ ...cfg, parsed: tree })
      return { path: "/x.json" }
    })

    const result = await syncToAgent("claude-code")
    expect(result.ok).toBe(true)
    expect(mWrite).toHaveBeenCalledWith("claude-code", expect.any(Object), rawSnapshot)
  })

  it("passes expectAbsent: true when creating a missing agent config file for the first time", async () => {
    mList.mockResolvedValue([
      makeServer({
        id: "srv-new",
        name: "fs",
        config: { command: "node", args: ["server.js"] },
        appsEnabled: { "claude-code": true },
      }),
    ])
    mRead.mockResolvedValueOnce({ ...cfg, exists: false, raw: "", parsed: null })
    mWrite.mockImplementationOnce(async (_agentId, tree) => {
      mRead.mockResolvedValueOnce({ ...cfg, exists: true, parsed: tree })
      return { path: "/x.json" }
    })

    const result = await syncToAgent("claude-code")
    expect(result.ok).toBe(true)
    expect(mWrite).toHaveBeenCalledWith("claude-code", expect.any(Object), undefined, {
      expectAbsent: true,
    })
  })
})
