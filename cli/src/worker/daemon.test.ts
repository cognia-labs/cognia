import { spawn, type ChildProcess } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import {
  readWorkerDaemonLog,
  removeOldWorkerLogs,
  restartWorkerDaemon,
  runWorkerDaemon,
  setWorkerPaused,
  startWorkerDaemon,
  stopWorkerDaemon,
  workerDaemonStatus,
  type RunDaemonOptions,
} from "./daemon"
import { diagnoseWorkerDaemon } from "./daemon-diagnosis"
import { daemonPaths, profileIsOwned, readExit, readRecord } from "./daemon-state"
import type { WorkerConnectOptions } from "./worker-connect"

// Every test brings its own connection. The real one loads the whole agent, which
// a status query must not pay for.
jest.mock("./worker-connect", () => {
  throw new Error("the daemon module loaded the code that runs turns")
})

jest.setTimeout(30_000)

let home: string
let children: ChildProcess[]
const service = { platform: "linux" as const, homedir: "", run: () => ({ ok: false }) }

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cognia-worker-daemon-")))
  service.homedir = home
  fs.writeFileSync(path.join(home, "worker-device.json"), "{}")
  children = []
})

afterEach(() => {
  for (const child of children) child.kill("SIGKILL")
  fs.rmSync(home, { recursive: true, force: true })
})

const paths = () => daemonPaths(home, undefined)
const launch = () => ({ execPath: process.execPath, scriptPath: path.join(home, "cli.mjs"), home })

function run(
  connect: (options: WorkerConnectOptions) => Promise<void>,
  options: Partial<RunDaemonOptions> = {}
) {
  return runWorkerDaemon({
    home,
    mode: "detached",
    scriptPath: launch().scriptPath,
    version: "1.0.0",
    connectOptions: {
      deviceConfigPath: paths().deviceConfigFile,
      runtimeConfig: {} as never,
      home,
      workspace: {} as never,
    },
    connect,
    ...options,
  })
}

const until = (signal: AbortSignal | undefined) =>
  new Promise<void>((resolve) => signal!.addEventListener("abort", () => resolve(), { once: true }))

/** A stand-in for the spawned CLI: takes the profile the way the daemon does. */
function fakeDaemon(script: string): typeof spawn {
  return ((_command: string, _args: readonly string[], options: object) => {
    const child = spawn(
      process.execPath,
      [
        "-e",
        `const fs = require("node:fs"), path = require("node:path")
         const { DatabaseSync } = require("node:sqlite")
         const root = process.argv[1]
         const own = (phase, extra = {}) => {
           const db = new DatabaseSync(path.join(root, ".worker-daemon-writer.sqlite"))
           db.exec("BEGIN IMMEDIATE"); globalThis.db = db
           fs.writeFileSync(path.join(root, "daemon.json"), JSON.stringify({
             instanceId: "child", pid: process.pid, profile: "default", startedAt: Date.now(),
             version: "1.0.0", supervised: false, phase, phaseSince: Date.now(), ...extra }))
           setInterval(() => {}, 1000)
         }
         ${script}`,
        paths().root,
      ],
      options
    )
    children.push(child)
    return child
  }) as typeof spawn
}

