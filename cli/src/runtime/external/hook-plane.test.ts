/** @jest-environment node */
import { EventEmitter } from "node:events"

import type { AgentHookContext } from "@/lib/ai/agent/external/agent-hooks"
import type { HooksConfig } from "../../hooks/types"
import { cliAgentHookPlane, createCliAgentHookPlane } from "./hook-plane"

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

let written: string[] = []
beforeEach(() => {
  written = []
})

const ctx = {
  agentId: "codex",
  sessionId: "s1",
  agentKind: "external",
  agentRef: "codex",
  cwd: "/work/repo",
} satisfies AgentHookContext

const command = (command: string) => ({ type: "command" as const, command })

describe("CLI external-agent hook plane", () => {
  it("runs a session's settings hooks through the kernel with the agent's identity", async () => {
    const seen: Array<string | undefined> = []
    const plane = createCliAgentHookPlane({
      resolve: (cwd) => {
        seen.push(cwd)
        return {
          PreToolUse: [{ matcher: "shell", hooks: [command("guard")], source: "user" }],
        } as HooksConfig
      },
      spawn: (() => fakeChild(2, { stderr: "no shell" })) as never,
    })
    const decision = await plane.run("PreToolUse", ctx, {
      toolName: "shell",
      payload: { tool_name: "shell", tool_input: { command: "ls" } },
    })
    expect(decision).toEqual({
      block: "no shell",
      additionalContext: null,
      warnings: [],
      // Each entry's record rides along for the bridge to land (F09).
      audit: [
        expect.objectContaining({
          entryId: expect.stringMatching(/^hk_[0-9a-f]{16}$/),
          event: "PreToolUse",
          stage: "ran",
          result: "blocked",
          effect: "applied",
        }),
      ],
    })
    expect(seen).toEqual(["/work/repo"])
    const payload = JSON.parse(written[0]!)
    expect(payload).toMatchObject({
      hook_event_name: "PreToolUse",
      session_id: "s1",
      cwd: "/work/repo",
      agent_kind: "external",
      agent_ref: "codex",
      tool_input: { command: "ls" },
    })
  })

  it("passes context back and reads the scopes again on every event", async () => {
    let calls = 0
    const plane = createCliAgentHookPlane({
      resolve: () => {
        calls++
        return {
          UserPromptSubmit: [{ hooks: [command("ctx")], source: "user" }],
        } as HooksConfig
      },
      spawn: (() => fakeChild(0, { stdout: "on-call: ana" })) as never,
    })
    await expect(
      plane.run("UserPromptSubmit", ctx, { payload: { prompt: "who?" } })
    ).resolves.toMatchObject({
      block: null,
      additionalContext: "on-call: ana",
    })
    await plane.run("UserPromptSubmit", ctx)
    expect(calls).toBe(2)
  })

  it("runs nothing for an event with no group or an unknown event", async () => {
    const spawn = jest.fn(() => fakeChild(0))
    const plane = createCliAgentHookPlane({ resolve: () => ({}), spawn: spawn as never })
    await expect(plane.run("Stop", ctx)).resolves.toBeNull()
    await expect(plane.run("NotAnEvent", ctx)).resolves.toBeNull()
    expect(spawn).not.toHaveBeenCalled()
  })

  it("names the events whose managed groups apply to this agent", async () => {
    const plane = createCliAgentHookPlane({
      resolve: () =>
        ({
          PreToolUse: [
            { hooks: [command("user")], source: "user" },
            { matcher: "^(Read|Bash)$", hooks: [command("corp")], source: "managed" },
          ],
          UserPromptSubmit: [{ agents: "teammate", hooks: [command("t")], source: "managed" }],
          PostToolUse: [{ agents: "codex", hooks: [command("audit")], source: "managed" }],
          Stop: [{ hooks: [command("user stop")], source: "user" }],
        }) as HooksConfig,
      spawn: (() => fakeChild(0)) as never,
    })
    await expect(plane.managedEvents(ctx)).resolves.toEqual(["PreToolUse", "PostToolUse"])
  })

  it("skips only plain Claude settings files while keeping .cognia/config.json, Cognia extensions, and builtins", async () => {
    const commands: string[] = []
    const plane = createCliAgentHookPlane({
      resolve: () =>
        ({
          PreToolUse: [
            {
              hooks: [command("claude-user")],
              source: "user",
              origin: "/home/u/.claude/settings.json",
            },
            {
              hooks: [command("cognia-user")],
              source: "user",
              origin: "/home/u/.cognia/config.json",
            },
            {
              hooks: [command("claude-project")],
              source: "project",
              origin: "/repo/.claude/settings.json",
            },
            {
              hooks: [command("cognia-project")],
              source: "project",
              origin: "/repo/.cognia/config.json",
            },
            {
              hooks: [command("cognia-managed")],
              source: "managed",
              origin: "/etc/claude-code/managed-settings.json",
              toolKinds: "execute",
            },
            { hooks: [command("cognia-builtin")], source: "builtin", origin: "command-auth-gate" },
          ],
        }) as HooksConfig,
      spawn: ((cmd: string) => {
        commands.push(cmd)
        return fakeChild(0)
      }) as never,
    })
    await plane.run("PreToolUse", {
      ...ctx,
      nativeClaudeSettings: "shared",
    })
    expect(commands).toEqual(["cognia-user", "cognia-project", "cognia-builtin"])
  })

  it("installs a plane with no plugin event hooks of its own", () => {
    expect(cliAgentHookPlane.pluginHooks).toBeNull()
    expect(Object.isFrozen(cliAgentHookPlane)).toBe(true)
  })
})
