/**
 * Unit tests for `cli/src/cli/x-command.ts`.
 */

import { parseArgv } from "./args"
import {
  codexProxyResponsesWarning,
  executionFingerprintFor,
  offeredModels,
  selectProxyProvider,
  ticketRequestFor,
  xCommand,
  type XCommandDeps,
} from "./x-command"
import { GatewayCredentialError, GatewayUnavailableError } from "../x/gateway-connect"
import { selectModel } from "../x/model-selector"
import { catalogModelIds } from "@/lib/ai/model-options"
import type { ResolvedConfig } from "../config/schema"
import { DEFAULT_BUILTIN_TOOLS } from "@cognia/agent-config-types"

const MOCK_CONFIG: ResolvedConfig = {
  provider: "anthropic",
  permissionMode: "default",
  builtinTools: { ...DEFAULT_BUILTIN_TOOLS },
  providers: {
    anthropic: { protocol: "anthropic", apiKey: "sk-ant-test-key" },
    openai: { protocol: "openai", apiKey: "sk-openai-test-key" },
  },
  agentBackends: {
    claude: { model: "claude-sonnet-4-20250514" },
  },
  cwd: "/workspace",
}

function createOutput() {
  const lines: string[] = []
  const errors: string[] = []
  return {
    sink: {
      write: (s: string) => lines.push(s),
      error: (s: string) => errors.push(s),
      json: (value: unknown) => lines.push(JSON.stringify(value)),
    },
    lines,
    errors,
  }
}

describe("offeredModels", () => {
  const ids = (agent: "claude" | "codex", config: Partial<ResolvedConfig>) =>
    offeredModels(agent, { ...MOCK_CONFIG, ...config }).map(({ id }) => id)

  it("offers what the configured providers do, under the shared names", () => {
    const providers = { anthropic: { apiKey: "k", model: "claude-opus-5-5" } }
    const offered = offeredModels("claude", { ...MOCK_CONFIG, providers })
    expect(offered[0]).toEqual({
      id: "claude-opus-5-5",
      label: "Claude Opus 5.5 · claude-opus-5-5",
    })
    expect(catalogModelIds("anthropic")).toEqual(
      expect.arrayContaining(offered.map(({ id }) => id))
    )
    expect(ids("claude", { providers: {} })).toEqual([])
  })

  it("leads with the provider that answers without the gateway", () => {
    const relay = { protocol: "openai" as const, apiKey: "k", model: "house-model" }
    const providers = { openai: { apiKey: "k" }, relay, anthropic: { apiKey: "k" } }
    // The top-level model belongs to the active provider and is no model of the relay.
    const model = "claude-opus-5-5"
    const claude = ids("claude", { providers, model })
    expect(claude[0]).toMatch(/^claude-/)
    expect(claude.at(-1)).not.toMatch(/^claude-/)
    expect(ids("codex", { providers, model })[0]).toBe("house-model")
    expect(ids("codex", { providers: { relay }, model })).toEqual(["house-model"])
  })
})

