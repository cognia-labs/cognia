import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { BUILTIN_HOOKS } from "@/lib/ai/agent/execution/hooks/builtin-hooks"
import { buildHooksDocument, hooksList, readHooksPanel } from "./hooks-controller"
import type { HooksConfig } from "../../hooks/types"
import type { ResolvedConfig } from "../../config/schema"
import type { TuiAction } from "../state/types"

const HOME = "/home/.cognia"
const COGNIA = `${HOME}/config.json`
const CLAUDE = "/home/.claude/settings.json"
function config(patch: Partial<ResolvedConfig> = {}): ResolvedConfig {
  return {
    provider: "anthropic",
    providers: {},
    cwd: "/work",
    permissionMode: "default",
    builtinTools: {},
    ...patch,
  } as ResolvedConfig
}
function harness(files: Record<string, string> = {}, patch: Partial<ResolvedConfig> = {}) {
  const actions: TuiAction[] = []
  return {
    actions,
    deps: {
      home: HOME,
      osHome: "/home",
      config: config(patch),
      readFile: (file: string) => files[file] ?? null,
      managedDir: null,
      readDir: () => [] as string[],
      dispatch: (action: TuiAction) => {
        actions.push(action)
      },
    },
  }
}
const command = (name: string): HooksConfig => ({
  Stop: [{ hooks: [{ type: "command", command: name }] }],
})

describe("buildHooksDocument", () => {
  it("renders a localized empty configuration guide", () => {
    expect(buildHooksDocument({})).toContain("No user hooks configured")
    expect(buildHooksDocument({}, "zh-CN")).toContain("Hook")
    expect(buildHooksDocument({}, "zh-CN")).not.toContain("No user")
  })

  it("preserves event, matcher, agent selector, handler type and options", () => {
    const hooks: HooksConfig = {
      PreToolUse: [
        {
          matcher: "Edit|Write",
          agents: "codex|claude",
          hooks: [{ type: "command", command: "./guard.sh", timeout: 5 }],
        },
      ],
      Stop: [{ hooks: [{ type: "prompt", prompt: "check completion" }] }],
    }
    const body = buildHooksDocument(hooks)
    expect(body).toContain("## PreToolUse")
    expect(body).toContain("Matcher: Edit|Write")
    expect(body).toContain("Agent selector: codex|claude")
    expect(body).toContain('"command": "./guard.sh"')
    expect(body).toContain('"timeout": 5')
    expect(body).toContain('"type": "prompt"')
    expect(body).toContain("Matcher: *")
    expect(body).not.toContain("inert")
  })

  it("omits authentication headers without mutating source handlers", () => {
    const handler = {
      type: "http" as const,
      url: "https://example.test/hook",
      headers: { Authorization: "Bearer secret-token", "X-API-Key": "secret-key" },
      timeout: 10,
    }
    const hooks: HooksConfig = { Notification: [{ hooks: [handler] }] }
    const body = buildHooksDocument(hooks)
    expect(body).toContain("https://example.test/hook")
    expect(body).not.toContain("headers")
    expect(body).not.toContain("secret-token")
    expect(body).not.toContain("secret-key")
    expect(handler.headers.Authorization).toBe("Bearer secret-token")
  })
})

