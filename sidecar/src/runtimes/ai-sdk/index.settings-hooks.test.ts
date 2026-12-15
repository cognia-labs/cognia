// The settings.json lifecycle hooks on the AI SDK rail, end to end through the
// dispatcher (ADR-0040, D12): the same deny fixture the Agent SDK rail runs,
// driven through a fake `streamText`, so a hook decides the same way whichever
// runtime the turn ran on.

import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { captureEmit, startSession, streamArgs } from "../../../test-support/ai-sdk.ts"
import type { TestFrame } from "../../../test-support/ai-sdk.ts"
import { nodeCmd } from "../../../test-support/hook-command.ts"

const waitForEvent = (events: TestFrame[], pred: (event: TestFrame) => boolean) =>
  new Promise<void>((resolve) => {
    const tick = () => (events.some(pred) ? resolve() : setTimeout(tick, 5))
    tick()
  })

const denying = (reason: string) => ({
  type: "command",
  command: nodeCmd(`process.stderr.write('${reason}');process.exit(2)`),
})

const printing = (output: Record<string, unknown>) => ({
  type: "command",
  command: nodeCmd(`console.log(JSON.stringify(${JSON.stringify(output).replace(/"/g, "'")}))`),
})

const baseOptions = (hooks: Record<string, Record<string, unknown>[]>) => ({
  model: "gpt-test",
  providerCredentials: { apiKey: "k", protocol: "openai" },
  builtinTools: { coreFiles: true },
  permissionMode: "bypassPermissions" as const,
  cwd: mkdtempSync(join(tmpdir(), "ai-sdk-settings-hooks-")),
  hooks,
})

test("a PreToolUse deny refuses the tool call and the model reads why", async () => {
  const { events, emit } = captureEmit()
  let toolError: unknown
  const session = startSession({
    provider: "openai",
    sessionId: "pre-tool-deny",
    firstPrompt: "list files",
    sendOptions: baseOptions({
      PreToolUse: [{ matcher: "mcp__cognia-tools__bash", hooks: [denying("no shell")] }],
    }),
    emit,
    log() {},
    streamText: (raw) => ({
      fullStream: (async function* () {
        try {
          await streamArgs(raw).tools.bash!.execute(
            { command: "ls" },
            { toolCallId: "call-1", messages: [] }
          )
        } catch (error) {
          toolError = error
        }
        yield { type: "text-delta", text: "ok" }
        yield { type: "finish", finishReason: "stop" }
      })(),
    }),
  })
  try {
    await waitForEvent(events, (event) => event.type === "session_ended")
    assert.match(String(toolError), /hook denied: no shell/)
    const fire = events.find(
      (event) =>
        event.type === "event" && (event.event as Record<string, unknown>)?.subtype === "hook_fire"
    )
    assert.equal((fire?.event as Record<string, unknown>)?.outcome, "blocked")
  } finally {
    session.closeInput()
    await session.closed
  }
})

test("a UserPromptSubmit block ends the turn as refused and the model never sees the prompt", async () => {
  const { events, emit } = captureEmit()
  let modelCalls = 0
  const session = startSession({
    provider: "openai",
    sessionId: "prompt-block",
    firstPrompt: "deploy prod",
    sendOptions: baseOptions({ UserPromptSubmit: [{ hooks: [denying("not on fridays")] }] }),
    emit,
    log() {},
    streamText: () => {
      modelCalls++
      return {
        fullStream: (async function* () {
          yield { type: "finish", finishReason: "stop" }
        })(),
      }
    },
  })
  try {
    await waitForEvent(events, (event) => event.type === "turn_settled")
    const ended = events.find((event) => event.type === "session_ended")
    assert.equal(ended?.code, "hook_blocked")
    assert.match(String(ended?.error), /not on fridays/)
    assert.equal(modelCalls, 0)
    const snapshot = ended?.conversationSnapshot as Array<{ role: string }>
    assert.equal(
      snapshot.some((message) => message.role === "user"),
      false
    )
  } finally {
    session.closeInput()
    await session.closed
  }
})

test("only an opted-in, still trusted local workspace joins the first model call", async () => {
  for (const state of ["default", "remote", "unproven", "revoked", "fenced", "allowed"]) {
    const { events, emit } = captureEmit()
    const options = baseOptions({})
    writeFileSync(join(options.cwd, "package.json"), "{}")
    const calls: string[] = []
    let checks = 0
    const session = startSession({
      provider: "openai",
      sessionId: "workspace-snapshot-" + state,
      firstPrompt: "inspect project",
      sendOptions: {
        ...options,
        ...(state === "default" ? {} : { workspaceSnapshotEnabled: true }),
        execution: { hostRef: state === "remote" ? "paired-host-sidecar" : "desktop-sidecar" },
        trustedWorkspaceRoots: state === "unproven" ? [] : [options.cwd],
        personalEgressFenced: state === "fenced",
      },
      hostRpc: {
        async call(method) {
          if (method !== "workspaceTrust.check") return {}
          checks++
          const restricted = state === "revoked"
          return { restricted, folders: [{ path: options.cwd, restricted }] }
        },
      },
      emit,
      log() {},
      streamText: (raw) => {
        calls.push(JSON.stringify(streamArgs(raw).messages))
        return {
          fullStream: (async function* () {
            yield { type: "text-delta", text: "ok" }
            yield { type: "finish", finishReason: "stop" }
          })(),
        }
      },
    })
    try {
      await waitForEvent(events, (event) => event.type === "session_ended")
      assert.equal(calls.length, 1, state)
      assert.equal(calls[0]!.includes("Workspace startup snapshot"), state === "allowed", state)
      assert.equal(checks, state === "revoked" || state === "allowed" ? 1 : 0, state)
    } finally {
      session.closeInput()
      await session.closed
    }
  }
})

