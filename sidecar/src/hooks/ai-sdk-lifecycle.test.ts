import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import type { HookEnvelope, PluginHookFrame } from "./kernel/types.ts"
import { HOOK_PII_BLOCK_REASON } from "./kernel/types.ts"
import { AI_SDK_HOOK_EVENTS, createAiSdkSettingsHooks } from "./ai-sdk-lifecycle.ts"
import capabilities from "../../../protocol/agent-capabilities.json" with { type: "json" }
import { nodeCmd } from "../../test-support/hook-command.ts"

/** A command hook that prints `output` as its JSON decision. */
const printing = (output: Record<string, unknown>) => ({
  type: "command",
  command: nodeCmd(`console.log(JSON.stringify(${JSON.stringify(output).replace(/"/g, "'")}))`),
})

/** A command hook that copies its stdin payload to `file`. */
const recording = (file: string) => ({
  type: "command",
  command: nodeCmd(`require('fs').writeFileSync('${file}', require('fs').readFileSync(0))`),
})

const session = (over: Record<string, unknown> = {}) => ({
  sdkSessionId: "sdk-1",
  sessionId: "s1",
  cwd: tmpdir(),
  permissionMode: () => "default",
  ...over,
})

test("fires exactly the events the capability table says the AI SDK rail has (D13)", () => {
  const row = (
    capabilities as {
      hookEntryPoints: Record<string, { events: Record<string, { effects: string[] }> }>
    }
  ).hookEntryPoints["ai-sdk"]!
  const firing = Object.entries(row.events)
    .filter(([, cell]) => cell.effects.length > 0)
    .map(([event]) => event)
  assert.deepEqual([...firing].sort(), [...AI_SDK_HOOK_EVENTS].sort())
})

test("is null when none of this rail's events has a group", () => {
  assert.equal(createAiSdkSettingsHooks(undefined, session()), null)
  assert.equal(
    createAiSdkSettingsHooks({ Notification: [{ hooks: [printing({})] }] }, session()),
    null
  )
  const hooks = createAiSdkSettingsHooks({ Stop: [{ hooks: [printing({})] }] }, session())
  assert.ok(hooks)
  assert.equal(hooks.has("Stop"), true)
  assert.equal(hooks.has("PreToolUse"), false)
})

test("a PreToolUse hook reads the Claude Code payload and can deny the call", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ai-sdk-hooks-"))
  const file = join(dir, "payload.json")
  const emitted: (HookEnvelope | PluginHookFrame)[] = []
  const hooks = createAiSdkSettingsHooks(
    {
      PreToolUse: [
        {
          matcher: "mcp__cognia-tools__bash",
          hooks: [
            recording(file),
            {
              type: "command",
              command: nodeCmd("process.stderr.write('no shell');process.exit(2)"),
            },
          ],
        },
      ],
    },
    session({ emit: (frame: HookEnvelope | PluginHookFrame) => emitted.push(frame) })
  )!
  const verdict = await hooks.preToolUse({
    toolName: "mcp__cognia-tools__bash",
    input: { command: "rm -rf build" },
  })
  assert.deepEqual(verdict, { deny: "no shell" })
  const payload = JSON.parse(readFileSync(file, "utf8"))
  assert.equal(payload.hook_event_name, "PreToolUse")
  assert.equal(payload.session_id, "sdk-1")
  assert.equal(payload.permission_mode, "default")
  assert.equal(payload.tool_name, "mcp__cognia-tools__bash")
  assert.deepEqual(payload.tool_input, { command: "rm -rf build" })
  // The chat shows the block as on the Agent SDK rail.
  assert.equal((emitted[0] as HookEnvelope).event.subtype, "hook_fire")
  assert.equal((emitted[0] as HookEnvelope).event.outcome, "blocked")
})

test("a PreToolUse hook's allow, ask, rewrite and context come back; defer is no decision", async () => {
  const run = async (permissionDecision: string) =>
    createAiSdkSettingsHooks(
      {
        PreToolUse: [
          {
            hooks: [
              printing({
                hookSpecificOutput: {
                  hookEventName: "PreToolUse",
                  permissionDecision,
                  updatedInput: { path: "safe.txt" },
                  additionalContext: "the repo is read-only today",
                },
              }),
            ],
          },
        ],
      },
      session()
    )!.preToolUse({ toolName: "mcp__cognia-tools__read", input: { path: "x" } })
  assert.deepEqual(await run("allow"), {
    permission: "allow",
    updatedInput: { path: "safe.txt" },
    additionalContext: "the repo is read-only today",
  })
  assert.equal((await run("ask")).permission, "ask")
  assert.equal((await run("defer")).permission, undefined)
})

