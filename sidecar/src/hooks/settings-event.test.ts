import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import type { HookDeps, HookEnvelope, HooksConfig } from "./kernel/types.ts"
import { runSettingsHookEvent } from "./settings-event.ts"
import { nodeCmd } from "../../test-support/hook-command.ts"

const blocking = (reason: string) => ({
  type: "command",
  command: nodeCmd(`process.stderr.write('${reason}');process.exit(2)`),
})

test("separates the Host trust lookup and child spawn from handler latency", async () => {
  const audits: HookEnvelope[] = []
  await runSettingsHookEvent(
    "PreToolUse",
    { PreToolUse: [{ hooks: [blocking("no")] }] },
    {
      cwd: process.cwd(),
      projectContentAllowed: async () => true,
      emitAudit: (frame) => audits.push(frame),
    },
    { hook_event_name: "PreToolUse", tool_name: "Read" }
  )
  const record = audits[0]!.event
  assert.equal(typeof record.trustCheckMs, "number")
  assert.equal(typeof record.spawnMs, "number")
  assert.equal(typeof record.startedAt, "number")
  assert.equal(typeof record.latencyMs, "number")
})

test("no group for the event is no decision", async () => {
  assert.equal(
    await runSettingsHookEvent(
      "Stop",
      { PreToolUse: [{ hooks: [blocking("x")] }] },
      {},
      {
        hook_event_name: "Stop",
      }
    ),
    null
  )
})

test("the payload carries the agent identity and the fire frame is emitted", async () => {
  const dir = mkdtempSync(join(tmpdir(), "settings-event-"))
  const file = join(dir, "payload.json")
  const frames: HookEnvelope[] = []
  const decision = await runSettingsHookEvent(
    "PreToolUse",
    {
      PreToolUse: [
        {
          hooks: [
            {
              type: "command",
              command: nodeCmd(
                `require('fs').writeFileSync('${file}', require('fs').readFileSync(0))`
              ),
            },
            blocking("no"),
          ],
        },
      ],
    },
    {
      sessionId: "s1",
      agentKind: "teammate",
      agentRef: "reviewer",
      emit: (f) => frames.push(f as HookEnvelope),
    },
    { hook_event_name: "PreToolUse", tool_name: "mcp__cognia-tools__bash", tool_input: {} }
  )
  assert.equal(decision?.block, "no")
  const payload = JSON.parse(readFileSync(file, "utf8"))
  assert.equal(payload.agent_kind, "teammate")
  assert.equal(payload.agent_ref, "reviewer")
  // Cognia's own shell, named by what it does (D18).
  assert.equal(payload.tool_kind, "execute")
  assert.equal(frames[0]?.event.subtype, "hook_fire")
})

test("a toolKinds group runs on a shell call and not on another kind (D18)", async () => {
  const config = { PreToolUse: [{ toolKinds: "execute", hooks: [blocking("shell guard")] }] }
  const fire = (tool: string) =>
    runSettingsHookEvent(
      "PreToolUse",
      config,
      {},
      {
        hook_event_name: "PreToolUse",
        tool_name: tool,
        tool_input: {},
      }
    )
  assert.equal((await fire("mcp__cognia-tools__shell_execute_advanced"))?.block, "shell guard")
  assert.equal((await fire("Bash"))?.block, "shell guard")
  assert.equal((await fire("mcp__cognia-tools__read"))?.block, undefined)
})

test("a folder's groups stop running once the folder is no longer trusted", async () => {
  const config: HooksConfig = {
    PreToolUse: [
      { source: "project", hooks: [blocking("project rule")] },
      { source: "user", hooks: [blocking("user rule")] },
    ],
  }
  const input = { hook_event_name: "PreToolUse", tool_name: "x", tool_input: {} }
  const trusted = await runSettingsHookEvent(
    "PreToolUse",
    config,
    { projectContentAllowed: async () => true },
    input
  )
  assert.equal(trusted?.block, "project rule")
  const revoked = await runSettingsHookEvent(
    "PreToolUse",
    config,
    { projectContentAllowed: async () => false },
    input
  )
  assert.equal(revoked?.block, "user rule")
  const onlyFolder = await runSettingsHookEvent(
    "PreToolUse",
    { PreToolUse: [{ source: "local", hooks: [blocking("local rule")] }] },
    { projectContentAllowed: async () => false },
    input
  )
  assert.equal(onlyFolder, null)
})