test("UserPromptSubmit and SessionStart context join the first prompt", async () => {
  const { events, emit } = captureEmit()
  let sent: Array<{ role: string; content: unknown }> = []
  const session = startSession({
    provider: "openai",
    sessionId: "prompt-context",
    firstPrompt: "who is on call?",
    sendOptions: baseOptions({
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
    }),
    emit,
    log() {},
    streamText: (raw) => {
      sent = streamArgs(raw).messages as unknown as typeof sent
      return {
        fullStream: (async function* () {
          yield { type: "text-delta", text: "ana" }
          yield { type: "finish", finishReason: "stop" }
        })(),
      }
    },
  })
  try {
    await waitForEvent(events, (event) => event.type === "session_ended")
    const user = sent.find((message) => message.role === "user")
    assert.deepEqual(user?.content, [
      { type: "text", text: "who is on call?" },
      { type: "text", text: "branch: main\n\non-call: ana" },
    ])
  } finally {
    session.closeInput()
    await session.closed
  }
})

test("a Stop block runs one more leg with the hook's reason, flagged stop_hook_active", async () => {
  const { events, emit } = captureEmit()
  const dir = mkdtempSync(join(tmpdir(), "ai-sdk-stop-"))
  const marker = join(dir, "fired")
  // Blocks the first stop only: a second fire (stop_hook_active) lets it end.
  const once = {
    type: "command",
    command: nodeCmd(
      `const fs=require('fs');const p=JSON.parse(fs.readFileSync(0,'utf8'));fs.appendFileSync('${marker}',String(p.stop_hook_active)+'\\n');if(!p.stop_hook_active){process.stderr.write('run the tests');process.exit(2)}`
    ),
  }
  const legs: Array<Array<{ role: string; content: unknown }>> = []
  const session = startSession({
    provider: "openai",
    sessionId: "stop-continue",
    firstPrompt: "fix it",
    sendOptions: baseOptions({ Stop: [{ hooks: [once] }] }),
    emit,
    log() {},
    streamText: (raw) => {
      legs.push([
        ...(streamArgs(raw).messages as unknown as Array<{ role: string; content: unknown }>),
      ])
      return {
        fullStream: (async function* () {
          yield { type: "text-delta", text: `leg ${legs.length}` }
          yield { type: "finish", finishReason: "stop" }
        })(),
      }
    },
  })
  try {
    await waitForEvent(events, (event) => event.type === "session_ended")
    assert.equal(legs.length, 2)
    const lastUser = legs[1]!.filter((message) => message.role === "user").at(-1)
    assert.equal(lastUser?.content, "Stop hook feedback: run the tests")
    assert.deepEqual(readFileSync(marker, "utf8").trim().split("\n"), ["false", "true"])
    assert.equal(events.find((event) => event.type === "session_ended")?.error, undefined)
  } finally {
    session.closeInput()
    await session.closed
  }
})

test("a turn that fails fires StopFailure, and closing the session fires SessionEnd", async () => {
  const { events, emit } = captureEmit()
  const dir = mkdtempSync(join(tmpdir(), "ai-sdk-end-"))
  const failure = join(dir, "failure.json")
  const end = join(dir, "end.json")
  const record = (file: string) => ({
    type: "command",
    command: nodeCmd(`require('fs').writeFileSync('${file}', require('fs').readFileSync(0))`),
  })
  const session = startSession({
    provider: "openai",
    sessionId: "stop-failure",
    firstPrompt: "go",
    sendOptions: baseOptions({
      StopFailure: [{ hooks: [record(failure)] }],
      SessionEnd: [{ hooks: [record(end)] }],
    }),
    emit,
    log() {},
    streamText: () => ({
      fullStream: (async function* () {
        yield { type: "error", error: new Error("HTTP 529 overloaded") }
      })(),
    }),
  })
  await waitForEvent(events, (event) => event.type === "session_ended")
  await waitForEvent(events, () => {
    try {
      return JSON.parse(readFileSync(failure, "utf8")).hook_event_name === "StopFailure"
    } catch {
      return false
    }
  })
  assert.match(JSON.parse(readFileSync(failure, "utf8")).error, /529/)
  session.closeInput()
  await session.closed
  const ended = JSON.parse(readFileSync(end, "utf8"))
  assert.equal(ended.hook_event_name, "SessionEnd")
})
