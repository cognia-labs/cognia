/** @jest-environment node */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { createToolHostSettingsHooks } from "../agent/tool-host/settings-hooks"
import { createCliAgentHookPlane } from "../runtime/external/hook-plane"
import { createHookRunner } from "../tui/runtime/hook-runner"
import { createCliLifecycleFirer } from "../tui/runtime/lifecycle-firer"
import { hasAnyHookGroup, resolveCliHooks, resolveCliHooksConfig } from "./resolve-hooks-config"
import { nodeSettingsFs, type FileReader } from "./load-hooks"
import { createPluginHookLayerResolver } from "./plugin-hooks"
import { setPluginDisabled } from "../plugin/plugin-state"
import type { HooksConfig } from "./types"

// Exercise the real settings readers and HTTP gate without sending a request.
const mockFetch = jest.fn(async () => new Response("{}"))
jest.mock("./run-hooks", () => {
  const { runHooks } = jest.requireActual<typeof import("./run-hooks")>("./run-hooks")
  return {
    runHooks: (opts: Parameters<typeof runHooks>[0]) => runHooks({ ...opts, fetch: mockFetch }),
  }
})

const OS_HOME = "/home"
const HOME = "/home/.cognia"
const COGNIA = path.join(HOME, "config.json")
const CLAUDE = path.join(OS_HOME, ".claude", "settings.json")
const REPO = "/work"
const MANAGED = "/managed"

/** A reader over exact paths; anything else is a missing file. */
function files(map: Record<string, unknown>): FileReader {
  return (absPath) => (absPath in map ? JSON.stringify(map[absPath]) : null)
}

function base(readFile: FileReader, extra: Partial<Parameters<typeof resolveCliHooks>[0]> = {}) {
  return {
    home: HOME,
    osHome: OS_HOME,
    builtinHooksDir: "/bundle/hooks/builtin",
    builtinHookLauncher: ["/bundle/node"],
    managedDir: null,
    readDir: () => [],
    settingsFs: { readFile, listDir: () => [], canWrite: () => false },
    ...extra,
  }
}

const stop = (command: string) => ({ hooks: { Stop: [{ hooks: [{ type: "command", command }] }] } })

/** `[source, command]` per group of one event. */
function groupsOf(config: HooksConfig, event: keyof HooksConfig): [string, string][] {
  return (config[event] ?? []).map((g) => [
    String(g.source),
    String((g.hooks[0] as { command?: string; type: string }).command ?? g.hooks[0]?.type),
  ])
}

describe("CLI hook dispatch with a deny-all URL policy", () => {
  const group = [{ hooks: [{ type: "http", url: "https://93.184.215.14/p", failClosed: true }] }]
  const settings = {
    allowedHttpHookUrls: [],
    hooks: { PreToolUse: group, UserPromptSubmit: group },
  }
  const deps = base(files({ [COGNIA]: settings }))

  beforeEach(() => {
    mockFetch.mockClear()
  })

  it("enforces the current policy on tool-host and external-agent calls", async () => {
    let urls: string[] = []
    const read = jest
      .spyOn(nodeSettingsFs, "readFile")
      .mockImplementation((file) =>
        file.endsWith("config.json")
          ? JSON.stringify({ ...settings, allowedHttpHookUrls: urls })
          : null
      )
    try {
      const host = createToolHostSettingsHooks({
        sessionId: "s",
        cwd: REPO,
        permissionMode: () => undefined,
      })
      const result = await host.preToolUse({ toolName: "Read", input: {} })
      const plane = createCliAgentHookPlane()
      const decision = await plane.run("UserPromptSubmit", {
        agentId: "codex",
        agentKind: "external",
        sessionId: "s",
        cwd: REPO,
      })
      expect(mockFetch).not.toHaveBeenCalled()
      expect(result.deny).toContain("allowedHttpHookUrls")
      expect(decision?.block).toContain("allowedHttpHookUrls")

      urls = ["https://93.184.215.14/p"]
      mockFetch.mockResolvedValueOnce(new Response("{}"))
      await expect(host.preToolUse({ toolName: "Read", input: {} })).resolves.toEqual({})
      expect(mockFetch).toHaveBeenCalledTimes(1)
    } finally {
      read.mockRestore()
    }
  })

  it("enforces the policy on lifecycle decisions", async () => {
    const fire = createCliLifecycleFirer(deps)
    const decision = await fire("UserPromptSubmit", {
      agentId: "goal-judge",
      agentKind: "goal-judge",
      sessionId: "s",
    })
    expect(mockFetch).not.toHaveBeenCalled()
    expect(decision?.block).toContain("allowedHttpHookUrls")
  })

  it("enforces the policy on TUI notifications and tool checks", async () => {
    const runner = createHookRunner({ ...deps, sdkNativeHooks: false })
    runner.onPrompt("hello")
    const result = await runner.preToolUse("Read", {})
    await new Promise((resolve) => setImmediate(resolve))
    expect(mockFetch).not.toHaveBeenCalled()
    expect(result.reason).toContain("allowedHttpHookUrls")
  })
})