test("a tool that matches no group runs with no decision", async () => {
  const hooks = createAiSdkSettingsHooks(
    {
      PreToolUse: [
        { matcher: "mcp__cognia-tools__bash", hooks: [printing({ decision: "block" })] },
      ],
    },
    session()
  )!
  assert.deepEqual(await hooks.preToolUse({ toolName: "mcp__cognia-tools__read", input: {} }), {})
})

test("PostToolUse feedback, added context and an output rewrite reach the model", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ai-sdk-hooks-"))
  const file = join(dir, "post.json")
  const hooks = createAiSdkSettingsHooks(
    {
      PostToolUse: [
        {
          // In config order: a block ends the fold, so the rewrite comes first.
          hooks: [
            recording(file),
            printing({
              hookSpecificOutput: {
                hookEventName: "PostToolUse",
                additionalContext: "run prettier",
                updatedToolOutput: "rewritten",
              },
            }),
            printing({ decision: "block", reason: "lint failed" }),
          ],
        },
      ],
    },
    session()
  )!
  const result = await hooks.postToolUse({
    toolName: "mcp__cognia-tools__edit",
    toolUseId: "call-1",
    input: { file_path: "a.ts" },
    output: "edited",
    isError: false,
  })
  assert.equal(result.updatedOutput, "rewritten")
  assert.equal(result.feedback, "Hook feedback: lint failed\n\nrun prettier")
  const payload = JSON.parse(readFileSync(file, "utf8"))
  assert.equal(payload.hook_event_name, "PostToolUse")
  assert.equal(payload.tool_use_id, "call-1")
  assert.deepEqual(payload.tool_input, { file_path: "a.ts" })
  assert.equal(payload.tool_response, "edited")
})

test("a failed tool fires PostToolUseFailure with the error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ai-sdk-hooks-"))
  const file = join(dir, "failure.json")
  const hooks = createAiSdkSettingsHooks(
    { PostToolUseFailure: [{ hooks: [recording(file)] }] },
    session()
  )!
  await hooks.postToolUse({
    toolName: "mcp__cognia-tools__bash",
    input: { command: "false" },
    output: "exit 1",
    isError: true,
  })
  const payload = JSON.parse(readFileSync(file, "utf8"))
  assert.equal(payload.hook_event_name, "PostToolUseFailure")
  assert.equal(payload.error, "exit 1")
  assert.equal(payload.tool_response, undefined)
})

test("UserPromptSubmit can refuse a prompt or add context to it", async () => {
  const blocking = createAiSdkSettingsHooks(
    {
      UserPromptSubmit: [
        {
          hooks: [
            {
              type: "command",
              command: nodeCmd("process.stderr.write('no secrets');process.exit(2)"),
            },
          ],
        },
      ],
    },
    session()
  )!
  assert.deepEqual(await blocking.userPromptSubmit("deploy prod"), { block: "no secrets" })
  const adding = createAiSdkSettingsHooks(
    {
      UserPromptSubmit: [
        {
          hooks: [
            printing({
              hookSpecificOutput: {
                hookEventName: "UserPromptSubmit",
                additionalContext: "on-call: ana",
              },
            }),
          ],
        },
      ],
    },
    session()
  )!
  assert.deepEqual(await adding.userPromptSubmit("who is on call?"), {
    additionalContext: "on-call: ana",
  })
})

test("a Stop hook's block is the reason to continue, and it learns the turn already continues", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ai-sdk-hooks-"))
  const file = join(dir, "stop.json")
  const hooks = createAiSdkSettingsHooks(
    {
      Stop: [
        {
          hooks: [recording(file), printing({ decision: "block", reason: "tests still fail" })],
        },
      ],
    },
    session()
  )!
  assert.deepEqual(await hooks.stop({ stopHookActive: true, lastAssistantMessage: "done" }), {
    block: "tests still fail",
  })
  const payload = JSON.parse(readFileSync(file, "utf8"))
  assert.equal(payload.stop_hook_active, true)
  assert.equal(payload.last_assistant_message, "done")
})

test("SessionStart context comes back; the observing events never throw", async () => {
  const hooks = createAiSdkSettingsHooks(
    {
      SessionStart: [
        {
          hooks: [
            printing({
              hookSpecificOutput: {
                hookEventName: "SessionStart",
                additionalContext: "branch: main",
              },
            }),
          ],
        },
      ],
      SessionEnd: [{ hooks: [{ type: "command", command: nodeCmd("process.exit(1)") }] }],
      StopFailure: [{ hooks: [{ type: "command", command: nodeCmd("process.exit(1)") }] }],
      PreCompact: [{ hooks: [{ type: "command", command: nodeCmd("process.exit(1)") }] }],
    },
    session()
  )!
  assert.deepEqual(await hooks.sessionStart("startup"), { additionalContext: "branch: main" })
  await hooks.sessionEnd("other")
  await hooks.stopFailure("HTTP 529")
  await hooks.preCompact("auto", undefined)
})

