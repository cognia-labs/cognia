/**
 * `resolvePluginHookLayers` — the CLI rail's plugin `commandHooks` collector.
 * Mirrors `crates/cognia-plugin-runtime/src/command_hooks.rs`: capability-gated,
 * enabled-only, one scope per plugin, root tokens bound per install dir,
 * deterministic order.
 */
import path from "node:path"

import { mergeHookLayers } from "@cognia/hooks-kernel"

import type { FileReader } from "./load-hooks"
import { resolvePluginHookLayers, type ResolvePluginHooksDeps } from "./plugin-hooks"
import type { HooksConfig } from "./types"

/** What runs from the plugins: their scopes through the shared merge. */
function resolvePluginCommandHooks(deps: ResolvePluginHooksDeps): HooksConfig {
  return mergeHookLayers(resolvePluginHookLayers(deps), { builtins: [] })
    .hooks as unknown as HooksConfig
}

const PLUGINS = "/home/.cognia/plugins"

function manifest(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    id: "guard",
    name: "Guard",
    type: "frontend",
    capabilities: ["command-hooks"],
    commandHooks: {
      PreToolUse: [
        {
          matcher: "Bash",
          hooks: [
            {
              type: "command",
              command: "node ${COGNIA_PLUGIN_ROOT}/hooks/guard.mjs",
              async: true,
            },
          ],
        },
      ],
    },
    ...overrides,
  })
}

function deps(
  files: Record<string, string | null>,
  dirs: Record<string, string[]> = { [PLUGINS]: ["guard"] }
) {
  const readFile: FileReader = (p) => (p in files ? files[p] : null)
  const readDir = (dir: string) => dirs[dir] ?? []
  return { readFile, readDir }
}