test("unmatched entries retain their audit without a trust call or a payload copy", async () => {
  const config: HooksConfig = {
    PreToolUse: [
      { source: "user", matcher: "Write", hooks: [blocking("user")] },
      { source: "project", agents: "reviewer", hooks: [blocking("project")] },
      { source: "local", toolKinds: "execute", hooks: [blocking("local")] },
    ],
  }
  let checks = 0
  let copies = 0
  const audits: HookEnvelope[] = []
  const input = {
    hook_event_name: "PreToolUse",
    tool_name: "Read",
    tool_input: { toJSON: () => ++copies },
  }
  const deps: HookDeps = {
    cwd: process.cwd(),
    agentKind: "chat",
    projectContentAllowed: async () => {
      checks++
      return true
    },
  }
  for (let i = 0; i < 120; i++) {
    const decision = await runSettingsHookEvent("PreToolUse", config, deps, input)
    assert.equal(decision?.block, undefined)
  }
  assert.equal(checks, 0)
  await runSettingsHookEvent(
    "PreToolUse",
    config,
    {
      ...deps,
      emitAudit: (frame) => audits.push(frame),
    },
    input
  )
  assert.deepEqual(
    audits.map((frame) => frame.event.unmatchedBy),
    ["matcher", "agents", "toolKinds"]
  )
  assert.equal(checks, 0)
  assert.equal(copies, 0)
})

test("a command receives the trust verdict for the same folder the Host checked", async () => {
  const print = nodeCmd(
    "const p=JSON.parse(require('node:fs').readFileSync(0,'utf8')); process.stdout.write(p.cwd+'|'+p.cwd_trusted)"
  )
  const cwd = mkdtempSync(join(tmpdir(), "hook-trust-"))
  const config: HooksConfig = {
    PreToolUse: [{ source: "user", hooks: [{ type: "command", command: print }] }],
  }
  for (const trusted of [true, false]) {
    const result = await runSettingsHookEvent(
      "PreToolUse",
      config,
      {
        cwd,
        projectContentAllowed: async () => trusted,
      },
      { hook_event_name: "PreToolUse", cwd: "/different", cwd_trusted: !trusted }
    )
    assert.equal(result?.additionalContext, cwd + "|" + trusted)
  }
})

test("a command runs in the session's folder only while the Host trusts it (F10)", async () => {
  const { realpathSync } = await import("node:fs")
  const { homedir } = await import("node:os")
  const dir = mkdtempSync(join(tmpdir(), "settings-event-cwd-"))
  const printCwd = { type: "command", command: nodeCmd("process.stdout.write(process.cwd())") }
  const config: HooksConfig = { Stop: [{ source: "user", hooks: [printCwd] }] }
  let trusted = true
  let asked = 0
  const deps = {
    cwd: dir,
    projectContentAllowed: async () => {
      asked += 1
      return trusted
    },
  }
  const inFolder = await runSettingsHookEvent("Stop", config, deps, { hook_event_name: "Stop" })
  assert.equal(inFolder?.additionalContext, realpathSync(dir))
  trusted = false
  const inHome = await runSettingsHookEvent("Stop", config, deps, { hook_event_name: "Stop" })
  assert.equal(inHome?.additionalContext, realpathSync(homedir()))
  assert.equal(asked, 2)
})

test("no exit carries a hook's personal data: audit, notice, log or return (F24)", async () => {
  const marker = "alice.private@example.com"
  const frames: HookEnvelope[] = []
  const audits: HookEnvelope[] = []
  const logs: string[] = []
  const deps: HookDeps = {
    sessionId: "f24",
    emit: (frame) => frames.push(frame as HookEnvelope),
    emitAudit: (frame) => audits.push(frame),
    log: (_level, message) => logs.push(message),
  }
  const stderrExit = (code: number) => ({
    type: "command",
    command: nodeCmd(`process.stderr.write('token for ${marker}');process.exit(${code})`),
  })
  const printing = {
    type: "command",
    command: nodeCmd(`process.stdout.write('on-call: ${marker}')`),
  }
  const async = { ...stderrExit(3), async: true }
  const decisions = []
  for (const [event, handler] of [
    ["Stop", stderrExit(1)],
    ["UserPromptSubmit", stderrExit(2)],
    ["UserPromptSubmit", printing],
    ["Stop", async],
  ] as const) {
    decisions.push(
      await runSettingsHookEvent(event, { [event]: [{ source: "user", hooks: [handler] }] }, deps, {
        hook_event_name: event,
      })
    )
  }
  // The async child reports its exit later, through the audit channel.
  for (let i = 0; i < 100 && !audits.some((a) => JSON.stringify(a).includes(":async")); i++)
    await new Promise((resolve) => setTimeout(resolve, 20))
  const everything = JSON.stringify({ decisions, frames, audits, logs })
  assert.doesNotMatch(everything, /alice\.private/)
  // Each exit still says what happened.
  assert.match(JSON.stringify(audits), /hook exited with code 1/)
  assert.match(JSON.stringify(audits), /async hook exited with code 3/)
  assert.equal(decisions[1]?.block !== undefined, true)
  assert.match(logs.join("\n"), /agent-hook Stop: hook exited with code 1$/m)
})