describe("xCommand", () => {
  it("stops when nobody chose a model, before anything is started", async () => {
    const { sink, errors } = createOutput()
    const connect = jest.fn()
    const code = await xCommand(parseArgv(["x", "claude"]), {
      out: sink,
      detect: async () => ({ installed: true, path: "/usr/bin/claude" }),
      loadConfig: () => ({ ...MOCK_CONFIG, agentBackends: {} }),
      selectModel: (agent, models, remembered) =>
        selectModel(agent, models, remembered, { isTTY: false }),
      connect,
    })
    expect(code).toBe(2)
    expect(errors.join("")).toContain("--model <id>")
    expect(connect).not.toHaveBeenCalled()
  })

  it("shows help with --help", async () => {
    const { sink, lines } = createOutput()
    const args = parseArgv(["x", "--help"])
    const code = await xCommand(args, { out: sink })
    expect(code).toBe(0)
    expect(lines.join("")).toContain("cognia-agent x")
    expect(lines.join("")).toContain("claude")
    expect(lines.join("")).toContain("codex")
  })

  it("rejects unknown agent", async () => {
    const { sink, errors } = createOutput()
    const args = parseArgv(["x", "unknown-agent"])
    const code = await xCommand(args, { out: sink })
    expect(code).toBe(2)
    expect(errors.join("")).toContain("Unknown agent")
  })

  it("shows help when no agent specified", async () => {
    const { sink, errors } = createOutput()
    const args = parseArgv(["x"])
    const code = await xCommand(args, { out: sink })
    expect(code).toBe(2)
    expect(errors.join("")).toContain("cognia-agent x")
  })

  it("exits with error when agent CLI not installed", async () => {
    const { sink, errors } = createOutput()
    const args = parseArgv(["x", "claude"])
    const code = await xCommand(args, {
      out: sink,
      detect: async () => ({
        installed: false,
        installHint: "npm install -g @anthropic-ai/claude-code",
      }),
    })
    expect(code).toBe(1)
    expect(errors.join("")).toContain("not installed")
    expect(errors.join("")).toContain("npm install")
  })

  it("launches claude agent with correct config (happy path)", async () => {
    const { sink } = createOutput()
    const args = parseArgv(["x", "claude", "--model", "claude-sonnet-4-20250514"])
    let launchConfig: Parameters<typeof import("../x/agent-launcher").launchAgent>[0] | undefined

    const code = await xCommand(args, {
      out: sink,
      detect: async () => ({ installed: true, path: "/usr/bin/claude", version: "1.0.0" }),
      loadConfig: () => MOCK_CONFIG,
      selectModel: async () => "claude-sonnet-4-20250514",
      connect: async () => ({
        baseUrl: "http://127.0.0.1:47823",
        apiKey: "gw-key",
        shutdown: async () => {},
        mode: "desktop-gateway-key" as const,
      }),
      launch: async (cfg) => {
        launchConfig = cfg
        return 0
      },
    })

    expect(code).toBe(0)
    expect(launchConfig).toBeDefined()
    expect(launchConfig!.agent).toBe("claude")
    expect(launchConfig!.model).toBe("claude-sonnet-4-20250514")
    expect(launchConfig!.gatewayBaseUrl).toBe("http://127.0.0.1:47823")
    expect(launchConfig!.gatewayApiKey).toBe("gw-key")
  })

  it("launches codex agent with correct config", async () => {
    const { sink } = createOutput()
    const args = parseArgv(["x", "codex", "--model", "o3"])
    let launchConfig: Parameters<typeof import("../x/agent-launcher").launchAgent>[0] | undefined

    const code = await xCommand(args, {
      out: sink,
      detect: async () => ({ installed: true, path: "/usr/bin/codex" }),
      loadConfig: () => MOCK_CONFIG,
      selectModel: async () => "o3",
      connect: async () => ({
        baseUrl: "http://127.0.0.1:55555",
        apiKey: "proxy-key",
        shutdown: async () => {},
        mode: "node-proxy" as const,
      }),
      launch: async (cfg) => {
        launchConfig = cfg
        return 0
      },
    })

    expect(code).toBe(0)
    expect(launchConfig!.agent).toBe("codex")
    expect(launchConfig!.model).toBe("o3")
  })

  it("passes bypass flag through", async () => {
    const { sink } = createOutput()
    const args = parseArgv(["x", "claude", "--model", "test", "--bypass"])
    let launchConfig: Parameters<typeof import("../x/agent-launcher").launchAgent>[0] | undefined

    await xCommand(args, {
      out: sink,
      detect: async () => ({ installed: true, path: "/usr/bin/claude" }),
      loadConfig: () => MOCK_CONFIG,
      selectModel: async () => "test",
      connect: async () => ({
        baseUrl: "http://localhost",
        apiKey: "k",
        shutdown: async () => {},
        mode: "node-proxy" as const,
      }),
      launch: async (cfg) => {
        launchConfig = cfg
        return 0
      },
    })

    expect(launchConfig!.bypass).toBe(true)
  })

  it("passes resume flag through", async () => {
    const { sink } = createOutput()
    const args = parseArgv(["x", "claude", "--model", "test", "--resume", "session-123"])
    let launchConfig: Parameters<typeof import("../x/agent-launcher").launchAgent>[0] | undefined

    await xCommand(args, {
      out: sink,
      detect: async () => ({ installed: true, path: "/usr/bin/claude" }),
      loadConfig: () => MOCK_CONFIG,
      selectModel: async () => "test",
      connect: async () => ({
        baseUrl: "http://localhost",
        apiKey: "k",
        shutdown: async () => {},
        mode: "node-proxy" as const,
      }),
      launch: async (cfg) => {
        launchConfig = cfg
        return 0
      },
    })

    expect(launchConfig!.resume).toBe("session-123")
  })

  it("shuts down gateway even when launch fails", async () => {
    const { sink } = createOutput()
    const args = parseArgv(["x", "claude", "--model", "test"])
    let shutdownCalled = false

    const code = await xCommand(args, {
      out: sink,
      detect: async () => ({ installed: true, path: "/usr/bin/claude" }),
      loadConfig: () => MOCK_CONFIG,
      selectModel: async () => "test",
      connect: async () => ({
        baseUrl: "http://localhost",
        apiKey: "k",
        shutdown: async () => {
          shutdownCalled = true
        },
        mode: "node-proxy" as const,
      }),
      launch: async () => {
        throw new Error("spawn failed")
      },
    })

    expect(code).toBe(1)
    expect(shutdownCalled).toBe(true)
  })

  it("returns agent exit code", async () => {
    const { sink } = createOutput()
    const args = parseArgv(["x", "codex", "--model", "o3"])

    const code = await xCommand(args, {
      out: sink,
      detect: async () => ({ installed: true, path: "/usr/bin/codex" }),
      loadConfig: () => MOCK_CONFIG,
      selectModel: async () => "o3",
      connect: async () => ({
        baseUrl: "http://localhost",
        apiKey: "k",
        shutdown: async () => {},
        mode: "node-proxy" as const,
      }),
      launch: async () => 42,
    })

    expect(code).toBe(42)
  })

  it("uses --model flag directly without interactive picker", async () => {
    const { sink } = createOutput()
    const args = parseArgv(["x", "claude", "--model", "my-custom-model"])
    let selectModelCalled = false
    let launchConfig: Parameters<typeof import("../x/agent-launcher").launchAgent>[0] | undefined

    await xCommand(args, {
      out: sink,
      detect: async () => ({ installed: true, path: "/usr/bin/claude" }),
      loadConfig: () => MOCK_CONFIG,
      selectModel: async () => {
        selectModelCalled = true
        return "should-not-use-this"
      },
      connect: async () => ({
        baseUrl: "http://localhost",
        apiKey: "k",
        shutdown: async () => {},
        mode: "node-proxy" as const,
      }),
      launch: async (cfg) => {
        launchConfig = cfg
        return 0
      },
    })

    expect(selectModelCalled).toBe(false)
    expect(launchConfig!.model).toBe("my-custom-model")
  })

  it("persists model choice on successful exit (exitCode 0)", async () => {
    const { sink } = createOutput()
    const args = parseArgv(["x", "claude", "--model", "claude-opus-4-20250514"])
    let persistedModel: string | undefined
    let persistedAgent: string | undefined

    await xCommand(args, {
      out: sink,
      detect: async () => ({ installed: true, path: "/usr/bin/claude" }),
      loadConfig: () => MOCK_CONFIG,
      selectModel: async () => "claude-opus-4-20250514",
      connect: async () => ({
        baseUrl: "http://localhost",
        apiKey: "k",
        shutdown: async () => {},
        mode: "node-proxy" as const,
      }),
      launch: async () => 0,
      persistModel: (_home, agent, model) => {
        persistedAgent = agent
        persistedModel = model
        return "/tmp/config.json"
      },
    })

    expect(persistedAgent).toBe("claude")
    expect(persistedModel).toBe("claude-opus-4-20250514")
  })

  it("does NOT persist model on non-zero exit", async () => {
    const { sink } = createOutput()
    const args = parseArgv(["x", "claude", "--model", "test-model"])
    let persistCalled = false

    await xCommand(args, {
      out: sink,
      detect: async () => ({ installed: true, path: "/usr/bin/claude" }),
      loadConfig: () => MOCK_CONFIG,
      selectModel: async () => "test-model",
      connect: async () => ({
        baseUrl: "http://localhost",
        apiKey: "k",
        shutdown: async () => {},
        mode: "node-proxy" as const,
      }),
      launch: async () => 1,
      persistModel: () => {
        persistCalled = true
        return "/tmp/config.json"
      },
    })

    expect(persistCalled).toBe(false)
  })

  it("passes -- passthrough args to agent", async () => {
    const { sink } = createOutput()
    const args = parseArgv([
      "x",
      "claude",
      "--model",
      "test",
      "--",
      "--verbose",
      "--cwd",
      "/my/dir",
    ])
    let launchConfig: Parameters<typeof import("../x/agent-launcher").launchAgent>[0] | undefined

    await xCommand(args, {
      out: sink,
      detect: async () => ({ installed: true, path: "/usr/bin/claude" }),
      loadConfig: () => MOCK_CONFIG,
      selectModel: async () => "test",
      connect: async () => ({
        baseUrl: "http://localhost",
        apiKey: "k",
        shutdown: async () => {},
        mode: "node-proxy" as const,
      }),
      launch: async (cfg) => {
        launchConfig = cfg
        return 0
      },
    })

    expect(launchConfig!.passthrough).toEqual(["--verbose", "--cwd", "/my/dir"])
  })

  it("warns when no API key configured for the agent's provider", async () => {
    const { sink, errors } = createOutput()
    const configNoKeys: ResolvedConfig = {
      ...MOCK_CONFIG,
      providers: {},
    }
    const args = parseArgv(["x", "claude", "--model", "test"])

    // Temporarily remove env vars
    const origKey = process.env.ANTHROPIC_API_KEY
    delete process.env.ANTHROPIC_API_KEY

    try {
      await xCommand(args, {
        out: sink,
        detect: async () => ({ installed: true, path: "/usr/bin/claude" }),
        loadConfig: () => configNoKeys,
        selectModel: async () => "test",
        connect: async () => ({
          baseUrl: "http://localhost",
          apiKey: "k",
          shutdown: async () => {},
          mode: "node-proxy" as const,
        }),
        launch: async () => 0,
      })

      expect(errors.join("")).toContain("No API key found for Anthropic")
    } finally {
      // Always restore env (even if origKey was undefined)
      if (origKey !== undefined) {
        process.env.ANTHROPIC_API_KEY = origKey
      }
    }
  })

  it("passes resolved binary path to launcher", async () => {
    const { sink } = createOutput()
    const args = parseArgv(["x", "claude", "--model", "test"])
    let launchConfig: Parameters<typeof import("../x/agent-launcher").launchAgent>[0] | undefined

    await xCommand(args, {
      out: sink,
      detect: async () => ({ installed: true, path: "/opt/custom/bin/claude", version: "2.0" }),
      loadConfig: () => MOCK_CONFIG,
      selectModel: async () => "test",
      connect: async () => ({
        baseUrl: "http://localhost",
        apiKey: "k",
        shutdown: async () => {},
        mode: "node-proxy" as const,
      }),
      launch: async (cfg) => {
        launchConfig = cfg
        return 0
      },
    })

    expect(launchConfig!.binaryPath).toBe("/opt/custom/bin/claude")
  })

  it("hands the gateway a ticket request and exports the ticket's bindings to the agent", async () => {
    const { sink, lines, errors } = createOutput()
    const args = parseArgv(["x", "claude", "--model", "claude-opus-5"])
    let launchConfig: Parameters<typeof import("../x/agent-launcher").launchAgent>[0] | undefined
    let connectDeps: Parameters<typeof import("../x/gateway-connect").connectGateway>[1] | undefined
    const code = await xCommand(args, {
      out: sink,
      detect: async () => ({ installed: true, path: "/usr/bin/claude", version: "1.0.0" }),
      loadConfig: () => ({ ...MOCK_CONFIG, providers: {} }),
      connect: async (_proxyConfig, deps) => {
        connectDeps = deps
        return {
          baseUrl: "http://127.0.0.1:47823",
          apiKey: "sk-cognia-rt-1",
          shutdown: async () => {},
          mode: "desktop-gateway-ticket" as const,
          modelBindings: { haiku: "claude-haiku-4-5-20251001" },
          ticketId: "rt_1",
        }
      },
      launch: async (cfg) => {
        launchConfig = cfg
        return 0
      },
      persistModel: () => "/tmp/config.json",
    })
    expect(code).toBe(0)
    expect(connectDeps?.ticketRequest).toMatchObject({
      model: "claude-opus-5",
      routePolicy: "gateway-required",
      executionFingerprint: executionFingerprintFor("claude", "claude-opus-5", "/workspace"),
    })
    expect(launchConfig?.gatewayApiKey).toBe("sk-cognia-rt-1")
    expect(launchConfig?.modelBindings).toEqual({ haiku: "claude-haiku-4-5-20251001" })
    expect(lines.join("")).toContain("cognia gateway (route ticket)")
    // No upstream-key warning in ticket mode: the gateway never needs one.
    expect(errors.join("")).not.toContain("No API key found")
  })

  it("fails closed and exits 1 when an explicit gateway target is unreachable", async () => {
    const { sink, errors } = createOutput()
    let launched = false
    const args = parseArgv(["x", "claude", "--model", "m", "--gateway", "http://127.0.0.1:5555"])
    const code = await xCommand(args, {
      out: sink,
      detect: async () => ({ installed: true, path: "/usr/bin/claude" }),
      loadConfig: () => MOCK_CONFIG,
      connect: async () => {
        throw new GatewayUnavailableError("http://127.0.0.1:5555")
      },
      launch: async () => {
        launched = true
        return 0
      },
    })
    expect(code).toBe(1)
    expect(launched).toBe(false)
    expect(errors.join("")).toContain("http://127.0.0.1:5555")
    expect(errors.join("")).toContain("Refusing to fall back")
  })

  it("prints the fix and exits 1 when no gateway credential can be obtained", async () => {
    const { sink, errors } = createOutput()
    const args = parseArgv(["x", "codex", "--model", "o3"])
    const code = await xCommand(args, {
      out: sink,
      detect: async () => ({ installed: true, path: "/usr/bin/codex" }),
      loadConfig: () => MOCK_CONFIG,
      connect: async () => {
        throw new GatewayCredentialError("http://127.0.0.1:47823", "bridge: desktop not running")
      },
      launch: async () => 0,
    })
    expect(code).toBe(1)
    expect(errors.join("")).toContain("desktop not running")
    expect(errors.join("")).toContain("COGNIA_GATEWAY_KEY")
  })

  it("warns about a missing upstream key only on the proxy path", async () => {
    const { sink, errors } = createOutput()
    const args = parseArgv(["x", "claude", "--model", "m"])
    await xCommand(args, {
      out: sink,
      detect: async () => ({ installed: true, path: "/usr/bin/claude" }),
      loadConfig: () => ({ ...MOCK_CONFIG, providers: {} }),
      connect: async () => ({
        baseUrl: "http://127.0.0.1:1",
        apiKey: "cgx",
        shutdown: async () => {},
        mode: "node-proxy" as const,
      }),
      launch: async () => 0,
      persistModel: () => "/tmp/config.json",
    })
    expect(errors.join("")).toContain("No API key found for Anthropic")
  })

  it("derives a stable fingerprint and a unique session id per launch", () => {
    expect(executionFingerprintFor("claude", "m", "/w")).toBe(
      executionFingerprintFor("claude", "m", "/w")
    )
    expect(executionFingerprintFor("claude", "m", "/w")).not.toBe(
      executionFingerprintFor("codex", "m", "/w")
    )
    const a = ticketRequestFor("claude", "m", "/w")
    const b = ticketRequestFor("claude", "m", "/w")
    expect(a.sessionId).not.toBe(b.sessionId)
    expect(a.executionFingerprint).toBe(b.executionFingerprint)
  })
})