describe("readHooksPanel", () => {
  const userRows = (panel: ReturnType<typeof readHooksPanel>, file: string) =>
    panel.rows.filter((row) => row.source === "user" && row.sourcePath === file)

  it("lists each user file's entries apart, under stable entry ids, with every built-in", () => {
    const { deps } = harness({
      [COGNIA]: JSON.stringify({ hooks: command("cognia.sh") }),
      [CLAUDE]: JSON.stringify({ hooks: command("claude.sh") }),
    })
    const panel = readHooksPanel(deps)
    const [cognia] = userRows(panel, COGNIA)
    const [claude] = userRows(panel, CLAUDE)
    expect(cognia).toMatchObject({ source: "user", event: "Stop" })
    expect(cognia!.id).toMatch(/^hk_[0-9a-f]{16}$/)
    expect(claude!.id).toMatch(/^hk_[0-9a-f]{16}$/)
    expect(cognia!.id).not.toBe(claude!.id)
    expect(cognia!.detail).toContain("cognia.sh")
    expect(cognia!.detail).toContain(`Entry id: ${cognia!.id}`)
    expect(cognia!.detail).not.toContain("claude.sh")
    expect(claude!.detail).toContain("claude.sh")
    expect(panel.rows.filter((row) => row.source === "builtin")).toHaveLength(BUILTIN_HOOKS.length)
    expect(new Set(panel.rows.map((row) => row.id)).size).toBe(panel.rows.length)
    expect(panel.diagnostics[0]).toContain("not execution history")
  })

  it("keeps an entry's id across reads and gives an edited entry a new one", () => {
    const files = { [COGNIA]: JSON.stringify({ hooks: command("before.sh") }) }
    const { deps } = harness(files)
    const first = userRows(readHooksPanel(deps), COGNIA)[0]!.id
    expect(userRows(readHooksPanel(deps), COGNIA)[0]!.id).toBe(first)
    files[COGNIA] = JSON.stringify({ hooks: command("after.sh") })
    const edited = userRows(readHooksPanel(deps), COGNIA)[0]!
    expect(edited.id).not.toBe(first)
    expect(edited.detail).toContain("after.sh")
  })

  it("lists the scopes and plugins the runner reads, not only the user files (F36)", () => {
    const pluginDir = path.join(HOME, ".cognia", "plugins")
    const managedDir = "/managed"
    const manifest = JSON.stringify({
      id: "guard",
      capabilities: ["command-hooks"],
      commandHooks: { PreToolUse: [{ hooks: [{ type: "command", command: "plugin.sh" }] }] },
    })
    const { deps } = harness({
      [path.join(pluginDir, "guard", "manifest.json")]: manifest,
      [path.join(managedDir, "managed-settings.json")]: JSON.stringify({
        hooks: command("managed.sh"),
      }),
      ["/work/.claude/settings.json"]: JSON.stringify({ hooks: command("project.sh") }),
      ["/work/.claude/settings.local.json"]: JSON.stringify({ hooks: command("local.sh") }),
    })
    const panel = readHooksPanel({
      ...deps,
      managedDir,
      readDir: (dir) => (dir === pluginDir ? ["guard"] : []),
      isTrustedFolder: (_home, cwd) => cwd === "/work",
    })
    const bySource = (source: string) => panel.rows.filter((row) => row.source === source)
    expect(bySource("plugin")[0]).toMatchObject({ event: "PreToolUse", sourcePath: "guard" })
    expect(bySource("plugin")[0]!.detail).toContain("plugin.sh")
    expect(bySource("managed")[0]!.detail).toContain("managed.sh")
    expect(bySource("project")[0]!.detail).toContain("project.sh")
    expect(bySource("local")[0]!.detail).toContain("local.sh")
  })

  it("leaves a repository's own entries out of an untrusted folder", () => {
    const { deps } = harness({
      ["/work/.claude/settings.json"]: JSON.stringify({ hooks: command("project.sh") }),
    })
    const panel = readHooksPanel({ ...deps, isTrustedFolder: () => false })
    expect(panel.rows.some((row) => row.source === "project")).toBe(false)
  })

  it("says what a hook on each event can change on the agent this CLI drives", () => {
    const files = {
      [COGNIA]: JSON.stringify({
        hooks: {
          PreToolUse: [{ hooks: [{ type: "command", command: "guard.sh" }] }],
          SessionEnd: [{ hooks: [{ type: "command", command: "bye.sh" }] }],
        },
      }),
    }
    const sdk = readHooksPanel(harness(files).deps)
    const guard = sdk.rows.find((row) => row.event === "PreToolUse" && row.source === "user")!
    expect(guard.detail).toContain(
      "On Built-in agent (Claude Agent SDK): Block, Ask, Rewrite, Add context"
    )
    const bye = sdk.rows.find((row) => row.event === "SessionEnd" && row.source === "user")!
    expect(bye.detail).toContain("Observe only")
    expect(bye.detail).toContain("a decision changes nothing")
    expect(sdk.diagnostics[0]).toContain("Built-in agent (Claude Agent SDK)")

    const aiSdk = readHooksPanel(
      harness(files, { provider: "openai", agentBackend: "builtin" }).deps
    )
    expect(aiSdk.diagnostics[0]).toContain("Built-in agent (AI SDK)")
  })

  it.each(["codex", "claude-code"])(
    "reads the external %s agent's row of the capability table",
    (agentBackend) => {
      const files = {
        [COGNIA]: JSON.stringify({
          hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: "gate.sh" }] }] },
        }),
      }
      const panel = readHooksPanel(harness(files, { agentBackend }).deps)
      const gate = panel.rows.find(
        (row) => row.event === "UserPromptSubmit" && row.source === "user"
      )!
      // The host runs the prompt gate before the agent sees the prompt.
      expect(gate.detail).toMatch(/On .+: Block, Add context/)
      expect(panel.diagnostics[0]).not.toContain("Built-in agent")
      // The old claim that external agents run no hooks at all is gone.
      expect(panel.diagnostics.join(" ")).not.toContain("do not receive")
    }
  )

  it("filters inherited fleet groups with the execution loader while preserving user groups", () => {
    const fleet = {
      hooks: [{ type: "command", command: "/home/.cognia/agent-monitor/claude-hook.sh Stop fire" }],
    }
    const hooks = { Stop: [fleet, ...command("regular.sh").Stop!] }
    const { deps } = harness({
      [CLAUDE]: JSON.stringify({ hooks }),
      [COGNIA]: JSON.stringify({ hooks: { Stop: [fleet] } }),
    })
    const panel = readHooksPanel(deps)
    expect(userRows(panel, CLAUDE)).toHaveLength(1)
    expect(userRows(panel, CLAUDE)[0]?.detail).toContain("regular.sh")
    expect(userRows(panel, CLAUDE)[0]?.detail).not.toContain("agent-monitor")
    expect(userRows(panel, COGNIA)[0]?.detail).toContain("agent-monitor")
  })

  it("shows every built-in off until a scope turns it on", () => {
    const defaults = readHooksPanel(harness().deps)
    const builtins = defaults.rows.filter((row) => row.source === "builtin")
    expect(builtins).toHaveLength(BUILTIN_HOOKS.length)
    expect(builtins.every((row) => row.enabled === false)).toBe(true)

    const { deps } = harness({
      [COGNIA]: JSON.stringify({ builtinHookOverrides: { "command-auth-gate": true } }),
    })
    const panel = readHooksPanel(deps)
    expect(panel.rows.find((row) => row.builtinId === "command-auth-gate")?.enabled).toBe(true)
    expect(panel.rows.find((row) => row.builtinId === "pii-safety-guard")?.enabled).toBe(false)
  })

  it("shows the merged state, not the toggle alone", () => {
    // The Claude settings turn the guard on; the cognia toggle turns it off —
    // both are the user scope, so the last file read (Claude's) has no say
    // over the explicit off. A config patch alone changes nothing: the files
    // are what runs.
    const { deps } = harness(
      {
        [COGNIA]: JSON.stringify({ builtinHookOverrides: { "pii-safety-guard": false } }),
        [CLAUDE]: JSON.stringify({ builtinHookOverrides: { "pii-safety-guard": true } }),
      },
      { builtinHookOverrides: { "pii-safety-guard": true } }
    )
    expect(
      readHooksPanel(deps).rows.find((row) => row.builtinId === "pii-safety-guard")?.enabled
    ).toBe(false)
  })

  it.each(["{broken", "null", "[]", '{"hooks":{"Stop":"not-an-array"}}'])(
    "diagnoses invalid source %s while retaining the healthy source",
    (invalid) => {
      const { deps } = harness({
        [COGNIA]: invalid,
        [CLAUDE]: JSON.stringify({ hooks: command("healthy.sh") }),
      })
      const panel = readHooksPanel(deps)
      expect(panel.diagnostics.some((message) => message.includes(COGNIA))).toBe(true)
      expect(userRows(panel, COGNIA)).toHaveLength(0)
      expect(userRows(panel, CLAUDE)[0]?.detail).toContain("healthy.sh")
    }
  )

  it("reports unreadable sources and ignores missing hooks blocks", () => {
    const { deps } = harness({ [CLAUDE]: '{"theme":"dark"}' })
    const reader = deps.readFile
    const panel = readHooksPanel({
      ...deps,
      readFile: (file) => {
        if (file === COGNIA) throw new Error("EACCES")
        return reader(file)
      },
    })
    expect(panel.diagnostics.join(" ")).toContain("EACCES")
    expect(panel.rows.every((row) => row.source === "builtin")).toBe(true)
  })

  it("localizes source details, diagnostics, reach and builtin descriptions in Chinese", () => {
    const { deps } = harness(
      { [COGNIA]: JSON.stringify({ hooks: command("guard.sh") }), [CLAUDE]: "invalid" },
      { locale: "zh-CN", agentBackend: "pi-rpc" }
    )
    const panel = readHooksPanel(deps)
    expect(panel.diagnostics.join(" ")).not.toContain("Ignored invalid source")
    expect(panel.diagnostics.join(" ")).toContain(CLAUDE)
    const row = userRows(panel, COGNIA)[0]!
    expect(row.detail).toContain("来源")
    expect(row.detail).toContain("条目 id")
    expect(row.detail).toContain("guard.sh")
    expect(row.detail).not.toContain("cliUiHooks.")
    expect(
      panel.rows
        .filter((row) => row.source === "builtin")
        .every(
          (row) => !row.detail.includes("cliUiSettings.") && !row.detail.includes("cliUiHooks.")
        )
    ).toBe(true)
  })

  it("uses the real filesystem and surfaces read failures", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hooks-panel-"))
    try {
      fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ hooks: command("real.sh") }))
      const deps = { home: dir, osHome: dir, managedDir: null, readDir: () => [] }
      expect(
        readHooksPanel(deps).rows.find((row) => row.sourcePath === path.join(dir, "config.json"))
          ?.detail
      ).toContain("real.sh")
      fs.unlinkSync(path.join(dir, "config.json"))
      fs.mkdirSync(path.join(dir, "config.json"))
      expect(readHooksPanel(deps).diagnostics.join(" ")).toContain("EISDIR")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

it("opens the interactive hooks overlay with current inventory and diagnostics", () => {
  const { actions, deps } = harness({ [COGNIA]: JSON.stringify({ hooks: command("guard.sh") }) })
  hooksList(deps)
  expect(actions).toHaveLength(1)
  expect(actions[0]).toMatchObject({
    type: "OVERLAY_OPEN",
    overlay: {
      kind: "hooks",
      rows: expect.arrayContaining([
        expect.objectContaining({ source: "user", sourcePath: COGNIA }),
      ]),
      diagnostics: expect.any(Array),
    },
  })
})
