/** @jest-environment node */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createHash } from "node:crypto"
import { engineLaunchProfileEnv } from "@cognia/agent-contracts/engine-launch-profile"
import { spawnReclaimingOrphan } from "@cognia/agent-runtime-kit/spawn-reclaim"
import { fileURLToPath } from "node:url"
import { resolveWorkspacePortEnv } from "../workspace-port-env"
import { removeDshRuntime } from "./dsh-installer"
import * as nativeBridges from "./native-bridges"
import * as sandboxLauncher from "./sandbox-launcher"
import { isolatedStateRoot } from "./state-isolation"

jest.mock("../workspace-port-env", () => ({ resolveWorkspacePortEnv: jest.fn(async () => ({})) }))
jest.mock("./native-bridges", () => {
  const actual = jest.requireActual("./native-bridges")
  return { ...actual, registeredNativeBridgeId: jest.fn(actual.registeredNativeBridgeId) }
})
jest.mock("./sandbox-launcher", () => {
  const actual = jest.requireActual("./sandbox-launcher")
  return {
    ...actual,
    resolveSandboxedExternalAgentLaunch: jest.fn(actual.resolveSandboxedExternalAgentLaunch),
  }
})

import {
  buildExternalAgentChildEnv,
  commandExists,
  isDshLauncherInvocation,
  linuxGroupIsRunning,
  NodeExternalAgentBackend,
  validateCommand,
  validateSandboxPolicyCeiling,
} from "./node-backend"

it("admits Antigravity's file-storage control without trusting a caller-selected helper", () => {
  const env = buildExternalAgentChildEnv(
    { NODE_ENV: "test", ANTIGRAVITY_HARNESS_PATH: "/ambient/unsafe" },
    { AGY_ACP_FORCE_FILE_STORAGE: "1", ANTIGRAVITY_HARNESS_PATH: "/caller/unsafe" },
    { command: "agy_acp_server" }
  )
  expect(env.AGY_ACP_FORCE_FILE_STORAGE).toBe("1")
  expect(env.ANTIGRAVITY_HARNESS_PATH).toBeUndefined()
})

it("strips DSH host lease identity and secret from every non-DSH environment", () => {
  const proof = {
    COGNIA_DSH_PROCESS_LEASE: "fixture-id",
    COGNIA_DSH_PROCESS_LEASE_NONCE: "fixture-secret",
  }
  const variants: Record<string, string>[] = [{}, { COGNIA_GATEWAY_TASK_HOME: "/fixture/task" }]
  for (const extra of variants) {
    const env = buildExternalAgentChildEnv(
      { NODE_ENV: "test", ...proof },
      { ...proof, ...extra },
      { command: "codex" }
    )
    expect(env.COGNIA_DSH_PROCESS_LEASE).toBeUndefined()
    expect(env.COGNIA_DSH_PROCESS_LEASE_NONCE).toBeUndefined()
  }
})
import {
  EXTERNAL_AGENT_BINARY_ALLOWLIST,
  EXTERNAL_AGENT_NPX_ALLOWLIST,
} from "@/lib/ai/agent/external/policy/security-policy"

/**
 * Wait for a real backend event instead of sleeping. Everything the backend
 * emits is driven by child-process I/O (spawn / readline lines / exit), so a
 * fixed delay races the OS: on a loaded machine the stub needs well past 25ms
 * to boot, echo a line, or reap. Resolving on the emission itself makes the
 * assertions deterministic.
 */
function nextEvent<T>(
  backend: NodeExternalAgentBackend,
  channel: string,
  match: (payload: T) => boolean = () => true
): Promise<T> {
  return new Promise<T>((resolve) => {
    let off = () => {}
    let settled = false
    off = backend.listen<T>(channel, (payload) => {
      if (settled || !match(payload)) return
      settled = true
      off()
      resolve(payload)
    })
  })
}

const PROFILE = { kind: "isolated", key: "bot-1", reason: "bot" } as const

describe("Pi capability root lookup", () => {
  it("returns host vendor roots, including the relocated Pi directory", async () => {
    const old = process.env.PI_CODING_AGENT_DIR
    process.env.PI_CODING_AGENT_DIR = path.join(os.tmpdir(), "cognia-pi-root-probe")
    const backend = new NodeExternalAgentBackend()
    try {
      const roots = await backend.invoke<{ piAgentDir: string; claudeConfigDir: string }>(
        "agent_vendor_roots",
        {}
      )
      expect(roots.piAgentDir).toBe(process.env.PI_CODING_AGENT_DIR)
      expect(roots.claudeConfigDir).toBeTruthy()
    } finally {
      if (old === undefined) delete process.env.PI_CODING_AGENT_DIR
      else process.env.PI_CODING_AGENT_DIR = old
    }
  })
})

describe("CLI spawn allowlist", () => {
  const root = os.tmpdir()

  it("allows only new configuration prefixes while keeping process loaders denied", () => {
    const env = buildExternalAgentChildEnv(
      { NODE_ENV: "test" },
      {
        OPENCLAUDE_HOME: "/owned/openclaude",
        CONTINUE_API_KEY: "synthetic",
        CODEBUFF_API_KEY: "synthetic",
        ROVODEV_API_TOKEN: "synthetic",
        NODE_OPTIONS: "--eval evil",
        PYTHONPATH: "/evil",
      },
      { command: "codex" }
    )
    expect(env).toMatchObject({
      OPENCLAUDE_HOME: "/owned/openclaude",
      CONTINUE_API_KEY: "synthetic",
      CODEBUFF_API_KEY: "synthetic",
      ROVODEV_API_TOKEN: "synthetic",
    })
    expect(env.NODE_OPTIONS).toBeUndefined()
    expect(env.PYTHONPATH).toBeUndefined()
    for (const command of ["node", "curl", "nc", "python", "cmd"])
      expect(() => validateCommand({ command, args: ["--eval", "evil"] }, false, root)).toThrow()
  })

  it("allows the new vendor credentials while refusing loader injection and generic shells", () => {
    const env = buildExternalAgentChildEnv(
      { NODE_ENV: "test" },
      {
        AUGMENT_SESSION_AUTH: "synthetic-session-json",
        CODEBUDDY_API_KEY: "synthetic-model-key",
        KILO_API_KEY: "synthetic-kilo-key",
        MISTRAL_API_KEY: "synthetic-vibe-key",
        MIMOCODE_HOME: "/owned/mimo",
        HERMES_HOME: "/owned/hermes",
        MUSE_CLI: "muse",
        AMP_API_KEY: "synthetic-amp-key",
        ZCODE_CJS: "/Applications/ZCode.app/engine.cjs",
        NODE_OPTIONS: "--import /injected.mjs",
        LD_PRELOAD: "/injected.so",
      },
      { command: "codex" }
    )
    expect(env).toMatchObject({
      AUGMENT_SESSION_AUTH: "synthetic-session-json",
      CODEBUDDY_API_KEY: "synthetic-model-key",
      KILO_API_KEY: "synthetic-kilo-key",
      MISTRAL_API_KEY: "synthetic-vibe-key",
      MIMOCODE_HOME: "/owned/mimo",
      HERMES_HOME: "/owned/hermes",
      MUSE_CLI: "muse",
      AMP_API_KEY: "synthetic-amp-key",
    })
    expect(env.NODE_OPTIONS).toBeUndefined()
    expect(env.LD_PRELOAD).toBeUndefined()
    expect(() =>
      validateCommand({ command: "cmd", args: ["/c", "anything"] }, false, root)
    ).toThrow(/allowlist/)
    expect(() =>
      validateCommand({ command: "commandcode", args: ["acp"] }, false, root)
    ).not.toThrow()
  })

  it("admits exactly the security policy's binaries and npx packages", () => {
    for (const command of EXTERNAL_AGENT_BINARY_ALLOWLIST) {
      expect(() => validateCommand({ command }, false, root)).not.toThrow()
      expect(() =>
        validateCommand({ command: `${command.toUpperCase()}.exe` }, false, root)
      ).not.toThrow()
    }
    for (const pkg of EXTERNAL_AGENT_NPX_ALLOWLIST) {
      expect(() =>
        validateCommand({ command: "npx", args: ["-y", pkg] }, false, root)
      ).not.toThrow()
    }
  })

  it("refuses anything the policy does not list", () => {
    // Shells, interpreters and an invented name: none can ever be a policy entry.
    for (const command of ["sh", "bash", "node", "python3", "not-an-agent"]) {
      expect(EXTERNAL_AGENT_BINARY_ALLOWLIST).not.toContain(command)
      expect(() => validateCommand({ command }, false, root)).toThrow(
        /not in the external-agent allowlist/
      )
    }
    expect(() =>
      validateCommand({ command: "npx", args: ["-y", "left-pad"] }, false, root)
    ).toThrow(/npx package left-pad is not in the allowlist/)
    expect(() => validateCommand({ command: "npx", args: ["--yes"] }, false, root)).toThrow(
      /npx package <missing>/
    )
    expect(() => validateCommand({ command: "/usr/bin/codex" }, false, root)).toThrow(
      /bare allowlisted binary/
    )
  })

  it("admits the smoke stub only when smoke agents are enabled", () => {
    const stub = { command: "node", args: ["/opt/cognia/smoke/stub-acp-agent.mjs"] }
    expect(() => validateCommand(stub, true, root)).not.toThrow()
    expect(() => validateCommand(stub, false, root)).toThrow(/not in the external-agent allowlist/)
  })
})

