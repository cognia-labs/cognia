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
