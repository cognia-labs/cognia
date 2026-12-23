/**
 * The login service of a worker daemon: install, start, stop and remove it with
 * launchd, a systemd user unit, Windows Task Scheduler, or, on a Linux session
 * without a systemd user manager, an XDG autostart supervisor script.
 */

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn, spawnSync } from "node:child_process"

import { isPackaged } from "../runtime/packaged"
import { shellQuote as posixSingleQuote } from "../util/shell"
import { daemonPaths, normalizeProfile } from "./daemon-state"

/**
 * None of these needs root. The desktop app has the same service for its
 * terminal host (`crates/cognia-terminal`), but a machine enrolled purely as a
 * worker has the npm package and nothing else.
 */

/** How long a manager may take to end the service it is told to stop. */
const STOP_WAIT_MS = 30_000
const POLL_MS = 200

export interface ServiceRunResult {
  ok: boolean
  status?: number | null
  stdout?: string
  stderr?: string
}

export interface ServiceIo {
  platform?: NodeJS.Platform
  homedir?: string
  env?: Record<string, string | undefined>
  run?: (command: string, args: readonly string[]) => ServiceRunResult
  /** Start the XDG supervisor script outside this process. */
  launchDetached?: (file: string) => void
  /** Whether `pid` is a live process running `file`. */
  runsScript?: (pid: number, file: string) => boolean
  /** Ask the worker process itself to stop, for managers that only kill. */
  stopWorker?: () => Promise<unknown>
  sleep?: (ms: number) => Promise<void>
}

/** Everything needed to run a profile's daemon the way the operator configured it. */
export interface WorkerLaunch {
  execPath: string
  /** The CLI entry script; unused by a standalone executable. */
  scriptPath: string
  packaged?: boolean
  profile?: string
  home: string
  dataDir?: string
  /** Device identity file, when it is not the profile's own. */
  config?: string
  maxActiveTurns?: number
}

export type ServiceMechanism = "launchd" | "systemd-user" | "xdg-autostart" | "schtasks"

export interface ServiceState {
  installed: boolean
  mechanism: ServiceMechanism
  label: string
  path: string
}

function resolveIo(overrides: ServiceIo) {
  return {
    platform: overrides.platform ?? process.platform,
    homedir: overrides.homedir ?? os.homedir(),
    env: overrides.env ?? process.env,
    run: overrides.run ?? defaultRun,
    launchDetached:
      overrides.launchDetached ??
      ((file: string) => spawn(file, [], { detached: true, stdio: "ignore" }).unref()),
    runsScript: overrides.runsScript ?? defaultRunsScript,
    stopWorker: overrides.stopWorker ?? (() => Promise.resolve()),
    sleep: overrides.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms))),
  }
}

type Io = ReturnType<typeof resolveIo>

function defaultRun(command: string, args: readonly string[]): ServiceRunResult {
  const result = spawnSync(command, [...args], {
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
  })
  return {
    ok: !result.error && result.status === 0,
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.error ? result.error.message : (result.stderr ?? ""),
  }
}

function defaultRunsScript(pid: number, file: string): boolean {
  const listed = defaultRun("ps", ["-o", "args=", "-p", String(pid)])
  return listed.ok && (listed.stdout ?? "").includes(file)
}

/**
 * The command line of a background daemon. It carries the launch itself, never
 * the environment: a service manager starts it with none of the shell's.
 */
export function workerDaemonArgv(
  launch: WorkerLaunch,
  mode: "detached" | "supervised"
): readonly string[] {
  return [
    launch.execPath,
    // A standalone executable is its own entry; a script path would reach it
    // as the first command word.
    ...((launch.packaged ?? isPackaged()) ? [] : [launch.scriptPath]),
    "worker",
    "daemon",
    "start",
    "--foreground",
    `--${mode}`,
    "--profile",
    normalizeProfile(launch.profile),
    "--home",
    launch.home,
    ...(launch.dataDir ? ["--data-dir", launch.dataDir] : []),
    ...(launch.config ? ["--config", launch.config] : []),
    ...(launch.maxActiveTurns ? ["--max-active-turns", String(launch.maxActiveTurns)] : []),
  ]
}

function xmlEscape(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;")
}

