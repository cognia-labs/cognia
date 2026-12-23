import { spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import {
  installWorkerService,
  renderWindowsTaskXml,
  renderXdgSupervisorScript,
  startWorkerService,
  stopWorkerService,
  uninstallWorkerService,
  workerDaemonArgv,
  workerServiceState,
  type ServiceIo,
  type ServiceRunResult,
  type WorkerLaunch,
} from "./daemon-service"

jest.setTimeout(45_000)

let home: string
let launch: WorkerLaunch

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cognia-worker-service-")))
  launch = {
    execPath: "/usr/local/bin/node",
    scriptPath: "/opt/cognia/cli.mjs",
    packaged: false,
    home: path.join(home, ".cognia"),
    maxActiveTurns: 2,
  }
})

afterEach(() => fs.rmSync(home, { recursive: true, force: true }))

/** A manager that answers with `answer`, or succeeds, and remembers what it was asked. */
function manager(
  platform: NodeJS.Platform,
  answer: (line: string) => Partial<ServiceRunResult> | undefined = () => undefined
) {
  const ran: string[] = []
  const io: ServiceIo = {
    platform,
    homedir: home,
    env: { LOCALAPPDATA: path.join(home, "local") },
    sleep: async () => undefined,
    launchDetached: (file) => void ran.push(`launch ${file}`),
    runsScript: () => false,
    stopWorker: async () => void ran.push("stop worker"),
    run: (command, args) => {
      const line = [command, ...args].join(" ")
      ran.push(line)
      return { ok: true, ...answer(line) }
    },
  }
  return { io, ran }
}

/** launchd, as far as loading and unloading one job goes. */
function launchctl(options: { failBootstraps?: number; unloadAfter?: number } = {}) {
  let loaded = false
  let failures = options.failBootstraps ?? 0
  let ending = 0
  const definitions: string[] = []
  const fake = manager("darwin", (line) => {
    if (line.includes(" print ")) {
      if (ending > 0 && --ending === 0) loaded = false
      return { ok: loaded }
    }
    if (line.includes(" bootout ")) {
      ending = options.unloadAfter ?? 1
      return { ok: true }
    }
    if (loaded || failures-- > 0) return { ok: false, stderr: "Input/output error" }
    loaded = true
    definitions.push(fs.readFileSync(line.split(" ").at(-1)!, "utf8"))
    return { ok: true }
  })
  return { ...fake, definitions, isLoaded: () => loaded }
}

describe("workerDaemonArgv", () => {
  it("carries the whole launch, because a manager passes no environment on", () => {
    expect(
      workerDaemonArgv(
        { ...launch, profile: "ci", dataDir: "/data", config: "/keys/device.json" },
        "supervised"
      )
    ).toEqual([
      "/usr/local/bin/node",
      "/opt/cognia/cli.mjs",
      ..."worker daemon start --foreground --supervised --profile ci".split(" "),
      ...["--home", launch.home, "--data-dir", "/data", "--config", "/keys/device.json"],
      ...["--max-active-turns", "2"],
    ])
  })

  it("starts a standalone executable without a script path", () => {
    expect(workerDaemonArgv({ ...launch, packaged: true }, "detached").slice(0, 3)).toEqual([
      "/usr/local/bin/node",
      "worker",
      "daemon",
    ])
  })
})

