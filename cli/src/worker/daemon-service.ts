/**
 * Cross-platform OS service installer/uninstaller (launchd, systemd, Windows Task Scheduler, XDG)
 * for the Cognia background worker daemon.
 */

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync, type SpawnSyncReturns } from "node:child_process"

import { normalizeProfile } from "./daemon-state"

/**
 * Register the worker daemon to start at login.
 *
 * The semantics are ported from `src-tauri/src/terminal_host_service.rs`, which
 * already solved this for the durable terminal host: a per-user LaunchAgent on
 * macOS, a systemd *user* unit on Linux with an XDG autostart fallback for
 * sessions without systemd, and a logon scheduled task on Windows. None of the
 * three needs root.
 *
 * It is reimplemented here rather than reused because that code ships only
 * inside the desktop app. A machine enrolled purely as a worker has the npm
 * package and nothing else — which is exactly the machine that most needs the
 * daemon to survive a reboot.
 */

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
  mkdirSync?: (dir: string, options: { recursive: true; mode: number }) => void
  writeFileSync?: (file: string, data: string, options: { mode: number }) => void
  rmSync?: (file: string, options: { force: true }) => void
  existsSync?: (file: string) => boolean
  run?: (command: string, args: readonly string[]) => ServiceRunResult
}

export interface ServiceRequest {
  /** Absolute path to the node binary that will host the daemon. */
  execPath: string
  /** Absolute path to the CLI entry script. */
  scriptPath: string
  profile: string
}

export interface ServiceResult {
  installed: boolean
  mechanism: "launchd" | "systemd-user" | "xdg-autostart" | "schtasks"
  path?: string
  label: string
}

function serviceLabel(profile: string): string {
  return profile === "default" ? "com.cognia.worker" : `com.cognia.worker.${profile}`
}