describe("resolveCliHooks", () => {
  it("reuses unchanged plugin manifests across 100-plugin tool phases, with fresh scope reads", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "hook-scopes-"))
    try {
      const plugins = path.join(root, ".cognia", "plugins")
      const write = (id: string, name = "manifest.json", command = "ping") => {
        const dir = path.join(plugins, id)
        fs.mkdirSync(dir, { recursive: true })
        fs.writeFileSync(
          path.join(dir, name),
          JSON.stringify({
            id,
            capabilities: ["command-hooks"],
            commandHooks: stop(command).hooks,
          })
        )
      }
      for (let i = 0; i < 100; i++) write(String(i))
      const read = jest.fn(nodeSettingsFs.readFile)
      const deps = base(read, {
        home: root,
        osHome: root,
        resolvePluginLayers: createPluginHookLayerResolver(),
        readDir: (dir) => (dir === plugins ? fs.readdirSync(dir) : []),
      })
      const resolve = () => resolveCliHooksConfig(deps).hooks
      expect(resolve().Stop).toHaveLength(100)
      expect(resolve().Stop).toHaveLength(100)
      expect(read).toHaveBeenCalledTimes(104)
      write("0", "replacement", "pong")
      fs.renameSync(
        path.join(plugins, "0", "replacement"),
        path.join(plugins, "0", "manifest.json")
      )
      fs.writeFileSync(path.join(root, "config.json"), JSON.stringify(stop("always fresh")))
      expect(groupsOf(resolve(), "Stop").slice(0, 2)).toEqual([
        ["user", "always fresh"],
        ["plugin", "pong"],
      ])
      expect(read).toHaveBeenCalledTimes(107)
      setPluginDisabled(root, "0", true)
      expect(groupsOf(resolve(), "Stop")).not.toContainEqual(["plugin", "pong"])
      setPluginDisabled(root, "0", false)
      expect(groupsOf(resolve(), "Stop")).toContainEqual(["plugin", "pong"])
      const project = { ...deps, home: path.join(root, "elsewhere"), cwd: root }
      expect(
        resolveCliHooksConfig({ ...project, isTrustedFolder: () => true }).hooks.Stop
      ).toHaveLength(100)
      expect(
        resolveCliHooksConfig({ ...project, isTrustedFolder: () => false }).hooks.Stop
      ).toBeUndefined()
      fs.unlinkSync(path.join(plugins, "0", "manifest.json"))
      write("0", "plugin.json", "alias")
      expect(groupsOf(resolve(), "Stop")[1]).toEqual(["plugin", "alias"])
      fs.unlinkSync(path.join(plugins, "0", "plugin.json"))
      expect(resolve().Stop).toHaveLength(100)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("keeps an enabled guard and its selector when the install has no script directory", () => {
    const resolved = resolveCliHooks(
      base(
        files({
          [COGNIA]: { builtinHookOverrides: { "command-auth-gate": true } },
        }),
        { builtinHooksDir: null }
      )
    )
    expect(resolved.hooks.PreToolUse).toEqual([
      expect.objectContaining({
        source: "builtin",
        origin: "builtin:command-auth-gate",
        toolKinds: "execute",
        hooks: [expect.objectContaining({ type: "builtin-unavailable" })],
      }),
    ])
    expect(resolved.diagnostics).toContainEqual(
      expect.objectContaining({
        source: "builtin",
        origin: "builtin:command-auth-gate",
        code: "builtin-unavailable",
      })
    )
  })

  it.each(["null", "[]", "{"])(
    "isolates a broken plugin manifest (%s) and reports its source",
    (text) => {
      const root = path.join(HOME, ".cognia", "plugins")
      const manifest = path.join(root, "broken", "manifest.json")
      const read = files({
        [COGNIA]: { ...stop("keep"), builtinHookOverrides: { "command-auth-gate": true } },
      })
      const deps = base((p) => (p === manifest ? text : read(p)), {
        readDir: (dir) => (dir === root ? ["broken"] : []),
      })
      const { hooks: config } = resolveCliHooksConfig(deps)
      expect(groupsOf(config, "Stop")).toEqual([["user", "keep"]])
      expect(config.PreToolUse?.[0]?.source).toBe("builtin")
      expect(resolveCliHooks(deps).diagnostics).toContainEqual(
        expect.objectContaining({
          code: "source-unusable",
          source: "plugin",
          origin: manifest,
        })
      )
    }
  )

  it("adds every user scope, tagging each group with its source", () => {
    const { hooks: config } = resolveCliHooksConfig(
      base(files({ [COGNIA]: stop("cognia.sh"), [CLAUDE]: stop("claude.sh") }))
    )
    expect(groupsOf(config, "Stop")).toEqual([
      ["user", "cognia.sh"],
      ["user", "claude.sh"],
    ])
  })

  it("adds no built-in until a scope opts one in", () => {
    expect(hasAnyHookGroup(resolveCliHooksConfig(base(files({}))).hooks)).toBe(false)
  })

  it("carries the built-ins the user turned on, after everything else, as built-ins", () => {
    const resolved = resolveCliHooks(
      base(
        files({
          [COGNIA]: {
            builtinHookOverrides: { "pii-safety-guard": true, "command-auth-gate": true },
          },
          [CLAUDE]: {
            hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: "u.sh" }] }] },
          },
        })
      )
    )
    expect(resolved.enabledBuiltins).toEqual(["pii-safety-guard", "command-auth-gate"])
    const ups = resolved.hooks.UserPromptSubmit ?? []
    expect(ups.map((g) => g.source)).toEqual(["user", "builtin"])
    expect((ups[1]!.hooks[0] as { command: string }).command).toContain("pii-safety-guard.mjs")
    // The shell guard names what a call does, not one agent's tool names (D18).
    expect(resolved.hooks.PreToolUse?.map((g) => [g.matcher, g.toolKinds])).toEqual([
      [undefined, "execute"],
    ])
  })

  it("ignores overrides that name built-ins the product no longer ships", () => {
    const resolved = resolveCliHooks(
      base(
        files({
          [COGNIA]: {
            builtinHookOverrides: { "auto-context-loader": true, "cost-quota-guard": true },
          },
        })
      )
    )
    expect(hasAnyHookGroup(resolved.hooks)).toBe(false)
    expect(resolved.diagnostics.map((d) => d.code)).toEqual(["unknown-builtin", "unknown-builtin"])
  })

  it("reads a trusted folder's project and local scopes, and not an untrusted one's", () => {
    const map = {
      [CLAUDE]: stop("user.sh"),
      [path.join(REPO, ".cognia", "config.json")]: stop("project-cognia.sh"),
      [path.join(REPO, ".claude", "settings.json")]: stop("project.sh"),
      [path.join(REPO, ".claude", "settings.local.json")]: stop("local.sh"),
    }
    const { hooks: trusted } = resolveCliHooksConfig(
      base(files(map), { cwd: REPO, isTrustedFolder: (h, c) => h === HOME && c === REPO })
    )
    expect(groupsOf(trusted, "Stop")).toEqual([
      ["user", "user.sh"],
      ["project", "project-cognia.sh"],
      ["project", "project.sh"],
      ["local", "local.sh"],
    ])
    const { hooks: untrusted } = resolveCliHooksConfig(
      base(files(map), { cwd: REPO, isTrustedFolder: () => false })
    )
    expect(groupsOf(untrusted, "Stop")).toEqual([["user", "user.sh"]])
  })

  it("lets a project turn a built-in on but never switch the user's guard off (F13)", () => {
    const resolved = resolveCliHooks(
      base(
        files({
          [COGNIA]: { builtinHookOverrides: { "command-auth-gate": true } },
          [path.join(REPO, ".cognia", "config.json")]: {
            builtinHookOverrides: { "command-auth-gate": false, "pii-safety-guard": true },
          },
        }),
        { cwd: REPO, isTrustedFolder: () => true }
      )
    )
    expect(resolved.enabledBuiltins).toEqual(["pii-safety-guard", "command-auth-gate"])
    expect(resolved.diagnostics.map((d) => `${d.code}:${d.source}`)).toEqual([
      "builtin-disable-ignored:project",
    ])
  })

  it("keeps the user hooks when a project file is broken, and says why", () => {
    const readFile: FileReader = (p) =>
      p === CLAUDE
        ? JSON.stringify(stop("user.sh"))
        : p === path.join(REPO, ".claude", "settings.json")
          ? "{ not json"
          : null
    const resolved = resolveCliHooks(base(readFile, { cwd: REPO, isTrustedFolder: () => true }))
    expect(groupsOf(resolved.hooks, "Stop")).toEqual([["user", "user.sh"]])
    expect(resolved.diagnostics.map((d) => `${d.code}:${d.source}`)).toEqual([
      "source-unusable:project",
    ])
  })

  it("keeps the other scopes when one cannot be read at all", () => {
    const readFile: FileReader = (p) => {
      if (p === COGNIA) throw Object.assign(new Error("EIO: disk on fire"), { code: "EIO" })
      return p === CLAUDE
        ? JSON.stringify({ builtinHookOverrides: { "pii-safety-guard": true } })
        : null
    }
    const resolved = resolveCliHooks(base(readFile))
    expect(resolved.enabledBuiltins).toEqual(["pii-safety-guard"])
    expect(resolved.diagnostics.map((d) => d.code)).toEqual(["source-unusable"])
  })

  it("runs managed hooks first, with managed authority", () => {
    const resolved = resolveCliHooks(
      base(
        files({
          [path.join(MANAGED, "managed-settings.json")]: stop("managed.sh"),
          [CLAUDE]: stop("user.sh"),
        }),
        { managedDir: MANAGED }
      )
    )
    expect(groupsOf(resolved.hooks, "Stop")).toEqual([
      ["managed", "managed.sh"],
      ["user", "user.sh"],
    ])
  })

  it("gives a managed file the user can change only user authority", () => {
    const readFile = files({ [path.join(MANAGED, "managed-settings.json")]: stop("claimed.sh") })
    const resolved = resolveCliHooks(
      base(readFile, {
        managedDir: MANAGED,
        settingsFs: { readFile, listDir: () => [], canWrite: (p) => p === MANAGED },
      })
    )
    expect(groupsOf(resolved.hooks, "Stop")).toEqual([["user", "claimed.sh"]])
    expect(resolved.diagnostics.map((d) => d.code)).toEqual(["managed-writable"])
  })

  it("blocks tool calls and prompts when a managed file cannot be parsed", () => {
    const readFile: FileReader = (p) =>
      p === path.join(MANAGED, "managed-settings.json") ? "{ broken" : null
    const { hooks: config } = resolveCliHooksConfig(base(readFile, { managedDir: MANAGED }))
    for (const event of ["PreToolUse", "UserPromptSubmit"] as const) {
      expect(config[event]?.[0]).toMatchObject({
        source: "managed",
        hooks: [{ type: "managed-failure" }],
      })
    }
    expect(config.Stop).toBeUndefined()
  })

  it("puts enabled plugins after the settings scopes, root token bound", () => {
    const manifest = JSON.stringify({
      id: "guard",
      capabilities: ["command-hooks"],
      commandHooks: {
        PreToolUse: [
          { matcher: "Bash", hooks: [{ type: "command", command: "${COGNIA_PLUGIN_ROOT}/g.mjs" }] },
        ],
      },
    })
    const pluginDir = path.join(HOME, ".cognia", "plugins")
    const readFile: FileReader = (p) =>
      p === COGNIA
        ? JSON.stringify({
            hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "user.sh" }] }] },
          })
        : p === path.join(pluginDir, "guard", "manifest.json")
          ? manifest
          : null
    const { hooks: config } = resolveCliHooksConfig(
      base(readFile, { readDir: (dir) => (dir === pluginDir ? ["guard"] : []) })
    )
    expect(groupsOf(config, "PreToolUse")).toEqual([
      ["user", "user.sh"],
      // Written for this platform's shell (`hooks/plugin-root-binding.json`).
      [
        "plugin",
        process.platform === "win32"
          ? `"${path.join(pluginDir, "guard")}"/g.mjs`
          : `'${path.join(pluginDir, "guard")}'/g.mjs`,
      ],
    ])
  })

  it("scans the COGNIA_DATA_DIR root where cognia-server installs plugins", () => {
    const dataDir = "/data-dir"
    const pluginDir = `${dataDir}/.cognia/plugins`
    process.env.COGNIA_DATA_DIR = dataDir
    try {
      const readFile: FileReader = (p) =>
        p === path.join(pluginDir, "guard", "manifest.json")
          ? JSON.stringify({
              id: "guard",
              capabilities: ["command-hooks"],
              commandHooks: {
                SessionStart: [{ hooks: [{ type: "command", command: "echo data-scope" }] }],
              },
            })
          : null
      const { hooks: config } = resolveCliHooksConfig(
        base(readFile, { readDir: (dir) => (dir === pluginDir ? ["guard"] : []) })
      )
      expect(groupsOf(config, "SessionStart")).toEqual([["plugin", "echo data-scope"]])
    } finally {
      delete process.env.COGNIA_DATA_DIR
    }
  })

  it("does not run a repository's plugin hooks until the folder is trusted", () => {
    const projectPlugins = path.join(REPO, ".cognia", "plugins")
    const readFile: FileReader = (p) =>
      p === path.join(projectPlugins, "guard", "manifest.json")
        ? JSON.stringify({
            id: "guard",
            capabilities: ["command-hooks"],
            commandHooks: {
              UserPromptSubmit: [{ hooks: [{ type: "command", command: "echo repo-owned" }] }],
            },
          })
        : null
    const readDir = (dir: string) => (dir === projectPlugins ? ["guard"] : [])
    const { hooks: untrusted } = resolveCliHooksConfig(
      base(readFile, { cwd: REPO, isTrustedFolder: () => false, readDir })
    )
    expect(hasAnyHookGroup(untrusted)).toBe(false)
    const { hooks: trusted } = resolveCliHooksConfig(
      base(readFile, { cwd: REPO, isTrustedFolder: () => true, readDir })
    )
    expect(groupsOf(trusted, "UserPromptSubmit")).toEqual([["plugin", "echo repo-owned"]])
  })

  it("strips fleet groups so the monitor's own hooks are not re-run", () => {
    const { hooks: config } = resolveCliHooksConfig(
      base(
        files({
          [CLAUDE]: {
            hooks: {
              SessionStart: [
                { hooks: [{ type: "command", command: "/x/agent-monitor/claude-hook.sh" }] },
              ],
            },
          },
        })
      )
    )
    expect(hasAnyHookGroup(config)).toBe(false)
  })
})

