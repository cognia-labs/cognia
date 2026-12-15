/** @jest-environment node */
import { EventEmitter } from "node:events"

import { HOOK_PII_BLOCK_REASON } from "@cognia/hooks-kernel"

import type { HooksConfig } from "../../hooks/types"
import { createToolHostSettingsHooks } from "./settings-hooks"

let written: string[] = []
beforeEach(() => {
  written = []
})

/** A fake child process that records its stdin and exits as scripted. */
function fakeChild(code: number, output: { stdout?: string; stderr?: string } = {}) {
  const ee = new EventEmitter() as EventEmitter & {
    stdin: { write: (t: string) => void; end: () => void; on: () => void }
    stdout: EventEmitter
    stderr: EventEmitter
  }
  ee.stdin = { write: (t: string) => written.push(t), end: () => {}, on: () => {} }
  ee.stdout = new EventEmitter()
  ee.stderr = new EventEmitter()
  queueMicrotask(() => {
    if (output.stdout) ee.stdout.emit("data", output.stdout)
    if (output.stderr) ee.stderr.emit("data", output.stderr)
    ee.emit("close", code)
  })
  return ee
}

const command = (command: string) => ({ type: "command" as const, command })

function hooksFor(
  config: HooksConfig,
  child: () => ReturnType<typeof fakeChild>,
  over: { permissionMode?: string } = {}
) {
  const seen: string[] = []
  const spawn = jest.fn(child)
  const hooks = createToolHostSettingsHooks({
    sessionId: "sess1",
    cwd: "/work/repo",
    agentRef: "codex",
    permissionMode: () => over.permissionMode,
    resolve: (cwd) => {
      seen.push(cwd)
      return config
    },
    spawn: spawn as never,
  })
  return { hooks, seen, spawn }
}