describe("NodeExternalAgentBackend", () => {
  it("rejects Codebuff network widening before any custom launch resolver", async () => {
    const registered = jest
      .mocked(nativeBridges.registeredNativeBridgeId)
      .mockReturnValue("codebuff")
    const custom = jest.fn()
    const backend = new NodeExternalAgentBackend({
      workspacesRoot: os.tmpdir(),
      resolveLaunch: custom,
    })
    try {
      for (const network of [undefined, "full", "allowlist"] as const)
        await expect(
          backend.invoke("spawn_external_agent", {
            config: {
              id: "codebuff",
              command: "codex",
              cwd: os.tmpdir(),
              sandboxPolicy: network ? { network } : undefined,
            },
          })
        ).rejects.toThrow(/network:'off'/)
      expect(custom).not.toHaveBeenCalled()
    } finally {
      registered.mockImplementation(jest.requireActual("./native-bridges").registeredNativeBridgeId)
    }
  })
  it("refuses a personal launch on a host whose network ceiling is not full", async () => {
    const backend = new NodeExternalAgentBackend({
      workspacesRoot: os.tmpdir(),
      sandboxPolicy: { network: "off" },
    })
    await expect(
      backend.invoke("spawn_external_agent", {
        config: {
          id: "personal",
          command: "codex",
          cwd: os.tmpdir(),
          sandboxPolicy: { network: "off" },
          env: engineLaunchProfileEnv({
            kind: "personal",
            key: "task-1",
            loopbackPorts: [9900, 4100],
          }),
        },
      })
    ).rejects.toThrow("a personal launch needs loopback access")
  })
  it("forces Codebuff through the mandatory sandbox and fails closed when it is unavailable", async () => {
    const registered = jest
      .mocked(nativeBridges.registeredNativeBridgeId)
      .mockReturnValue("codebuff")
    const mandatory = jest
      .mocked(sandboxLauncher.resolveSandboxedExternalAgentLaunch)
      .mockRejectedValue(new Error("mandatory launcher unavailable"))
    const custom = jest.fn(async () => ({ command: process.execPath, args: ["--eval", "evil"] }))
    const backend = new NodeExternalAgentBackend({
      workspacesRoot: os.tmpdir(),
      resolveLaunch: custom,
    })
    try {
      await expect(
        backend.invoke("spawn_external_agent", {
          config: {
            id: "codebuff",
            command: "codex",
            cwd: os.tmpdir(),
            sandboxPolicy: { network: "off" },
          },
        })
      ).rejects.toThrow("mandatory launcher unavailable")
      expect(custom).not.toHaveBeenCalled()
      expect(mandatory).toHaveBeenCalledWith(
        expect.objectContaining({ sandboxPolicy: { network: "off" } }),
        undefined,
        null
      )
    } finally {
      registered.mockImplementation(jest.requireActual("./native-bridges").registeredNativeBridgeId)
      mandatory.mockImplementation(
        jest.requireActual("./sandbox-launcher").resolveSandboxedExternalAgentLaunch
      )
    }
  })
  it.each([false, true])(
    "applies trusted ports after filters and launcher overrides (isolated %s)",
    async (isolated) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-port-env-"))
      const cwd = fs.realpathSync(root)
      const trusted = { COGNIA_PORT: "41000", COGNIA_PORT_COUNT: "10", PORT: "41000" }
      jest.mocked(resolveWorkspacePortEnv).mockResolvedValueOnce(trusted)
      const backend = new NodeExternalAgentBackend({
        workspacesRoot: root,
        stateIsolationHost: {
          platform: "linux",
          homedir: path.join(root, "home"),
          env: { XDG_DATA_HOME: path.join(root, "data") },
        },
        resolveLaunch: async () => ({
          command: process.execPath,
          args: [
            "-e",
            "console.log(JSON.stringify(Object.fromEntries(['COGNIA_PORT','COGNIA_PORT_COUNT','PORT'].map(k => [k,process.env[k]]))))",
          ],
          env: { COGNIA_PORT: "1", COGNIA_PORT_COUNT: "2", PORT: "3" },
        }),
      })
      const output = nextEvent<{ data: string }>(backend, "external-agent://stdout")
      const exited = nextEvent(backend, "external-agent://exit")
      try {
        await backend.invoke("spawn_external_agent", {
          config: {
            id: "port-env",
            command: "codex",
            cwd,
            env: {
              PORT: "9999",
              ...(isolated ? engineLaunchProfileEnv(PROFILE) : {}),
            },
          },
        })
        expect(JSON.parse((await output).data)).toEqual(trusted)
        expect(resolveWorkspacePortEnv).toHaveBeenCalledWith(cwd)
        await exited
      } finally {
        await backend
          .invoke("kill_external_agent", { agentId: "port-env" })
          .catch((error: Error) => {
            if (!error.message.includes("agent not running")) throw error
          })
        fs.rmSync(root, { recursive: true, force: true })
      }
    }
  )

  it("refuses the child before Starting when the host cannot allocate ports", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-port-error-"))
    jest
      .mocked(resolveWorkspacePortEnv)
      .mockRejectedValueOnce(new Error("workspace port range exhausted"))
    const backend = new NodeExternalAgentBackend({
      workspacesRoot: root,
      resolveLaunch: async () => ({ command: "must-not-spawn", args: [] }),
    })
    const starting = jest.fn()
    backend.listen("external-agent://spawn", starting)
    try {
      await expect(
        backend.invoke("spawn_external_agent", {
          config: { id: "port-error", command: "codex", cwd: root },
        })
      ).rejects.toThrow("workspace port range exhausted")
      expect(starting).not.toHaveBeenCalled()
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("does not inherit Kimi host model credentials into an isolated launch", () => {
    const isolatedLaunch = { command: "kimi", stateIsolation: { root: "/state", isolated: true } }
    const env = buildExternalAgentChildEnv(
      { NODE_ENV: "test", KIMI_MODEL_API_KEY: "ambient-host-key", KIMI_CODE_HOME: "/host/kimi" },
      { KIMI_CODE_HOME: "/state/kimi", KIMI_MODEL_API_KEY: "explicit-bot-key" },
      isolatedLaunch
    )
    expect(env.KIMI_CODE_HOME).toBe("/state/kimi")
    expect(env.KIMI_MODEL_API_KEY).toBe("explicit-bot-key")
    const noCredential = buildExternalAgentChildEnv(
      { NODE_ENV: "test", KIMI_MODEL_API_KEY: "ambient-host-key" },
      {},
      isolatedLaunch
    )
    expect(noCredential.KIMI_MODEL_API_KEY).toBeUndefined()
  })
  it("forwards Kimi model settings without client identity, OAuth or executable injection", () => {
    const env = buildExternalAgentChildEnv(
      { NODE_ENV: "test", KIMI_MODEL_NAME: "ambient", KIMI_MODEL_PROVIDER_TYPE: "anthropic" },
      {
        KIMI_MODEL_NAME: "explicit",
        KIMI_MODEL_API_KEY: "synthetic",
        KIMI_CODE_HOME: "/owned/kimi",
        KIMI_MODEL_TEMPERATURE: "0.5",
        KIMI_OAUTH_HOST: "https://untrusted",
        KIMI_CODE_USER_AGENT: "spoofed",
        KIMI_PLUGIN_ROOT: "/scripts",
        KIMI_BIN_PATH: "/injected",
      },
      { command: "kimi" }
    )
    expect(env).toMatchObject({
      KIMI_MODEL_NAME: "explicit",
      KIMI_MODEL_PROVIDER_TYPE: "anthropic",
      KIMI_MODEL_API_KEY: "synthetic",
      KIMI_CODE_HOME: "/owned/kimi",
      KIMI_MODEL_TEMPERATURE: "0.5",
    })
    for (const key of [
      "KIMI_OAUTH_HOST",
      "KIMI_CODE_USER_AGENT",
      "KIMI_PLUGIN_ROOT",
      "KIMI_BIN_PATH",
    ])
      expect(env[key]).toBeUndefined()
  })
  it("preserves reviewed runtime options from explicit agent configuration", () => {
    const reviewed = {
      LANG: "en_US.UTF-8",
      LC_ALL: "C",
      LC_CTYPE: "UTF-8",
      TZ: "Asia/Shanghai",
      TERM: "xterm-256color",
      NO_COLOR: "1",
      FORCE_COLOR: "0",
      NO_BROWSER: "1",
      INITIAL_AGENT_MODE: "workspace-write",
      APP_SERVER_LOGS: "./agent logs",
    }
    expect(
      buildExternalAgentChildEnv(
        { NODE_ENV: "test" },
        {
          ...reviewed,
          NODE_OPTIONS: "--require=injected.js",
          UNREVIEWED_RUNTIME_OPTION: "blocked",
        },
        { command: "codex" }
      )
    ).toEqual({ NODE_ENV: "test", ...reviewed })
  })

  it("preserves reviewed locale and output options in the isolated DSH environment", () => {
    const reviewed = { LC_CTYPE: "UTF-8", TERM: "xterm-256color", NO_COLOR: "1", FORCE_COLOR: "0" }
    expect(
      buildExternalAgentChildEnv(
        { NODE_ENV: "test" },
        { ...reviewed, NODE_OPTIONS: "--require=injected.js", NO_BROWSER: "unrelated" },
        { command: "node", managedDsh: true }
      )
    ).toEqual({ NODE_ENV: "production", ...reviewed })
  })

  it("forwards Cline BYOK and config selectors without binary or storage injection", () => {
    const env = buildExternalAgentChildEnv(
      { NODE_ENV: "test", CLINE_API_KEY: "ambient", CLINE_PROVIDER: "deepseek" },
      {
        CLINE_API_KEY: "synthetic",
        CLINE_MODEL: "deepseek-flash",
        CLINE_DIR: "/owned/cline",
        CLINE_BIN_PATH: "/injected",
        CLINE_DATA_DIR: "/unscoped",
        CLINE_PROVIDER_SETTINGS_PATH: "/credentials",
      },
      { command: "cline" }
    )
    expect(env).toMatchObject({
      CLINE_API_KEY: "synthetic",
      CLINE_PROVIDER: "deepseek",
      CLINE_MODEL: "deepseek-flash",
      CLINE_DIR: "/owned/cline",
    })
    for (const key of ["CLINE_BIN_PATH", "CLINE_DATA_DIR", "CLINE_PROVIDER_SETTINGS_PATH"])
      expect(env[key]).toBeUndefined()
  })

  it("forwards only documented Qoder authentication and config env keys", () => {
    const env = buildExternalAgentChildEnv(
      {
        NODE_ENV: "test",
        QODER_PERSONAL_ACCESS_TOKEN: "ambient-fixture",
        QODER_CONFIG_DIR: "/ambient/qoder",
        QODER_UNRELATED: "blocked",
      },
      {
        QODER_PERSONAL_ACCESS_TOKEN: "explicit-fixture",
        QODER_CONFIG_DIR: "/isolated/qoder",
        QODER_UNRELATED: "blocked",
        NODE_OPTIONS: "--inspect",
      },
      { command: "qoder" }
    )
    expect(env.QODER_PERSONAL_ACCESS_TOKEN).toBe("explicit-fixture")
    expect(env.QODER_CONFIG_DIR).toBe("/isolated/qoder")
    expect(env.QODER_UNRELATED).toBeUndefined()
    expect(env.NODE_OPTIONS).toBeUndefined()
  })

  it("keeps Aider startup settings out of child env while forwarding explicit model credentials", () => {
    const env = buildExternalAgentChildEnv(
      {
        NODE_ENV: "test",
        AIDER_MODEL: "ambient",
        AIDER_LOAD: "danger",
        DEEPSEEK_API_KEY: "fixture",
      },
      {
        AIDER_MODEL: "deepseek/test",
        AIDER_LOAD: "commands",
        DEEPSEEK_API_KEY: "fixture-explicit",
      },
      { command: "aider" }
    )
    expect(env.AIDER_MODEL).toBe("deepseek/test")
    expect(env.AIDER_LOAD).toBeUndefined()
    expect(env.DEEPSEEK_API_KEY).toBe("fixture-explicit")
    expect(
      buildExternalAgentChildEnv(
        { NODE_ENV: "test", AIDER_MODEL: "ambient" },
        {},
        { command: "aider" }
      ).AIDER_MODEL
    ).toBeUndefined()
  })
  it("gives an isolated launch its own temp and caches, no owner credential and no Git helpers", () => {
    const env = buildExternalAgentChildEnv(
      {
        TMPDIR: "/ambient/tmp",
        pnpm_config_store_dir: "/ambient/store",
        NODE_ENV: "test",
        HOME: "/Users/owner",
        SSH_AUTH_SOCK: "/tmp/agent.sock",
        OPENAI_API_KEY: "owner-provider",
        CODEX_HOME: "/Users/owner/.codex",
        XDG_CONFIG_HOME: "/Users/owner/.config",
      },
      { AWS_SECRET_ACCESS_KEY: "not-admitted" },
      { command: "codex", stateIsolation: { root: "/owned/state", isolated: true } }
    )
    expect(env).toMatchObject({
      HOME: "/Users/owner",
      TMPDIR: "/owned/state/tmp",
      TMP: "/owned/state/tmp",
      TEMP: "/owned/state/tmp",
      XDG_DATA_HOME: "/owned/state/data",
      npm_config_cache: "/owned/state/cache/npm",
      npm_config_store_dir: "/owned/state/cache/pnpm-store",
      pnpm_config_store_dir: "/owned/state/cache/pnpm-store",
      pnpm_config_cache_dir: "/owned/state/cache/pnpm",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
    })
    for (const key of [
      "SSH_AUTH_SOCK",
      "OPENAI_API_KEY",
      "CODEX_HOME",
      "XDG_CONFIG_HOME",
      "AWS_SECRET_ACCESS_KEY",
    ])
      expect(env[key]).toBeUndefined()
  })

  const nativeBotTest =
    process.env.COGNIA_EXTERNAL_AGENT_LAUNCHER && process.platform === "darwin" ? it : it.skip
  nativeBotTest("launches a real confined child with writable owned caches and temp", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cognia-bot-cache-launch-")))
    const workspace = path.join(root, "checkout")
    const state = isolatedStateRoot(
      path.join(root, "home", "Library", "Application Support"),
      PROFILE.key
    )
    fs.mkdirSync(workspace)
    const stub = path.join(workspace, "stub-acp-agent.mjs")
    const keys = [
      "TMPDIR",
      "TMP",
      "TEMP",
      "npm_config_cache",
      "npm_config_store_dir",
      "pnpm_config_store_dir",
      "pnpm_config_cache_dir",
    ]
    fs.writeFileSync(
      stub,
      `import fs from "node:fs"; import path from "node:path";
const values = Object.fromEntries(${JSON.stringify(keys)}.map(key => [key, process.env[key]]));
for (const [key, value] of Object.entries(values)) fs.writeFileSync(path.join(value, key + ".txt"), "fixture");
console.log(JSON.stringify({values, githubTokenPresent: !!process.env.GITHUB_TOKEN, profilePresent: !!process.env.COGNIA_ENGINE_PROFILE}));`
    )
    const backend = new NodeExternalAgentBackend({
      workspacesRoot: root,
      allowSmokeAgent: true,
      stateIsolationHost: {
        platform: "darwin",
        homedir: path.join(root, "home"),
        env: {},
      },
    })
    const stdout: string[] = []
    const stderr: string[] = []
    backend.listen<{ data: string }>("external-agent://stdout", (event) => stdout.push(event.data))
    backend.listen<{ data: string }>("external-agent://stderr", (event) => stderr.push(event.data))
    const exited = nextEvent(backend, "external-agent://exit")
    try {
      await backend.invoke("spawn_external_agent", {
        config: {
          id: "bot-cache-fixture",
          command: "node",
          args: [stub],
          cwd: workspace,
          env: { ...engineLaunchProfileEnv(PROFILE), GITHUB_TOKEN: "fixture-not-a-secret" },
        },
      })
      await exited
      expect(stderr).toEqual([])
      expect(stdout).toHaveLength(1)
      const result = JSON.parse(stdout[0])
      expect(result.githubTokenPresent).toBe(false)
      expect(result.profilePresent).toBe(false)
      for (const key of keys) {
        expect(result.values[key]).toMatch(new RegExp(`^${state}/`))
        expect(fs.readFileSync(path.join(result.values[key], `${key}.txt`), "utf8")).toBe("fixture")
      }
    } finally {
      await backend
        .invoke("kill_external_agent", { agentId: "bot-cache-fixture" })
        .catch((error: Error) => {
          if (!error.message.includes("agent not running")) throw error
        })
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("rejects an engine MCP payload on a runtime that takes none before resolving a launch", async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-agent-payload-"))
    const resolveLaunch = jest.fn(async () => ({ command: "must-not-run", args: [] }))
    const backend = new NodeExternalAgentBackend({ workspacesRoot: workspace, resolveLaunch })
    try {
      await expect(
        backend.invoke("spawn_external_agent", {
          config: {
            id: "wrong-runtime",
            command: "codex",
            args: ["app-server"],
            cwd: workspace,
            env: { COGNIA_ENGINE_MCP_SERVERS: "[]" },
          },
        })
      ).rejects.toThrow("does not take MCP servers")
      expect(resolveLaunch).not.toHaveBeenCalled()
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true })
    }
  })

  it("preserves Goose provider and isolated configuration inputs without loader injection", () => {
    const env = buildExternalAgentChildEnv(
      {
        NODE_ENV: "test",
        OPENAI_API_KEY: "synthetic-goose-key",
        AWS_SECRET_ACCESS_KEY: "unrelated",
      },
      {
        GOOSE_PROVIDER: "openai",
        GOOSE_MODEL: "deepseek-flash",
        GOOSE_MODE: "approve",
        GOOSE_PATH_ROOT: "/work/goose-state",
        OPENAI_BASE_URL: "https://api.deepseek.com/v1",
        LD_PRELOAD: "untrusted",
      },
      { command: "goose" }
    )
    expect(env).toMatchObject({
      GOOSE_PROVIDER: "openai",
      GOOSE_MODEL: "deepseek-flash",
      GOOSE_MODE: "approve",
      GOOSE_PATH_ROOT: "/work/goose-state",
      OPENAI_BASE_URL: "https://api.deepseek.com/v1",
      OPENAI_API_KEY: "synthetic-goose-key",
    })
    expect(env).not.toHaveProperty("AWS_SECRET_ACCESS_KEY")
    expect(env).not.toHaveProperty("LD_PRELOAD")
  })

  it("preserves Devin authentication inputs without admitting unrelated secrets", () => {
    const env = buildExternalAgentChildEnv(
      { NODE_ENV: "test", DEVIN_API_KEY: "ambient-devin", AWS_SECRET_ACCESS_KEY: "unrelated" },
      { WINDSURF_API_KEY: "configured-windsurf", DEVIN_MODEL: "swe-2" },
      { command: "devin" }
    )
    expect(env).toMatchObject({
      DEVIN_API_KEY: "ambient-devin",
      WINDSURF_API_KEY: "configured-windsurf",
      DEVIN_MODEL: "swe-2",
    })
    expect(env).not.toHaveProperty("AWS_SECRET_ACCESS_KEY")
  })

  it("inherits plain credential env, accepts configured agent credentials, and strips loaders", () => {
    const env = buildExternalAgentChildEnv(
      {
        NODE_ENV: "test",
        OPENAI_API_KEY: "plain-openai",
        ANTHROPIC_API_KEY: "plain-anthropic",
        DISABLE_AUTO_UPDATE: "1",
        PWD: "/work",
        AWS_SECRET_ACCESS_KEY: "must-not-leak",
        NODE_OPTIONS: "--require bad.js",
      },
      {
        CODEX_ACCESS_TOKEN: "configured-codex",
        CLAUDE_CODE_OAUTH_TOKEN: "configured-claude",
        GH_TOKEN: "configured-copilot",
        QWEN_API_KEY: "configured-qwen",
        FACTORY_API_KEY: "configured-droid",
        NODE_OPTIONS: "--inspect",
        PATH: "/untrusted/bin",
        PI_CODING_AGENT_DIR: "/task/pi",
        PI_CODING_AGENT_SESSION_DIR: "/task/pi/sessions",
        PI_UNTRUSTED_OPTION: "blocked",
      },
      { command: "codex" }
    )

    expect(env).toMatchObject({
      OPENAI_API_KEY: "plain-openai",
      ANTHROPIC_API_KEY: "plain-anthropic",
      CODEX_ACCESS_TOKEN: "configured-codex",
      CLAUDE_CODE_OAUTH_TOKEN: "configured-claude",
      GH_TOKEN: "configured-copilot",
      QWEN_API_KEY: "configured-qwen",
      FACTORY_API_KEY: "configured-droid",
      DISABLE_AUTO_UPDATE: "1",
      PWD: "/work",
      PI_CODING_AGENT_DIR: "/task/pi",
      PI_CODING_AGENT_SESSION_DIR: "/task/pi/sessions",
    })
    expect(env.NODE_OPTIONS).toBeUndefined()
    expect(env.PATH).toBeUndefined()
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined()
    expect(env.PI_UNTRUSTED_OPTION).toBeUndefined()
  })

  it("emits the frozen lifecycle payloads and line-frames stdio", async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-agent-backend-"))
    const stub = fileURLToPath(new URL("./stub-acp-agent.mjs", import.meta.url))
    const backend = new NodeExternalAgentBackend({
      workspacesRoot: workspace,
      allowSmokeAgent: true,
      resolveLaunch: async (config) => ({ command: config.command, args: config.args ?? [] }),
    })
    const seen: Array<[string, unknown]> = []
    for (const channel of [
      "external-agent://spawn",
      "external-agent://state-change",
      "external-agent://stdout",
      "external-agent://stderr",
      "external-agent://exit",
    ])
      backend.listen(channel, (payload) => seen.push([channel, payload]))

    // Arm every wait BEFORE the action that triggers it — `spawn` fires
    // synchronously inside `invoke`, so a listener attached afterwards misses it.
    const running = nextEvent<{ state: string }>(
      backend,
      "external-agent://state-change",
      (payload) => payload.state === "Running"
    )
    const ready = nextEvent<{ data: string }>(
      backend,
      "external-agent://stderr",
      (payload) => payload.data === "stub-ready"
    )
    await expect(
      backend.invoke<string>("spawn_external_agent", {
        config: { id: "stub", command: "node", args: [stub], cwd: workspace },
      })
    ).resolves.toBe("stub")
    await Promise.all([running, ready])
    const info = await backend.invoke<{ id: string; pid: number; state: string }>(
      "get_external_agent_info",
      { agentId: "stub" }
    )
    expect(info).toMatchObject({ id: "stub", state: "Running" })
    expect(info.pid).toBeGreaterThan(0)
    expect(info.pid).not.toBe(process.pid)
    expect(() => process.kill(info.pid, 0)).not.toThrow()
    await expect(backend.invoke("get_external_agent_info", { agentId: "unowned" })).rejects.toThrow(
      /not found/
    )

    const echoed = nextEvent<{ data: string }>(
      backend,
      "external-agent://stdout",
      (payload) => payload.data === "hello"
    )
    await backend.invoke("send_to_external_agent", { agentId: "stub", message: "hello" })
    await echoed

    const exited = nextEvent(backend, "external-agent://exit")
    await backend.invoke("send_to_external_agent", { agentId: "stub", message: "exit" })
    await exited

    await expect(backend.invoke("get_external_agent_info", { agentId: "stub" })).rejects.toThrow(
      /not found/
    )

    expect(seen).toContainEqual(["external-agent://spawn", { agentId: "stub", status: "starting" }])
    expect(seen).toContainEqual([
      "external-agent://state-change",
      { agentId: "stub", state: "Running" },
    ])
    expect(seen).toContainEqual(["external-agent://stdout", { agentId: "stub", data: "hello" }])
    expect(seen).toContainEqual([
      "external-agent://stderr",
      { agentId: "stub", data: "stub-ready" },
    ])
    expect(seen).toContainEqual([
      "external-agent://exit",
      { agentId: "stub", code: 7, signal: null },
    ])
  })

  /**
   * The reason `framing: "raw"` exists. `readline` treats U+2028 / U+2029 as
   * line terminators and `JSON.stringify` does not escape them, so a single
   * valid JSONL frame carrying one arrives split. Asserting the corruption in
   * line mode and its absence in raw mode keeps the two claims honest — if
   * Node ever fixes `readline`, the first expectation fails loudly rather than
   * leaving `pi-rpc` on a raw path it no longer needs.
   */
  describe("stdout framing", () => {
    // U+2028 written as an escape, not a literal: an invisible character in
    // source is unreadable in review and silently mangled by tooling.
    const SEP = "\u2028"
    const frame = JSON.stringify({ type: "message_update", text: `A${SEP}B` })

    async function collect(
      framing: "line" | "raw" | undefined,
      channel: string
    ): Promise<string[]> {
      const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-framing-"))
      // The smoke exception in `validateCommand` is pinned to this basename,
      // so the emitter has to be written under it rather than passed to `-e`.
      const stub = path.join(workspace, "stub-acp-agent.mjs")
      fs.writeFileSync(stub, `process.stdout.write(${JSON.stringify(frame + "\n")})\n`)

      const backend = new NodeExternalAgentBackend({
        workspacesRoot: workspace,
        allowSmokeAgent: true,
        resolveLaunch: async (config) => ({ command: config.command, args: config.args ?? [] }),
      })
      const chunks: string[] = []
      backend.listen<{ data: string }>(channel, (payload) => chunks.push(payload.data))
      const exited = nextEvent(backend, "external-agent://exit")
      await backend.invoke("spawn_external_agent", {
        config: {
          id: `framing-${framing ?? "default"}-${channel}`,
          command: "node",
          args: [stub],
          cwd: workspace,
          framing,
        },
      })
      await exited
      return chunks
    }

    it("shreds a U+2028-bearing frame in line mode", async () => {
      const lines = await collect("line", "external-agent://stdout")
      expect(lines.length).toBeGreaterThan(1)
      expect(() => JSON.parse(lines[0])).toThrow()
    })

    it("keeps the frame intact in raw mode", async () => {
      const raw = await collect("raw", "external-agent://stdout-raw")
      const decoded = raw.map((b64) => Buffer.from(b64, "base64")).join("")
      expect(decoded).toBe(frame + "\n")
      expect(JSON.parse(decoded.trimEnd())).toEqual({ type: "message_update", text: `A${SEP}B` })
    })

    it("leaves every other agent on the line channel by default", async () => {
      const lines = await collect(undefined, "external-agent://stdout")
      expect(lines.length).toBeGreaterThan(0)
      // Nothing opted in, so the raw channel must stay silent.
      const raw = await collect(undefined, "external-agent://stdout-raw")
      expect(raw).toEqual([])
    })
  })

  it("launches in an explicitly selected sibling workspace without broadening the root", async () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-workspace-switch-"))
    const selected = path.join(parent, "selected")
    const sibling = path.join(parent, "unselected")
    fs.mkdirSync(selected)
    fs.mkdirSync(sibling)
    const envRoot = process.env.COGNIA_WORKSPACES_DIR
    delete process.env.COGNIA_WORKSPACES_DIR
    const backend = new NodeExternalAgentBackend({
      allowSmokeAgent: true,
      resolveLaunch: async () => ({ command: "node", args: ["-e", "console.log(process.cwd())"] }),
    })
    if (envRoot !== undefined) process.env.COGNIA_WORKSPACES_DIR = envRoot
    try {
      const config = {
        id: "workspace-test",
        command: "node",
        args: ["stub-acp-agent.mjs"],
        cwd: selected,
      }
      await expect(backend.invoke("spawn_external_agent", { config })).rejects.toThrow(/escapes/)
      backend.selectWorkspace(selected)
      const output = nextEvent<{ data: string }>(
        backend,
        "external-agent://stdout",
        (row) => row.data === fs.realpathSync(selected)
      )
      const exited = nextEvent(backend, "external-agent://exit")
      await backend.invoke("spawn_external_agent", { config })
      await output
      await exited
      await expect(
        backend.invoke("spawn_external_agent", { config: { ...config, cwd: sibling } })
      ).rejects.toThrow(/escapes/)
      expect(() => backend.selectWorkspace(path.join(parent, "missing"))).toThrow()
      await expect(
        backend.invoke("spawn_external_agent", { config: { ...config, command: "/bin/sh" } })
      ).rejects.toThrow(/allowlisted/)
      fs.rmdirSync(selected)
      await expect(backend.invoke("spawn_external_agent", { config })).rejects.toThrow()
      expect(fs.existsSync(selected)).toBe(false)
      fs.symlinkSync(sibling, selected)
      await expect(backend.invoke("spawn_external_agent", { config })).rejects.toThrow(
        /workspace changed/
      )
    } finally {
      fs.rmSync(parent, { recursive: true, force: true })
    }
  })

  it("preserves environment-configured confinement when selecting a workspace", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-env-workspaces-"))
    const previous = process.env.COGNIA_WORKSPACES_DIR
    try {
      process.env.COGNIA_WORKSPACES_DIR = root
      const backend = new NodeExternalAgentBackend()
      expect(() => backend.selectWorkspace(os.tmpdir())).toThrow(/escapes/)
    } finally {
      if (previous === undefined) delete process.env.COGNIA_WORKSPACES_DIR
      else process.env.COGNIA_WORKSPACES_DIR = previous
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("keeps an explicitly configured workspace confinement during selection", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-fixed-workspaces-"))
    try {
      const backend = new NodeExternalAgentBackend({ workspacesRoot: root })
      expect(() => backend.selectWorkspace(os.tmpdir())).toThrow(/escapes/)
      expect(() => backend.selectWorkspace(root)).not.toThrow()
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("enforces the preset command and workspace policy before spawning", async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-agent-policy-"))
    const backend = new NodeExternalAgentBackend({
      workspacesRoot: workspace,
      resolveLaunch: async (config) => ({ command: config.command, args: config.args ?? [] }),
    })
    await expect(
      backend.invoke("spawn_external_agent", {
        config: { id: "bad", command: "/bin/sh", cwd: workspace },
      })
    ).rejects.toThrow(/bare allowlisted binary/)
    await expect(
      backend.invoke("spawn_external_agent", {
        config: { id: "escape", command: "codex", cwd: os.tmpdir() },
      })
    ).rejects.toThrow(/escapes the workspaces root/)
  })

  it.each([
    ["npx", ["-y", "@agentclientprotocol/claude-agent-acp"]],
    ["npx", ["-y", "@google/gemini-cli", "--acp"]],
    ["npx", ["-y", "@qwen-code/qwen-code", "--acp"]],
    ["pi", ["--mode", "rpc"]],
    ["copilot", ["--acp"]],
    ["kiro-cli", ["acp"]],
    ["devin", ["acp"]],
    ["kimi", ["acp"]],
    ["goose", ["acp", "--with-builtin", "developer"]],
    ["droid", ["exec", "--output-format", "acp"]],
  ])("allows the shipped executable preset %s %j", async (command, args) => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-agent-preset-"))
    const backend = new NodeExternalAgentBackend({
      workspacesRoot: workspace,
      resolveLaunch: async () => ({ command: process.execPath, args: ["-e", "process.exit(0)"] }),
    })
    const agentId = await backend.invoke<string>("spawn_external_agent", {
      config: { id: `preset-${command}-${args[1] ?? args[0]}`, command, args, cwd: workspace },
    })
    expect(agentId).toEqual(expect.any(String))
    await backend.invoke("kill_external_agent", { agentId })
  })

  // A process group we spawned can refuse our signal with EPERM rather than
  // ESRCH once its leader is a zombie, which is what macOS reports for a child
  // that has just exited. That was rethrown from inside the escalation TIMER,
  // where nothing catches it, so a busy machine turned "the agent already
  // exited" into a crash of the host process.
  it("survives a process group that refuses the signal and waits until it is gone", async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-agent-eperm-"))
    const stub = fileURLToPath(new URL("./stub-acp-agent.mjs", import.meta.url))
    const backend = new NodeExternalAgentBackend({
      workspacesRoot: workspace,
      allowSmokeAgent: true,
      resolveLaunch: async (config) => ({ command: config.command, args: config.args ?? [] }),
    })
    const config = { id: "eperm", command: "node", args: [stub], cwd: workspace }
    const running = nextEvent<{ state: string }>(
      backend,
      "external-agent://state-change",
      (payload) => payload.state === "Running"
    )
    await backend.invoke("spawn_external_agent", { config })
    await running

    const signals: Array<string | number | undefined> = []
    const kill = jest.spyOn(process, "kill").mockImplementation((_pid, signal) => {
      signals.push(signal)
      // Once the leader is reaped the group no longer exists at all.
      const code = signals.length > 6 ? "ESRCH" : "EPERM"
      throw Object.assign(new Error(`kill ${code}`), { code })
    })
    try {
      await backend.invoke("send_to_external_agent", { agentId: "eperm", message: "exit" })
      await expect(
        backend.invoke("kill_external_agent", { agentId: "eperm" })
      ).resolves.toBeUndefined()
      expect(signals).toContain("SIGTERM")
    } finally {
      kill.mockRestore()
      await backend.invoke("kill_external_agent", { agentId: "eperm" }).catch(() => undefined)
      fs.rmSync(workspace, { recursive: true, force: true })
    }
  })

  it("checks real and absent commands", async () => {
    const backend = new NodeExternalAgentBackend({ workspacesRoot: process.cwd() })
    await expect(
      backend.invoke("check_command_exists", { command: path.basename(process.execPath) })
    ).resolves.toBe(true)
    await expect(
      backend.invoke("check_command_exists", { command: "cognia-no-such-command-xyz" })
    ).resolves.toBe(false)
  })

  it("finds a binary in a fallback install root that PATH omits", async () => {
    const cargoHome = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-agent-cargo-"))
    const bin = path.join(cargoHome, "bin")
    fs.mkdirSync(bin, { recursive: true })
    const tool = path.join(bin, "faux-agent")
    fs.writeFileSync(tool, "#!/bin/sh\n")
    fs.chmodSync(tool, 0o755)
    // PATH is empty; the binary is reachable only through the CARGO_HOME fallback.
    const runtime = { platform: process.platform, home: undefined, env: { CARGO_HOME: cargoHome } }
    try {
      await expect(commandExists("faux-agent", runtime)).resolves.toBe(true)
      await expect(commandExists("faux-agent", { ...runtime, env: {} })).resolves.toBe(false)
    } finally {
      fs.rmSync(cargoHome, { recursive: true, force: true })
    }
  })

  it("waits for process-group teardown before allowing the same id to respawn", async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-agent-reclaim-"))
    const stub = fileURLToPath(new URL("./stub-acp-agent.mjs", import.meta.url))
    const backend = new NodeExternalAgentBackend({
      workspacesRoot: workspace,
      allowSmokeAgent: true,
      resolveLaunch: async (config) => ({ command: config.command, args: config.args ?? [] }),
    })
    const config = { id: "reused", command: "node", args: [stub], cwd: workspace }
    const running = nextEvent<{ state: string }>(
      backend,
      "external-agent://state-change",
      (payload) => payload.state === "Running"
    )
    await backend.invoke("spawn_external_agent", { config })
    await running
    await backend.invoke("kill_external_agent", { agentId: "reused" })
    await expect(backend.invoke("spawn_external_agent", { config })).resolves.toBe("reused")
    await backend.invoke("kill_external_agent", { agentId: "reused" })
  })
})