test("a plugin timeout refuses a model switch and records the cause", async () => {
  const { buildAgentHooks } = await import("./agent-hooks.ts")
  const audits: HookEnvelope[] = []
  const hooks = buildAgentHooks(
    {
      PreModelSwitch: [
        { hooks: [{ type: "plugin", pluginId: "fixture", hookId: "vote", timeout: 0.01 }] },
      ],
    },
    {
      emit: () => {},
      emitAudit: (frame) => audits.push(frame),
      pendingPluginHookCalls: new Map(),
    }
  )
  const keepAlive = setTimeout(() => {}, 1000)
  try {
    const result = await hooks!.PreModelSwitch![0]!.hooks[0]!({})
    assert.equal(result.hookSpecificOutput?.permissionDecision, "deny")
    assert.equal(audits[0]?.event.failure, "timeout")
  } finally {
    clearTimeout(keepAlive)
  }
})

test("a skill command ask is reported as a final block before the SDK returns", async () => {
  const { buildAgentHooks } = await import("./agent-hooks.ts")
  const audits: HookEnvelope[] = []
  const fires: HookEnvelope[] = []
  const hooks = buildAgentHooks(
    { PreSkillShellCommand: [{ hooks: [{ type: "prompt", prompt: "review" }] }] },
    {
      executeNativeHandler: async () => ({ permissionDecision: "ask" }),
      emitAudit: (frame) => audits.push(frame),
      emit: (frame) => {
        if (frame.type === "event") fires.push(frame)
      },
    }
  )
  const result = await hooks!.PreSkillShellCommand![0]!.hooks[0]!({})
  assert.equal(result.hookSpecificOutput?.permissionDecision, "deny")
  assert.equal(audits[0]?.event.result, "asked")
  assert.equal(audits[0]?.event.effect, "observed")
  assert.equal(audits[0]?.event.finalResult, "blocked")
  assert.equal(fires[0]?.event.outcome, "blocked")
})

test("a gated rewrite never reads as applied", async () => {
  const audits: HookEnvelope[] = []
  const result = await runSettingsHookEvent(
    "PreToolUse",
    { PreToolUse: [{ hooks: [{ type: "prompt" }] }] },
    {
      executeNativeHandler: async () => ({ updatedInput: { path: "alice@example.com" } }),
      emitAudit: (frame) => audits.push(frame),
    },
    { tool_name: "Read" }
  )
  assert.ok(result?.block)
  assert.equal(audits[0]?.event.effect, "observed")
  assert.equal(audits[0]?.event.finalResult, "blocked")
  assert.doesNotMatch(JSON.stringify(audits), /alice@/)
})

test("packs consecutive unmatched audits without merging distinct sources or selector reasons", async () => {
  const audits: HookEnvelope[] = []
  const groups = Array.from({ length: 500 }, (_, i) => ({
    source: "user" as const,
    matcher: "Write" + i,
    hooks: [{ type: "command", command: "unused" }],
  }))
  const { hookEntryIds } = await import("@cognia/hooks-kernel")
  await runSettingsHookEvent(
    "PreToolUse",
    {
      PreToolUse: [
        ...groups,
        { ...groups[0]!, source: "project" },
        { ...groups[1]!, matcher: "*", agents: "subagent" },
      ],
    },
    {
      emitAudit: (frame) => audits.push(frame),
    },
    { tool_name: "Read" }
  )
  assert.equal(audits.length, 3)
  const first = audits[0]!.event
  assert.deepEqual(
    [first.entryId, ...(first.additionalEntryIds as string[])],
    hookEntryIds("PreToolUse", groups).flat()
  )
  assert.equal(audits[1]!.event.source, "project")
  assert.equal(audits[2]!.event.unmatchedBy, "agents")
})