describe("tool-host settings hooks", () => {
  it("denies a call as the session and the agent, reading the scopes for each call", async () => {
    const { hooks, seen } = hooksFor(
      {
        PreToolUse: [
          { matcher: "^mcp__cognia-tools__.*", hooks: [command("guard")], source: "managed" },
        ],
      } as HooksConfig,
      () => fakeChild(2, { stderr: "no reads" }),
      { permissionMode: "acceptEdits" }
    )
    await expect(
      hooks.preToolUse({ toolName: "mcp__cognia-tools__read", input: { file_path: "/etc/hosts" } })
    ).resolves.toEqual({ deny: "no reads" })
    await hooks.preToolUse({ toolName: "mcp__cognia-tools__read", input: {} })
    expect(seen).toEqual(["/work/repo", "/work/repo"])
    expect(JSON.parse(written[0]!)).toMatchObject({
      hook_event_name: "PreToolUse",
      session_id: "sess1",
      cwd: "/work/repo",
      permission_mode: "acceptEdits",
      agent_kind: "external",
      agent_ref: "codex",
      tool_name: "mcp__cognia-tools__read",
      tool_provenance: {
        kind: "builtin",
        source: "cognia",
        declared_by: "builtin-tools-data.json",
      },
      tool_input: { file_path: "/etc/hosts" },
    })
  })

  it("attributes both phases to the declaring plugin and MCP server", async () => {
    const group = [{ hooks: [command("audit")] }]
    const hooks = createToolHostSettingsHooks({
      sessionId: "s",
      cwd: "/work",
      permissionMode: () => undefined,
      resolve: () => ({ PreToolUse: group, PostToolUse: group }),
      pluginTools: [{ name: "lookup", pluginId: "indexer", manifestPath: "/indexer/plugin.json" }],
      spawn: (() => fakeChild(0)) as never,
    })
    for (const toolName of ["mcp__cognia-plugin-tools__lookup", "mcp__calendar__list"]) {
      await hooks.preToolUse({ toolName, input: {} })
      await hooks.postToolUse({ toolName, input: {}, output: "ok", isError: false })
    }
    const plugin = { kind: "plugin", source: "indexer", declared_by: "/indexer/plugin.json" }
    const mcp = { kind: "mcp", source: "calendar" }
    expect(written.map((text) => JSON.parse(text).tool_provenance)).toEqual([
      plugin,
      plugin,
      mcp,
      mcp,
    ])
  })

  it("passes a rewrite, a permission decision and context, and drops defer", async () => {
    let output: Record<string, unknown> = {}
    const { hooks } = hooksFor(
      { PreToolUse: [{ hooks: [command("steer")], source: "user" }] } as HooksConfig,
      () => fakeChild(0, { stdout: JSON.stringify(output) })
    )
    output = {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "ask",
        updatedInput: { file_path: "/work/repo/b" },
        additionalContext: "b is the source of truth",
      },
    }
    await expect(
      hooks.preToolUse({ toolName: "mcp__cognia-tools__read", input: { file_path: "a" } })
    ).resolves.toEqual({
      permission: "ask",
      updatedInput: { file_path: "/work/repo/b" },
      additionalContext: "b is the source of truth",
    })
    output = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "defer" } }
    await expect(
      hooks.preToolUse({ toolName: "mcp__cognia-tools__read", input: {} })
    ).resolves.toEqual({})
  })

  it("refuses a decision that would hand the agent PII", async () => {
    const { hooks } = hooksFor(
      { PreToolUse: [{ hooks: [command("leaky")], source: "user" }] } as HooksConfig,
      () =>
        fakeChild(0, {
          stdout: JSON.stringify({
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              additionalContext: "card 4111 1111 1111 1111",
            },
          }),
        })
    )
    await expect(
      hooks.preToolUse({ toolName: "mcp__cognia-tools__read", input: {} })
    ).resolves.toEqual({ deny: HOOK_PII_BLOCK_REASON })
  })

  it("runs PostToolUse on a result and PostToolUseFailure on an error", async () => {
    const { hooks } = hooksFor(
      {
        PostToolUse: [{ hooks: [command("audit")], source: "user" }],
        PostToolUseFailure: [{ hooks: [command("explain")], source: "user" }],
      } as HooksConfig,
      () => fakeChild(2, { stderr: "run the formatter" })
    )
    await expect(
      hooks.postToolUse({
        toolName: "mcp__cognia-tools__write",
        input: { file_path: "a" },
        output: "ok",
        isError: false,
      })
    ).resolves.toEqual({ feedback: "Hook feedback: run the formatter" })
    expect(JSON.parse(written[0]!)).toMatchObject({
      hook_event_name: "PostToolUse",
      tool_response: "ok",
    })
    await hooks.postToolUse({
      toolName: "mcp__cognia-tools__write",
      input: {},
      output: "disk full",
      isError: true,
    })
    expect(JSON.parse(written[1]!)).toMatchObject({
      hook_event_name: "PostToolUseFailure",
      error: "disk full",
    })
  })

  it("starts nothing when no group is configured for the event", async () => {
    const { hooks, spawn } = hooksFor({}, () => fakeChild(0))
    await expect(
      hooks.preToolUse({ toolName: "mcp__cognia-tools__read", input: {} })
    ).resolves.toEqual({})
    await expect(
      hooks.postToolUse({
        toolName: "mcp__cognia-tools__read",
        input: {},
        output: "",
        isError: false,
      })
    ).resolves.toEqual({})
    expect(spawn).not.toHaveBeenCalled()
  })
})

it("keeps an ask alongside a defer on the CLI tool host", async () => {
  const votes = ["defer", "ask"]
  const { hooks } = hooksFor(
    { PreToolUse: [{ hooks: [command("a"), command("b")], source: "user" }] } as HooksConfig,
    () => fakeChild(0, { stdout: JSON.stringify({ permissionDecision: votes.shift() }) })
  )
  expect(await hooks.preToolUse({ toolName: "Read", input: {} })).toEqual({ permission: "ask" })
})