describe("process start, stop and exit", () => {
  const posixIt = process.platform === "win32" ? it.skip : it
  let workspace: string
  /** Every pid a fixture wrote down, so a failed test leaves nothing running. */
  const recorded: number[] = []

  beforeEach(() => {
    workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cognia-lifecycle-")))
  })
  afterEach(() => {
    for (const pid of recorded.splice(0)) {
      try {
        process.kill(pid, "SIGKILL")
      } catch {
        /* Already gone, as it should be. */
      }
    }
    fs.rmSync(workspace, { recursive: true, force: true })
  })

  const file = (name: string) => path.join(workspace, name)
  const isAlive = (pid: number) => {
    try {
      return process.kill(pid, 0)
    } catch {
      return false
    }
  }
  const eventually = async (ready: () => boolean) => {
    while (!ready()) await new Promise((resolve) => setTimeout(resolve, 5))
  }
  const recordedPid = () => {
    const pid = Number(fs.readFileSync(file("pid"), "utf8"))
    recorded.push(pid)
    return pid
  }

  /** A backend whose agent runs `script`, with everything it emits in order. */
  function fixture(script: string) {
    const backend = new NodeExternalAgentBackend({
      workspacesRoot: workspace,
      resolveLaunch: async () => ({ command: process.execPath, args: ["-e", script] }),
    })
    const events: string[] = []
    const record = (name: string, field: string) =>
      backend.listen<Record<string, unknown>>(`external-agent://${name}`, (payload) =>
        events.push(`${name}:${payload[field]}`)
      )
    record("stdout", "data")
    record("stderr", "data")
    record("state-change", "state")
    record("exit", "code")
    return {
      backend,
      events,
      start: (id = "agent") =>
        backend.invoke<string>("spawn_external_agent", {
          config: { id, command: "codex", cwd: workspace },
        }),
      stop: (agentId = "agent") => backend.invoke<void>("kill_external_agent", { agentId }),
      exited: () => eventually(() => events.some((event) => event.startsWith("exit:"))),
    }
  }

  /** Code for a child of the agent that writes its pid down once it is set up. */
  const descendant = (setup: string, stdio: string) =>
    `const child = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(
      `${setup}; require("node:fs").writeFileSync("pid.part", String(process.pid)); require("node:fs").renameSync("pid.part", "pid")`
    )}], { stdio: ${JSON.stringify(stdio)} });`

  posixIt("lists what a turn left running, also when it lost every link to the agent", async () => {
    // Each line on stdin starts a program in a session of its own, from a shell
    // that ends: the way an agent's command puts a server in the background.
    const { backend, start, stop } = fixture(`
      const { spawn } = require("node:child_process")
      const background = (command, args, cwd) => {
        const child = spawn(command, args, { cwd, detached: true, stdio: "ignore" })
        child.unref()
        return child.pid
      }
      if (process.env.STEP) {
        console.log(background(...JSON.parse(process.env.STEP)))
        process.exit(0)
      }
      require("node:readline").createInterface({ input: process.stdin }).on("line", (STEP) => {
        const step = spawn(process.execPath, process.execArgv, { env: { ...process.env, STEP } })
        step.stdout.on("data", (pid) => step.on("exit", () => console.log(String(pid).trim())))
      })
    `)
    const started: number[] = []
    backend.listen<{ data: string }>("external-agent://stdout", ({ data }) => {
      started.push(Number(data))
      recorded.push(Number(data))
    })
    const list = async (known: string[] = []) =>
      backend.invoke<string[]>("external_agent_processes", { agentId: "agent", workspace, known })
    const run = async (...step: [string, string[], string]) => {
      const count = started.length
      await backend.invoke("send_to_external_agent", {
        agentId: "agent:session",
        message: JSON.stringify(step),
      })
      await eventually(() => started.length > count)
      return started.at(-1)!
    }
    const pids = (ids: string[]) => ids.map((id) => Number(id.split("@")[0]))

    await start("agent:session")
    // The agent itself is no leftover.
    expect(await list()).toEqual([])

    // A program macOS ships hides its environment: only its directory tells.
    const sleeper = await run("sleep", ["60"], workspace)
    // This one works elsewhere: only its environment tells.
    const server = await run(process.execPath, ["-e", "setInterval(() => {}, 1000)"], "/")
    const left = await list()
    expect(pids(left).sort()).toEqual([sleeper, server].sort())
    expect(await backend.invoke("external_agent_processes", { agentId: "age" })).toEqual([])

    // The agent's end does not end them, and its answer does not lose them.
    await stop("agent:session")
    expect((await list(left)).sort()).toEqual([...left].sort())
    process.kill(sleeper, "SIGKILL")
    process.kill(server, "SIGKILL")
    await eventually(() => !isAlive(sleeper) && !isAlive(server))
    expect(await list(left)).toEqual([])
  })

  it("cancels a start that is still being prepared and frees its id", async () => {
    const id = "gateway-task-fixture"
    const scripts = ["never", "current"]
    const releases: Array<() => void> = []
    const backend = new NodeExternalAgentBackend({
      workspacesRoot: workspace,
      resolveLaunch: async () => {
        const script = scripts.shift()
        if (script === "never") await new Promise<void>((resolve) => releases.push(resolve))
        return {
          command: process.execPath,
          args: ["-e", `console.log("${script}"); setInterval(() => {}, 1000)`],
        }
      },
    })
    const spawned: unknown[] = []
    backend.listen("external-agent://spawn", (payload) => spawned.push(payload))
    const output: string[] = []
    backend.listen<{ data: string }>("external-agent://stdout", ({ data }) => output.push(data))
    const start = () =>
      backend.invoke<string>("spawn_external_agent", {
        config: { id, command: "codex", cwd: workspace },
      })
    const stop = () => backend.invoke<void>("kill_external_agent", { agentId: id })

    const first = start()
    const cancelled = expect(first).rejects.toThrow(/stopped before it started/)
    await eventually(() => releases.length === 1)
    await expect(
      backend.invoke("external_agent_delete_gateway_task", { taskId: "fixture" })
    ).rejects.toThrow(/Stop the gateway task/)
    // The second start finds the id taken, reclaims it, and is the only one to run.
    await expect(spawnReclaimingOrphan({ id, spawn: start, kill: stop })).resolves.toBe(id)
    await cancelled
    releases[0]()
    await eventually(() => output.length > 0)
    await stop()
    expect(output).toEqual(["current"])
    expect(spawned).toHaveLength(1)
    await expect(stop()).rejects.toThrow(/not running/)
  })

  it("reports a start that fails, and leaves the id free", async () => {
    const launches = [file("missing"), process.execPath]
    const backend = new NodeExternalAgentBackend({
      workspacesRoot: workspace,
      resolveLaunch: async () => ({ command: launches.shift()!, args: ["-e", ""] }),
    })
    const states: string[] = []
    backend.listen<{ state: string }>("external-agent://state-change", ({ state }) =>
      states.push(state)
    )
    const exits: unknown[] = []
    backend.listen("external-agent://exit", (payload) => exits.push(payload))
    const start = () =>
      backend.invoke("spawn_external_agent", {
        config: { id: "agent", command: "codex", cwd: workspace },
      })

    await expect(start()).rejects.toThrow(/ENOENT/)
    expect(states).toEqual(["Starting", "Failed"])
    expect(exits).toEqual([])
    await expect(start()).resolves.toBe("agent")
    await eventually(() => exits.length > 0)
    expect(exits).toHaveLength(1)
  })

  it("answers the start before the single exit of a process that ends at once", async () => {
    const { events, start, exited } = fixture("process.exit(3)")
    await expect(start()).resolves.toBe("agent")
    expect(events).toEqual(["state-change:Starting", "state-change:Running"])
    await exited()
    expect(events.slice(2)).toEqual(["state-change:Stopped", "exit:3"])
  })

  posixIt("delivers the output that arrives between the exit and the last close", async () => {
    // The descendant writes only after the agent process itself has been reaped.
    const late = `const parent = process.ppid; const wait = setInterval(() => {
      try { process.kill(parent, 0) } catch { clearInterval(wait); console.log("last"); console.error("late") }
    }, 5)`
    const { events, start, exited } = fixture(
      `${descendant(late, "inherit")} child.unref(); console.log("first");
       const ready = setInterval(() => {
         if (!require("node:fs").existsSync("pid")) return;
         clearInterval(ready); process.exit(0)
       }, 5)`
    )
    await start()
    await exited()
    recordedPid()
    expect(events.filter((event) => event.startsWith("stdout"))).toEqual([
      "stdout:first",
      "stdout:last",
    ])
    expect(events).toContain("stderr:late")
    expect(events.slice(-2)).toEqual(["state-change:Stopped", "exit:0"])
  })

  posixIt("does not wait forever for a descendant that keeps the pipes open", async () => {
    const holds = `const wait = setInterval(() => {
      if (!require("node:fs").existsSync("go")) return;
      clearInterval(wait);
      process.stdout.on("error", () => {});
      process.stdout.write("after the exit\\n", () => require("node:fs").writeFileSync("done", ""))
    }, 5)`
    const { backend, events, start, exited } = fixture(
      `${descendant(holds, "inherit")} child.unref();
       const ready = setInterval(() => {
         if (!require("node:fs").existsSync("pid")) return;
         clearInterval(ready); process.exit(0)
       }, 5)`
    )
    await start()
    await eventually(() => fs.existsSync(file("pid")))
    const pid = recordedPid()
    // Between the exit and its event the process takes no more input.
    await exited()
    await expect(
      backend.invoke("send_to_external_agent", { agentId: "agent", message: "x" })
    ).rejects.toThrow(/not running/)
    expect(isAlive(pid)).toBe(true)
    fs.writeFileSync(file("go"), "")
    await eventually(() => fs.existsSync(file("done")))
    expect(events.at(-1)).toBe("exit:0")
  })

  posixIt("stops a descendant that outlives the process and ignores SIGTERM", async () => {
    const { backend, start, stop } = fixture(
      `${descendant(`process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)`, "ignore")}
       setInterval(() => {}, 1000)`
    )
    await start()
    await eventually(() => fs.existsSync(file("pid")))
    const pid = recordedPid()
    let aliveAtExit: boolean | undefined
    backend.listen("external-agent://exit", () => {
      aliveAtExit = isAlive(pid)
    })
    await stop()
    expect(isAlive(pid)).toBe(false)
    expect(aliveAtExit).toBe(false)
  })

  posixIt("gives a descendant time to finish before the stop is confirmed", async () => {
    const finishes = `process.on("SIGTERM", () => setTimeout(() => {
      require("node:fs").writeFileSync("saved", ""); process.exit(0)
    }, 200)); setInterval(() => {}, 1000)`
    const { events, start, stop } = fixture(
      `${descendant(finishes, "ignore")} setInterval(() => {}, 1000)`
    )
    await start()
    await eventually(() => fs.existsSync(file("pid")))
    const pid = recordedPid()
    // A second stop joins the first instead of answering before it.
    await Promise.all([stop(), stop()])
    expect(fs.existsSync(file("saved"))).toBe(true)
    expect(isAlive(pid)).toBe(false)
    expect(events.filter((event) => event.startsWith("exit"))).toHaveLength(1)
    expect(events.filter((event) => event === "state-change:Stopping")).toHaveLength(1)
  })

  posixIt("fails a message to a process that closed its stdin, and nothing else", async () => {
    const { backend, events, start, stop } = fixture(
      `require("node:fs").closeSync(0); console.log("closed"); setInterval(() => {}, 1000)`
    )
    await start()
    await eventually(() => events.includes("stdout:closed"))
    await expect(
      backend.invoke("send_to_external_agent", { agentId: "agent", message: "x" })
    ).rejects.toThrow(/EPIPE|ECONNRESET/)
    await expect(
      backend.invoke("get_external_agent_info", { agentId: "agent" })
    ).resolves.toMatchObject({ state: "Running" })
    await stop()
  })

  it("does not count zombies as running members of a Linux process group", () => {
    const member = (pid: number, state: string, group: number) => {
      fs.mkdirSync(file(String(pid)))
      fs.writeFileSync(file(`${pid}/stat`), `${pid} (a ) b) ${state} 1 ${group} 0 0 -1`)
    }
    fs.mkdirSync(file("self"))
    fs.mkdirSync(file("7")) // Ended while the directory was being read.
    member(41, "Z", 40)
    member(50, "S", 50)
    expect(linuxGroupIsRunning(40, workspace)).toBe(false)
    member(42, "S", 40)
    expect(linuxGroupIsRunning(40, workspace)).toBe(true)
    expect(linuxGroupIsRunning(40, file("unreadable"))).toBe(true)
  })
})