function doubleQuote(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`
}

/** One argument for the Windows C runtime's rules, where only `\\"` is special. */
function windowsQuote(value: string): string {
  return `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`
}

/** systemd expands `%` and `$` inside quotes too. */
function systemdQuote(value: string): string {
  return doubleQuote(value).replaceAll("%", "%%").replaceAll("$", "$$$$")
}

function detail(result: ServiceRunResult): string {
  const stderr = result.stderr?.trim()
  if (stderr) return `: ${stderr}`
  return typeof result.status === "number" ? ` (exit code ${result.status})` : ""
}

function readIfPresent(file: string): string | null {
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null
}

function writeDefinition(file: string, content: string, mode = 0o600): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  fs.writeFileSync(file, content, { mode })
  // `mode` only applies to a new file.
  if (process.platform !== "win32") fs.chmodSync(file, mode)
}

async function waitUntil(io: Io, done: () => boolean): Promise<boolean> {
  for (let waited = 0; ; waited += POLL_MS) {
    if (done()) return true
    if (waited >= STOP_WAIT_MS) return false
    await io.sleep(POLL_MS)
  }
}

interface Mechanism {
  mechanism: ServiceMechanism
  label: string
  file: string
  installed(): boolean
  /** Put the definition in place and start it; on failure the previous one is back. */
  install(): Promise<void>
  start(): Promise<void>
  stop(): Promise<void>
  /** Remove a service that is already stopped. */
  remove(): Promise<void>
}

function launchd(launch: WorkerLaunch, io: Io): Mechanism {
  const profile = normalizeProfile(launch.profile)
  const label = profile === "default" ? "com.cognia.worker" : `com.cognia.worker.${profile}`
  const file = path.join(io.homedir, "Library", "LaunchAgents", `${label}.plist`)
  const domain = `gui/${process.getuid?.() ?? 0}`
  const loaded = () => io.run("launchctl", ["print", `${domain}/${label}`]).ok
  const stop = async () => {
    if (!loaded()) return
    const bootout = io.run("launchctl", ["bootout", `${domain}/${label}`])
    // bootout returns while the job is still ending, and a bootstrap before
    // that fails.
    if (!(await waitUntil(io, () => !loaded()))) {
      throw new Error(`launchctl could not unload ${label}; it is still loaded${detail(bootout)}`)
    }
  }
  const start = async () => {
    if (loaded()) return
    const bootstrap = io.run("launchctl", ["bootstrap", domain, file])
    if (!bootstrap.ok) throw new Error(`launchctl could not load ${label}${detail(bootstrap)}`)
  }
  return {
    mechanism: "launchd",
    label,
    file,
    installed: () => fs.existsSync(file),
    start,
    stop,
    async install() {
      const previous = readIfPresent(file)
      const wasLoaded = loaded()
      await stop()
      const program = workerDaemonArgv(launch, "supervised")
        .map((value) => `<string>${xmlEscape(value)}</string>`)
        .join("")
      try {
        writeDefinition(
          file,
          `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>Label</key><string>${xmlEscape(label)}</string><key>ProgramArguments</key><array>${program}</array><key>RunAtLoad</key><true/><key>KeepAlive</key><true/></dict></plist>\n`
        )
        await start()
      } catch (error) {
        await restore(error, async () => {
          if (previous === null) return fs.rmSync(file, { force: true })
          writeDefinition(file, previous)
          if (wasLoaded) await start()
        })
      }
    },
    async remove() {
      fs.rmSync(file, { force: true })
    },
  }
}

/** Undo a failed install, and say so when even that failed. */
async function restore(cause: unknown, undo: () => Promise<void> | void): Promise<never> {
  const message = cause instanceof Error ? cause.message : String(cause)
  try {
    await undo()
  } catch (error) {
    throw new Error(
      `${message}; the previous service could not be restored: ` +
        (error instanceof Error ? error.message : String(error)),
      { cause }
    )
  }
  throw cause
}