describe("launchd", () => {
  it("installs an escaped agent that is relaunched, and removes it", async () => {
    const { io, isLoaded } = launchctl()
    const state = await installWorkerService({ ...launch, scriptPath: '/opt/a&b/"cli".mjs' }, io)

    const plist = fs.readFileSync(state.path, "utf8")
    expect(plist).toContain("/opt/a&amp;b/&quot;cli&quot;.mjs")
    expect(plist).toContain("<key>KeepAlive</key><true/>")
    expect(isLoaded()).toBe(true)
    expect(workerServiceState(launch, io)).toMatchObject({ installed: true, mechanism: "launchd" })

    await uninstallWorkerService(launch, io)
    expect(isLoaded()).toBe(false)
    expect(fs.existsSync(state.path)).toBe(false)
  })

  it("waits for the old job to end before loading the new one", async () => {
    const { io, isLoaded } = launchctl({ unloadAfter: 5 })
    await installWorkerService(launch, io)
    await installWorkerService({ ...launch, maxActiveTurns: 3 }, io)
    expect(isLoaded()).toBe(true)
  })

  it("brings the previous service back when the new one cannot be loaded", async () => {
    const working = launchctl()
    const { path: file } = await installWorkerService(launch, working.io)
    const before = fs.readFileSync(file, "utf8")
    let failed = false
    const io: ServiceIo = {
      ...working.io,
      run: (command, args) => {
        if (args[0] === "bootstrap" && !failed) {
          failed = true
          return { ok: false, stderr: "Input/output error" }
        }
        return working.io.run!(command, args)
      },
    }

    await expect(installWorkerService({ ...launch, maxActiveTurns: 9 }, io)).rejects.toThrow(
      "Input/output error"
    )
    expect(fs.readFileSync(file, "utf8")).toBe(before)
    expect(working.isLoaded()).toBe(true)
    expect(working.definitions.at(-1)).toBe(before)
  })

  it("leaves nothing behind when a first install fails", async () => {
    const { io } = launchctl({ failBootstraps: 1 })
    await expect(installWorkerService(launch, io)).rejects.toThrow("could not load")
    expect(workerServiceState(launch, io).installed).toBe(false)
  })

  it("stops until the next start and keeps the service installed", async () => {
    const { io, isLoaded } = launchctl()
    await installWorkerService(launch, io)
    await stopWorkerService(launch, io)
    expect(isLoaded()).toBe(false)
    expect(workerServiceState(launch, io).installed).toBe(true)
    await startWorkerService(launch, io)
    expect(isLoaded()).toBe(true)
  })

  it("keeps the definition when the job cannot be unloaded", async () => {
    const { io } = launchctl({ unloadAfter: 1_000 })
    const { path: file } = await installWorkerService(launch, io)
    await expect(uninstallWorkerService(launch, io)).rejects.toThrow("still loaded")
    expect(fs.existsSync(file)).toBe(true)
  })
})

describe("systemd", () => {
  it("installs a unit whose arguments systemd does not expand", async () => {
    const { io, ran } = manager("linux")
    const state = await installWorkerService({ ...launch, scriptPath: "/opt/100%/$HOME/cli" }, io)
    const unit = fs.readFileSync(state.path, "utf8")
    expect(unit).toContain('"/opt/100%%/$$HOME/cli"')
    expect(unit).toContain("Restart=always")
    expect(ran).toEqual([
      "systemctl --user show-environment",
      "systemctl --user daemon-reload",
      "systemctl --user enable cognia-worker.service",
      "systemctl --user restart cognia-worker.service",
    ])
  })

  it("restores the previous unit when the manager refuses the new one", async () => {
    await installWorkerService(launch, manager("linux").io)
    const { path: file } = workerServiceState(launch, manager("linux").io)
    const before = fs.readFileSync(file, "utf8")
    let refused = false
    const { io, ran } = manager("linux", (line) => {
      if (!line.includes(" restart ") || refused) return
      refused = true
      return { ok: false, stderr: "bad unit" }
    })

    await expect(installWorkerService({ ...launch, maxActiveTurns: 9 }, io)).rejects.toThrow(
      "bad unit"
    )
    expect(fs.readFileSync(file, "utf8")).toBe(before)
    expect(ran.at(-1)).toBe("systemctl --user restart cognia-worker.service")
    // A manager that refuses is no reason to start a second mechanism.
    expect(ran.some((line) => line.startsWith("launch"))).toBe(false)
  })

  it("keeps the unit when it cannot be stopped", async () => {
    const { path: file } = await installWorkerService(launch, manager("linux").io)
    const { io } = manager("linux", () => ({ ok: false, stderr: "Failed to connect to bus" }))
    await expect(uninstallWorkerService(launch, io)).rejects.toThrow("Failed to connect to bus")
    expect(fs.existsSync(file)).toBe(true)
  })
})