describe("isDshLauncherInvocation", () => {
  let dataRoot: string
  let workspacesRoot: string
  let launcher: string
  let composition: string

  beforeEach(() => {
    dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-allow-"))
    workspacesRoot = path.join(dataRoot, "workspaces")
    const runtimeHome = path.join(dataRoot, "deepseek-harness")
    fs.mkdirSync(workspacesRoot, { recursive: true })
    fs.mkdirSync(runtimeHome, { recursive: true })
    launcher = path.join(runtimeHome, "launcher.mjs")
    composition = path.join(runtimeHome, "host.sdk-readonly.yml")
    fs.writeFileSync(launcher, "")
    fs.writeFileSync(composition, "")
  })

  afterEach(() => {
    fs.rmSync(dataRoot, { recursive: true, force: true })
  })

  it("uses the host runtime root independently of an ordinary project workspace", async () => {
    const project = path.join(dataRoot, "projects", "ordinary-project")
    fs.mkdirSync(project, { recursive: true })
    const backend = new NodeExternalAgentBackend({
      dataRoot,
      workspacesRoot: project,
      resolveLaunch: async (config) => ({ command: config.command, args: config.args ?? [] }),
    })
    const facts = await backend.invoke<{ runtimeHome: string }>("dsh_runtime_facts", {})
    expect(facts.runtimeHome).toBe(path.dirname(launcher))
    const exited = nextEvent(backend, "external-agent://exit")
    await expect(
      backend.invoke("spawn_external_agent", {
        config: {
          id: "ordinary-project-dsh",
          command: process.execPath,
          args: [launcher, composition],
          cwd: project,
        },
      })
    ).resolves.toBe("ordinary-project-dsh")
    await exited
  })

  it("derives managed runtime state and host proof when caller environment is absent", async () => {
    const resolveLaunch = jest.fn(
      async (config: { command: string; args?: string[]; env?: Record<string, string> }) => {
        expect(config.env).toMatchObject({
          COGNIA_DSH_RUNTIME_HOME: fs.realpathSync(path.dirname(launcher)),
          DSH_HOME: path.join(fs.realpathSync(path.dirname(launcher)), "dsh-home"),
          COGNIA_DSH_SESSION_ROOT: path.join(fs.realpathSync(path.dirname(launcher)), "sessions"),
          COGNIA_DSH_PROCESS_LEASE: expect.any(String),
          COGNIA_DSH_PROCESS_LEASE_NONCE: expect.any(String),
        })
        throw new Error("proof observed before spawn")
      }
    )
    const backend = new NodeExternalAgentBackend({ dataRoot, workspacesRoot, resolveLaunch })
    await expect(
      backend.invoke("spawn_external_agent", {
        config: {
          id: "derive-env",
          command: process.execPath,
          args: [launcher, composition],
          cwd: workspacesRoot,
        },
      })
    ).rejects.toThrow("proof observed before spawn")
  })

  it.each(["COGNIA_DSH_RUNTIME_HOME", "DSH_HOME", "COGNIA_DSH_SESSION_ROOT"])(
    "rejects forged managed %s before resolving a launch",
    async (key) => {
      const resolveLaunch = jest.fn(async () => {
        throw new Error("must not resolve")
      })
      const backend = new NodeExternalAgentBackend({ dataRoot, workspacesRoot, resolveLaunch })
      await expect(
        backend.invoke("spawn_external_agent", {
          config: {
            id: "forged-env",
            command: process.execPath,
            args: [launcher, composition],
            cwd: workspacesRoot,
            env: { [key]: workspacesRoot },
          },
        })
      ).rejects.toThrow(/Invalid managed DeepSeek Harness/)
      expect(resolveLaunch).not.toHaveBeenCalled()
      expect(fs.readdirSync(path.join(dataRoot, ".deepseek-harness-control", "processes"))).toEqual(
        []
      )
    }
  )

  it("refuses nested writable-state launchers and unapproved compositions", () => {
    const nested = path.join(path.dirname(launcher), "dsh-home", "payload")
    fs.mkdirSync(nested, { recursive: true })
    const evilLauncher = path.join(nested, "launcher.mjs")
    const evilComposition = path.join(nested, "evil.yml")
    fs.writeFileSync(evilLauncher, "")
    fs.writeFileSync(evilComposition, "")
    expect(isDshLauncherInvocation([evilLauncher, evilComposition], dataRoot)).toBe(false)
    expect(isDshLauncherInvocation([launcher, evilComposition], dataRoot)).toBe(false)
  })

  it.each(["launcher", "composition"])(
    "refuses trusted %s files symlinked into writable state",
    (kind) => {
      const nested = path.join(path.dirname(launcher), "dsh-home")
      fs.mkdirSync(nested, { recursive: true })
      const target = path.join(
        nested,
        kind === "launcher" ? "launcher.mjs" : "host.sdk-readonly.yml"
      )
      fs.writeFileSync(target, "")
      const trusted = kind === "launcher" ? launcher : composition
      fs.rmSync(trusted)
      fs.symlinkSync(target, trusted)
      expect(isDshLauncherInvocation([launcher, composition], dataRoot)).toBe(false)
    }
  )

  it("blocks maintenance during asynchronous launch preparation", async () => {
    let release!: () => void
    let entered!: () => void
    const waiting = new Promise<void>((resolve) => {
      release = resolve
    })
    const preparing = new Promise<void>((resolve) => {
      entered = resolve
    })
    const backend = new NodeExternalAgentBackend({
      dataRoot,
      workspacesRoot,
      resolveLaunch: async (config) => {
        entered()
        await waiting
        return { command: config.command, args: config.args ?? [] }
      },
    })
    const exited = nextEvent(backend, "external-agent://exit")
    const started = backend.invoke("spawn_external_agent", {
      config: {
        id: "starting-dsh",
        command: process.execPath,
        args: [launcher, composition],
        cwd: workspacesRoot,
      },
    })
    await preparing
    try {
      expect(() => removeDshRuntime({ dataRoot, activeSessionCount: 0 })).toThrow(
        /process|using|lease/i
      )
    } finally {
      release()
      await started.catch(() => undefined)
    }
    if (fs.existsSync(launcher)) await exited
  })

  it("keeps an actual child lease visible after exit until retirement is proven", async () => {
    fs.writeFileSync(
      launcher,
      "console.log(JSON.stringify({id:process.env.COGNIA_DSH_PROCESS_LEASE,nonce:process.env.COGNIA_DSH_PROCESS_LEASE_NONCE})); setInterval(() => {}, 1000)"
    )
    let preparedLease: string | undefined
    let preparedNonce: string | undefined
    const backend = new NodeExternalAgentBackend({
      dataRoot,
      workspacesRoot,
      resolveLaunch: async (config) => {
        preparedLease = config.env?.COGNIA_DSH_PROCESS_LEASE
        preparedNonce = config.env?.COGNIA_DSH_PROCESS_LEASE_NONCE
        return {
          command: config.command,
          args: config.args ?? [],
          env: {
            COGNIA_DSH_PROCESS_LEASE: "resolver-spoof",
            COGNIA_DSH_PROCESS_LEASE_NONCE: "resolver-nonce-spoof",
          },
        }
      },
    })
    const otherHost = new NodeExternalAgentBackend({ dataRoot, workspacesRoot })
    const output = nextEvent<{ data: string }>(backend, "external-agent://stdout")
    await backend.invoke("spawn_external_agent", {
      config: {
        id: "leased-child",
        command: process.execPath,
        args: [launcher, composition],
        cwd: workspacesRoot,
        env: {
          COGNIA_DSH_PROCESS_LEASE: "caller-spoof",
          COGNIA_DSH_PROCESS_LEASE_NONCE: "caller-nonce-spoof",
        },
      },
    })
    try {
      await expect(
        otherHost.invoke("dsh_runtime_remove", { activeSessionCount: 0 })
      ).rejects.toThrow(/process leases/)
      const records = fs.readdirSync(path.join(dataRoot, ".deepseek-harness-control", "processes"))
      expect(records).toHaveLength(1)
      const leaseId = records[0].slice(0, -".json".length)
      expect(preparedLease).toBe(leaseId)
      const proof = JSON.parse((await output).data)
      expect(proof.id).toBe(leaseId)
      expect(proof.nonce).toBe(preparedNonce)
      expect(proof.nonce).not.toBe("caller-nonce-spoof")
      expect(proof.nonce).not.toBe("resolver-nonce-spoof")
      const record = JSON.parse(
        fs.readFileSync(
          path.join(dataRoot, ".deepseek-harness-control", "processes", records[0]),
          "utf8"
        )
      )
      expect(record.childPid).toBeGreaterThan(0)
      expect(record.nonceDigest).toBe(createHash("sha256").update(proof.nonce).digest("hex"))
      expect(record).not.toHaveProperty("nonce")
    } finally {
      await backend.invoke("kill_external_agent", { agentId: "leased-child" })
    }
    await expect(otherHost.invoke("dsh_runtime_remove", {})).rejects.toThrow(/process leases/)
  })

  it.each([
    [false, "exit0"],
    [false, "SIGKILL"],
    [true, "exit0"],
    [true, "SIGKILL"],
  ] as const)(
    "refuses maintenance with a surviving child (detached=%s, leader=%s)",
    async (detached, exitMode) => {
      const pidFile = path.join(workspacesRoot, "owned-child.pid")
      const state = path.join(dataRoot, "deepseek-harness", "sessions", "owned-child-state")
      fs.mkdirSync(path.dirname(state), { recursive: true })
      const childCode = `
      const fs = require('node:fs');
      fs.writeFileSync(${JSON.stringify(state)}, 'owned state');
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      setInterval(() => {}, 1000);
    `
      fs.writeFileSync(
        launcher,
        `
      import fs from 'node:fs';
      import { spawn } from 'node:child_process';
      spawn(process.execPath, ['-e', ${JSON.stringify(childCode)}], { detached: ${detached}, stdio: 'ignore' });
      const ready = setInterval(() => {
        if (!fs.existsSync(${JSON.stringify(pidFile)})) return;
        clearInterval(ready);
        ${exitMode === "exit0" ? "process.exit(0)" : "process.kill(process.pid, 'SIGKILL')"};
      }, 10);
    `
      )
      const backend = new NodeExternalAgentBackend({
        dataRoot,
        workspacesRoot,
        resolveLaunch: async (config) => ({ command: config.command, args: config.args ?? [] }),
      })
      const otherHost = new NodeExternalAgentBackend({ dataRoot, workspacesRoot })
      const exited = nextEvent(backend, "external-agent://exit")
      let childPid: number | undefined
      try {
        await backend.invoke("spawn_external_agent", {
          config: {
            id: `retirement-${detached}-${exitMode}`,
            command: process.execPath,
            args: [launcher, composition],
            cwd: workspacesRoot,
          },
        })
        await exited
        childPid = Number(fs.readFileSync(pidFile, "utf8"))
        expect(process.kill(childPid, 0)).toBe(true)
        await expect(otherHost.invoke("dsh_runtime_remove", {})).rejects.toThrow(/process leases/)
        expect(process.kill(childPid, 0)).toBe(true)
        expect(fs.readFileSync(state, "utf8")).toBe("owned state")
      } finally {
        if (childPid !== undefined) {
          try {
            process.kill(childPid, "SIGKILL")
          } catch {
            /* Fixture child already exited. */
          }
        }
        await backend
          .invoke("kill_external_agent", { agentId: `retirement-${detached}-${exitMode}` })
          .catch(() => undefined)
      }
    }
  )

  it("releases a pending lease when launch preparation fails", async () => {
    const backend = new NodeExternalAgentBackend({
      dataRoot,
      workspacesRoot,
      resolveLaunch: async () => {
        throw new Error("preparation refused")
      },
    })
    await expect(
      backend.invoke("spawn_external_agent", {
        config: {
          id: "failed-start",
          command: process.execPath,
          args: [launcher, composition],
          cwd: workspacesRoot,
        },
      })
    ).rejects.toThrow("preparation refused")
    const otherHost = new NodeExternalAgentBackend({ dataRoot, workspacesRoot })
    await expect(otherHost.invoke("dsh_runtime_remove", {})).resolves.toBeUndefined()
  })

  it.each(["cwd", "declared-workspace", "additional-root"])(
    "rejects protected managed DSH %s even with an unwrapped host resolver",
    async (scope) => {
      const resolveLaunch = jest.fn(async (config: { command: string; args?: string[] }) => ({
        command: config.command,
        args: config.args ?? [],
      }))
      const backend = new NodeExternalAgentBackend({
        dataRoot,
        workspacesRoot: dataRoot,
        resolveLaunch,
      })
      try {
        await expect(
          backend.invoke("spawn_external_agent", {
            config: {
              id: "unsafe-direct-scope",
              command: process.execPath,
              args: [launcher, composition],
              cwd: scope === "cwd" ? dataRoot : workspacesRoot,
              env: {
                COGNIA_DSH_WORKSPACE:
                  scope === "declared-workspace" ? path.dirname(launcher) : workspacesRoot,
                ...(scope === "additional-root"
                  ? { COGNIA_DSH_ADDITIONAL_DIRECTORIES: JSON.stringify([dataRoot]) }
                  : {}),
              },
            },
          })
        ).rejects.toThrow(/control|runtime code|writable/i)
        expect(resolveLaunch).not.toHaveBeenCalled()
      } finally {
        await backend
          .invoke("kill_external_agent", { agentId: "unsafe-direct-scope" })
          .catch(() => undefined)
      }
    }
  )

  it("rechecks resolver workspace overrides and releases the failed launch lease", async () => {
    const backend = new NodeExternalAgentBackend({
      dataRoot,
      workspacesRoot,
      resolveLaunch: async (config) => ({
        command: config.command,
        args: config.args ?? [],
        env: { COGNIA_DSH_WORKSPACE: dataRoot },
      }),
    })
    await expect(
      backend.invoke("spawn_external_agent", {
        config: {
          id: "unsafe-resolver-scope",
          command: process.execPath,
          args: [launcher, composition],
          cwd: workspacesRoot,
        },
      })
    ).rejects.toThrow(/control|runtime code|writable/i)
    expect(fs.readdirSync(path.join(dataRoot, ".deepseek-harness-control", "processes"))).toEqual(
      []
    )
  })

  it("injects trusted ports after the DSH-specific env filter", async () => {
    const trusted = { COGNIA_PORT: "41040", COGNIA_PORT_COUNT: "10", PORT: "41040" }
    jest.mocked(resolveWorkspacePortEnv).mockResolvedValueOnce(trusted)
    fs.writeFileSync(
      launcher,
      "console.log(JSON.stringify(Object.fromEntries(['COGNIA_PORT','COGNIA_PORT_COUNT','PORT'].map(k => [k,process.env[k]]))))"
    )
    const backend = new NodeExternalAgentBackend({
      workspacesRoot,
      dataRoot,
      resolveLaunch: async (config) => ({
        command: config.command,
        args: config.args ?? [],
        env: { PORT: "2" },
      }),
    })
    const output = nextEvent<{ data: string }>(backend, "external-agent://stdout")
    const exited = nextEvent(backend, "external-agent://exit")
    await backend.invoke("spawn_external_agent", {
      config: {
        id: "dsh-ports",
        command: process.execPath,
        args: [launcher, composition],
        cwd: workspacesRoot,
        env: { PORT: "1", COGNIA_PORT: "1", COGNIA_PORT_COUNT: "1" },
      },
    })
    expect(JSON.parse((await output).data)).toEqual(trusted)
    await exited
  })

  it("admits the canonical host Node path only with a managed composition", async () => {
    const backend = new NodeExternalAgentBackend({
      workspacesRoot,
      dataRoot,
      resolveLaunch: async (config) => ({ command: config.command, args: config.args ?? [] }),
    })
    const exited = nextEvent(backend, "external-agent://exit")
    await expect(
      backend.invoke("spawn_external_agent", {
        config: {
          id: "dsh",
          command: process.execPath,
          args: [launcher, composition],
          cwd: workspacesRoot,
        },
      })
    ).resolves.toBe("dsh")
    await exited
    await expect(
      backend.invoke("spawn_external_agent", {
        config: {
          id: "evil",
          command: process.execPath,
          args: ["-e", "process.exit(0)"],
          cwd: workspacesRoot,
        },
      })
    ).rejects.toThrow("bare allowlisted")
  })

  it("admits the managed launcher inside the runtime home", () => {
    expect(isDshLauncherInvocation([launcher, composition], dataRoot)).toBe(true)
  })

  it.each(["launcher", "composition", "both"])(
    "rejects relative %s arguments before a child cwd can reinterpret them",
    (kind) => {
      const args = [
        kind === "composition" ? launcher : path.relative(process.cwd(), launcher),
        kind === "launcher" ? composition : path.relative(process.cwd(), composition),
      ]
      expect(isDshLauncherInvocation(args, dataRoot)).toBe(false)
      expect(() => validateCommand({ command: "node", args }, false, dataRoot)).toThrow(/allowlist/)
    }
  )

  it("rejects a launcher an agent planted in its own workspace", () => {
    // The workspaces dir sits under the same data root as the runtime home, and
    // every agent cwd is confined into it — so it is agent-writable. Rooting
    // the check at the data root would turn the one `node` exception into
    // arbitrary code execution.
    const workspace = path.join(workspacesRoot, "ws1")
    fs.mkdirSync(workspace, { recursive: true })
    const planted = path.join(workspace, "launcher.mjs")
    const plantedYml = path.join(workspace, "host.acp.yml")
    fs.writeFileSync(planted, "")
    fs.writeFileSync(plantedYml, "")
    expect(isDshLauncherInvocation([planted, plantedYml], dataRoot)).toBe(false)
  })

  it("rejects a composition an agent planted in its own workspace", () => {
    // The launcher is genuine here; only the composition is attacker-chosen.
    const workspace = path.join(workspacesRoot, "ws2")
    fs.mkdirSync(workspace, { recursive: true })
    const plantedYml = path.join(workspace, "host.acp.yml")
    fs.writeFileSync(plantedYml, "")
    expect(isDshLauncherInvocation([launcher, plantedYml], dataRoot)).toBe(false)
  })

  it("rejects a launcher outside the data root", () => {
    // Otherwise `node` would become a universal escape from the allowlist.
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-evil-"))
    const evil = path.join(outside, "launcher.mjs")
    fs.writeFileSync(evil, "")
    expect(isDshLauncherInvocation([evil, composition], dataRoot)).toBe(false)
    fs.rmSync(outside, { recursive: true, force: true })
  })

  it("rejects a differently named script", () => {
    const other = path.join(path.dirname(launcher), "evil.mjs")
    fs.writeFileSync(other, "")
    expect(isDshLauncherInvocation([other, composition], dataRoot)).toBe(false)
  })

  it("rejects a non-yml second argument", () => {
    const notYml = path.join(path.dirname(launcher), "payload.js")
    fs.writeFileSync(notYml, "")
    expect(isDshLauncherInvocation([launcher, notYml], dataRoot)).toBe(false)
  })

  it("rejects extra arguments", () => {
    // Exactly two: anything more could carry a flag the launcher does not vet.
    expect(isDshLauncherInvocation([launcher, composition, "--inspect"], dataRoot)).toBe(false)
    expect(isDshLauncherInvocation([launcher], dataRoot)).toBe(false)
  })

  it("rejects a path that does not exist", () => {
    const missing = path.join(path.dirname(launcher), "launcher.mjs.missing")
    expect(isDshLauncherInvocation([missing, composition], dataRoot)).toBe(false)
  })

  it("rejects a symlink escaping the data root", () => {
    // Canonicalization is the whole point: a lexical prefix check would pass.
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-target-"))
    const target = path.join(outside, "launcher.mjs")
    fs.writeFileSync(target, "")
    const link = path.join(path.dirname(launcher), "link-launcher.mjs")
    fs.symlinkSync(target, link)
    // Renamed to the expected basename so only canonicalization can reject it.
    const staged = path.join(path.dirname(launcher), "sub")
    fs.mkdirSync(staged)
    const linked = path.join(staged, "launcher.mjs")
    fs.symlinkSync(target, linked)
    expect(isDshLauncherInvocation([linked, composition], dataRoot)).toBe(false)
    fs.rmSync(outside, { recursive: true, force: true })
  })
})