describe("runWorkerDaemon", () => {
  it("owns the profile while connected and records how it ended", async () => {
    const stop = new AbortController()
    const exit = await run(
      async ({ onActivity, signal }) => {
        expect(profileIsOwned(paths())).toBe(true)
        onActivity!({ phase: "ready", readyAt: Date.now(), repositories: 1, maxActiveTurns: 1 })
        expect(workerDaemonStatus(launch(), { service })).toMatchObject({
          running: true,
          pid: process.pid,
          phase: "ready",
          canAcceptWork: true,
        })
        const ended = until(signal)
        stop.abort()
        await ended
      },
      { signal: stop.signal }
    )

    expect(exit).toMatchObject({ reason: "stopped", readyAt: expect.any(Number) })
    expect(profileIsOwned(paths())).toBe(false)
    expect(readRecord(paths())).toBeNull()
    expect(workerDaemonStatus(launch(), { service })).toMatchObject({
      running: false,
      unavailableReason: "not_running",
      lastExit: { reason: "stopped" },
    })
  })

  it("leaves a running daemon's state alone when it finds the profile taken", async () => {
    const stop = new AbortController()
    let connected!: () => void
    const ready = new Promise<void>((resolve) => (connected = resolve))
    const first = run(
      async ({ signal }) => {
        connected()
        await until(signal)
      },
      { signal: stop.signal }
    )
    await ready
    const owner = readRecord(paths())!.instanceId

    await expect(run(async () => undefined)).resolves.toBeNull()
    expect(readRecord(paths())!.instanceId).toBe(owner)
    expect(profileIsOwned(paths())).toBe(true)
    stop.abort()
    await first
  })

  it("keeps the reason of a failure for status and logs, without the ticket", async () => {
    await expect(
      run(async ({ diagnostic }) => {
        diagnostic!.write("connecting\n")
        throw new Error("refused wss://host/ws/worker?ticket=secret-ticket")
      })
    ).rejects.toThrow("refused")

    expect(readExit(paths())).toMatchObject({
      reason: "failed",
      error: "refused wss://host/ws/worker?ticket=***",
    })
    const log = readWorkerDaemonLog(home, undefined, 50).lines.join("\n")
    expect(log).toContain("connecting")
    expect(log).toContain('"event":"exited"')
    expect(log).not.toContain("secret-ticket")
  })

  describe("when one of its files cannot be written", () => {
    const inTheWay = (file: string) => fs.mkdirSync(file, { recursive: true })
    const clear = (file: string) => fs.rmSync(file, { recursive: true })

    it("gives the profile back when the log does not open", async () => {
      inTheWay(paths().logFile)
      await expect(run(async () => undefined)).rejects.toThrow("EISDIR")
      expect(profileIsOwned(paths())).toBe(false)
      expect(readExit(paths())).toMatchObject({
        reason: "failed",
        error: expect.stringContaining("EISDIR"),
        endedAt: expect.any(Number),
      })

      clear(paths().logFile)
      await expect(run(async () => undefined)).resolves.toMatchObject({ reason: "stopped" })
    })

    it("restores the output and gives the profile back when the exit is not saved", async () => {
      const output = [process.stdout.write, process.stderr.write]
      inTheWay(paths().exitFile)
      await expect(run(async () => undefined)).rejects.toThrow("last-exit.json")
      expect([process.stdout.write, process.stderr.write]).toEqual(output)
      expect(profileIsOwned(paths())).toBe(false)

      clear(paths().exitFile)
      await expect(run(async () => undefined)).resolves.toMatchObject({ reason: "stopped" })
    })

    it("reports what ended the run, not what the cleanup met", async () => {
      inTheWay(paths().exitFile)
      await expect(
        run(async () => {
          throw new Error("the Host refused this device")
        })
      ).rejects.toThrow("the Host refused this device")
      expect(profileIsOwned(paths())).toBe(false)
    })
  })

  it("explains why work cannot be placed here", async () => {
    await run(async ({ onActivity }) => {
      const reason = () => workerDaemonStatus(launch(), { service }).unavailableReason
      expect(reason()).toBe("starting")
      onActivity!({ phase: "waiting_for_host", repositories: 0, maxActiveTurns: 1 })
      expect(reason()).toBe("waiting_for_host")
      onActivity!({ phase: "ready" })
      expect(reason()).toBe("no_repositories")
      onActivity!({ repositories: 2, activeTasks: 1 })
      expect(reason()).toBe("at_capacity")
      onActivity!({ activeTasks: 0 })
      expect(reason()).toBeUndefined()
      onActivity!({ phase: "reconnecting" })
      expect(reason()).toBe("disconnected")
    })
  })

  it("holds the connection while paused, before and after it starts", async () => {
    setWorkerPaused(home, undefined, true)
    await run(async ({ hold }) => {
      expect(hold!.held).toBe(true)
      const released = new Promise<void>((resolve) => hold!.subscribe(resolve))
      setWorkerPaused(home, undefined, false)
      await released
      expect(hold!.held).toBe(false)
    })
  })

  describe("when another CLI version is installed", () => {
    const install = (version: string) =>
      fs.writeFileSync(
        path.join(home, "package.json"),
        JSON.stringify({ name: "@cognia/agent-cli", version })
      )
    beforeEach(() => {
      fs.writeFileSync(launch().scriptPath, "")
      install("1.0.0")
    })

    it("drains and leaves for its supervisor to start the new one", async () => {
      const exit = await run(
        async ({ hold, onActivity, signal }) => {
          onActivity!({ phase: "ready", activeTasks: 1 })
          const held = new Promise<void>((resolve) => hold!.subscribe(resolve))
          install("1.1.0")
          await held
          expect(signal!.aborted).toBe(false)
          onActivity!({ phase: "paused", activeTasks: 0 })
          expect(signal!.aborted).toBe(true)
        },
        { mode: "supervised", driftPollMs: 10 }
      )
      expect(exit?.reason).toBe("version_restart")
    })

    it("stays up and only says so when nothing would start it again", async () => {
      await run(
        async ({ hold }) => {
          install("1.1.0")
          await new Promise((resolve) => setTimeout(resolve, 60))
          expect(hold!.held).toBe(false)
          expect(workerDaemonStatus(launch(), { service })).toMatchObject({
            version: "1.0.0",
            installedVersion: "1.1.0",
            versionDrifted: true,
          })
        },
        { driftPollMs: 10 }
      )
    })
  })
})