function systemd(launch: WorkerLaunch, io: Io): Mechanism {
  const profile = normalizeProfile(launch.profile)
  const label = profile === "default" ? "cognia-worker.service" : `cognia-worker@${profile}.service`
  const file = path.join(configHome(io), "systemd", "user", label)
  const systemctl = (...args: string[]) => io.run("systemctl", ["--user", ...args])
  const must = (...args: string[]) => {
    const result = systemctl(...args)
    if (!result.ok) throw new Error(`systemctl ${args[0]} failed for ${label}${detail(result)}`)
  }
  return {
    mechanism: "systemd-user",
    label,
    file,
    installed: () => fs.existsSync(file),
    // `stop` returns once the unit is down, and fails when it is not.
    stop: async () => must("stop", label),
    start: async () => must("start", label),
    async install() {
      const previous = readIfPresent(file)
      const wasActive = previous !== null && systemctl("is-active", "--quiet", label).ok
      const argv = workerDaemonArgv(launch, "supervised").map(systemdQuote).join(" ")
      try {
        writeDefinition(
          file,
          // `Restart=always`, not `on-failure`: the daemon exits 0 on purpose when
          // another CLI version is installed, and that exit has to bring it up.
          `[Unit]\nDescription=Cognia execution worker (${profile})\n\n[Service]\nType=simple\nExecStart=${argv}\nRestart=always\nRestartSec=5\n\n[Install]\nWantedBy=default.target\n`
        )
        must("daemon-reload")
        must("enable", label)
        must("restart", label)
      } catch (error) {
        await restore(error, () => {
          if (previous === null) {
            must("disable", "--now", label)
            fs.rmSync(file, { force: true })
            must("daemon-reload")
            return
          }
          writeDefinition(file, previous)
          must("daemon-reload")
          if (wasActive) must("restart", label)
        })
      }
    },
    async remove() {
      must("disable", label)
      fs.rmSync(file, { force: true })
      must("daemon-reload")
    },
  }
}

function configHome(io: Io): string {
  return io.env.XDG_CONFIG_HOME?.trim() || path.join(io.homedir, ".config")
}

function xdg(launch: WorkerLaunch, io: Io): Mechanism {
  const profile = normalizeProfile(launch.profile)
  const label = profile === "default" ? "cognia-worker" : `cognia-worker-${profile}`
  const file = path.join(configHome(io), "autostart", `${label}.desktop`)
  const script = path.join(configHome(io), "cognia", `${label}-supervisor.sh`)
  const { root } = daemonPaths(launch.home, profile)
  const pidFile = path.join(root, "supervisor.pid")
  const stopFile = path.join(root, "supervisor.stop")
  const supervising = () => {
    const pid = Number(readIfPresent(pidFile))
    return Number.isInteger(pid) && pid > 0 && io.runsScript(pid, script)
  }
  const start = async () => {
    if (supervising()) return
    fs.rmSync(stopFile, { force: true })
    io.launchDetached(script)
  }
  const stop = async () => {
    if (!supervising()) return
    // The loop reads this before every relaunch, so it cannot revive a worker
    // that was stopped while it slept.
    fs.writeFileSync(stopFile, "", { mode: 0o600 })
    await io.stopWorker()
    if (!(await waitUntil(io, () => !supervising()))) {
      throw new Error(`the ${label} supervisor did not stop`)
    }
  }
  return {
    mechanism: "xdg-autostart",
    label,
    file,
    installed: () => fs.existsSync(file),
    start,
    stop,
    async install() {
      const previous = { file: readIfPresent(file), script: readIfPresent(script) }
      await stop()
      try {
        fs.mkdirSync(root, { recursive: true, mode: 0o700 })
        writeDefinition(
          script,
          renderXdgSupervisorScript(workerDaemonArgv(launch, "supervised"), { pidFile, stopFile }),
          0o700
        )
        writeDefinition(
          file,
          `[Desktop Entry]\nType=Application\nName=Cognia Worker (${profile})\nExec=${doubleQuote(script)}\nTerminal=false\nX-GNOME-Autostart-enabled=true\n`
        )
        await start()
      } catch (error) {
        await restore(error, async () => {
          if (previous.file === null || previous.script === null) return removeFiles()
          writeDefinition(script, previous.script, 0o700)
          writeDefinition(file, previous.file)
          await start()
        })
      }
    },
    remove: async () => removeFiles(),
  }
  function removeFiles(): void {
    for (const owned of [file, script, stopFile, pidFile]) fs.rmSync(owned, { force: true })
  }
}

