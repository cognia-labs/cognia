/** @jest-environment node */
import path from "node:path"

import { hasAnyHookGroup, resolveCliHooks, resolveCliHooksConfig } from "./resolve-hooks-config"
import type { FileReader } from "./load-hooks"
import type { HooksConfig } from "./types"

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

describe("resolveCliHooks", () => {
  it("adds every user scope, tagging each group with its source", () => {
    const config = resolveCliHooksConfig(
      base(files({ [COGNIA]: stop("cognia.sh"), [CLAUDE]: stop("claude.sh") }))
    )
    expect(groupsOf(config, "Stop")).toEqual([
      ["user", "cognia.sh"],
      ["user", "claude.sh"],
    ])
  })

  it("adds no built-in until a scope opts one in", () => {
    expect(hasAnyHookGroup(resolveCliHooksConfig(base(files({}))))).toBe(false)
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
    const trusted = resolveCliHooksConfig(
      base(files(map), { cwd: REPO, isTrustedFolder: (h, c) => h === HOME && c === REPO })
    )
    expect(groupsOf(trusted, "Stop")).toEqual([
      ["user", "user.sh"],
      ["project", "project-cognia.sh"],
      ["project", "project.sh"],
      ["local", "local.sh"],
    ])
    const untrusted = resolveCliHooksConfig(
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
    const config = resolveCliHooksConfig(base(readFile, { managedDir: MANAGED }))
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
    const config = resolveCliHooksConfig(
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
      const config = resolveCliHooksConfig(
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
    const untrusted = resolveCliHooksConfig(
      base(readFile, { cwd: REPO, isTrustedFolder: () => false, readDir })
    )
    expect(hasAnyHookGroup(untrusted)).toBe(false)
    const trusted = resolveCliHooksConfig(
      base(readFile, { cwd: REPO, isTrustedFolder: () => true, readDir })
    )
    expect(groupsOf(trusted, "UserPromptSubmit")).toEqual([["plugin", "echo repo-owned"]])
  })

  it("strips fleet groups so the monitor's own hooks are not re-run", () => {
    const config = resolveCliHooksConfig(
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
    const config = resolveCliHooksConfig(
      base(files({}), { home: null as unknown as string, osHome: null as unknown as string })
    )
    expect(hasAnyHookGroup(config)).toBe(false)
  })

  it("blocks instead when managed settings exist, whose guards a crash would drop", () => {
    const config = resolveCliHooksConfig(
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