describe("startWorkerDaemon", () => {
  it("reports success only once the child itself owns the profile and connected", async () => {
    const result = await startWorkerDaemon(launch(), {
      service,
      spawn: fakeDaemon(`setTimeout(() => own("ready"), 200)`),
    })
    expect(result).toMatchObject({ started: true, phase: "ready", pid: children[0]!.pid })

    await expect(startWorkerDaemon(launch(), { service })).resolves.toMatchObject({
      started: false,
      alreadyRunning: true,
      pid: children[0]!.pid,
    })
  })

  it("reports what the child died of", async () => {
    const result = await startWorkerDaemon(launch(), {
      service,
      spawn: fakeDaemon(`console.error("worker-device.json is missing"); process.exit(1)`),
    })
    expect(result).toMatchObject({ started: false, error: "worker-device.json is missing" })
    expect(readWorkerDaemonLog(home, undefined, 5).errorLines).toEqual([
      "worker-device.json is missing",
    ])
  })

  it("counts a daemon that is retrying an unreachable Host as started, and says why", async () => {
    const result = await startWorkerDaemon(launch(), {
      service,
      spawn: fakeDaemon(
        `own("reconnecting", { lastError: { at: 1, message: "connect ECONNREFUSED" } })`
      ),
    })
    expect(result).toMatchObject({ started: true, error: "connect ECONNREFUSED" })
  })
})

describe("stopWorkerDaemon", () => {
  const start = (script: string) =>
    startWorkerDaemon(launch(), { service, spawn: fakeDaemon(script) })

  it("returns once the daemon is gone", async () => {
    const { pid } = await start(`own("ready")`)
    await expect(stopWorkerDaemon(launch(), { service })).resolves.toEqual({
      profile: "default",
      stopped: true,
      pid,
    })
    expect(profileIsOwned(paths())).toBe(false)
  })

  it("kills a daemon that ignores the request and confirms it died", async () => {
    await start(`process.on("SIGTERM", () => {}); own("ready")`)
    await expect(stopWorkerDaemon(launch(), { service, stopGraceMs: 200 })).resolves.toMatchObject({
      stopped: true,
      forced: true,
    })
    expect(readExit(paths())).toMatchObject({ reason: "stopped", error: expect.any(String) })
  })

  it("never signals the process a stale record names", async () => {
    // This test's own pid stands in for one the system gave to someone else.
    fs.mkdirSync(paths().root, { recursive: true })
    fs.writeFileSync(paths().recordFile, JSON.stringify({ instanceId: "old", pid: process.pid }))
    const kill = jest.spyOn(process, "kill")
    try {
      await expect(stopWorkerDaemon(launch(), { service })).resolves.toMatchObject({
        notRunning: true,
      })
      expect(kill).not.toHaveBeenCalled()
    } finally {
      kill.mockRestore()
    }
    expect(workerDaemonStatus(launch(), { service })).toMatchObject({
      running: false,
      lastExit: { reason: "crashed" },
    })
  })
})

