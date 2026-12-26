import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"

import type { WorkerWorkspaceClient } from "../worker/workspace-client"
import type { OutputSink } from "./output"
import { parseArgv } from "./args"
import { workerCommand, type WorkerCommandDeps } from "./worker-command"

function sink() {
  const stdout: string[] = []
  const stderr: string[] = []
  const out: OutputSink = {
    write: (value) => stdout.push(value),
    error: (value) => stderr.push(value),
    json: (value) => stdout.push(`${JSON.stringify(value)}\n`),
  }
  return { out, stdout, stderr }
}

function client(): jest.Mocked<WorkerWorkspaceClient> {
  return {
    bind: jest.fn(),
    list: jest.fn(),
    remove: jest.fn(),
    resolve: jest.fn(),
    begin: jest.fn(),
    maintain: jest.fn(),
  }
}

describe("workerCommand", () => {
  it("requires operator stop proof before recovering a quarantined run without capture", async () => {
    const output = sink()
    const workspace = client()
    const capture = {
      settle: jest.fn(async () => []),
      getPatch: jest.fn(async () => null),
      close: jest.fn(async () => {}),
    }
    workspace.openCapture = jest.fn(() => capture as never)
    expect(
      await workerCommand(parseArgv(["worker", "settle", "--run-id", "quarantined"]), {
        workspace,
        out: output.out,
      })
    ).toBe(1)
    expect(capture.settle).not.toHaveBeenCalled()
    expect(workspace.openCapture).not.toHaveBeenCalled()
    expect(output.stderr.join("")).toContain("original executor has stopped")
    expect(
      await workerCommand(
        parseArgv(["worker", "settle", "--run-id", "quarantined", "--executor-stopped", "--json"]),
        { workspace, out: output.out }
      )
    ).toBe(0)
    expect(capture.settle).toHaveBeenCalledWith("quarantined", "failed", true)
    expect(output.stdout.join("")).toContain('"captureAvailable":false')
    expect(capture.close).toHaveBeenCalledTimes(1)
  })

  it("reviews and undoes retained runs through the same local capture authority", async () => {
    const output = sink()
    const workspace = client()
    const capture = {
      listTasks: jest.fn(async () => [{ taskId: "cli:session" }]),
      listRuns: jest.fn(async () => [{ runId: "retained-run" }]),
      getPatch: jest.fn(async () => ({ patchId: "patch", runId: "retained-run" })),
      readDiff: jest.fn(async () => "-old\n+雪\n"),
      undo: jest.fn(async () => ({ state: "reverted" })),
      close: jest.fn(async () => {}),
    }
    workspace.openCapture = jest.fn(() => capture as never)
    for (const argv of [
      ["worker", "tasks", "--session-id", "session", "--json"],
      ["worker", "runs", "--task-id", "cli:session", "--json"],
      ["worker", "diff", "--run-id", "retained-run", "--json"],
      ["worker", "diff", "--run-id", "retained-run", "--path", "雪.txt"],
      ["worker", "undo", "--run-id", "retained-run", "--json"],
    ]) {
      expect(await workerCommand(parseArgv(argv), { workspace, out: output.out })).toBe(0)
    }
    expect(capture.listTasks).toHaveBeenCalledWith("session")
    expect(capture.listRuns).toHaveBeenCalledWith("cli:session")
    expect(capture.getPatch).toHaveBeenCalledWith("retained-run")
    expect(capture.readDiff).toHaveBeenCalledWith("retained-run", "雪.txt")
    expect(capture.undo).toHaveBeenCalledWith("retained-run")
    expect(capture.close).toHaveBeenCalledTimes(5)
    expect(output.stdout).toContain("-old\n+雪\n")
  })

  it("fails closed on review errors and reports undo conflicts without claiming success", async () => {
    const output = sink()
    const workspace = client()
    const capture = {
      getPatch: jest.fn(async () => {
        throw new Error("native ledger unavailable")
      }),
      undo: jest.fn(async () => ({ state: "conflict" })),
      close: jest.fn(async () => {}),
    }
    workspace.openCapture = jest.fn(() => capture as never)
    expect(
      await workerCommand(parseArgv(["worker", "diff", "--run-id", "run"]), {
        workspace,
        out: output.out,
      })
    ).toBe(1)
    expect(output.stderr.join("")).toContain("native ledger unavailable")
    expect(
      await workerCommand(parseArgv(["worker", "undo", "--run-id", "run", "--json"]), {
        workspace,
        out: output.out,
      })
    ).toBe(4)
    expect(capture.close).toHaveBeenCalledTimes(2)
  })
  it("binds a repository through the Task Workspace authority", async () => {
    const output = sink()
    const workspace = client()
    workspace.bind.mockResolvedValue({
      bindingRef: "repository:project-1:repo-1",
      sourceRoot: "/work/repo",
      gitCommonDir: "/work/repo/.git",
      repositoryFingerprint: "sha256:test",
      createdAt: 1,
      updatedAt: 1,
    })

    const code = await workerCommand(
      parseArgv([
        "worker",
        "bind",
        "--repository-ref",
        "repository:project-1:repo-1",
        "--path",
        "/work/repo",
        "--json",
      ]),
      { out: output.out, workspace }
    )

    expect(code).toBe(0)
    expect(workspace.bind).toHaveBeenCalledWith("repository:project-1:repo-1", "/work/repo")
    expect(output.stdout.join("")).toContain("repository:project-1:repo-1")
  })

  it("lists and removes bindings without accepting remote paths", async () => {
    const output = sink()
    const workspace = client()
    workspace.list.mockResolvedValue([])
    workspace.remove.mockResolvedValue({ removed: true })

    await workerCommand(parseArgv(["worker", "list", "--json"]), {
      out: output.out,
      workspace,
    })
    await workerCommand(
      parseArgv(["worker", "remove", "--repository-ref", "repository:project-1:repo-1", "--json"]),
      { out: output.out, workspace }
    )

    expect(workspace.list).toHaveBeenCalled()
    expect(workspace.remove).toHaveBeenCalledWith("repository:project-1:repo-1")
  })

  it("connects with the paired worker identity and existing Task Workspace client", async () => {
    const workspace = client()
    const runtimeConfig = { providers: {} } as never
    const dir = mkdtempSync(path.join(os.tmpdir(), "cognia-worker-connect-"))
    const deviceConfigPath = path.join(dir, "worker.json")
    writeFileSync(deviceConfigPath, "{}")
    const run = () =>
      workerCommand(parseArgv(["worker", "connect", "--config", deviceConfigPath]), {
        workspace,
        connect,
        loadConfig: () => runtimeConfig,
        env: { COGNIA_HOME: "/worker-home" },
        out: sink().out,
      })
    const connect = jest.fn(async () => {
      // One device, one connection: a second worker would push this one offline.
      if (connect.mock.calls.length === 1) await expect(run()).resolves.toBe(1)
    })

    try {
      await expect(run()).resolves.toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
    expect(connect).toHaveBeenCalledTimes(1)

    expect(connect).toHaveBeenCalledWith(
      expect.objectContaining({
        deviceConfigPath,
        runtimeConfig,
        home: "/worker-home",
        workspace,
        maxActiveTurns: 1,
      })
    )
  })

  it("enrolls a least-privilege worker identity into an owner-only config file", async () => {
    const output = sink()
    const enroll = jest.fn().mockResolvedValue({ deviceId: "worker-a" })

    await expect(
      workerCommand(
        parseArgv([
          "worker",
          "enroll",
          "--server-url",
          "https://brain.example",
          "--tenant-id",
          "tenant-a",
          "--enrollment",
          "one-time",
          "--config",
          "/secure/worker.json",
          "--json",
        ]),
        { workspace: client(), enroll, out: output.out }
      )
    ).resolves.toBe(0)

    expect(enroll).toHaveBeenCalledWith(
      expect.objectContaining({
        baseUrl: "https://brain.example",
        tenantId: "tenant-a",
        enrollment: "one-time",
        deviceConfigPath: "/secure/worker.json",
      })
    )
    expect(output.stdout.join("")).toContain('"deviceId":"worker-a"')
  })
})

describe("workerCommand daemon and service", () => {
  let home: string
  let env: Record<string, string | undefined>
  let output: ReturnType<typeof sink>
  const run = (line: string, deps: WorkerCommandDeps = {}) =>
    workerCommand(parseArgv(["worker", ...line.split(" ")]), {
      out: output.out,
      workspace: client(),
      env,
      homedir: "/home",
      loadConfig: () => ({}) as never,
      execPath: "/usr/bin/node",
      scriptPath: "/cli.mjs",
      ...deps,
    })
  const notInstalled = {
    state: () => ({
      installed: false,
      mechanism: "launchd" as const,
      label: "x",
      path: "/x",
    }),
  }

  beforeEach(() => {
    home = mkdtempSync(path.join(os.tmpdir(), "cognia-worker-command-"))
    env = { COGNIA_HOME: home }
    output = sink()
  })

  afterEach(() => rmSync(home, { recursive: true, force: true }))

  it("starts in the background with everything the operator passed", async () => {
    const start = jest.fn(async () => ({
      started: true,
      alreadyRunning: false,
      profile: "ci",
      logFile: "/log",
    }))
    env.COGNIA_DATA_DIR = "/data"
    const code = await run(
      "daemon start --profile ci --config /keys/device.json --max-active-turns 4 --json",
      { daemon: { start }, service: notInstalled }
    )
    expect(code).toBe(0)
    expect(start).toHaveBeenCalledWith({
      execPath: "/usr/bin/node",
      scriptPath: "/cli.mjs",
      profile: "ci",
      home,
      dataDir: "/data",
      config: "/keys/device.json",
      maxActiveTurns: 4,
    })
  })

  it.each([
    { started: false, alreadyRunning: true },
    { started: false, alreadyRunning: false, error: "device config is missing" },
  ])("fails when no daemon was started: %j", async (result) => {
    const start = async () => ({ ...result, profile: "default", logFile: "/log" })
    expect(await run("daemon start --json", { daemon: { start }, service: notInstalled })).toBe(1)
    expect(JSON.parse(output.stdout[0]!)).toMatchObject(result)
  })

  it("does not let start silently ignore settings a login service owns", async () => {
    const start = jest.fn()
    const code = await run("daemon start --max-active-turns 4", {
      daemon: { start },
      service: { state: () => ({ ...notInstalled.state(), installed: true }) },
    })
    expect(code).toBe(1)
    expect(start).not.toHaveBeenCalled()
    expect(output.stderr.join("")).toContain("worker service install")
  })

  it.each([
    ["--supervised", "supervised"],
    ["--detached", "detached"],
    ["", "foreground"],
  ])("runs in this process with the home it was given: %s", async (flag, mode) => {
    const daemonRun = jest.fn(async () => null)
    const code = await run(`daemon start --foreground --home /srv/cognia ${flag}`.trim(), {
      daemon: { run: daemonRun },
    })
    expect(code).toBe(1)
    expect(output.stderr.join("")).toContain("already running")
    expect(env.COGNIA_HOME).toBe("/srv/cognia")
    expect(daemonRun).toHaveBeenCalledWith(
      expect.objectContaining({
        home: "/srv/cognia",
        mode,
        connectOptions: expect.objectContaining({
          deviceConfigPath: "/srv/cognia/worker-device.json",
          maxActiveTurns: 1,
        }),
      })
    )
  })

  it("gives a named profile its own device to enroll", async () => {
    const enroll = jest.fn(async () => ({ deviceId: "w" }) as never)
    await run("enroll --server-url https://b --tenant-id t --enrollment e --profile ci", { enroll })
    expect(enroll).toHaveBeenCalledWith(
      expect.objectContaining({
        deviceConfigPath: path.join(home, "worker", "ci", "device.json"),
      })
    )
  })

  it.each([
    "daemon stop --profile",
    "service uninstall --profile",
    "daemon status --profile --json",
  ])("refuses a flag without its value instead of acting on the default: %s", async (line) => {
    const act = jest.fn()
    expect(
      await run(line, {
        daemon: { stop: act, status: act },
        service: { uninstall: act },
      })
    ).toBe(2)
    expect(act).not.toHaveBeenCalled()
    expect(output.stderr.join("")).toContain("--profile needs a value")
  })

  it.each([
    [{ stopped: true }, 0],
    [{ stopped: false, notRunning: true }, 0],
    [{ stopped: false }, 1],
  ])("reports a stop as it ended: %j", async (result, code) => {
    const stop = async () => ({ ...result, profile: "default" })
    expect(await run("daemon stop --json", { daemon: { stop } })).toBe(code)
    expect(JSON.parse(output.stdout[0]!)).toMatchObject(result)
  })

  it("pauses, resumes and restarts with a drain limit", async () => {
    const pause = jest.fn()
    const status = jest.fn(() => ({ running: true }) as never)
    const restart = jest.fn(async (_launch: unknown, options: { onWait?(n: number): void }) => {
      options.onWait?.(2)
      return { started: true, alreadyRunning: false, profile: "default", logFile: "/log" }
    })
    const deps: WorkerCommandDeps = {
      daemon: { pause, status, restart: restart as never },
      service: notInstalled,
    }
    expect(await run("daemon pause", deps)).toBe(0)
    expect(await run("daemon resume", deps)).toBe(0)
    expect(pause.mock.calls.map((call) => call[2])).toEqual([true, false])
    expect(await run("daemon restart --timeout 5", deps)).toBe(0)
    expect(restart.mock.calls[0]![1]).toMatchObject({ drainTimeoutMs: 5_000 })
    expect(output.stderr.join("")).toContain("waiting for 2 running turn(s)")
    // Published as "restart only an idle worker", so 0 stays a value.
    expect(await run("daemon restart --timeout 0", deps)).toBe(0)
    expect(restart.mock.calls[1]![1]).toMatchObject({ drainTimeoutMs: 0 })
  })

  it.each([
    "daemon restart --timeout 4s",
    "daemon restart --timeout=-1",
    "daemon start --max-active-turns 0",
    "daemon start --max-active-turns 33",
    "daemon logs -n many",
    "service install --max-active-turns x",
  ])("refuses an unreadable limit before acting: %s", async (line) => {
    const act = jest.fn()
    expect(
      await run(line, {
        daemon: { restart: act, start: act, logs: act },
        service: { ...notInstalled, install: act },
      })
    ).toBe(2)
    expect(act).not.toHaveBeenCalled()
  })

  it("treats a missing required flag as a usage error", async () => {
    expect(await run("runs")).toBe(1) // the helper has no retained-run review here
    expect(await run("bind --repository-ref r")).toBe(2)
    expect(output.stderr.join("")).toContain("--path is required")
  })

  it("prints the daemon's log and what the runtime printed beneath it", async () => {
    const logs = jest.fn(() => ({
      file: "/log",
      lines: ["first"],
      errorFile: "/err",
      errorLines: ["fatal: out of memory"],
    }))
    await run("daemon logs -n 2", { daemon: { logs } })
    expect(logs).toHaveBeenCalledWith(home, undefined, 2)
    expect(output.stdout.join("")).toBe("first\nfatal: out of memory\n")
  })

  it("leaves workspaces to the native retention rules", async () => {
    const workspace = client()
    workspace.maintain.mockResolvedValue({ reclaimedWorkspaceIds: ["w1"] })
    expect(await run("daemon gc --json", { workspace })).toBe(0)
    expect(JSON.parse(output.stdout[0]!)).toEqual({
      removedLogs: [],
      workspaces: { reclaimedWorkspaceIds: ["w1"] },
    })
  })

  it("installs and removes the login service of a profile", async () => {
    const install = jest.fn(async () => ({ installed: true }) as never)
    const uninstall = jest.fn(async () => ({ installed: false }) as never)
    const deps = { service: { install, uninstall } }
    expect(await run("service install --profile ci --max-active-turns 3", deps)).toBe(0)
    expect(install).toHaveBeenCalledWith(
      expect.objectContaining({ profile: "ci", home, maxActiveTurns: 3 })
    )
    expect(await run("service uninstall --profile ci", deps)).toBe(0)
    expect(uninstall).toHaveBeenCalledWith(expect.objectContaining({ profile: "ci" }))
  })

  it("does not install a service for a device that is not enrolled", async () => {
    expect(await run("service install")).toBe(1)
    expect(output.stderr.join("")).toContain("worker-device.json")
  })

  it("rejects unknown actions with the usage exit code", async () => {
    expect(await run("daemon reload")).toBe(2)
    expect(await run("service status")).toBe(2)
  })
})