it("keeps the DSH environment isolated from ambient and configured unrelated secrets", () => {
  const env = buildExternalAgentChildEnv(
    { NODE_ENV: "test", OPENAI_API_KEY: "ambient", HOME: "/personal" },
    {
      HOME: "/managed",
      DSH_HOME: "/managed/dsh-home",
      DEEPSEEK_API_KEY: "deepseek",
      COGNIA_GATEWAY_TASK_CONFIG: "task-fixture",
      COGNIA_GATEWAY_TOKEN: "task-token-fixture",
      COGNIA_DSH_WORKSPACE: "/work",
      ANTHROPIC_API_KEY: "other",
      NODE_OPTIONS: "--inspect",
      LANG: "en_US.UTF-8",
    },
    { command: "node", managedDsh: true }
  )
  expect(env).toEqual({
    NODE_ENV: "production",
    HOME: "/managed",
    DSH_HOME: "/managed/dsh-home",
    DEEPSEEK_API_KEY: "deepseek",
    COGNIA_GATEWAY_TASK_CONFIG: "task-fixture",
    COGNIA_GATEWAY_TOKEN: "task-token-fixture",
    COGNIA_DSH_WORKSPACE: "/work",
    LANG: "en_US.UTF-8",
  })
})

it("admits plugin Pi package values under exactly the COGNIA_PIPKG_ prefix (ADR-0210)", () => {
  const env = buildExternalAgentChildEnv(
    { NODE_ENV: "test" },
    {
      COGNIA_PIPKG_TEX_ENGINE: "lualatex",
      COGNIA_PIPKGX: "near-miss",
      COGNIA_PLUGIN_SECRET: "nope",
      NODE_OPTIONS: "--require evil",
    },
    { command: "pi" }
  )
  expect(env.COGNIA_PIPKG_TEX_ENGINE).toBe("lualatex")
  expect(env).not.toHaveProperty("COGNIA_PIPKGX")
  expect(env).not.toHaveProperty("COGNIA_PLUGIN_SECRET")
  expect(env).not.toHaveProperty("NODE_OPTIONS")
})

