import type { McpServer } from "@cognia/agent-config-types"

import { OPENCODE_AGENT } from "./opencode"

function mkServer(
  partial: Pick<McpServer, "name" | "transport" | "config"> & { enabled?: boolean }
): McpServer {
  return {
    id: `mcp_${partial.name}`,
    enabled: true,
    appsEnabled: {},
    createdAt: 1,
    updatedAt: 1,
    ...partial,
  }
}

describe("opencode adapter — metadata", () => {
  it("is a writable JSONC adapter", () => {
    expect(OPENCODE_AGENT.id).toBe("opencode")
    expect(OPENCODE_AGENT.writable).toBe(true)
    expect(OPENCODE_AGENT.format).toBe("jsonc")
  })
})

describe("opencode adapter — parse", () => {
  it("returns [] for null / non-object input", () => {
    expect(OPENCODE_AGENT.parse(null)).toEqual([])
    expect(OPENCODE_AGENT.parse("x")).toEqual([])
    expect(OPENCODE_AGENT.parse([])).toEqual([])
  })

  it("returns [] when mcp is missing or non-object", () => {
    expect(OPENCODE_AGENT.parse({})).toEqual([])
    expect(OPENCODE_AGENT.parse({ mcp: "x" })).toEqual([])
  })

  it("splits the flattened command array back into command + args", () => {
    const drafts = OPENCODE_AGENT.parse({
      mcp: {
        pencil: {
          type: "local",
          command: ["npx", "-y", "pkg"],
          enabled: true,
          environment: { API_KEY: "k" },
        },
      },
    })
    expect(drafts).toEqual([
      {
        name: "pencil",
        transport: "stdio",
        config: { command: "npx", args: ["-y", "pkg"], env: { API_KEY: "k" } },
      },
    ])
  })

  it("handles a single-element command array with no args", () => {
    const drafts = OPENCODE_AGENT.parse({
      mcp: { solo: { type: "local", command: ["mybin"] } },
    })
    expect(drafts[0].config).toEqual({ command: "mybin" })
  })

  it("maps remote entries to http", () => {
    const drafts = OPENCODE_AGENT.parse({
      mcp: {
        api: { type: "remote", url: "https://x/mcp", headers: { Authorization: "Bearer t" } },
      },
    })
    expect(drafts[0].transport).toBe("http")
    expect(drafts[0].config).toEqual({
      url: "https://x/mcp",
      headers: { Authorization: "Bearer t" },
    })
  })

  it("parses native V2 mcp.servers entries while ignoring mcp.timeout", () => {
    const drafts = OPENCODE_AGENT.parse({
      mcp: {
        timeout: { startup: 30000, catalog: 30000, execution: 60000 },
        servers: {
          playwright: {
            type: "local",
            command: ["npx", "@playwright/mcp"],
            disabled: false,
            environment: { HEADLESS: "1" },
          },
          docs: {
            type: "remote",
            url: "https://mcp.example.com/mcp",
            headers: { Authorization: "Bearer x" },
          },
        },
      },
    })
    expect(drafts).toEqual([
      {
        name: "playwright",
        transport: "stdio",
        config: { command: "npx", args: ["@playwright/mcp"], env: { HEADLESS: "1" } },
      },
      {
        name: "docs",
        transport: "http",
        config: { url: "https://mcp.example.com/mcp", headers: { Authorization: "Bearer x" } },
      },
    ])
  })

  it("drops entries with an empty or non-array command", () => {
    const drafts = OPENCODE_AGENT.parse({
      mcp: {
        bad: { type: "local", command: [] },
        alsoBad: { type: "local", command: "npx" },
        worse: { type: "remote" },
      },
    })
    expect(drafts).toEqual([])
  })
})

