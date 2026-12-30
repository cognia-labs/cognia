import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"

import { pickInstallMethod } from "@/lib/ai/agent/external/config/install-methods"

import { runToolInstall as runInstall } from "./tool-install"

const plan = {
  name: "Agent browser",
  command: "agent-browser",
  methods: [
    {
      kind: "npm" as const,
      label: "npm",
      command: "npm",
      args: ["install", "-g", "agent-browser"],
      requires: ["npm"],
      display: "npm install -g agent-browser",
    },
  ],
}

it("does not launch an already cancelled user install", async () => {
  const spawnFn = jest.fn()
  const result = await runInstall({ method: plan.methods[0], signal: AbortSignal.abort(), spawnFn })
  expect(result.ok).toBe(false)
  expect(spawnFn).not.toHaveBeenCalled()
})

it("checks prerequisites and cleans terminal control sequences in install output", async () => {
  const method = await pickInstallMethod(plan.methods, async (name) => name === "npm")
  expect(method).toEqual(plan.methods[0])
  const lines: string[] = []
  const result = await runInstall({
    method: {
      ...plan.methods[0],
      command: process.execPath,
      args: ["-e", "console.log('\\x1b[31mdone\\x1b[0m')"],
    },
    onLine: (line) => lines.push(line),
  })
  expect(result.ok).toBe(true)
  expect(lines).toEqual(["done"])
})

it("flushes an unterminated progress line on exit and escalates ignored cancellation", async () => {
  jest.useFakeTimers()
  try {
    const output = new PassThrough()
    const child = Object.assign(new EventEmitter(), {
      stdout: output,
      stderr: null,
      kill: jest.fn(() => true),
    })
    const lines: string[] = []
    const controller = new AbortController()
    const result = runInstall({
      method: plan.methods[0],
      spawnFn: jest.fn(() => child) as unknown as typeof import("node:child_process").spawn,
      signal: controller.signal,
      onLine: (line) => lines.push(line),
    })
    output.write("a".repeat(65536))
    output.write("completed")
    controller.abort()
    expect(child.kill).toHaveBeenCalledWith("SIGTERM")
    jest.advanceTimersByTime(3000)
    expect(child.kill).toHaveBeenCalledWith("SIGKILL")
    child.emit("exit", null, "SIGKILL")
    await expect(result).resolves.toMatchObject({ ok: false, signal: "SIGKILL" })
    expect(lines).toEqual(["a".repeat(4096 - "completed".length) + "completed"])
  } finally {
    jest.useRealTimers()
  }
})

const itPosix = process.platform === "win32" ? it.skip : it

itPosix("keeps the install pending until surviving workers receive SIGKILL", async () => {
  jest.useFakeTimers()
  const child = Object.assign(new EventEmitter(), { pid: 54321, stdout: null, stderr: null })
  const kill = jest.spyOn(process, "kill").mockReturnValue(true)
  try {
    const controller = new AbortController()
    const finished = jest.fn()
    const install = runInstall({
      method: plan.methods[0],
      spawnFn: jest.fn(() => child) as unknown as typeof import("node:child_process").spawn,
      signal: controller.signal,
    }).then(finished)
    controller.abort()
    expect(kill).toHaveBeenCalledWith(-child.pid, "SIGTERM")
    child.emit("exit", null, "SIGTERM")
    await jest.advanceTimersByTimeAsync(1999)
    expect(finished).not.toHaveBeenCalled()
    await jest.advanceTimersByTimeAsync(1)
    expect(kill).toHaveBeenCalledWith(-child.pid, "SIGKILL")
    await install
    expect(finished).toHaveBeenCalledWith({ ok: false, exitCode: null, signal: "SIGTERM" })
  } finally {
    kill.mockRestore()
    jest.useRealTimers()
  }
})

itPosix(
  "terminates both a real installer and its POSIX group when cancelled",
  async () => {
    const controller = new AbortController()
    const lines: string[] = []
    const grandchild =
      "process.on('SIGTERM',()=>{ console.log('child terminated'); process.exit() }); console.log('ready'); setTimeout(()=>process.exit(1), 4000)"
    const install = `const {spawn} = require("node:child_process")
    const child = spawn(process.execPath, ["-e", ${JSON.stringify(grandchild)}], {stdio:"inherit"})
    process.on("SIGTERM",()=>console.log("installer terminated"))
    child.on("exit",()=>process.exit(1))`
    const result = await runInstall({
      method: { ...plan.methods[0], command: process.execPath, args: ["-e", install] },
      signal: controller.signal,
      onLine: (line) => {
        lines.push(line)
        if (line === "ready") controller.abort()
      },
    })
    expect(result.ok).toBe(false)
    expect(lines).toEqual(
      expect.arrayContaining(["ready", "installer terminated", "child terminated"])
    )
  },
  10000
)