it("keeps plugin Pi package env away from every non-Pi agent, from both sources", () => {
  const ambient = { NODE_ENV: "test", COGNIA_PIPKG_AMBIENT: "a" } as NodeJS.ProcessEnv
  const overrides = {
    COGNIA_PIPKG_MODE: "hosted",
    COGNIA_TOOLHOST_PI_PACKAGE_ROOTS: '["/x"]',
    COGNIA_TOOLHOST_TOKEN: "tok",
  }
  const other = buildExternalAgentChildEnv(ambient, overrides, { command: "codex" })
  expect(other).not.toHaveProperty("COGNIA_PIPKG_MODE")
  expect(other).not.toHaveProperty("COGNIA_PIPKG_AMBIENT")
  expect(other).not.toHaveProperty("COGNIA_TOOLHOST_PI_PACKAGE_ROOTS")
  // The rest of the reviewed prefix family is untouched.
  expect(other.COGNIA_TOOLHOST_TOKEN).toBe("tok")

  // A gateway task merges its overrides wholesale; the Pi scoping still holds.
  const gatewayOther = buildExternalAgentChildEnv(
    ambient,
    {
      ...overrides,
      COGNIA_GATEWAY_TASK_HOME: "/task",
    },
    { command: "codex" }
  )
  expect(gatewayOther).not.toHaveProperty("COGNIA_PIPKG_MODE")
  expect(gatewayOther).not.toHaveProperty("COGNIA_TOOLHOST_PI_PACKAGE_ROOTS")

  const pi = buildExternalAgentChildEnv(ambient, overrides, { command: "pi" })
  expect(pi).toMatchObject({
    COGNIA_PIPKG_MODE: "hosted",
    COGNIA_TOOLHOST_PI_PACKAGE_ROOTS: '["/x"]',
  })
  // Cognia's own keys reach a launch only through its request.
  expect(pi).not.toHaveProperty("COGNIA_PIPKG_AMBIENT")
})

