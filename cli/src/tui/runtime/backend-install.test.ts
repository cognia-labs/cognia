/** @jest-environment node */
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"

import { EXTERNAL_AGENT_RUNTIMES } from "@/lib/ai/agent/external/config/install-catalog"
import { pickInstallMethod } from "@/lib/ai/agent/external/config/install-methods"

import {
  resolveInstallPlan,
  runInstall,
  type InstallMethod,
  type RunInstallDeps,
} from "./backend-install"

describe("resolveInstallPlan", () => {
  it("offers what the catalog lists for the engine of the preset", () => {
    expect(resolveInstallPlan({ presetId: "codex-app-server", command: "codex" })).toEqual({
      command: "codex",
      runtimeId: "codex-app-server",
      name: "OpenAI Codex (app-server)",
      docsUrl: "https://developers.openai.com/codex/cli",
      methods: [
        {
          kind: "npm",
          label: "npm",
          display: "npm install -g @openai/codex",
          command: "npm",
          args: ["install", "-g", "@openai/codex"],
          requires: ["npm"],
        },
        {
          kind: "brew",
          label: "Homebrew",
          display: "brew install codex",
          command: "brew",
          args: ["install", "codex"],
          requires: ["brew"],
        },
      ],
    })
  })

  it("installs the OpenCode that the preset can run, not the other one", () => {
    // Both are `opencode`. A plan found by the program alone put version 2 in
    // front of the preset that only runs on version 1.
    const shown = (presetId: string) =>
      resolveInstallPlan({ presetId, command: "opencode" })?.methods.map((m) => m.display)
    expect(shown("opencode-server")).toEqual(["npm install -g opencode-ai@1"])
    expect(shown("opencode-acp")).toEqual([
      "npm install -g @opencode/cli",
      "brew install anomalyco/tap/opencode-v2",
      "curl -fsSL https://opencode.ai/v2/install | bash",
    ])
  })

  it("matches a preset it does not know by its program, but only when that is certain", () => {
    expect(resolveInstallPlan({ presetId: "plugin:mine", command: "droid" })?.runtimeId).toBe(
      "droid"
    )
    expect(resolveInstallPlan({ command: " droid " })?.runtimeId).toBe("droid")
    expect(resolveInstallPlan({ command: "opencode" })).toBeUndefined()
  })

  it("leaves an engine without an unattended command to its instructions", () => {
    for (const presetId of ["kiro", "antigravity-acp", "mimo-code", "muse", "crush", "rovo-dev"]) {
      const plan = resolveInstallPlan({ presetId })
      expect(plan?.methods).toEqual([])
      expect(plan?.docsUrl).toMatch(/^https:/)
    }
  })

  it("has a plan for every engine that starts a program", () => {
    // An engine without one shows neither an install offer nor a link.
    const programs = EXTERNAL_AGENT_RUNTIMES.filter((entry) => entry.systemCommand)
    expect(programs.length).toBeGreaterThan(30)
    for (const { runtimeId, presetIds } of programs) {
      expect(resolveInstallPlan({ presetId: presetIds[0] })?.runtimeId).toBe(runtimeId)
    }
  })

  it("points at Node for a missing npx and knows nothing about other programs", () => {
    expect(resolveInstallPlan({ command: "npx" })).toMatchObject({
      methods: [],
      docsUrl: "https://nodejs.org/en/download",
    })
    expect(resolveInstallPlan({ command: "totally-unknown" })).toBeUndefined()
    expect(resolveInstallPlan({})).toBeUndefined()
  })
})