describe("opencode adapter — project", () => {
  it("writes native V2 mcp.servers with flattened command + args and disabled flag", () => {
    const out = OPENCODE_AGENT.project(null, [
      mkServer({
        name: "fs",
        transport: "stdio",
        config: { command: "npx", args: ["-y", "pkg"], env: { K: "v" } },
      }),
    ]) as { mcp: { servers: Record<string, Record<string, unknown>> } }
    expect(out.mcp.servers.fs).toEqual({
      type: "local",
      command: ["npx", "-y", "pkg"],
      disabled: false,
      environment: { K: "v" },
    })
  })

  it("omits environment when there are no env vars", () => {
    const out = OPENCODE_AGENT.project(null, [
      mkServer({ name: "fs", transport: "stdio", config: { command: "npx" } }),
    ]) as { mcp: { servers: Record<string, Record<string, unknown>> } }
    expect(out.mcp.servers.fs).toEqual({ type: "local", command: ["npx"], disabled: false })
  })

  it("writes remote servers with type remote", () => {
    const out = OPENCODE_AGENT.project(null, [
      mkServer({ name: "api", transport: "http", config: { url: "https://x" } }),
    ]) as { mcp: { servers: Record<string, Record<string, unknown>> } }
    expect(out.mcp.servers.api).toEqual({ type: "remote", url: "https://x", disabled: false })
  })

  it("carries headers onto a remote server", () => {
    const out = OPENCODE_AGENT.project(null, [
      mkServer({
        name: "api",
        transport: "http",
        config: { url: "https://x", headers: { Authorization: "Bearer t" } },
      }),
    ]) as { mcp: { servers: Record<string, Record<string, unknown>> } }
    expect(out.mcp.servers.api).toEqual({
      type: "remote",
      url: "https://x",
      disabled: false,
      headers: { Authorization: "Bearer t" },
    })
  })

  it("omits an empty headers map", () => {
    const out = OPENCODE_AGENT.project(null, [
      mkServer({ name: "api", transport: "http", config: { url: "https://x", headers: {} } }),
    ]) as { mcp: { servers: Record<string, Record<string, unknown>> } }
    expect(out.mcp.servers.api).not.toHaveProperty("headers")
  })

  it("falls back to an empty url when config has none", () => {
    const out = OPENCODE_AGENT.project(null, [
      mkServer({ name: "api", transport: "http", config: {} }),
    ]) as { mcp: { servers: Record<string, Record<string, unknown>> } }
    expect(out.mcp.servers.api.url).toBe("")
  })

  it("falls back to an empty command when a stdio config has none", () => {
    const out = OPENCODE_AGENT.project(null, [
      mkServer({ name: "b", transport: "stdio", config: {} }),
    ]) as { mcp: { servers: Record<string, Record<string, unknown>> } }
    expect(out.mcp.servers.b.command).toEqual([""])
  })

  it("maps sse to opencode's single remote kind", () => {
    const out = OPENCODE_AGENT.project(null, [
      mkServer({ name: "s", transport: "sse", config: { url: "https://x/sse" } }),
    ]) as { mcp: { servers: Record<string, Record<string, unknown>> } }
    expect(out.mcp.servers.s.type).toBe("remote")
  })

  it("honours the server's enabled toggle as V2 disabled", () => {
    const out = OPENCODE_AGENT.project(null, [
      mkServer({ name: "fs", transport: "stdio", config: { command: "npx" }, enabled: false }),
    ]) as { mcp: { servers: Record<string, Record<string, unknown>> } }
    expect(out.mcp.servers.fs.disabled).toBe(true)
  })

  it("preserves unmanaged V2 servers and mcp.timeout", () => {
    const out = OPENCODE_AGENT.project(
      {
        plugins: ["a"],
        mcp: {
          timeout: { catalog: 30000 },
          servers: { keep: { type: "local", command: ["k"] } },
        },
      },
      [mkServer({ name: "new", transport: "stdio", config: { command: "n" } })]
    ) as {
      plugins: string[]
      mcp: { timeout: Record<string, number>; servers: Record<string, unknown> }
    }
    expect(out.plugins).toEqual(["a"])
    expect(out.mcp.timeout).toEqual({ catalog: 30000 })
    expect(out.mcp.servers.keep).toEqual({ type: "local", command: ["k"] })
    expect(out.mcp.servers.new).toEqual({ type: "local", command: ["n"], disabled: false })
  })

  it("preserves a pure legacy V1 flat mcp file without mixing V1 and V2 formats", () => {
    const out = OPENCODE_AGENT.project(
      { plugin: ["a"], mcp: { keep: { type: "local", command: ["k"] } } },
      [mkServer({ name: "new", transport: "stdio", config: { command: "n" } })]
    ) as Record<string, unknown>
    expect(out.plugin).toEqual(["a"])
    expect((out.mcp as Record<string, unknown>).keep).toEqual({ type: "local", command: ["k"] })
    expect((out.mcp as Record<string, unknown>).new).toEqual({
      type: "local",
      command: ["n"],
      enabled: true,
    })
  })

  it("drops a managed name on flush for both V2 and legacy V1 files", () => {
    const v2 = OPENCODE_AGENT.project(
      {
        mcp: {
          servers: {
            fs: { type: "local", command: ["old"] },
            x: { type: "local", command: ["x"] },
          },
        },
      },
      [],
      new Set(["fs"])
    ) as { mcp: { servers: Record<string, unknown> } }
    expect(v2.mcp.servers.fs).toBeUndefined()
    expect(v2.mcp.servers.x).toEqual({ type: "local", command: ["x"] })

    const out = OPENCODE_AGENT.project(
      { mcp: { fs: { type: "local", command: ["old"] }, x: { type: "local", command: ["x"] } } },
      [],
      new Set(["fs"])
    ) as { mcp: Record<string, unknown> }
    expect(out.mcp.fs).toBeUndefined()
    expect(out.mcp.x).toEqual({ type: "local", command: ["x"] })
  })

  it("round-trips a server through project then parse", () => {
    const server = mkServer({
      name: "rt",
      transport: "stdio",
      config: { command: "npx", args: ["-y", "pkg"], env: { A: "1" } },
    })
    const projected = OPENCODE_AGENT.project(null, [server])
    const drafts = OPENCODE_AGENT.parse(projected)
    expect(drafts).toEqual([{ name: "rt", transport: "stdio", config: server.config }])
  })
})