describe("resolvePluginCommandHooks", () => {
  it("collects an enabled plugin's block and binds the install-dir token shell-quoted", () => {
    const dir = path.join(PLUGINS, "guard")
    const { readFile, readDir } = deps({ [path.join(dir, "plugin.json")]: manifest() })

    const merged = resolvePluginCommandHooks({
      pluginDirs: [PLUGINS],
      readDir,
      readFile,
      shell: "posix",
    })

    const groups = merged.PreToolUse ?? []
    expect(groups).toHaveLength(1)
    const handler = groups[0].hooks[0] as { command: string; async?: boolean }
    // The dir lands inside the `sh -c` command text — quoting keeps install
    // roots with spaces (`~/Library/Application Support/…`) a single arg.
    expect(handler.command).toBe(`node '${dir}'/hooks/guard.mjs`)
    expect(handler.async).toBe(true)
    expect(groups[0].matcher).toBe("Bash")
  })

  it("reads the installed `manifest.json` layout and prefers it over `plugin.json`", () => {
    const dir = path.join(PLUGINS, "guard")
    const { readFile, readDir } = deps({
      [path.join(dir, "manifest.json")]: manifest({
        commandHooks: {
          PreToolUse: [{ hooks: [{ type: "command", command: "echo installed" }] }],
        },
      }),
      [path.join(dir, "plugin.json")]: manifest({
        commandHooks: {
          PreToolUse: [{ hooks: [{ type: "command", command: "echo source" }] }],
        },
      }),
    })

    const merged = resolvePluginCommandHooks({ pluginDirs: [PLUGINS], readDir, readFile })
    const commands = merged.PreToolUse?.map((g) => (g.hooks[0] as { command: string }).command)
    expect(commands).toEqual(["echo installed"])
  })

  it("falls back to `plugin.json` when no `manifest.json` exists", () => {
    const dir = path.join(PLUGINS, "guard")
    const { readFile, readDir } = deps({ [path.join(dir, "plugin.json")]: manifest() })

    const merged = resolvePluginCommandHooks({ pluginDirs: [PLUGINS], readDir, readFile })
    expect(merged.PreToolUse).toHaveLength(1)
  })

  // Q2: a script path with a space inside the manifest's own quotes stays one
  // argument; the cases for both shells are `hooks/plugin-root-binding.json`.
  it.each([
    ["posix", '"/opt/my plugins/guard/scripts/my hook.sh" --flag'],
    ["cmd", '"/opt/my plugins/guard/scripts/my hook.sh" --flag'],
  ] as const)("binds the root inside a manifest's own quotes for %s", (shell, expected) => {
    const dir = "/opt/my plugins/guard"
    const { readFile, readDir } = deps(
      {
        [`${dir}/plugin.json`]: manifest({
          commandHooks: {
            Stop: [
              {
                hooks: [
                  {
                    type: "command",
                    command: '"${COGNIA_PLUGIN_ROOT}/scripts/my hook.sh" --flag',
                  },
                ],
              },
            ],
          },
        }),
      },
      { ["/opt/my plugins"]: ["guard"] }
    )

    const merged = resolvePluginCommandHooks({
      pluginDirs: ["/opt/my plugins"],
      readDir,
      readFile,
      shell,
    })
    const command = (merged.Stop?.[0].hooks[0] as { command: string }).command
    expect(command).toBe(expected)
  })

  it("quotes an unquoted root the way the shell needs", () => {
    const dir = "/opt/my plugins/guard"
    const { readFile, readDir } = deps(
      { [`${dir}/plugin.json`]: manifest() },
      { ["/opt/my plugins"]: ["guard"] }
    )
    const commandFor = (shell: "posix" | "cmd") =>
      (
        resolvePluginCommandHooks({ pluginDirs: ["/opt/my plugins"], readDir, readFile, shell })
          .PreToolUse?.[0].hooks[0] as { command: string }
      ).command
    expect(commandFor("posix")).toBe(`node '${dir}'/hooks/guard.mjs`)
    expect(commandFor("cmd")).toBe(`node "${dir}"/hooks/guard.mjs`)
  })

  it("contributes nothing without the command-hooks capability", () => {
    const dir = path.join(PLUGINS, "guard")
    const { readFile, readDir } = deps({
      [path.join(dir, "plugin.json")]: manifest({ capabilities: ["skills"] }),
    })

    expect(resolvePluginCommandHooks({ pluginDirs: [PLUGINS], readDir, readFile })).toEqual({})
  })

  it("skips disabled plugins, missing manifests, and malformed manifests", () => {
    const dir = path.join(PLUGINS, "guard")
    const files = {
      [path.join(dir, "plugin.json")]: manifest(),
      [path.join(PLUGINS, "broken", "plugin.json")]: "{ not json",
    }
    const { readFile, readDir } = deps(files, {
      [PLUGINS]: ["guard", "broken", "gone"],
    })

    expect(
      resolvePluginCommandHooks({
        pluginDirs: [PLUGINS],
        disabled: new Set(["guard"]),
        readDir,
        readFile,
      })
    ).toEqual({})
  })

  it("skips a commandHooks block that is not an object", () => {
    const dir = path.join(PLUGINS, "guard")
    const { readFile, readDir } = deps({
      [path.join(dir, "plugin.json")]: manifest({ commandHooks: "not-an-object" }),
    })

    expect(resolvePluginHookLayers({ pluginDirs: [PLUGINS], readDir, readFile })).toEqual([])
  })

  it("keeps a plugin's valid entries when another of its entries is broken", () => {
    const dir = path.join(PLUGINS, "guard")
    const { readFile, readDir } = deps({
      [path.join(dir, "plugin.json")]: manifest({
        commandHooks: {
          PreToolUse: "not-an-array",
          Stop: [
            { hooks: [{ type: "command" }] },
            { hooks: [{ type: "command", command: "echo ok" }] },
          ],
        },
      }),
    })
    const layers = resolvePluginHookLayers({ pluginDirs: [PLUGINS], readDir, readFile })
    expect(layers).toHaveLength(1)
    expect(layers[0]).toMatchObject({ source: "plugin", origin: "guard" })
    const merged = mergeHookLayers(layers, { builtins: [] })
    expect(merged.hooks.Stop?.map((g) => g.hooks?.[0]?.command)).toEqual(["echo ok"])
    expect(merged.diagnostics.map((d) => d.code).sort()).toEqual([
      "invalid-event",
      "invalid-handler",
    ])
  })

  it("skips a plugin whose manifest cannot be read, not the others", () => {
    const { readDir } = deps({}, { [PLUGINS]: ["locked", "guard"] })
    const readFile: FileReader = (p) => {
      if (p.includes(`${path.sep}locked${path.sep}`)) {
        throw Object.assign(new Error("EACCES"), { code: "EACCES" })
      }
      return p === path.join(PLUGINS, "guard", "manifest.json") ? manifest() : null
    }
    const layers = resolvePluginHookLayers({ pluginDirs: [PLUGINS], readDir, readFile })
    expect(layers.filter((l) => !l.failure).map((l) => l.origin)).toEqual(["guard"])
    expect(layers.filter((l) => l.failure)).toEqual([
      expect.objectContaining({
        origin: path.join(PLUGINS, "locked", "manifest.json"),
        failure: expect.objectContaining({ kind: "denied" }),
      }),
    ])
  })

  it("merges multiple plugins in deterministic id order per event", () => {
    const a = path.join(PLUGINS, "aaa")
    const z = path.join(PLUGINS, "zzz")
    const { readFile, readDir } = deps(
      {
        [path.join(a, "plugin.json")]: manifest({
          id: "aaa",
          commandHooks: {
            SessionStart: [{ hooks: [{ type: "command", command: "echo a" }] }],
          },
        }),
        [path.join(z, "plugin.json")]: manifest({
          id: "zzz",
          commandHooks: {
            SessionStart: [{ hooks: [{ type: "command", command: "echo z" }] }],
          },
        }),
      },
      { [PLUGINS]: ["zzz", "aaa"] }
    )

    const merged = resolvePluginCommandHooks({ pluginDirs: [PLUGINS], readDir, readFile })
    const commands = merged.SessionStart?.map((g) => (g.hooks[0] as { command: string }).command)
    expect(commands).toEqual(["echo a", "echo z"])
  })

  it("runs a duplicate plugin id only once — the earlier root wins", () => {
    // Mirrors `discover-plugins.ts`'s first-id-wins contract: a project-scope
    // copy of an installed plugin must not stack its hooks on top of the
    // already-contributed one.
    const userDir = path.join(PLUGINS, "plug")
    const projectPlugins = "/work/.cognia/plugins"
    const projectDir = path.join(projectPlugins, "plug")
    const { readFile, readDir } = deps(
      {
        [path.join(userDir, "plugin.json")]: manifest({
          id: "plug",
          commandHooks: {
            SessionStart: [{ hooks: [{ type: "command", command: "echo user" }] }],
          },
        }),
        [path.join(projectDir, "plugin.json")]: manifest({
          id: "plug",
          commandHooks: {
            SessionStart: [{ hooks: [{ type: "command", command: "echo project" }] }],
          },
        }),
      },
      { [PLUGINS]: ["plug"], [projectPlugins]: ["plug"] }
    )

    const merged = resolvePluginCommandHooks({
      pluginDirs: [PLUGINS, projectPlugins],
      readDir,
      readFile,
    })
    const commands = merged.SessionStart?.map((g) => (g.hooks[0] as { command: string }).command)
    expect(commands).toEqual(["echo user"])
  })

  it("binds each plugin's own root — tokens never leak across plugins", () => {
    const a = path.join(PLUGINS, "aaa")
    const b = path.join(PLUGINS, "bbb")
    const { readFile, readDir } = deps(
      {
        [path.join(a, "plugin.json")]: manifest({
          id: "aaa",
          commandHooks: {
            Stop: [{ hooks: [{ type: "command", command: "${CLAUDE_PLUGIN_ROOT}/a.mjs" }] }],
          },
        }),
        [path.join(b, "plugin.json")]: manifest({
          id: "bbb",
          commandHooks: {
            Stop: [{ hooks: [{ type: "command", command: "${CODEX_PLUGIN_ROOT}/b.mjs" }] }],
          },
        }),
      },
      { [PLUGINS]: ["aaa", "bbb"] }
    )

    const merged = resolvePluginCommandHooks({
      pluginDirs: [PLUGINS],
      readDir,
      readFile,
      shell: "posix",
    })
    const commands = merged.Stop?.map((g) => (g.hooks[0] as { command: string }).command)
    expect(commands).toEqual([`'${a}'/a.mjs`, `'${b}'/b.mjs`])
  })
})
