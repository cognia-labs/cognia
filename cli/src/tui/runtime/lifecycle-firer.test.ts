/** @jest-environment node */
import { EventEmitter } from "node:events"

import { createCliLifecycleFirer } from "./lifecycle-firer"
import type { AgentHookContext } from "@/lib/ai/agent/execution/hooks/lifecycle-firer"

/** A fake child process that records the piped stdin + a scripted exit. */
function fakeChild(code: number, output: { stdout?: string; stderr?: string } = {}) {
  const ee = new EventEmitter() as EventEmitter & {
    stdin: { write: (t: string) => void; end: () => void; on: () => void }
    stdout: EventEmitter
    stderr: EventEmitter
    written?: string
  }
  ee.stdin = { write: (t: string) => (ee.written = t), end: () => {}, on: () => {} }
  ee.stdout = new EventEmitter()
  ee.stderr = new EventEmitter()
  queueMicrotask(() => {
    if (output.stdout) ee.stdout.emit("data", output.stdout)
    if (output.stderr) ee.stderr.emit("data", output.stderr)
    ee.emit("close", code)
  })
  return ee
}

const ctx: AgentHookContext = {
  agentId: "goal-judge",
  agentKind: "goal-judge",
  sessionId: "s1",
}

/** A readFile that returns a cognia config.json with one UserPromptSubmit hook. */
function configWithUserPromptSubmit(command: string) {
  return (absPath: string): string | null => {
    if (absPath.endsWith("config.json")) {
      return JSON.stringify({
        hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command }] }] },
      })
    }
    return null
  }
}

describe("createCliLifecycleFirer", () => {
  it("returns null for an event with no configured groups", async () => {
    const firer = createCliLifecycleFirer({
      home: "/home/.cognia",
      osHome: "/home",
      settingsFs: { readFile: () => null },
      managedDir: null,
      readDir: () => [],
      builtinHooksDir: null,
      spawn: (() => fakeChild(0)) as never,
    })
    expect(await firer("SessionStart", ctx)).toBeNull()
  })

  it("returns null for an unknown event name", async () => {
    const firer = createCliLifecycleFirer({
      home: "/home/.cognia",
      osHome: "/home",
      settingsFs: { readFile: configWithUserPromptSubmit("guard") },
      managedDir: null,
      readDir: () => [],
      builtinHooksDir: null,
      spawn: (() => fakeChild(2)) as never,
    })
    expect(await firer("NotARealEvent", ctx)).toBeNull()
  })

  it("blocks when a UserPromptSubmit command exits 2, with its stderr reason", async () => {
    const firer = createCliLifecycleFirer({
      home: "/home/.cognia",
      osHome: "/home",
      settingsFs: { readFile: configWithUserPromptSubmit("guard") },
      managedDir: null,
      readDir: () => [],
      builtinHooksDir: null,
      spawn: (() => fakeChild(2, { stderr: "judge prompt refused\n" })) as never,
    })
    const decision = await firer("UserPromptSubmit", ctx, { payload: { prompt: "P" } })
    expect(decision?.block).toBe("judge prompt refused")
    expect(decision?.additionalContext).toBeNull()
  })

  it("only warns when a user hook fails another way", async () => {
    const firer = createCliLifecycleFirer({
      home: "/home/.cognia",
      osHome: "/home",
      settingsFs: { readFile: configWithUserPromptSubmit("guard") },
      managedDir: null,
      readDir: () => [],
      builtinHooksDir: null,
      spawn: (() => fakeChild(1, { stderr: "broken" })) as never,
    })
    const decision = await firer("UserPromptSubmit", ctx, { payload: { prompt: "P" } })
    expect(decision?.block).toBeNull()
    expect(decision?.warnings).toEqual(["hook exited with code 1: broken"])
  })

  it("returns the context a hook adds", async () => {
    const firer = createCliLifecycleFirer({
      home: "/home/.cognia",
      osHome: "/home",
      settingsFs: { readFile: configWithUserPromptSubmit("guard") },
      managedDir: null,
      readDir: () => [],
      builtinHooksDir: null,
      spawn: (() => fakeChild(0, { stdout: "remember the style guide" })) as never,
    })
    const decision = await firer("UserPromptSubmit", ctx, { payload: { prompt: "P" } })
    expect(decision?.block).toBeNull()
    expect(decision?.additionalContext).toBe("remember the style guide")
  })

  it("allows (block:null) when the command exits zero", async () => {
    const firer = createCliLifecycleFirer({
      home: "/home/.cognia",
      osHome: "/home",
      settingsFs: { readFile: configWithUserPromptSubmit("guard") },
      managedDir: null,
      readDir: () => [],
      builtinHooksDir: null,
      spawn: (() => fakeChild(0)) as never,
    })
    const decision = await firer("UserPromptSubmit", ctx, { payload: { prompt: "P" } })
    expect(decision?.block).toBeNull()
  })
})