describe("xCommand launch isolation, gateway and proxy", () => {
  type LaunchConfig = Parameters<typeof import("../x/agent-launcher").launchAgent>[0]
  type ConnectDeps = Parameters<typeof import("../x/gateway-connect").connectGateway>[1]

  function harness(argv: string[], overrides: Partial<XCommandDeps> = {}) {
    const { sink, lines, errors } = createOutput()
    let launchConfig: LaunchConfig | undefined
    let connectDeps: ConnectDeps | undefined
    let proxyConfig: import("../x/proxy-server").ProxyConfig | undefined
    let shutdowns = 0
    const ownRoutes: Array<Parameters<NonNullable<XCommandDeps["routeOwnFetch"]>>[0]> = []
    const run = () =>
      xCommand(parseArgv(argv), {
        out: sink,
        env: {},
        detect: async () => ({ installed: true, path: "/usr/bin/claude" }),
        loadConfig: () => ({ ...MOCK_CONFIG, cliHome: "/home/u/.cognia" }),
        selectModel: async () => "m",
        connect: async (cfg, deps) => {
          connectDeps = deps
          proxyConfig = typeof cfg === "function" ? cfg() : cfg
          return {
            baseUrl: "http://127.0.0.1:47823",
            apiKey: "sk-cognia-rt-1",
            shutdown: async () => {
              shutdowns += 1
            },
            mode: "desktop-gateway-ticket" as const,
          }
        },
        launchHome: (input) => ({
          mode: "isolated",
          profile: input.profile ?? "default",
          dir: `/home/u/.cognia/x/${input.agent}/${input.profile ?? "default"}`,
          env: {
            CLAUDE_CONFIG_DIR: `/home/u/.cognia/x/${input.agent}/${input.profile ?? "default"}`,
          },
        }),
        launch: async (cfg) => {
          launchConfig = cfg
          return 0
        },
        routeOwnFetch: async (policy) => void ownRoutes.push(policy),
        ...overrides,
      })
    return {
      run,
      ownRoutes,
      lines,
      errors,
      get launchConfig() {
        return launchConfig
      },
      get connectDeps() {
        return connectDeps
      },
      get proxyConfig() {
        return proxyConfig
      },
      get shutdowns() {
        return shutdowns
      },
    }
  }

  it("isolates the launch by default and prints where", async () => {
    const h = harness(["x", "claude", "--model", "m"])
    expect(await h.run()).toBe(0)
    expect(h.launchConfig!.homeEnv).toEqual({
      CLAUDE_CONFIG_DIR: "/home/u/.cognia/x/claude/default",
    })
    expect(h.lines.join("")).toContain('isolated profile "default"')
  })

  it("says whose proxy settings the model requests follow", async () => {
    const behindGateway = harness(["x", "claude", "--model", "m", "--proxy", "http://flag:1"])
    await behindGateway.run()
    const lines = behindGateway.lines.join("")
    expect(lines).toContain("Model requests: sent by the gateway, with its own proxy settings")
    expect(lines).toContain("Agent's own traffic: http://flag:1/ via --proxy")
    expect(lines).not.toContain("Egress proxy:")

    const local = harness(["x", "claude", "--model", "m"], {
      connect: async () => ({
        baseUrl: "http://127.0.0.1:1",
        apiKey: "k",
        shutdown: async () => {},
        mode: "node-proxy" as const,
      }),
    })
    await local.run()
    expect(local.lines.join("")).toContain("Egress proxy: direct (no proxy configured)")
    expect(local.lines.join("")).not.toContain("Model requests:")
  })

  it("sends its own requests by the plan, and the gateway's always direct", async () => {
    const env = { HTTPS_PROXY: "http://shell:1", NO_PROXY: "corp.test" }
    const inherited = harness(["x", "claude", "--model", "m", "--gateway", "http://127.0.0.1:5"], {
      env,
    })
    await inherited.run()
    const [policy] = inherited.ownRoutes
    expect(policy).toMatchObject({ httpProxy: "http://shell:1", httpsProxy: "http://shell:1" })
    expect(policy!.bypasses(new URL("http://127.0.0.1:5"))).toBe(true)
    expect(policy!.bypasses(new URL("https://api.corp.test"))).toBe(true)
    expect(policy!.bypasses(new URL("https://api.example.com"))).toBe(false)

    const off = harness(["x", "claude", "--model", "m", "--proxy", "off"], { env })
    await off.run()
    expect(off.ownRoutes).toEqual([null])

    const unset = harness(["x", "claude", "--model", "m"])
    await unset.run()
    expect(unset.ownRoutes).toEqual([])
  })

  it("passes --profile and --shared-home to the home resolver", async () => {
    const inputs: Array<Parameters<typeof import("../x/launch-home").resolveLaunchHome>[0]> = []
    const h = harness(["x", "claude", "--model", "m", "--profile", "work", "--shared-home"], {
      launchHome: (input) => {
        inputs.push(input)
        return { mode: "shared", dir: "/home/u/.claude", env: {} }
      },
    })
    await h.run()
    expect(inputs[0]).toMatchObject({
      agent: "claude",
      cliHome: "/home/u/.cognia",
      profile: "work",
      shared: true,
      gatewayBaseUrl: "http://127.0.0.1:47823",
      model: "m",
    })
    expect(h.launchConfig!.homeEnv).toEqual({})
    expect(h.lines.join("")).toContain("shared with your own agent")
  })

  it("rejects a bad profile before launching and still shuts the gateway down", async () => {
    const { LaunchProfileError } = await import("../x/launch-home")
    let launched = false
    const h = harness(["x", "claude", "--model", "m", "--profile", "../x"], {
      launchHome: () => {
        throw new LaunchProfileError("../x")
      },
      launch: async () => {
        launched = true
        return 0
      },
    })
    expect(await h.run()).toBe(2)
    expect(launched).toBe(false)
    expect(h.shutdowns).toBe(1)
    expect(h.errors.join("")).toContain('profile "../x"')
  })

  it("routes --gateway (and the config gateway) into the connection", async () => {
    const flag = harness(["x", "claude", "--model", "m", "--gateway", "http://127.0.0.1:5555"])
    await flag.run()
    expect(flag.connectDeps!.gatewayUrl).toBe("http://127.0.0.1:5555")

    const configured = harness(["x", "claude", "--model", "m"], {
      loadConfig: () => ({
        ...MOCK_CONFIG,
        agentBackends: { claude: { model: "m", gateway: "http://localhost:6666" } },
      }),
    })
    await configured.run()
    expect(configured.connectDeps!.gatewayUrl).toBe("http://localhost:6666")
  })

  it("hands --proxy to the local proxy's upstream hop and to the agent's environment", async () => {
    const h = harness([
      "x",
      "claude",
      "--model",
      "m",
      "--proxy",
      "socks5://user:pw@127.0.0.1:1080",
      "--proxy-bypass",
      ".corp",
    ])
    await h.run()
    expect(h.proxyConfig!.egress).toEqual({
      endpoint: {
        protocol: "socks5",
        host: "127.0.0.1",
        port: 1080,
        username: "user",
        password: "pw",
      },
      bypass: ["localhost", "127.0.0.1", "::1", ".corp"],
    })
    expect(h.launchConfig!.proxyEnv).toEqual({
      set: {
        HTTPS_PROXY: "socks5://user:pw@127.0.0.1:1080",
        https_proxy: "socks5://user:pw@127.0.0.1:1080",
        HTTP_PROXY: "socks5://user:pw@127.0.0.1:1080",
        http_proxy: "socks5://user:pw@127.0.0.1:1080",
        ALL_PROXY: "socks5://user:pw@127.0.0.1:1080",
        all_proxy: "socks5://user:pw@127.0.0.1:1080",
        NO_PROXY: "localhost,127.0.0.1,::1,.corp",
        no_proxy: "localhost,127.0.0.1,::1,.corp",
        COGNIA_NO_PROXY_EXACT: "1",
      },
      unset: [],
    })
    // The banner never shows the password.
    expect(h.lines.join("")).not.toContain("pw@")
    expect(h.lines.join("")).toContain("socks5://127.0.0.1:1080 via --proxy")
  })

  it("reads the proxy from config and lets --proxy off override an inherited one", async () => {
    const configured = harness(["x", "claude", "--model", "m"], {
      env: { HTTPS_PROXY: "http://shell:1" },
      loadConfig: () => ({
        ...MOCK_CONFIG,
        agentBackends: {
          claude: { model: "m", proxy: "http://cfg:3128", proxyBypass: ["10.0.0.0/8"] },
        },
      }),
    })
    await configured.run()
    expect(configured.proxyConfig!.egress).toMatchObject({
      endpoint: { protocol: "http", host: "cfg", port: 3128 },
      bypass: ["localhost", "127.0.0.1", "::1", "10.0.0.0/8"],
    })

    const off = harness(["x", "claude", "--model", "m", "--proxy", "off"], {
      env: { HTTPS_PROXY: "http://shell:1" },
    })
    await off.run()
    expect(off.proxyConfig!.egress).toBeNull()
    expect(off.launchConfig!.proxyEnv!.unset).toContain("HTTPS_PROXY")
  })

  it("stops on an unusable proxy value before touching the gateway", async () => {
    let connected = false
    const h = harness(["x", "claude", "--model", "m", "--proxy", "ftp://nope:21"], {
      connect: async () => {
        connected = true
        throw new Error("unreachable")
      },
    })
    expect(await h.run()).toBe(2)
    expect(connected).toBe(false)
    expect(h.errors.join("")).toContain("--proxy: ")
  })

  it("uses the same configured provider for the proxy URL, key and reservation", async () => {
    const h = harness(["x", "claude", "--model", "m"], {
      loadConfig: () => ({
        ...MOCK_CONFIG,
        providers: {
          unused: { protocol: "anthropic", baseURL: "https://unused.example" },
          relay: { protocol: "anthropic", apiKey: "fixture", baseURL: "https://relay.example" },
          other: { protocol: "openai", apiKey: "other-fixture", baseURL: "https://other.example" },
        },
      }),
    })
    expect(await h.run()).toBe(0)
    expect(h.proxyConfig).toMatchObject({
      anthropicProviderId: "relay",
      anthropicBaseUrl: "https://relay.example",
      anthropicApiKey: "fixture",
      openaiProviderId: "other",
      openaiBaseUrl: "https://other.example",
      openaiApiKey: "other-fixture",
    })
  })

  it("dials a configured provider baseURL from the fallback proxy", () => {
    expect(
      selectProxyProvider(
        { relay: { protocol: "anthropic", baseURL: "https://relay.example/anthropic" } },
        "anthropic"
      ).baseURL
    ).toBe("https://relay.example/anthropic")
    expect(
      selectProxyProvider({ relay: { protocol: "anthropic" } }, "anthropic").baseURL
    ).toBeUndefined()
  })

  it("reports a codex profile whose retired chat wire was migrated", async () => {
    const config = "/home/u/.cognia/x/codex/default/config.toml"
    const h = harness(["x", "codex", "--model", "m"], {
      detect: async () => ({ installed: true, path: "/usr/bin/codex" }),
      launchHome: () => ({
        mode: "isolated",
        profile: "default",
        dir: "/home/u/.cognia/x/codex/default",
        env: { CODEX_HOME: "/home/u/.cognia/x/codex/default" },
        migratedConfig: config,
      }),
    })
    expect(await h.run()).toBe(0)
    expect(h.lines.join("")).toContain(`Updated ${config}: wire_api "chat" → "responses"`)
  })

  it("says nothing about migration when the profile was already current", async () => {
    const h = harness(["x", "codex", "--model", "m"], {
      detect: async () => ({ installed: true, path: "/usr/bin/codex" }),
    })
    expect(await h.run()).toBe(0)
    expect(h.lines.join("")).not.toContain("wire_api")
  })

  describe("codex over the fallback proxy", () => {
    const viaProxy = (agent: "claude" | "codex", baseURL?: string) =>
      harness(["x", agent, "--model", "m"], {
        detect: async () => ({ installed: true, path: `/usr/bin/${agent}` }),
        loadConfig: () => ({
          ...MOCK_CONFIG,
          cliHome: "/home/u/.cognia",
          providers: {
            ...MOCK_CONFIG.providers,
            openai: {
              protocol: "openai",
              apiKey: "sk-openai-test-key",
              ...(baseURL ? { baseURL } : {}),
            },
          },
        }),
        connect: async (cfg) => {
          if (typeof cfg === "function") cfg()
          return {
            baseUrl: "http://127.0.0.1:55555",
            apiKey: "proxy-key",
            shutdown: async () => {},
            mode: "node-proxy" as const,
          }
        },
      })

    it("warns that a custom upstream must serve the Responses API", async () => {
      const h = viaProxy("codex", "https://api.deepseek.com/v1")
      expect(await h.run()).toBe(0)
      const errors = h.errors.join("")
      expect(errors).toContain("Codex speaks only the OpenAI Responses API")
      expect(errors).toContain("https://api.deepseek.com/v1")
    })

    it("stays quiet for OpenAI's own endpoint, for claude, and through the gateway", async () => {
      const openai = viaProxy("codex")
      await openai.run()
      expect(openai.errors.join("")).not.toContain("Responses API")

      const claude = viaProxy("claude", "https://api.deepseek.com/v1")
      await claude.run()
      expect(claude.errors.join("")).not.toContain("Responses API")

      const gateway = harness(["x", "codex", "--model", "m"], {
        detect: async () => ({ installed: true, path: "/usr/bin/codex" }),
      })
      await gateway.run()
      expect(gateway.errors.join("")).not.toContain("Responses API")
    })
  })

  describe("codexProxyResponsesWarning", () => {
    it("is null without a custom upstream or for api.openai.com in any case", () => {
      expect(codexProxyResponsesWarning(undefined)).toBeNull()
      expect(codexProxyResponsesWarning("")).toBeNull()
      expect(codexProxyResponsesWarning("https://api.openai.com/v1")).toBeNull()
      expect(codexProxyResponsesWarning("https://API.OpenAI.com")).toBeNull()
    })

    it("names any other upstream, including one it cannot parse", () => {
      expect(codexProxyResponsesWarning("https://openrouter.ai/api/v1")).toContain(
        "forwards /v1/responses to https://openrouter.ai/api/v1 unchanged"
      )
      expect(codexProxyResponsesWarning("not a url")).toContain("to not a url unchanged")
    })
  })
})