describe("runInstall", () => {
  const method: InstallMethod = {
    kind: "npm",
    label: "npm",
    display: "npm install -g @openai/codex",
    command: "npm",
    args: ["install", "-g", "@openai/codex"],
    requires: ["npm"],
  }

  function fakeChild() {
    const child = new EventEmitter() as EventEmitter & {
      stdout: PassThrough
      stderr: PassThrough
    }
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    return child
  }

  it("streams output lines and resolves ok on a zero exit", async () => {
    const child = fakeChild()
    const spawnFn = jest.fn(() => child) as unknown as typeof import("node:child_process").spawn
    const lines: string[] = []
    const run = runInstall({ method, spawnFn, onLine: (line) => lines.push(line) })
    child.stdout.write("added 1 package\n")
    child.stderr.write("npm warn deprecated foo\n")
    // Let the readline interfaces flush before the process exits.
    await new Promise((resolve) => setImmediate(resolve))
    child.emit("exit", 0, null)
    await expect(run).resolves.toEqual({ ok: true, exitCode: 0, signal: null })
    expect(lines).toEqual(["added 1 package", "npm warn deprecated foo"])
  })

  it("resolves not-ok on a non-zero exit", async () => {
    const child = fakeChild()
    const spawnFn = jest.fn(() => child) as unknown as typeof import("node:child_process").spawn
    const run = runInstall({ method, spawnFn })
    child.emit("exit", 1, null)
    await expect(run).resolves.toEqual({ ok: false, exitCode: 1, signal: null })
  })

  it("terminates the installer process when the abort signal fires", async () => {
    const child = fakeChild() as ReturnType<typeof fakeChild> & { pid: number; kill: jest.Mock }
    child.pid = 123
    child.kill = jest.fn(() => true)
    const spawnFn = jest.fn(() => child) as unknown as typeof import("node:child_process").spawn
    const killProcessTree: NonNullable<RunInstallDeps["killProcessTree"]> = jest.fn((target) => {
      target.kill("SIGTERM")
    })
    const controller = new AbortController()
    const run = runInstall({ method, spawnFn, signal: controller.signal, killProcessTree })

    controller.abort()
    child.emit("exit", null, "SIGTERM")

    await expect(run).resolves.toEqual({ ok: false, exitCode: null, signal: "SIGTERM" })
    expect(killProcessTree).toHaveBeenCalledWith(child)
    expect(child.kill).toHaveBeenCalledWith("SIGTERM")
  })

  it("treats a spawn error as a failed install, not a throw", async () => {
    const child = fakeChild()
    const spawnFn = jest.fn(() => child) as unknown as typeof import("node:child_process").spawn
    const lines: string[] = []
    const run = runInstall({ method, spawnFn, onLine: (line) => lines.push(line) })
    child.emit("error", new Error("spawn npm ENOENT"))
    await expect(run).resolves.toEqual({ ok: false, exitCode: null, signal: null })
    expect(lines).toContain("spawn npm ENOENT")
  })

  it("returns a failed result when spawn throws synchronously", async () => {
    const spawnFn = jest.fn(() => {
      throw new Error("boom")
    }) as unknown as typeof import("node:child_process").spawn
    await expect(runInstall({ method, spawnFn })).resolves.toEqual({
      ok: false,
      exitCode: null,
      signal: null,
    })
  })

  it("passes an explicit env and cwd through to the spawner", async () => {
    const child = fakeChild()
    const spawnFn = jest.fn(() => child) as unknown as typeof import("node:child_process").spawn
    const run = runInstall({
      method,
      spawnFn,
      env: { NODE_ENV: "test", PATH: "/x" } as NodeJS.ProcessEnv,
      cwd: "/work",
    })
    child.emit("exit", 0, null)
    await run
    expect(spawnFn).toHaveBeenCalledWith(
      "npm",
      method.args,
      expect.objectContaining({ cwd: "/work", env: { NODE_ENV: "test", PATH: "/x" } })
    )
  })

  it("stringifies a non-Error emitted on the child", async () => {
    const child = fakeChild()
    const spawnFn = jest.fn(() => child) as unknown as typeof import("node:child_process").spawn
    const lines: string[] = []
    const run = runInstall({ method, spawnFn, onLine: (line) => lines.push(line) })
    child.emit("error", "raw-string-error")
    await expect(run).resolves.toEqual({ ok: false, exitCode: null, signal: null })
    expect(lines).toContain("raw-string-error")
  })

  it("tolerates a child missing its stdout/stderr streams", async () => {
    const child = new EventEmitter() as EventEmitter & { stdout: null; stderr: null }
    child.stdout = null
    child.stderr = null
    const spawnFn = jest.fn(() => child) as unknown as typeof import("node:child_process").spawn
    const run = runInstall({ method, spawnFn })
    child.emit("exit", 0, null)
    await expect(run).resolves.toEqual({ ok: true, exitCode: 0, signal: null })
  })

  it("spawns for real with the default runner and enriched PATH", async () => {
    // No `spawnFn` / `env` → exercises the default node spawn and the
    // enriched-PATH env, end to end, with a trivial process.
    const result = await runInstall({
      method: {
        kind: "npm",
        label: "node",
        display: "node -e",
        command: process.execPath,
        args: ["-e", "process.stdout.write('ok\\n')"],
        requires: [],
      },
      onLine: () => {},
    })
    expect(result).toEqual({ ok: true, exitCode: 0, signal: null })
  })
})

describe("managed runtime install plan (A38)", () => {
  it("runs the installer Cognia brings for DeepSeek Harness", async () => {
    const plan = resolveInstallPlan({
      presetId: "deepseek-harness-readonly",
      command: "deepseek-harness",
    })!
    expect(plan.runtimeId).toBe("deepseek-harness")
    expect(plan.methods).toMatchObject([{ kind: "managed", requires: ["node", "npm"] }])

    const method = await pickInstallMethod(
      plan.methods,
      async (program) => program === "node" || program === "npm"
    )
    const lines: string[] = []
    const installManagedRuntime = jest.fn(async (runtimeId, opts) => {
      opts.onLine?.(`installing ${runtimeId}`)
      return { ok: true, exitCode: 0, signal: null }
    })
    const result = await runInstall({
      method: method!,
      onLine: (line) => lines.push(line),
      installManagedRuntime,
    })
    expect(result).toEqual({ ok: true, exitCode: 0, signal: null })
    expect(installManagedRuntime).toHaveBeenCalledWith(
      "deepseek-harness",
      expect.objectContaining({ onLine: expect.any(Function) })
    )
    expect(lines).toEqual(["installing deepseek-harness"])
  })
})