test("hook output carrying PII is refused before it reaches the model", async () => {
  const hooks = createAiSdkSettingsHooks(
    {
      PreToolUse: [
        {
          hooks: [
            printing({
              hookSpecificOutput: {
                hookEventName: "PreToolUse",
                additionalContext: "card 4111 1111 1111 1111",
              },
            }),
          ],
        },
      ],
    },
    session()
  )!
  assert.deepEqual(await hooks.preToolUse({ toolName: "x", input: {} }), {
    deny: HOOK_PII_BLOCK_REASON,
  })
})

test("workspaceSnapshot injects a budgeted startup/resume summary via SessionStart even without user hooks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ai-sdk-snap-"))
  mkdirSync(join(dir, ".git"))
  writeFileSync(join(dir, "package.json"), "{}")
  const hooks = createAiSdkSettingsHooks(
    undefined,
    session({
      cwd: dir,
      projectContentAllowed: async () => true,
      personalEgressFenced: () => false,
      workspaceSnapshot: {
        enabled: true,
        maxChars: 500,
        runGit: async (_cwd: string, args: string[]) =>
          args.includes("--abbrev-ref") ? "main" : args.includes("--short") ? "1234567" : "",
      },
    })
  )
  assert.ok(hooks)
  assert.equal(hooks!.has("SessionStart"), true)
  const startup = await hooks!.sessionStart("startup")
  assert.match(startup.additionalContext ?? "", /Workspace startup snapshot \(startup:/)
  assert.match(startup.additionalContext ?? "", /branch=main head=1234567 dirty=0/)
  const resumed = await hooks!.sessionStart("resume")
  assert.match(resumed.additionalContext ?? "", /Workspace startup snapshot \(resume:/)
})

test("a startup snapshot requires fresh trust, open egress and PII-free metadata", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ai-sdk-snap-"))
  mkdirSync(join(dir, ".git"))
  writeFileSync(join(dir, "package.json"), "{}")
  let reads = 0
  const workspaceSnapshot = {
    enabled: true,
    runGit: async () => {
      reads++
      return "card 4111 1111 1111 1111"
    },
  }
  const start = async (trusted?: boolean, fenced = false) => {
    const hooks = createAiSdkSettingsHooks(
      undefined,
      session({
        cwd: dir,
        workspaceSnapshot,
        projectContentAllowed: trusted === undefined ? undefined : async () => trusted,
        personalEgressFenced: () => fenced,
      })
    )!
    return hooks.sessionStart("startup")
  }
  assert.deepEqual(await start(), {})
  assert.deepEqual(await start(false), {})
  assert.deepEqual(await start(true, true), {})
  assert.equal(reads, 0)
  assert.deepEqual(await start(true), {})
  assert.ok(reads > 0)
})

test("a slow Host cannot hold startup open or trigger a scan after the budget", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ai-sdk-snap-"))
  mkdirSync(join(dir, ".git"))
  writeFileSync(join(dir, "package.json"), "{}")
  let reads = 0
  const hooks = createAiSdkSettingsHooks(
    undefined,
    session({
      cwd: dir,
      personalEgressFenced: () => false,
      projectContentAllowed: async () => {
        await new Promise((resolve) => setTimeout(resolve, 60))
        return true
      },
      workspaceSnapshot: {
        enabled: true,
        timeoutMs: 20,
        runGit: async () => {
          reads++
          return ""
        },
      },
    })
  )!
  assert.deepEqual(await hooks.sessionStart("startup"), {})
  await new Promise((resolve) => setTimeout(resolve, 80))
  assert.equal(reads, 0)
})

test("an unsupported defer cannot displace an ask on the AI SDK", async () => {
  const audits: HookEnvelope[] = []
  const hooks = createAiSdkSettingsHooks(
    {
      PreToolUse: [
        {
          hooks: [
            printing({ permissionDecision: "ask" }),
            printing({ permissionDecision: "defer" }),
          ],
        },
      ],
    },
    session({ emitAudit: (frame: HookEnvelope) => audits.push(frame) })
  )
  assert.deepEqual(await hooks!.preToolUse({ toolName: "Read", input: {} }), { permission: "ask" })
  assert.deepEqual(
    audits.map((a) => a.event.effect),
    ["applied", "observed"]
  )
})
