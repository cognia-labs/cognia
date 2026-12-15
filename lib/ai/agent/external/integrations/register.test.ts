import { ProtocolAdapterRegistry } from "../protocol-adapter"
import {
  prepareExternalAgentConnection,
  registerBuiltinProtocolAdapters,
  threadSystemPromptFor,
} from "./register"
import { CODEX_THREAD_APP_NOTE } from "@cognia/agent-codex/runtime-policy"
import { buildDshChannelManifest } from "@cognia/agent-dsh/install"
import type { ExternalAgentConfig } from "@cognia/agent-contracts/external-agent"
import { dshManagedLaunchHost } from "./dsh"
import { openCodeV2RuntimePolicy } from "./opencode"
import { aiderRuntimePolicy } from "@cognia/agent-aider/manifest"

afterEach(() => jest.restoreAllMocks())

it.each(["cognia-sdk-readonly", "cognia-acp"])(
  "prepares the real installed DSH launch for %s",
  async (profile) => {
    const digest = "a".repeat(64)
    const facts = {
      manifestJson: JSON.stringify(
        buildDshChannelManifest({ lockfileDigest: digest, compositionDigest: digest })
      ),
      lockfileDigest: digest,
      compositionDigest: digest,
      nodeVersion: "v26.3.1",
      platform: "darwin-arm64",
      strayPatchPaths: [],
      hasNativeToolchain: true,
      runtimeHome: "/owned/dsh",
      nodePath: "/owned/node",
      defaultWorkspace: "/work",
      parentEnv: { PATH: "/bin" },
    }
    jest.spyOn(dshManagedLaunchHost, "readRuntimeFacts").mockResolvedValue(facts)
    const readKey = jest.spyOn(dshManagedLaunchHost, "readApiKey").mockResolvedValue("fixture-key")
    const config = {
      id: "saved",
      name: "DSH",
      enabled: true,
      protocol: profile === "cognia-acp" ? "acp" : "dsh-sdk",
      transport: "stdio",
      process: { command: "", cwd: "/project" },
      metadata: { dshProfileId: profile },
    } as ExternalAgentConfig
    const launch = await prepareExternalAgentConnection(config)
    expect(launch.process).toMatchObject({
      command: "/owned/node",
      cwd: "/project",
      args: ["/owned/dsh/launcher.mjs", expect.stringMatching(/host\.(sdk-readonly|acp)\.yml$/)],
      env: { DEEPSEEK_API_KEY: "fixture-key" },
    })
    expect(readKey).toHaveBeenCalledWith(config)
    expect(config.process?.command).toBe("")
  }
)
it("wires runtime policies beside factories without giving unknown plugins a write grant", () => {
  const registry = new ProtocolAdapterRegistry()
  registerBuiltinProtocolAdapters(registry)
  expect(registry.getProtocols()).toHaveLength(14)
  expect(registry.runtimePolicy("codex-app-server")).toMatchObject({
    ownsExecutionRetries: true,
    ownsConnectionTimeout: true,
  })
  expect(registry.runtimePolicy("codex-siwc-app-server").processWriteScope).toBe(true)
  expect(registry.runtimePolicy("acp").handleProcessExit).toEqual(expect.any(Function))
  expect(registry.runtimePolicy("opencode-v2")).toBe(openCodeV2RuntimePolicy)
  expect(registry.runtimePolicy("aider-cli")).toBe(aiderRuntimePolicy)
  expect(registry.runtimePolicy("openclaude-cli").authoritativeSessions?.({} as never)).toBe(true)
  expect(registry.runtimePolicy("crush-http").deferredServiceStartup).toBe(true)
  expect(registry.runtimePolicy("rovo-http").deferredServiceStartup).toBe(true)
  expect(registry.runtimePolicy("codebuff-sdk").authoritativeSessions?.({} as never)).toBe(true)
  expect(registry.runtimePolicy("codebuff-sdk").deferredServiceStartup).toBe(true)
  expect(registry.runtimePolicy("plugin:custom").processWriteScope).toBeUndefined()
})

it("pins which built-in runtimes report a turn's usage to a run budget (ADR-0243 3B-2)", async () => {
  const { executionSemanticsOf } = await import("@cognia/agent-contracts/semantics")
  const registry = new ProtocolAdapterRegistry()
  registerBuiltinProtocolAdapters(registry)
  const reports = Object.fromEntries(
    registry
      .getProtocols()
      .map((protocol) => [protocol, executionSemanticsOf(registry.create(protocol)!).usageReport])
  )
  expect(reports).toEqual({
    acp: "turn",
    "codex-app-server": "turn",
    "codex-siwc-app-server": "turn",
    "opencode-v2": "turn",
    opencode: "turn",
    a2a: "none",
    "dsh-sdk": "turn",
    "pi-rpc": "turn",
    "aider-cli": "none",
    "openclaude-cli": "turn",
    "crush-http": "none",
    "continue-cli": "none",
    "rovo-http": "none",
    "codebuff-sdk": "none",
  })
})

describe("threadSystemPromptFor (ADR-0268 §2)", () => {
  const prompt = "## Project instructions\n\nUse pnpm."

  it("lets a Codex configuration replace the thread prompt by its mode", () => {
    expect(threadSystemPromptFor({ protocol: "codex-app-server" }, prompt, undefined)).toBe(
      CODEX_THREAD_APP_NOTE
    )
    expect(
      threadSystemPromptFor(
        { protocol: "codex-siwc-app-server", codexOptions: { engineMode: "pure" } },
        prompt,
        undefined
      )
    ).toBeUndefined()
    expect(threadSystemPromptFor({ protocol: "codex-app-server" }, prompt, "pure")).toBeUndefined()
  })

  it("leaves the thread prompt to every integration without a say", () => {
    expect(threadSystemPromptFor({ protocol: "acp" }, prompt, "pure")).toBe(prompt)
    expect(threadSystemPromptFor({ protocol: "a2a" }, prompt, undefined)).toBe(prompt)
  })
})