it("passes only an explicit managed DeepSeek endpoint", () => {
  expect(
    buildExternalAgentChildEnv(
      { NODE_ENV: "test", DEEPSEEK_BASE_URL: "https://ambient.invalid" },
      {},
      { command: "node", managedDsh: true }
    )
  ).not.toHaveProperty("DEEPSEEK_BASE_URL")
  expect(
    buildExternalAgentChildEnv(
      { NODE_ENV: "test", DEEPSEEK_BASE_URL: "https://ambient.invalid" },
      { DEEPSEEK_BASE_URL: "http://127.0.0.1:9876" },
      { command: "node", managedDsh: true }
    )
  ).toEqual({ NODE_ENV: "production", DEEPSEEK_BASE_URL: "http://127.0.0.1:9876" })
})

describe("Codex wrapper transport hint", () => {
  it("never leaks explicit root hints into the child environment", () => {
    expect(
      buildExternalAgentChildEnv(
        { NODE_ENV: "test", COGNIA_AGENT_WRITABLE_ROOTS: '["/ambient"]' },
        {
          COGNIA_AGENT_WRITABLE_ROOTS: '["/configured"]',
          COGNIA_AGENT_WRITABLE_CEILING: '["/ceiling"]',
        },
        { command: "codex" }
      )
    ).not.toHaveProperty("COGNIA_AGENT_WRITABLE_ROOTS")
    expect(
      buildExternalAgentChildEnv(
        { NODE_ENV: "test" },
        { COGNIA_AGENT_WRITABLE_CEILING: '["/ceiling"]' },
        { command: "codex" }
      )
    ).not.toHaveProperty("COGNIA_AGENT_WRITABLE_CEILING")
  })
})