describe("restartWorkerDaemon", () => {
  const drains = `
    own("ready", { activeTasks: 1 })
    fs.watch(root, () => {
      if (!fs.existsSync(path.join(root, "control.json"))) return
      let control; try { control = JSON.parse(fs.readFileSync(path.join(root, "control.json"))) } catch { return }
      if (!control.paused || globalThis.done) return
      globalThis.done = true
      const record = JSON.parse(fs.readFileSync(path.join(root, "daemon.json")))
      setTimeout(() => fs.writeFileSync(path.join(root, "daemon.json"),
        JSON.stringify({ ...record, phase: "paused", activeTasks: 0 })), 300)
    })`

  it("waits for running turns, then replaces the process and lets it work", async () => {
    await startWorkerDaemon(launch(), { service, spawn: fakeDaemon(drains) })
    const onWait = jest.fn()
    const result = await restartWorkerDaemon(
      launch(),
      { drainTimeoutMs: 10_000, onWait },
      { service, spawn: fakeDaemon(`own("ready")`) }
    )
    expect(onWait).toHaveBeenCalledWith(1)
    expect(result).toMatchObject({ started: true, pid: children[1]!.pid })
    expect(workerDaemonStatus(launch(), { service }).paused).toBe(false)
  })

  it("leaves the worker running and accepting when its turns outlast the timeout", async () => {
    const { pid } = await startWorkerDaemon(launch(), {
      service,
      spawn: fakeDaemon(`own("ready", { activeTasks: 1 })`),
    })
    await expect(
      restartWorkerDaemon(launch(), { drainTimeoutMs: 200 }, { service })
    ).rejects.toThrow("it was not restarted")
    expect(workerDaemonStatus(launch(), { service })).toMatchObject({
      running: true,
      paused: false,
      pid,
    })
  })
})

describe("diagnoseWorkerDaemon", () => {
  it("tells crashes, outages and time to ready apart by run", async () => {
    await run(async ({ onActivity }) => {
      onActivity!({ phase: "connecting" })
      onActivity!({ phase: "ready", readyAt: Date.now() })
      onActivity!({ lastError: { at: 1, message: "connection closed (1012)" } })
      onActivity!({ phase: "reconnecting" })
      onActivity!({ phase: "connecting" })
      onActivity!({ phase: "ready" })
    })
    fs.appendFileSync(
      paths().logFile,
      `not json\n${JSON.stringify({ at: 5, instance: "lost", event: "started" })}\n`
    )

    const { runs } = diagnoseWorkerDaemon(launch(), { service })
    expect(runs).toHaveLength(2)
    expect(runs[0]).toMatchObject({ instanceId: "lost", exit: { reason: "crashed" } })
    expect(runs[1]).toMatchObject({
      readyAfterMs: expect.any(Number),
      outageCount: 1,
      outages: [{ cause: "connection closed (1012)", to: expect.any(Number) }],
      exit: { reason: "stopped" },
    })
  })
})

describe("removeOldWorkerLogs", () => {
  it("removes only previous generations past their time", () => {
    fs.mkdirSync(paths().root, { recursive: true })
    for (const file of [paths().logFile, `${paths().logFile}.1`, `${paths().errorLogFile}.1`]) {
      fs.writeFileSync(file, "x")
    }
    const old = new Date(Date.now() - 60_000)
    fs.utimesSync(paths().logFile, old, old)
    fs.utimesSync(`${paths().logFile}.1`, old, old)

    expect(removeOldWorkerLogs(home, undefined, 30_000)).toEqual([`${paths().logFile}.1`])
    expect(fs.existsSync(paths().logFile)).toBe(true)
  })
})