function schtasks(launch: WorkerLaunch, io: Io): Mechanism {
  const profile = normalizeProfile(launch.profile)
  const label = profile === "default" ? "Cognia Worker" : `Cognia Worker (${profile})`
  const localAppData = io.env.LOCALAPPDATA?.trim() || path.join(io.homedir, "AppData", "Local")
  const file = path.join(
    localAppData,
    "Cognia",
    "worker-service",
    profile === "default" ? "cognia-worker.xml" : `cognia-worker-${profile}.xml`
  )
  const task = (...args: string[]) => io.run("schtasks.exe", args)
  const start = async () => {
    const run = task("/Run", "/TN", label)
    if (!run.ok) throw new Error(`schtasks could not start ${label}${detail(run)}`)
  }
  const stop = async () => {
    // `/End` kills. Asked first, the worker ends well, and a task that ended
    // well is not restarted.
    await io.stopWorker()
    task("/End", "/TN", label)
  }
  return {
    mechanism: "schtasks",
    label,
    file,
    installed: () => fs.existsSync(file),
    start,
    stop,
    async install() {
      const previous = readIfPresent(file)
      if (previous !== null) await stop()
      try {
        writeDefinition(file, renderWindowsTaskXml(launch, label))
        const created = task("/Create", "/TN", label, "/XML", file, "/F")
        if (!created.ok) throw new Error(`schtasks could not create ${label}${detail(created)}`)
        await start()
      } catch (error) {
        await restore(error, async () => {
          if (previous === null) {
            task("/Delete", "/TN", label, "/F")
            return fs.rmSync(file, { force: true })
          }
          writeDefinition(file, previous)
          const recreated = task("/Create", "/TN", label, "/XML", file, "/F")
          if (!recreated.ok) throw new Error(`schtasks /Create failed${detail(recreated)}`)
          await start()
        })
      }
    },
    async remove() {
      const deleted = task("/Delete", "/TN", label, "/F")
      if (!deleted.ok) {
        // Error text is localized, so ask what tasks there are instead.
        const listed = task("/Query", "/FO", "CSV", "/NH")
        if (!listed.ok) {
          throw new Error(`schtasks could not confirm removal of ${label}${detail(deleted)}`)
        }
        if ((listed.stdout ?? "").includes(`"\\${label}"`)) {
          throw new Error(`schtasks could not delete ${label}${detail(deleted)}`)
        }
      }
      fs.rmSync(file, { force: true })
    },
  }
}

/** The mechanisms of this platform, the preferred one first. */
function mechanisms(launch: WorkerLaunch, io: Io): Mechanism[] {
  if (io.platform === "darwin") return [launchd(launch, io)]
  if (io.platform === "win32") return [schtasks(launch, io)]
  return [systemd(launch, io), xdg(launch, io)]
}

function installedMechanism(launch: WorkerLaunch, io: Io): Mechanism | undefined {
  return mechanisms(launch, io).find((candidate) => candidate.installed())
}

function asLaunch(launch: Partial<WorkerLaunch> & { home: string }): WorkerLaunch {
  return { execPath: "", scriptPath: "", ...launch }
}

/** Whether a login service owns this profile, without changing anything. */
export function workerServiceState(
  launch: Pick<WorkerLaunch, "home" | "profile">,
  overrides: ServiceIo = {}
): ServiceState {
  const io = resolveIo(overrides)
  const all = mechanisms(asLaunch(launch), io)
  const found = all.find((candidate) => candidate.installed())
  const { mechanism, label, file } = found ?? all[0]!
  return { installed: found !== undefined, mechanism, label, path: file }
}

/** Install the profile's login service, replacing the one it has, and start it. */
export async function installWorkerService(
  launch: WorkerLaunch,
  overrides: ServiceIo = {}
): Promise<ServiceState> {
  const io = resolveIo(overrides)
  const [preferred, fallback] = mechanisms(launch, io)
  // Only a session without a user manager gets the script. A manager that is
  // there and refuses is an error to show, not a reason to run two services.
  const target =
    fallback && !io.run("systemctl", ["--user", "show-environment"]).ok ? fallback : preferred!
  const other = target === fallback ? preferred! : fallback
  if (other === fallback && other?.installed()) await other.stop()
  try {
    await target.install()
  } catch (error) {
    if (other === fallback && other?.installed()) await other.start()
    throw error
  }
  // Without its manager a unit cannot be running; its file is what would start
  // a second daemon once there is a manager again.
  if (other?.installed()) {
    if (other === fallback) await other.remove()
    else fs.rmSync(other.file, { force: true })
  }
  return { installed: true, mechanism: target.mechanism, label: target.label, path: target.file }
}