describe("XDG autostart", () => {
  it("is used only without a user manager, and replaced once there is one", async () => {
    const none = manager("linux", () => ({ ok: false }))
    const state = await installWorkerService(launch, none.io)
    expect(state.mechanism).toBe("xdg-autostart")
    expect(fs.readFileSync(state.path, "utf8")).toContain("X-GNOME-Autostart-enabled=true")
    expect(none.ran.at(-1)).toMatch(/^launch .*cognia-worker-supervisor\.sh$/)

    await installWorkerService(launch, manager("linux").io)
    expect(fs.existsSync(state.path)).toBe(false)
    expect(workerServiceState(launch, none.io).mechanism).toBe("systemd-user")
  })

  it("runs a loop that relaunches the worker, and that a stop ends for good", async () => {
    const files = { pidFile: path.join(home, "pid"), stopFile: path.join(home, "stop") }
    const starts = path.join(home, "starts")
    const script = path.join(home, "supervisor.sh")
    const worker = `echo run >> '${starts}'; exec sleep 30`
    fs.writeFileSync(
      script,
      renderXdgSupervisorScript(["/bin/sh", "-c", worker], files).replace("sleep 5", "sleep 0.1"),
      { mode: 0o700 }
    )
    fs.writeFileSync(files.stopFile, "left over from the last stop")
    const count = () => (fs.existsSync(starts) ? fs.readFileSync(starts, "utf8").length / 4 : 0)
    const until = async (done: () => boolean) => {
      for (let i = 0; i < 600 && !done(); i += 1) await new Promise((r) => setTimeout(r, 25))
      expect(done()).toBe(true)
    }
    const supervisor = spawn(script, { stdio: "ignore", detached: true })
    const exited = new Promise<number | null>((resolve) => supervisor.once("exit", resolve))
    try {
      await until(() => count() === 1)
      expect(Number(fs.readFileSync(files.pidFile, "utf8"))).toBe(supervisor.pid)
      const children = () =>
        spawnText("pgrep", ["-P", String(supervisor.pid)]).then((text) => text.trim())
      process.kill(Number(await children()), "SIGKILL")
      await until(() => count() === 2)

      supervisor.kill("SIGTERM")
      await exited
      expect(count()).toBe(2)
      expect(fs.existsSync(files.pidFile)).toBe(false)
    } finally {
      try {
        process.kill(-supervisor.pid!, "SIGKILL")
      } catch {
        // Already gone, which is what the test wants.
      }
    }
  })
})

function spawnText(command: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    const child = spawn(command, args)
    let text = ""
    child.stdout.on("data", (chunk) => (text += chunk))
    child.once("close", () => resolve(text))
  })
}

describe("Windows Task Scheduler", () => {
  it("installs a task that starts now and never times out", async () => {
    const { io, ran } = manager("win32")
    const state = await installWorkerService({ ...launch, profile: "ci" }, io)
    expect(state.label).toBe("Cognia Worker (ci)")
    expect(ran.map((line) => line.split(" ")[1])).toEqual(["/Create", "/Run"])
    const xml = fs.readFileSync(state.path, "utf8")
    expect(xml).toContain("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>")
    expect(xml).toContain("<RunLevel>LeastPrivilege</RunLevel>")
  })

  it("quotes a path that ends in a backslash", () => {
    const xml = renderWindowsTaskXml({ ...launch, home: "C:\\A&B\\" }, "Cognia Worker")
    expect(xml).toContain("&quot;C:\\A&amp;B\\\\&quot;")
  })

  it("asks the worker to stop, ends the task, and only then deletes it", async () => {
    await installWorkerService(launch, manager("win32").io)
    const { io, ran } = manager("win32")
    await uninstallWorkerService(launch, io)
    expect(ran).toEqual([
      "stop worker",
      "schtasks.exe /End /TN Cognia Worker",
      "schtasks.exe /Delete /TN Cognia Worker /F",
    ])
  })

  it("does not claim a removal it cannot confirm, whatever the language", async () => {
    const { path: file } = await installWorkerService(launch, manager("win32").io)
    const failing = (tasks: Partial<ServiceRunResult>) =>
      manager("win32", (line) => {
        if (line.includes("/Delete")) return { ok: false, stderr: "拒绝访问。" }
        if (line.includes("/Query")) return tasks
      }).io
    await expect(
      uninstallWorkerService(launch, failing({ stdout: '"\\Cognia Worker","N/A","就绪"' }))
    ).rejects.toThrow("could not delete")
    await expect(uninstallWorkerService(launch, failing({ ok: false }))).rejects.toThrow(
      "could not confirm"
    )
    expect(fs.existsSync(file)).toBe(true)
    // Someone deleted the task by hand: there is nothing left to do.
    await uninstallWorkerService(launch, failing({ stdout: '"\\Cognia Worker (ci)","N/A"' }))
    expect(fs.existsSync(file)).toBe(false)
  })
})