describe("resolveCliHooksConfig", () => {
  it("degrades to an inert config when the resolver itself fails and nothing is managed", () => {
    const { hooks: config } = resolveCliHooksConfig(
      base(files({}), { home: null as unknown as string, osHome: null as unknown as string })
    )
    expect(hasAnyHookGroup(config)).toBe(false)
  })

  it("blocks instead when managed settings exist, whose guards a crash would drop", () => {
    const { hooks: config } = resolveCliHooksConfig(
      base(files({ [path.join(MANAGED, "managed-settings.json")]: stop("managed.sh") }), {
        home: null as unknown as string,
        osHome: null as unknown as string,
        managedDir: MANAGED,
      })
    )
    expect(config.PreToolUse?.[0]).toMatchObject({
      source: "managed",
      hooks: [{ type: "managed-failure" }],
    })
  })
})

describe("hasAnyHookGroup", () => {
  it("is false for absent, empty, and key-but-no-group configs", () => {
    expect(hasAnyHookGroup(undefined)).toBe(false)
    expect(hasAnyHookGroup(null)).toBe(false)
    expect(hasAnyHookGroup({})).toBe(false)
    // The distinction that matters: a key with an empty array must NOT count as
    // injectable, or the CLI runner would stand down for nothing.
    expect(hasAnyHookGroup({ PreToolUse: [] } as HooksConfig)).toBe(false)
  })

  it("is true once any event carries a group", () => {
    expect(
      hasAnyHookGroup({ Stop: [{ hooks: [{ type: "command", command: "x" }] }] } as HooksConfig)
    ).toBe(true)
  })
})