/** Stop the profile's login service and its worker, then remove it. */
export async function uninstallWorkerService(
  launch: Pick<WorkerLaunch, "home" | "profile">,
  overrides: ServiceIo = {}
): Promise<ServiceState> {
  const io = resolveIo(overrides)
  const all = mechanisms(asLaunch(launch), io)
  for (const candidate of all) {
    if (!candidate.installed()) continue
    await candidate.stop()
    await candidate.remove()
  }
  const { mechanism, label, file } = all[0]!
  return { installed: false, mechanism, label, path: file }
}

/** Start an installed service now. */
export async function startWorkerService(
  launch: WorkerLaunch,
  overrides: ServiceIo = {}
): Promise<void> {
  await installedMechanism(launch, resolveIo(overrides))?.start()
}

/** Stop an installed service until the next login or start. */
export async function stopWorkerService(
  launch: Pick<WorkerLaunch, "home" | "profile">,
  overrides: ServiceIo = {}
): Promise<void> {
  await installedMechanism(asLaunch(launch), resolveIo(overrides))?.stop()
}

/**
 * Render a Task Scheduler 1.2 XML definition for the Windows logon worker
 * configures `LogonTrigger`, `LeastPrivilege` (no admin required),
 * `ExecutionTimeLimit=PT0S` (never time out a long-lived worker), battery
 * tolerance, and `RestartOnFailure` (`PT1M` interval, `255` retries — the
 * schema maximum for `unsignedByte`).
 */
export function renderWindowsTaskXml(launch: WorkerLaunch, taskName: string): string {
  const profile = normalizeProfile(launch.profile)
  const [command, ...args] = workerDaemonArgv(launch, "supervised")
  const escapedArgs = args.map(windowsQuote).join(" ")
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    "  <RegistrationInfo>",
    `    <Description>Cognia execution worker (${xmlEscape(profile)})</Description>`,
    `    <URI>\\${xmlEscape(taskName)}</URI>`,
    "  </RegistrationInfo>",
    "  <Triggers>",
    "    <LogonTrigger>",
    "      <Enabled>true</Enabled>",
    "    </LogonTrigger>",
    "  </Triggers>",
    "  <Principals>",
    '    <Principal id="Author">',
    "      <LogonType>InteractiveToken</LogonType>",
    "      <RunLevel>LeastPrivilege</RunLevel>",
    "    </Principal>",
    "  </Principals>",
    "  <Settings>",
    "    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>",
    "    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>",
    "    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
    "    <AllowHardTerminate>true</AllowHardTerminate>",
    "    <StartWhenAvailable>true</StartWhenAvailable>",
    "    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>",
    "    <AllowStartOnDemand>true</AllowStartOnDemand>",
    "    <Enabled>true</Enabled>",
    "    <Hidden>true</Hidden>",
    "    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>",
    "    <RestartOnFailure>",
    "      <Interval>PT1M</Interval>",
    "      <Count>255</Count>",
    "    </RestartOnFailure>",
    "  </Settings>",
    '  <Actions Context="Author">',
    "    <Exec>",
    `      <Command>${xmlEscape(command!)}</Command>`,
    `      <Arguments>${xmlEscape(escapedArgs)}</Arguments>`,
    "    </Exec>",
    "  </Actions>",
    "</Task>",
    "",
  ].join("\n")
}

/**
 * Render the `/bin/sh` loop that stands in for a service manager on a session
 * without one: it relaunches the worker 5 seconds after any exit, like
 * systemd's `Restart=always`, until told to stop.
 */
export function renderXdgSupervisorScript(
  argv: readonly string[],
  files: { pidFile: string; stopFile: string }
): string {
  return [
    "#!/bin/sh",
    `pidfile=${posixSingleQuote(files.pidFile)}`,
    `stopfile=${posixSingleQuote(files.stopFile)}`,
    // A stop lasts until the next login or start, and this is one of them.
    'rm -f "$stopfile"',
    'echo "$$" > "$pidfile"',
    'child=""',
    `trap 'rm -f "$pidfile"' EXIT`,
    `trap ': > "$stopfile"; [ -n "$child" ] && kill "$child" 2>/dev/null' INT TERM`,
    'while [ ! -e "$stopfile" ]; do',
    `  ${argv.map(posixSingleQuote).join(" ")} &`,
    "  child=$!",
    "  # A signal ends the first wait early; the second one is for the worker.",
    '  wait "$child"',
    '  wait "$child" 2>/dev/null',
    '  child=""',
    '  [ -e "$stopfile" ] || sleep 5',
    "done",
    "",
  ].join("\n")
}