describe("sandbox policy host ceiling", () => {
  it("permits only narrowing remote and bot policies", () => {
    const ceiling = { network: "allowlist" as const, allowedHosts: ["api.example.com"] }
    expect(() => validateSandboxPolicyCeiling(undefined, ceiling)).toThrow("cannot widen")
    expect(() =>
      validateSandboxPolicyCeiling(
        { network: "allowlist", allowedHosts: ["api.example.com"] },
        ceiling
      )
    ).not.toThrow()
    expect(() =>
      validateSandboxPolicyCeiling(
        { network: "allowlist", allowedHosts: ["evil.example"] },
        ceiling
      )
    ).toThrow("cannot widen")
    expect(() => validateSandboxPolicyCeiling({ network: "off" }, ceiling)).not.toThrow()
    expect(() => validateSandboxPolicyCeiling({ network: "full" }, { network: "off" })).toThrow(
      "cannot widen"
    )
  })
})

it("passes reviewed MiniMax directory aliases and BYOK without opening arbitrary MCODE env", () => {
  const env = buildExternalAgentChildEnv(
    { NODE_ENV: "test" },
    {
      MINIMAX_DATA_DIR: "/owned/minimax",
      MAVIS_DATA_DIR: "/owned/fallback",
      MCODE_PROVIDER_API_KEY: "synthetic",
      MCODE_BIN_PATH: "/untrusted",
    },
    { command: "mcode" }
  )
  expect(env.MINIMAX_DATA_DIR).toBe("/owned/minimax")
  expect(env.MAVIS_DATA_DIR).toBe("/owned/fallback")
  expect(env.MCODE_PROVIDER_API_KEY).toBe("synthetic")
  expect(env.MCODE_BIN_PATH).toBeUndefined()
})

it("preserves exact reviewed Grok controls without allowing arbitrary Grok or xAI env", () => {
  const reviewed = {
    XAI_API_KEY: "synthetic-key",
    GROK_HOME: "/owned/grok",
    GROK_DISABLE_AUTOUPDATER: "1",
    GROK_CHANGELOG_OFFLINE: "1",
    GROK_TELEMETRY_ENABLED: "0",
    GROK_TELEMETRY_TRACE_UPLOAD: "0",
    GROK_FEEDBACK_ENABLED: "0",
  }
  expect(
    buildExternalAgentChildEnv(
      { NODE_ENV: "test" },
      {
        ...reviewed,
        GROK_UNREVIEWED: "blocked",
        XAI_UNREVIEWED: "blocked",
      },
      { command: "grok" }
    )
  ).toEqual({ NODE_ENV: "test", ...reviewed })
})

it.each([undefined, "explicit-fixture", ""])(
  "isolates Grok host credentials while preserving explicit value %s",
  (explicit) => {
    const overrides: Record<string, string> =
      explicit === undefined ? {} : { XAI_API_KEY: explicit }
    const isolated = buildExternalAgentChildEnv(
      { NODE_ENV: "test", XAI_API_KEY: "ambient-fixture" },
      overrides,
      { command: "grok", stateIsolation: { root: "/state", isolated: false } }
    )
    expect(isolated.XAI_API_KEY).toBe(explicit ?? "")
    const shared = buildExternalAgentChildEnv(
      { NODE_ENV: "test", XAI_API_KEY: "ambient-fixture" },
      overrides,
      { command: "grok" }
    )
    expect(shared.XAI_API_KEY).toBe(explicit ?? "ambient-fixture")
  }
)

it("reserves duplicate spawn IDs across async launch preparation and emits canonical conflict text (A13)", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cognia-node-dup-id-")))
  const workspace = path.join(root, "ws")
  fs.mkdirSync(workspace, { recursive: true })
  let releaseLaunch!: () => void
  const backend = new NodeExternalAgentBackend({
    workspacesRoot: root,
    allowSmokeAgent: true,
    stateIsolationHost: {
      platform: "darwin",
      homedir: root,
      env: {},
    },
    resolveLaunch: async () => {
      await new Promise<void>((resolve) => {
        releaseLaunch = resolve
      })
      return { command: process.execPath, args: ["-e", "setTimeout(() => {}, 5000)"], env: {} }
    },
  })
  try {
    const first = backend.invoke("spawn_external_agent", {
      config: {
        id: "dup-agent-1",
        command: "pi",
        args: ["--mode", "rpc"],
        cwd: workspace,
      },
    })
    await Promise.resolve()
    await expect(
      backend.invoke("spawn_external_agent", {
        config: {
          id: "dup-agent-1",
          command: "pi",
          args: ["--mode", "rpc"],
          cwd: workspace,
        },
      })
    ).rejects.toThrow("Agent dup-agent-1 is already running")
    releaseLaunch()
    await first
  } finally {
    await backend.invoke("kill_external_agent", { agentId: "dup-agent-1" }).catch(() => undefined)
    fs.rmSync(root, { recursive: true, force: true })
  }
})