function defaultRun(command: string, args: readonly string[]): ServiceRunResult {
  const result: SpawnSyncReturns<string> = spawnSync(command, [...args], {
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

function io(overrides: ServiceIo) {
  return {
    platform: overrides.platform ?? process.platform,
    homedir: overrides.homedir ?? os.homedir(),
    env: overrides.env ?? process.env,
    mkdirSync: overrides.mkdirSync ?? ((dir, options) => void fs.mkdirSync(dir, options)),
    writeFileSync:
      overrides.writeFileSync ??
      ((file, data, options) => fs.writeFileSync(file, data, { encoding: "utf8", ...options })),
    rmSync: overrides.rmSync ?? ((file, options) => fs.rmSync(file, options)),
    existsSync: overrides.existsSync ?? fs.existsSync,
    run: overrides.run ?? defaultRun,
  }
}

/** Command line the service runs: the daemon in the foreground, supervised by the OS. */
export function serviceArgv(request: ServiceRequest): readonly string[] {
  return [
    request.execPath,
    request.scriptPath,
    "worker",
    "daemon",
    "start",
    "--foreground",
    "--profile",
    request.profile,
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

function shellQuote(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`
}

function posixSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

function formatRunDetail(result: ServiceRunResult): string {
  const stderr = result.stderr?.trim()
  if (stderr) return `: ${stderr}`
  if (typeof result.status === "number") return ` (exit code ${result.status})`
  return ""
}

function isWindowsTaskNotFound(stderr?: string): boolean {
  if (!stderr) return false
  return /cannot find the (file|path) specified|does not exist|not found|找不到指定的文件|系统找不到指定的文件/i.test(
    stderr
  )
}

function isSystemdStopped(result: ServiceRunResult): boolean {
  if (!result.ok) return false
  const stdout = result.stdout ?? ""
  const activeMatch = stdout.match(/^ActiveState=(.+)$/m)
  if (!activeMatch) return false
  const active = activeMatch[1].trim()
  if (active === "inactive" || active === "failed") {
    const subMatch = stdout.match(/^SubState=(.+)$/m)
    const sub = subMatch?.[1].trim()
    return !sub || sub === "dead" || sub === "failed" || sub === "exited" || sub === "condition"
  }
  return false
}

/**
 * Render a Task Scheduler 1.2 XML definition for the Windows logon worker
 * (#16): configures `LogonTrigger`, `LeastPrivilege` (no admin required),
 * `ExecutionTimeLimit=PT0S` (never time out a long-lived worker), battery
 * tolerance, and `RestartOnFailure` (`PT1M` interval, `255` retries — the
 * schema maximum for `unsignedByte`).
 */
export function renderWindowsTaskXml(request: ServiceRequest, taskName: string): string {
  const profile = normalizeProfile(request.profile)
  const [, ...args] = serviceArgv({ ...request, profile })
  const escapedArgs = args.map(shellQuote).join(" ")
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
    `      <Command>${xmlEscape(request.execPath)}</Command>`,
    `      <Arguments>${xmlEscape(escapedArgs)}</Arguments>`,
    "    </Exec>",
    "  </Actions>",
    "</Task>",
    "",
  ].join("\n")
}

/**
 * Render a POSIX `/bin/sh` supervisor loop for Linux XDG autostart fallback
 * (#16): forwards SIGINT/SIGTERM for clean shutdown and restarts the worker
 * after a 5-second delay on crash or clean upgrade exit (mirroring systemd's
 * `Restart=always`, `RestartSec=5`).
 */
export function renderXdgSupervisorScript(argv: readonly string[]): string {
  const command = argv.map(posixSingleQuote).join(" ")
  return [
    "#!/bin/sh",
    "# Cognia worker XDG autostart supervisor (restart with 5s throttle).",
    "stop=0",
    'child=""',
    'trap \'stop=1; [ -n "$child" ] && kill "$child" 2>/dev/null\' INT TERM',
    'while [ "$stop" -eq 0 ]; do',
    `  ${command} &`,
    "  child=$!",
    '  wait "$child"',
    '  child=""',
    '  [ "$stop" -ne 0 ] && exit 0',
    "  sleep 5",
    "done",
    "",
  ].join("\n")
}

/** Install and enable the platform-native OS background service for the worker daemon. */
export function installWorkerService(
  request: ServiceRequest,
  overrides: ServiceIo = {}
): ServiceResult {
  return applyWorkerService(true, request, overrides)
}

/** Stop and remove the platform-native OS background service for the worker daemon. */
export function uninstallWorkerService(
  request: ServiceRequest,
  overrides: ServiceIo = {}
): ServiceResult {
  return applyWorkerService(false, request, overrides)
}

function applyWorkerService(
  enabled: boolean,
  request: ServiceRequest,
  overrides: ServiceIo = {}
): ServiceResult {
  const profile = normalizeProfile(request.profile)
  const label = serviceLabel(profile)
  const fs_ = io(overrides)
  const argv = serviceArgv({ ...request, profile })

  if (fs_.platform === "darwin") {
    const directory = path.join(fs_.homedir, "Library", "LaunchAgents")
    const file = path.join(directory, `${label}.plist`)
    const domain = `gui/${process.getuid?.() ?? 0}`
    // Always boot out first: an install over an existing agent must replace it,
    // and an uninstall must stop the running copy before the plist disappears.
    const bootout = fs_.run("launchctl", ["bootout", `${domain}/${label}`])
    if (!enabled) {
      if (!bootout.ok) {
        const stillLoaded = fs_.run("launchctl", ["print", `${domain}/${label}`])
        if (stillLoaded.ok) {
          throw new Error(
            `launchctl could not unload ${label}; service is still loaded${formatRunDetail(bootout)}`
          )
        }
      }
      if (fs_.existsSync(file)) fs_.rmSync(file, { force: true })
      return { installed: false, mechanism: "launchd", path: file, label }
    }
    fs_.mkdirSync(directory, { recursive: true, mode: 0o700 })
    const programArguments = argv.map((value) => `<string>${xmlEscape(value)}</string>`).join("")
    fs_.writeFileSync(
      file,
      `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>Label</key><string>${xmlEscape(label)}</string><key>ProgramArguments</key><array>${programArguments}</array><key>RunAtLoad</key><true/><key>KeepAlive</key><true/></dict></plist>\n`,
      { mode: 0o600 }
    )
    const bootstrapped = fs_.run("launchctl", ["bootstrap", domain, file])
    if (!bootstrapped.ok) throw new Error(`launchctl could not bootstrap ${label}`)
    return { installed: true, mechanism: "launchd", path: file, label }
  }

  if (fs_.platform === "win32") {
    const taskName = profile === "default" ? "Cognia Worker" : `Cognia Worker (${profile})`
    const localAppData = fs_.env.LOCALAPPDATA?.trim() || path.join(fs_.homedir, "AppData", "Local")
    const taskDir = path.join(localAppData, "Cognia", "worker-service")
    const taskXmlFile = path.join(
      taskDir,
      profile === "default" ? "cognia-worker.xml" : `cognia-worker-${profile}.xml`
    )
    if (!enabled) {
      const deleted = fs_.run("schtasks.exe", ["/Delete", "/TN", taskName, "/F"])
      if (!deleted.ok) {
        const queried = fs_.run("schtasks.exe", ["/Query", "/TN", taskName])
        if (queried.ok) {
          throw new Error(
            `schtasks could not delete ${taskName}; task is still registered${formatRunDetail(deleted)}`
          )
        }
        if (!isWindowsTaskNotFound(deleted.stderr) && !isWindowsTaskNotFound(queried.stderr)) {
          throw new Error(
            `schtasks could not confirm removal of ${taskName}${formatRunDetail(deleted)}`
          )
        }
      }
      if (fs_.existsSync(taskXmlFile)) fs_.rmSync(taskXmlFile, { force: true })
      return { installed: false, mechanism: "schtasks", path: taskXmlFile, label: taskName }
    }
    fs_.mkdirSync(taskDir, { recursive: true, mode: 0o700 })
    fs_.writeFileSync(taskXmlFile, renderWindowsTaskXml({ ...request, profile }, taskName), {
      mode: 0o600,
    })
    const created = fs_.run("schtasks.exe", ["/Create", "/TN", taskName, "/XML", taskXmlFile, "/F"])
    if (!created.ok) {
      if (fs_.existsSync(taskXmlFile)) fs_.rmSync(taskXmlFile, { force: true })
      throw new Error(`schtasks could not create ${taskName}${formatRunDetail(created)}`)
    }
    return { installed: true, mechanism: "schtasks", path: taskXmlFile, label: taskName }
  }

  const configHome = fs_.env.XDG_CONFIG_HOME?.trim() || path.join(fs_.homedir, ".config")
  const unitDirectory = path.join(configHome, "systemd", "user")
  const unitName =
    profile === "default" ? "cognia-worker.service" : `cognia-worker@${profile}.service`
  const unitFile = path.join(unitDirectory, unitName)
  const autostartDirectory = path.join(configHome, "autostart")
  const desktopFile = path.join(
    autostartDirectory,
    profile === "default" ? "cognia-worker.desktop" : `cognia-worker-${profile}.desktop`
  )
  const supervisorDirectory = path.join(configHome, "cognia")
  const supervisorFile = path.join(
    supervisorDirectory,
    profile === "default" ? "cognia-worker-supervisor.sh" : `cognia-worker-${profile}-supervisor.sh`
  )
  const exec = argv.map(shellQuote).join(" ")

  if (!enabled) {
    const unitPresent = fs_.existsSync(unitFile)
    const disabled = fs_.run("systemctl", ["--user", "disable", "--now", unitName])
    if (unitPresent && !disabled.ok) {
      const state = fs_.run("systemctl", [
        "--user",
        "show",
        "--no-pager",
        "--property=LoadState,ActiveState,SubState",
        unitName,
      ])
      if (!isSystemdStopped(state)) {
        throw new Error(
          `systemctl could not stop ${unitName}; unit file was kept${formatRunDetail(disabled)}`
        )
      }
    }
    for (const file of [unitFile, desktopFile, supervisorFile]) {
      if (fs_.existsSync(file)) fs_.rmSync(file, { force: true })
    }
    if (unitPresent) {
      fs_.run("systemctl", ["--user", "daemon-reload"])
    }
    return { installed: false, mechanism: "systemd-user", path: unitFile, label: unitName }
  }

  fs_.mkdirSync(unitDirectory, { recursive: true, mode: 0o700 })
  fs_.writeFileSync(
    unitFile,
    // `Restart=always`, not `on-failure`: the daemon exits 0 on purpose when a
    // newer CLI is installed and it is idle, and that clean exit is exactly the
    // one that has to bring the new code up. `systemctl stop` still stops it.
    `[Unit]\nDescription=Cognia execution worker (${profile})\n\n[Service]\nType=simple\nExecStart=${exec}\nRestart=always\nRestartSec=5\n\n[Install]\nWantedBy=default.target\n`,
    { mode: 0o600 }
  )
  const systemdOk =
    fs_.run("systemctl", ["--user", "daemon-reload"]).ok &&
    fs_.run("systemctl", ["--user", "enable", "--now", unitName]).ok
  if (systemdOk) {
    // Two autostart mechanisms would start two daemons for one profile.
    for (const stale of [desktopFile, supervisorFile]) {
      if (fs_.existsSync(stale)) fs_.rmSync(stale, { force: true })
    }
    return { installed: true, mechanism: "systemd-user", path: unitFile, label: unitName }
  }

  // Clean up the unused systemd unit before installing the XDG fallback so
  // both mechanisms cannot later start duplicate daemons for one profile.
  fs_.run("systemctl", ["--user", "disable", "--now", unitName])
  if (fs_.existsSync(unitFile)) fs_.rmSync(unitFile, { force: true })

  // Sessions without a systemd user manager (some containers, some desktops)
  // still honour XDG autostart. Wrap the daemon in a POSIX supervisor script
  // so crashes and upgrade exits still restart with a 5s throttle (#16).
  fs_.mkdirSync(supervisorDirectory, { recursive: true, mode: 0o700 })
  fs_.writeFileSync(supervisorFile, renderXdgSupervisorScript(argv), { mode: 0o700 })
  fs_.mkdirSync(autostartDirectory, { recursive: true, mode: 0o700 })
  fs_.writeFileSync(
    desktopFile,
    `[Desktop Entry]\nType=Application\nName=Cognia Worker (${profile})\nExec=${shellQuote(supervisorFile)}\nTerminal=false\nX-GNOME-Autostart-enabled=true\n`,
    { mode: 0o600 }
  )
  return { installed: true, mechanism: "xdg-autostart", path: desktopFile, label: unitName }
}
