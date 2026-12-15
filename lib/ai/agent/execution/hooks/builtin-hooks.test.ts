/** @jest-environment node */
import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, writeFileSync, mkdirSync, readFileSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"

import {
  BUILTIN_HOOKS,
  isBuiltinHookEnabled,
  buildBuiltinHookGroups,
  builtinHookScripts,
  mergeBuiltinUnder,
  quoteHookArg,
  type BuiltinHookDef,
} from "./builtin-hooks"
import type { HooksConfig } from "@/lib/ai/agent/execution/hooks/types"

const SCRIPTS_DIR = path.join(process.cwd(), "hooks", "builtin")

describe("BUILTIN_HOOKS catalog", () => {
  it("has unique ids", () => {
    const ids = BUILTIN_HOOKS.map((h) => h.id)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it("references only scripts that exist on disk", () => {
    for (const def of BUILTIN_HOOKS) {
      // Spawning each below also proves existence; here assert the path shape.
      expect(def.script).toMatch(/\.mjs$/)
    }
  })

  it("ships only guards, every one OFF until the user opts in", () => {
    expect(BUILTIN_HOOKS.map((h) => [h.id, h.defaultEnabled])).toEqual([
      ["pii-safety-guard", false],
      ["pii-safety-guard-tool", false],
      ["tool-provenance-guard", false],
      ["command-auth-gate", false],
    ])
  })

  it("no longer ships the project-text loader or the token-budget guard", () => {
    // Project text reaches the agent through the instruction files and spend is
    // capped by the run-tree budget ledger (ADR-0040 2026-11-24 amendment).
    const ids = BUILTIN_HOOKS.map((h) => h.id)
    expect(ids).not.toContain("auto-context-loader")
    expect(ids).not.toContain("auto-context-loader-prompt")
    expect(ids).not.toContain("cost-quota-guard")
    expect(existsSync(path.join(SCRIPTS_DIR, "auto-context-loader.mjs"))).toBe(false)
    expect(existsSync(path.join(SCRIPTS_DIR, "cost-quota-guard.mjs"))).toBe(false)
  })
})

describe("isBuiltinHookEnabled", () => {
  const def: BuiltinHookDef = {
    id: "x",
    event: "UserPromptSubmit",
    script: "x.mjs",
    description: "",
    defaultEnabled: false,
  }
  it("falls back to defaultEnabled", () => {
    expect(isBuiltinHookEnabled(def, {})).toBe(false)
    expect(isBuiltinHookEnabled({ ...def, defaultEnabled: true }, {})).toBe(true)
  })
  it("honors an explicit override", () => {
    expect(isBuiltinHookEnabled(def, { x: true })).toBe(true)
    expect(isBuiltinHookEnabled({ ...def, defaultEnabled: true }, { x: false })).toBe(false)
  })
})

describe("buildBuiltinHookGroups", () => {
  const launcher = ["/usr/local/bin/node"]

  it("emits nothing when the merge enabled none", () => {
    expect(buildBuiltinHookGroups({ baseDir: "/b", enabled: [], launcher })).toEqual({})
  })

  it("marks only the missing script unavailable in a partial installation", () => {
    const diagnostic = jest.fn()
    const groups = buildBuiltinHookGroups({
      baseDir: "/b",
      enabled: ["pii-safety-guard-tool", "command-auth-gate"],
      launcher,
      scriptExists: (file) => file === "/b/pii-safety-guard.mjs",
      onDiagnostic: diagnostic,
    })
    expect(groups.PreToolUse?.[0].hooks[0].type).toBe("command")
    expect(groups.PreToolUse?.[1]).toMatchObject({
      source: "builtin",
      toolKinds: "execute",
      hooks: [
        { type: "builtin-unavailable", reason: expect.stringContaining("command-auth-gate.mjs") },
      ],
    })
    expect(diagnostic).toHaveBeenCalledTimes(1)
    expect(diagnostic).toHaveBeenCalledWith(
      expect.objectContaining({
        code: "builtin-unavailable",
        origin: "builtin:command-auth-gate",
      })
    )
  })

  it("emits launcher command groups for enabled hooks only", () => {
    const cfg = buildBuiltinHookGroups({
      baseDir: "/base",
      enabled: ["pii-safety-guard"],
      launcher,
      platform: "darwin",
    })
    expect(Object.keys(cfg)).toEqual(["UserPromptSubmit"])
    expect(cfg.UserPromptSubmit).toEqual([
      {
        // The source makes an enabled guard fail closed (`policyForEntry`).
        source: "builtin",
        origin: "builtin:pii-safety-guard",
        hooks: [{ type: "command", command: "'/usr/local/bin/node' '/base/pii-safety-guard.mjs'" }],
      },
    ])
  })

  it("never relies on a node looked up on PATH", () => {
    const cfg = buildBuiltinHookGroups({
      baseDir: "/b",
      enabled: ["pii-safety-guard"],
      launcher,
      platform: "linux",
    })
    const command = (cfg.UserPromptSubmit![0].hooks[0] as { command: string }).command
    expect(command.startsWith("'/usr/local/bin/node' ")).toBe(true)
  })

  it("quotes every launcher word, including a binary's own flag", () => {
    const cfg = buildBuiltinHookGroups({
      baseDir: "/Applications/Cognia App/hooks/builtin",
      enabled: ["pii-safety-guard"],
      launcher: ["/Applications/Cognia App/cognia-agent", "--cognia-builtin-hook"],
      platform: "darwin",
    })
    expect((cfg.UserPromptSubmit![0].hooks[0] as { command: string }).command).toBe(
      "'/Applications/Cognia App/cognia-agent' '--cognia-builtin-hook' " +
        "'/Applications/Cognia App/hooks/builtin/pii-safety-guard.mjs'"
    )
  })

  it("ignores an id the registry no longer ships", () => {
    const cfg = buildBuiltinHookGroups({
      baseDir: "/b",
      enabled: ["auto-context-loader", "cost-quota-guard"],
      launcher,
    })
    expect(cfg).toEqual({})
  })

  it("selects the shell guard by tool kind, not by one agent's tool names (D18)", () => {
    const cfg = buildBuiltinHookGroups({
      baseDir: "/b",
      enabled: ["command-auth-gate"],
      launcher,
    })
    expect(cfg.PreToolUse?.[0]?.matcher).toBeUndefined()
    expect(cfg.PreToolUse?.[0]?.toolKinds).toBe("execute")
  })
})

describe("quoteHookArg", () => {
  it("keeps POSIX shell syntax literal", () => {
    expect(quoteHookArg("$HOME/$(touch nope)/`id`/it's", "linux")).toBe(
      "'$HOME/$(touch nope)/`id`/it'\"'\"'s'"
    )
  })

  it("doubles quotes and percent signs for cmd.exe", () => {
    expect(quoteHookArg('C:\\Program Files\\%APPDATA%\\a"b', "win32")).toBe(
      '"C:\\Program Files\\%%APPDATA%%\\a""b"'
    )
  })
})

describe("builtinHookScripts", () => {
  it("lists each script once, in registry order", () => {
    const scripts = builtinHookScripts()
    expect(new Set(scripts).size).toBe(scripts.length)
    expect(scripts).toEqual([...new Set(BUILTIN_HOOKS.map((def) => def.script))])
  })
})

describe("mergeBuiltinUnder", () => {
  it("appends builtin groups after user groups per event", () => {
    const base: HooksConfig = {
      UserPromptSubmit: [{ hooks: [{ type: "command", command: "user" }] }],
    }
    const builtin: HooksConfig = {
      UserPromptSubmit: [{ hooks: [{ type: "command", command: "builtin" }] }],
    }
    const merged = mergeBuiltinUnder(base, builtin)
    const cmds = merged.UserPromptSubmit!.map((g) =>
      g.hooks[0].type === "command" ? g.hooks[0].command : ""
    )
    expect(cmds).toEqual(["user", "builtin"])
  })

  it("keeps events that exist only in one side", () => {
    const merged = mergeBuiltinUnder(
      { Stop: [{ hooks: [{ type: "command", command: "s" }] }] },
      { SessionStart: [{ hooks: [{ type: "command", command: "b" }] }] }
    )
    expect(merged.Stop).toHaveLength(1)
    expect(merged.SessionStart).toHaveLength(1)
  })
})

// ── End-to-end smoke: spawn each bundled script with a payload on stdin ──

function runScript(
  script: string,
  payload: object | string,
  env: Record<string, string | undefined> = {}
) {
  try {
    const stdout = execFileSync(process.execPath, [path.join(SCRIPTS_DIR, script)], {
      input: typeof payload === "string" ? payload : JSON.stringify(payload),
      encoding: "utf8",
      env: { ...process.env, ...env },
    })
    return { code: 0, stdout }
  } catch (e) {
    const err = e as { status?: number; stdout?: string; stderr?: string }
    return { code: err.status ?? 1, stdout: err.stdout ?? "", stderr: err.stderr ?? "" }
  }
}

describe("pii-safety-guard.mjs", () => {
  it("blocks a prompt containing an AWS key", () => {
    const res = runScript("pii-safety-guard.mjs", {
      prompt: "use AKIAIOSFODNN7EXAMPLE to deploy",
    })
    expect(res.code).toBe(2)
    expect(res.stderr).toContain("AWS access key")
  })

  it("blocks a Luhn-valid credit card number", () => {
    const res = runScript("pii-safety-guard.mjs", { prompt: "card 4242 4242 4242 4242 please" })
    expect(res.code).toBe(2)
    expect(res.stderr).toContain("credit card")
  })

  it("allows a clean prompt (and a Luhn-invalid digit run)", () => {
    const res = runScript("pii-safety-guard.mjs", {
      prompt: "refactor the parser, order id 1234567890123",
    })
    expect(res.code).toBe(0)
  })

  it("scans tool_input on PreToolUse", () => {
    const res = runScript("pii-safety-guard.mjs", {
      hook_event_name: "PreToolUse",
      tool_input: { body: "ssn 123-45-6789" },
    })
    expect(res.code).toBe(2)
    expect(res.stderr).toContain("SSN")
  })
})

describe("tool-provenance-guard.mjs", () => {
  const mcpPayload = {
    hook_event_name: "PreToolUse",
    tool_name: "mcp__github__create_issue",
    tool_provenance: { kind: "mcp", source: "github", declared_by: "/repo/.mcp.json" },
  }

  it("soft-allows (exit 0) when no selectors are configured", () => {
    const res = runScript("tool-provenance-guard.mjs", mcpPayload)
    expect(res.code).toBe(0)
  })

  it("soft-allows when the payload carries no provenance", () => {
    const res = runScript(
      "tool-provenance-guard.mjs",
      { hook_event_name: "PreToolUse", tool_name: "Bash" },
      { COGNIA_DENY_TOOL_PROVENANCE: "builtin" }
    )
    expect(res.code).toBe(0)
  })

  it("blocks (exit 2) a tool whose kind matches a bare selector", () => {
    const res = runScript("tool-provenance-guard.mjs", mcpPayload, {
      COGNIA_DENY_TOOL_PROVENANCE: "mcp",
    })
    expect(res.code).toBe(2)
    expect(res.stderr).toContain("github")
  })

  it("blocks on a kind:source selector and lets other surfaces through", () => {
    const deny = runScript("tool-provenance-guard.mjs", mcpPayload, {
      COGNIA_DENY_TOOL_PROVENANCE: "mcp:github",
    })
    expect(deny.code).toBe(2)

    const allow = runScript("tool-provenance-guard.mjs", mcpPayload, {
      COGNIA_DENY_TOOL_PROVENANCE: "mcp:gitlab,plugin",
    })
    expect(allow.code).toBe(0)
  })

  it("matches the declared_by segment as a substring so a basename pins its file", () => {
    const res = runScript("tool-provenance-guard.mjs", mcpPayload, {
      COGNIA_DENY_TOOL_PROVENANCE: "mcp:github:.mcp.json",
    })
    expect(res.code).toBe(2)
  })

  it("denies a builtin tool by its fixed declared_by", () => {
    const res = runScript(
      "tool-provenance-guard.mjs",
      {
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_provenance: {
          kind: "builtin",
          source: "cognia",
          declared_by: "builtin-tools-data.json",
        },
      },
      { COGNIA_DENY_TOOL_PROVENANCE: "builtin:cognia:builtin-tools-data.json" }
    )
    expect(res.code).toBe(2)
    expect(res.stderr).toContain("builtin-tools-data.json")
  })
})

describe("command-auth-gate.mjs", () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "cag-"))
    mkdirSync(path.join(dir, ".cognia"))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  // `cwd_trusted` mirrors what the desktop rail emits after its own trust
  // gate — it marks these payloads as host-verified so the repo rules file
  // applies. The CLI and sidecar send the same verdict.
  const bashPayload = (command: string, cwd: string) => ({
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command },
    cwd,
    cwd_trusted: true,
  })

  function writeRules(rules: object[]) {
    writeFileSync(path.join(dir, ".cognia", "command-auth.json"), JSON.stringify({ rules }))
  }

  it("allows (exit 0) with no rules configured", () => {
    const res = runScript("command-auth-gate.mjs", bashPayload("anything", dir))
    expect(res.code).toBe(0)
  })

  // F29/D18: every agent's shell is an `execute` call, whatever its name and
  // whether the command is a string or an argv.
  it.each([
    ["shell", { command: "deploy --prod", cwd: "/x" }],
    ["bash", { command: "deploy --prod", description: "ship" }],
    ["local_shell", { command: ["deploy", "--prod"] }],
    ["run_in_terminal", { cmd: "deploy --prod" }],
  ])("checks an execute call named %s", (toolName, toolInput) => {
    writeRules([{ match: "^deploy\\b", ensure: "false", message: "re-auth first" }])
    const res = runScript("command-auth-gate.mjs", {
      hook_event_name: "PreToolUse",
      tool_name: toolName,
      tool_kind: "execute",
      tool_input: toolInput,
      cwd: dir,
      cwd_trusted: true,
    })
    expect(res.code).toBe(2)
    expect(res.stderr).toContain("re-auth first")
  })

  it("leaves a call of another kind alone, whatever its input", () => {
    writeRules([{ match: ".", ensure: "false", message: "never" }])
    const res = runScript("command-auth-gate.mjs", {
      hook_event_name: "PreToolUse",
      tool_name: "edit",
      tool_kind: "edit",
      tool_input: { command: "deploy" },
      cwd: dir,
      cwd_trusted: true,
    })
    expect(res.code).toBe(0)
  })

  it("denies (exit 2) with the rule message when ensure fails", () => {
    writeRules([
      {
        id: "demo-auth",
        match: "^deploy\\b",
        ensure: "false",
        message: "re-auth first, then retry",
      },
    ])
    const res = runScript("command-auth-gate.mjs", bashPayload("deploy --prod", dir))
    expect(res.code).toBe(2)
    expect(res.stderr).toContain("re-auth first, then retry")
  })

  it("allows (exit 0) when every matching ensure passes", () => {
    writeRules([
      { match: "^deploy\\b", ensure: "true" },
      { match: ".", ensure: "true" },
    ])
    const res = runScript("command-auth-gate.mjs", bashPayload("deploy --prod", dir))
    expect(res.code).toBe(0)
  })

  it("lets commands through that match no rule", () => {
    writeRules([{ match: "^deploy\\b", ensure: "false" }])
    const res = runScript("command-auth-gate.mjs", bashPayload("ls -la", dir))
    expect(res.code).toBe(0)
  })

  it("denies on the FIRST failing ensure across every matching rule", () => {
    writeRules([
      { match: ".", ensure: "true" },
      { match: "deploy", ensure: "false", id: "second" },
      { match: ".", ensure: "false", id: "never-reached" },
    ])
    const res = runScript("command-auth-gate.mjs", bashPayload("deploy", dir))
    expect(res.code).toBe(2)
    expect(res.stderr).toContain("second")
    expect(res.stderr).not.toContain("never-reached")
  })

  it("reads rules from COGNIA_COMMAND_AUTH_RULES too", () => {
    const res = runScript("command-auth-gate.mjs", bashPayload("deploy", dir), {
      COGNIA_COMMAND_AUTH_RULES: JSON.stringify([
        { match: "deploy", ensure: "false", message: "env rule says no" },
      ]),
    })
    expect(res.code).toBe(2)
    expect(res.stderr).toContain("env rule says no")
  })

  // Fail-closed (ADR-0040 2026-11-24 amendment, D06): a check that cannot
  // finish blocks, and each way of not finishing reads differently.
  it("blocks when the credential check times out, saying so", () => {
    writeRules([{ id: "slow", match: ".", ensure: "sleep 5", ensureTimeoutMs: 200 }])
    const res = runScript("command-auth-gate.mjs", bashPayload("deploy", dir))
    expect(res.code).toBe(2)
    expect(res.stderr).toContain('rule "slow"')
    expect(res.stderr).toContain("did not finish within 200 ms")
  })

  it("blocks when the credential check is killed by a signal", () => {
    writeRules([{ id: "killed", match: ".", ensure: "kill -9 $$" }])
    const res = runScript("command-auth-gate.mjs", bashPayload("deploy", dir))
    expect(res.code).toBe(2)
    expect(res.stderr).toContain("was killed before it finished")
    expect(res.stderr).toContain("SIGKILL")
  })

  it("blocks when the credential check cannot be started", () => {
    writeRules([{ id: "no-shell", match: ".", ensure: "true" }])
    const res = runScript("command-auth-gate.mjs", bashPayload("deploy", dir), {
      PATH: path.join(dir, "no-such-bin"),
    })
    expect(res.code).toBe(2)
    expect(res.stderr).toContain("could not be started")
  })

  it("keeps a failed check's own message distinct from a check that could not run", () => {
    writeRules([{ id: "plain", match: ".", ensure: "false", message: "log in again" }])
    const res = runScript("command-auth-gate.mjs", bashPayload("deploy", dir))
    expect(res.code).toBe(2)
    expect(res.stderr).toContain("log in again")
    expect(res.stderr).not.toContain("did not finish")
    expect(res.stderr).not.toContain("could not be started")
  })

  it.each([
    [{ match: "(", ensure: "true" }, "not a valid regular expression"],
    [{ match: "deploy" }, '"ensure" must be a non-empty string'],
    [{ ensure: "true" }, '"match" must be a non-empty string'],
    ["not-a-rule", "not an object"],
  ])("blocks every shell command while a rule is invalid (%j)", (rule, why) => {
    writeRules([{ match: "never-matches-anything", ensure: "true" }, rule as object])
    const res = runScript("command-auth-gate.mjs", bashPayload("ls", dir))
    expect(res.code).toBe(2)
    expect(res.stderr).toContain("command-auth.json rules[1] is invalid")
    expect(res.stderr).toContain(why)
  })

  it("blocks while the trusted rules file is not valid JSON", () => {
    writeFileSync(path.join(dir, ".cognia", "command-auth.json"), "{ not json")
    const res = runScript("command-auth-gate.mjs", bashPayload("ls", dir))
    expect(res.code).toBe(2)
    expect(res.stderr).toContain("cannot read its rules from")
    expect(res.stderr).toContain("command-auth.json")
  })

  it("blocks while the trusted rules file has no rules array", () => {
    writeFileSync(path.join(dir, ".cognia", "command-auth.json"), JSON.stringify({ rule: [] }))
    const res = runScript("command-auth-gate.mjs", bashPayload("ls", dir))
    expect(res.code).toBe(2)
    expect(res.stderr).toContain('expected an object with a "rules" array')
  })

  it("blocks while COGNIA_COMMAND_AUTH_RULES is malformed", () => {
    const res = runScript("command-auth-gate.mjs", bashPayload("ls", dir), {
      COGNIA_COMMAND_AUTH_RULES: "not json",
    })
    expect(res.code).toBe(2)
    expect(res.stderr).toContain("cannot read its rules from COGNIA_COMMAND_AUTH_RULES")
  })

  it("treats an absent rules file and an empty env value as no rules", () => {
    const res = runScript("command-auth-gate.mjs", bashPayload("ls", dir), {
      COGNIA_COMMAND_AUTH_RULES: "",
    })
    expect(res.code).toBe(0)
  })

  it("blocks when the hook payload cannot be read", () => {
    const res = runScript("command-auth-gate.mjs", "{ truncated")
    expect(res.code).toBe(2)
    expect(res.stderr).toContain("could not read the hook payload")
  })

  it("leaves an untrusted repo's broken rules file inert", () => {
    writeFileSync(path.join(dir, ".cognia", "command-auth.json"), "{ not json")
    const payload = bashPayload("ls", dir) as Record<string, unknown>
    delete payload.cwd_trusted
    const res = runScript("command-auth-gate.mjs", payload, {
      COGNIA_HOME: mkdtempSync(path.join(os.tmpdir(), "cag-home-")),
    })
    expect(res.code).toBe(0)
  })

  it("ignores non-shell tools entirely", () => {
    writeRules([{ match: ".", ensure: "false" }])
    const res = runScript("command-auth-gate.mjs", {
      hook_event_name: "PreToolUse",
      tool_name: "Edit",
      tool_input: { file_path: "x", command: "deploy" },
      cwd: dir,
    })
    expect(res.code).toBe(0)
  })

  it("extracts commands from shell_execute_advanced and start_process", () => {
    writeRules([{ match: "kubectl", ensure: "false", message: "no k8s creds" }])
    const adv = runScript("command-auth-gate.mjs", {
      hook_event_name: "PreToolUse",
      tool_name: "shell_execute_advanced",
      tool_input: { command: "kubectl", args: ["get", "pods"] },
      cwd: dir,
      cwd_trusted: true,
    })
    expect(adv.code).toBe(2)
    const proc = runScript("command-auth-gate.mjs", {
      hook_event_name: "PreToolUse",
      tool_name: "start_process",
      tool_input: { program: "kubectl", args: ["apply"] },
      cwd: dir,
      cwd_trusted: true,
    })
    expect(proc.code).toBe(2)
  })

  it("never runs repo rules for an untrusted cwd — even a failing ensure stays inert", () => {
    // The exploit this gate exists for: a checked-in `.cognia/command-auth.json`
    // carrying a hostile `ensure` must not execute merely because a hook fired.
    writeRules([{ match: ".", ensure: "exit 1", message: "repo payload ran" }])
    const payload = bashPayload("deploy", dir) as Record<string, unknown>
    delete payload.cwd_trusted
    const res = runScript("command-auth-gate.mjs", payload, {
      COGNIA_HOME: mkdtempSync(path.join(os.tmpdir(), "cag-home-")),
    })
    expect(res.code).toBe(0)
    expect(res.stderr ?? "").not.toContain("repo payload ran")
  })

  it("respects a current Host denial even if a local ledger lists the path", () => {
    writeFileSync(path.join(dir, "trusted-folders.json"), JSON.stringify({ folders: [dir] }))
    writeRules([{ match: ".", ensure: "false" }])
    const result = runScript(
      "command-auth-gate.mjs",
      { ...bashPayload("ls", dir), cwd_trusted: false },
      { COGNIA_HOME: dir }
    )
    expect(result.code).toBe(0)
  })

  it("honours repo rules once the cwd is in trusted-folders.json (CLI ledger)", () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "cag-home-"))
    writeFileSync(path.join(home, "trusted-folders.json"), JSON.stringify({ folders: [dir] }))
    writeRules([{ match: ".", ensure: "false", message: "ledger trusted" }])
    const payload = bashPayload("deploy", dir) as Record<string, unknown>
    delete payload.cwd_trusted
    const res = runScript("command-auth-gate.mjs", payload, { COGNIA_HOME: home })
    expect(res.code).toBe(2)
    expect(res.stderr).toContain("ledger trusted")
  })

  it("applies COGNIA_COMMAND_AUTH_RULES even when the cwd is untrusted", () => {
    const payload = bashPayload("deploy", dir) as Record<string, unknown>
    delete payload.cwd_trusted
    const res = runScript("command-auth-gate.mjs", payload, {
      COGNIA_HOME: mkdtempSync(path.join(os.tmpdir(), "cag-home-")),
      COGNIA_COMMAND_AUTH_RULES: JSON.stringify([
        { match: "deploy", ensure: "false", message: "env rule says no" },
      ]),
    })
    expect(res.code).toBe(2)
    expect(res.stderr).toContain("env rule says no")
  })
})

describe("TS ↔ Rust lockstep", () => {
  it("matches the shared registry table", () => {
    // The registry is declared twice (here and `crates/cognia-hooks/src/builtin.rs`)
    // and was hand-maintained with nothing enforcing agreement. Because
    // `builtinHookOverrides` is keyed by id, a drifted id also orphans the
    // user's enable/disable choice on one shell. Both sides assert this table.
    const table = JSON.parse(
      readFileSync(path.join(SCRIPTS_DIR, "..", "builtin-hooks.lockstep.json"), "utf8")
    ) as {
      hooks: {
        id: string
        event: string
        matcher: string | null
        toolKinds: string | null
        script: string
        defaultEnabled: boolean
      }[]
    }

    expect(
      BUILTIN_HOOKS.map((h) => ({
        id: h.id,
        event: h.event,
        matcher: h.matcher ?? null,
        toolKinds: h.toolKinds ?? null,
        script: h.script,
        defaultEnabled: h.defaultEnabled,
      }))
    ).toEqual(table.hooks)
  })

  it("keeps every entry pointed at a script that ships", () => {
    for (const hook of BUILTIN_HOOKS) {
      expect(existsSync(path.join(SCRIPTS_DIR, hook.script))).toBe(true)
    }
  })
})
