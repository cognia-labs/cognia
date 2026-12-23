import os from "node:os"
import path from "node:path"

import {
  createWorkerWorkspaceClient,
  type WorkerWorkspaceClient,
  type WorkerWorkspaceCapture,
} from "../worker/workspace-client"
import { connectWorker, enrollWorker, loadWorkerDeviceConfig } from "../worker/worker-connect"
import {
  installWorkerDaemonService,
  readWorkerDaemonLog,
  removeOldWorkerLogs,
  restartWorkerDaemon,
  runWorkerDaemon,
  setWorkerPaused,
  startWorkerDaemon,
  stopWorkerDaemon,
  uninstallWorkerDaemonService,
  workerDaemonStatus,
  type DaemonMode,
} from "../worker/daemon"
import { diagnoseWorkerDaemon } from "../worker/daemon-diagnosis"
import { workerServiceState, type WorkerLaunch } from "../worker/daemon-service"
import { claimDevice, daemonPaths, type DaemonPaths } from "../worker/daemon-state"
import { loadConfig, resolveHome } from "../config/load"
import { VERSION } from "../version"
import { boolFlag, flagsMissingValues, numberFlag, stringFlag, type ParsedArgs } from "./args"
import { emitJson, realOutput, type OutputSink } from "./output"

/** How long a rotated log survives a GC pass. */
const LOG_TTL_MS = 7 * 24 * 60 * 60 * 1000
/** How long `daemon restart` lets the turns in flight run on. */
const DEFAULT_DRAIN_SECONDS = 30 * 60

const VALUE_FLAGS = [
  "profile",
  "home",
  "data-dir",
  "config",
  "max-active-turns",
  "timeout",
  "n",
  "repository-ref",
  "path",
  "session-id",
  "task-id",
  "run-id",
  "server-url",
  "tenant-id",
  "enrollment",
  "name",
  "fingerprint",
] as const

export interface WorkerCommandDeps {
  out?: OutputSink
  workspace?: WorkerWorkspaceClient
  env?: Record<string, string | undefined>
  homedir?: string
  connect?: typeof connectWorker
  enroll?: typeof enrollWorker
  loadConfig?: typeof loadConfig
  daemon?: {
    run?: typeof runWorkerDaemon
    start?: typeof startWorkerDaemon
    stop?: typeof stopWorkerDaemon
    restart?: typeof restartWorkerDaemon
    pause?: typeof setWorkerPaused
    status?: typeof workerDaemonStatus
    logs?: typeof readWorkerDaemonLog
    diagnose?: typeof diagnoseWorkerDaemon
  }
  service?: {
    install?: typeof installWorkerDaemonService
    uninstall?: typeof uninstallWorkerDaemonService
    state?: typeof workerServiceState
  }
  execPath?: string
  scriptPath?: string
}

export async function workerCommand(
  args: ParsedArgs,
  deps: WorkerCommandDeps = {}
): Promise<number> {
  const out = deps.out ?? realOutput
  const env = deps.env ?? process.env
  const missing = flagsMissingValues(args, VALUE_FLAGS)
  if (missing.length > 0) {
    out.error(`${missing.map((name) => `--${name}`).join(", ")} needs a value\n`)
    return 2
  }
  // A daemon is started without the shell's environment, so it is told its
  // home; everything it loads or launches finds it where a shell would put it.
  const homeFlag = stringFlag(args, "home")
  if (homeFlag) env.COGNIA_HOME = homeFlag
  const home = path.resolve(resolveHome(env, deps.homedir ?? os.homedir()))
  let paths: DaemonPaths
  try {
    paths = daemonPaths(home, stringFlag(args, "profile"))
  } catch (error) {
    out.error(`${error instanceof Error ? error.message : String(error)}\n`)
    return 2
  }
  const dataDir = stringFlag(args, "data-dir") ?? env.COGNIA_DATA_DIR?.trim()
  const workspace =
    deps.workspace ?? createWorkerWorkspaceClient({ dataDir: dataDir || paths.dataDir })
  const context: WorkerContext = {
    args,
    deps,
    out,
    paths,
    workspace,
    launch: {
      execPath: deps.execPath ?? process.execPath,
      scriptPath: deps.scriptPath ?? process.argv[1] ?? "",
      profile: stringFlag(args, "profile"),
      home,
      ...(dataDir ? { dataDir: path.resolve(dataDir) } : {}),
      ...(stringFlag(args, "config") ? { config: path.resolve(requiredFlag(args, "config")) } : {}),
    },
  }
  let capture: WorkerWorkspaceCapture | undefined
  try {
    let result: unknown
    switch (args.subcommand) {
      case "bind": {
        const repositoryRef = requiredFlag(args, "repository-ref")
        const sourcePath = requiredFlag(args, "path")
        result = await workspace.bind(repositoryRef, sourcePath)
        break
      }
      case "list":
        result = await workspace.list()
        break
      case "remove":
        result = await workspace.remove(requiredFlag(args, "repository-ref"))
        break
      case "tasks":
      case "runs":
      case "diff":
      case "undo": {
        capture = workspace.openCapture?.()
        if (!capture) throw new Error("Task Workspace helper does not support retained run review")
        if (args.subcommand === "tasks") {
          result = await capture.listTasks(stringFlag(args, "session-id"))
        } else if (args.subcommand === "runs") {
          result = await capture.listRuns(requiredFlag(args, "task-id"))
        } else {
          const runId = requiredFlag(args, "run-id")
          if (args.subcommand === "undo") result = await capture.undo(runId)
          else {
            const file = stringFlag(args, "path")
            if (file) {
              const diff = await capture.readDiff(runId, file)
              if (!boolFlag(args, "json")) {
                out.write(diff.endsWith("\n") ? diff : `${diff}\n`)
                return 0
              }
              result = { runId, path: file, diff }
            } else result = await capture.getPatch(runId)
          }
        }
        break
      }
      case "settle": {
        if (!boolFlag(args, "executor-stopped"))
          throw new Error("Confirm the original executor has stopped, then pass --executor-stopped")
        capture = workspace.openCapture?.()
        if (!capture) throw new Error("Task Workspace helper does not support capture recovery")
        const runId = requiredFlag(args, "run-id")
        await capture.settle(runId, "failed", true)
        result = {
          runId,
          executorStopped: true,
          captureAvailable: (await capture.getPatch(runId)) !== null,
        }
        break
      }
      case "connect": {
        const options = connectOptions(context)
        const release = await claimDevice(options.deviceConfigPath)
        try {
          await (deps.connect ?? connectWorker)(options)
        } finally {
          release()
        }
        return 0
      }
      case "daemon":
        return await daemonSubcommand(context)
      case "service":
        return await serviceSubcommand(context)
      case "enroll": {
        const deviceConfigPath = stringFlag(args, "config") ?? paths.deviceConfigFile
        const enrolled = await (deps.enroll ?? enrollWorker)({
          baseUrl: requiredFlag(args, "server-url"),
          tenantId: requiredFlag(args, "tenant-id"),
          enrollment: requiredFlag(args, "enrollment"),
          displayName: stringFlag(args, "name") ?? os.hostname(),
          deviceConfigPath,
          ...(stringFlag(args, "fingerprint")
            ? { serverFingerprint: stringFlag(args, "fingerprint") }
            : {}),
        })
        result = { deviceId: enrolled.deviceId, configPath: deviceConfigPath }
        break
      }
      default:
        out.error(
          "Usage: cognia-agent worker <enroll|bind|list|remove|tasks|runs|diff|undo|settle|connect|daemon|service>\n" +
            "  tasks   [--session-id ID] [--json]\n" +
            "  runs    --task-id ID [--json]\n" +
            "  diff    --run-id ID [--path FILE] [--json]\n" +
            "  undo    --run-id ID [--json]\n" +
            "  settle  --run-id ID --executor-stopped [--json]\n" +
            "  daemon  start [--foreground] | stop | restart [--timeout SECONDS] | pause | resume\n" +
            "          status | diagnose | logs [-n N] | gc\n" +
            "  service install | uninstall\n" +
            "A profile is its own worker device: pass --profile <name> to every command that is for it.\n"
        )
        return 2
    }
    emitJson(out, result, boolFlag(args, "json"))
    return args.subcommand === "undo" && (result as { state?: string })?.state !== "reverted"
      ? 4
      : 0
  } catch (error) {
    out.error(`${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  } finally {
    await capture?.close().catch(() => undefined)
  }
}

interface WorkerContext {
  args: ParsedArgs
  deps: WorkerCommandDeps
  out: OutputSink
  paths: DaemonPaths
  workspace: WorkerWorkspaceClient
  launch: WorkerLaunch
}

function maxActiveTurns(args: ParsedArgs): number {
  const requested = Number(stringFlag(args, "max-active-turns") ?? "1")
  if (!Number.isInteger(requested) || requested < 1 || requested > 32) {
    throw new Error("--max-active-turns must be an integer between 1 and 32")
  }
  return requested
}

function connectOptions({ args, deps, paths, workspace, launch }: WorkerContext) {
  return {
    deviceConfigPath: launch.config ?? paths.deviceConfigFile,
    runtimeConfig: (deps.loadConfig ?? loadConfig)(),
    home: launch.home,
    workspace,
    maxActiveTurns: maxActiveTurns(args),
  }
}

async function daemonSubcommand(context: WorkerContext): Promise<number> {
  const { args, deps, out, launch, workspace } = context
  const { home, profile } = launch
  const action = args.positionals[0]
  const emit = (value: unknown) => emitJson(out, value, boolFlag(args, "json"))

  switch (action) {
    case "start": {
      const requested = { ...launch, maxActiveTurns: maxActiveTurns(args) }
      if (boolFlag(args, "foreground")) return runForeground(context)
      assertServiceKeepsItsSettings(context)
      const result = await (deps.daemon?.start ?? startWorkerDaemon)(requested)
      emit(result)
      return result.started ? 0 : 1
    }
    case "stop": {
      const result = await (deps.daemon?.stop ?? stopWorkerDaemon)(launch)
      emit(result)
      // Stopping what is not running is a success, like `systemctl stop`.
      return result.stopped || result.notRunning === true ? 0 : 1
    }
    case "restart": {
      const requested = { ...launch, maxActiveTurns: maxActiveTurns(args) }
      assertServiceKeepsItsSettings(context)
      const seconds = numberFlag(args, "timeout") ?? DEFAULT_DRAIN_SECONDS
      if (seconds < 0) throw new Error("--timeout must not be negative")
      const result = await (deps.daemon?.restart ?? restartWorkerDaemon)(requested, {
        drainTimeoutMs: seconds * 1_000,
        onWait: (active) => out.error(`waiting for ${active} running turn(s) to finish\n`),
      })
      emit(result)
      return result.started ? 0 : 1
    }
    case "pause":
    case "resume":
      ;(deps.daemon?.pause ?? setWorkerPaused)(home, profile, action === "pause")
      emit((deps.daemon?.status ?? workerDaemonStatus)(launch))
      return 0
    case "status": {
      const status = (deps.daemon?.status ?? workerDaemonStatus)(launch)
      emit(status)
      return status.running ? 0 : 1
    }
    case "diagnose":
      emit((deps.daemon?.diagnose ?? diagnoseWorkerDaemon)(launch))
      return 0
    case "logs": {
      const lines = numberFlag(args, "n") ?? 200
      const result = (deps.daemon?.logs ?? readWorkerDaemonLog)(home, profile, lines)
      if (boolFlag(args, "json")) out.json(result)
      else {
        const all = [...result.lines, ...result.errorLines]
        out.write(all.length ? `${all.join("\n")}\n` : "")
      }
      return 0
    }
    case "gc":
      // Workspaces belong to the native service: it knows which are pinned,
      // still running or not handed over yet, and why it kept each one.
      emit({
        removedLogs: removeOldWorkerLogs(home, profile, LOG_TTL_MS),
        workspaces: await workspace.maintain(),
      })
      return 0
    default:
      out.error(
        "Usage: cognia-agent worker daemon <start|stop|restart|pause|resume|status|diagnose|logs|gc>\n"
      )
      return 2
  }
}

async function runForeground(context: WorkerContext): Promise<number> {
  const { args, deps, out, launch } = context
  const mode: DaemonMode = boolFlag(args, "supervised")
    ? "supervised"
    : boolFlag(args, "detached")
      ? "detached"
      : "foreground"
  const shutdown = shutdownSignal()
  try {
    const exit = await (deps.daemon?.run ?? runWorkerDaemon)({
      home: launch.home,
      profile: launch.profile,
      mode,
      scriptPath: launch.scriptPath,
      version: VERSION,
      connectOptions: connectOptions(context),
      signal: shutdown.signal,
    })
    if (exit) return 0
    out.error("worker daemon is already running for this profile\n")
    return 1
  } finally {
    shutdown.dispose()
  }
}

/** A login service starts the worker with what it was installed with. */
function assertServiceKeepsItsSettings({ args, deps, launch }: WorkerContext): void {
  const changed = ["config", "max-active-turns", "data-dir"].filter((name) =>
    stringFlag(args, name)
  )
  if (changed.length === 0) return
  if (!(deps.service?.state ?? workerServiceState)(launch).installed) return
  throw new Error(
    `a login service runs this profile; change ${changed.map((name) => `--${name}`).join(", ")} ` +
      "with `cognia-agent worker service install`"
  )
}

async function serviceSubcommand(context: WorkerContext): Promise<number> {
  const { args, deps, out, launch, paths } = context
  const emit = (value: unknown) => emitJson(out, value, boolFlag(args, "json"))
  switch (args.positionals[0]) {
    case "install": {
      const turns = maxActiveTurns(args)
      if (!deps.service?.install) loadWorkerDeviceConfig(launch.config ?? paths.deviceConfigFile)
      emit(
        await (deps.service?.install ?? installWorkerDaemonService)({
          ...launch,
          maxActiveTurns: turns,
        })
      )
      return 0
    }
    case "uninstall":
      emit(await (deps.service?.uninstall ?? uninstallWorkerDaemonService)(launch))
      return 0
    default:
      out.error("Usage: cognia-agent worker service <install|uninstall>\n")
      return 2
  }
}

/**
 * Abort the connection loop on SIGINT/SIGTERM so a foreground daemon unwinds
 * the same way `serve` does, rather than being killed mid-turn by the OS.
 */
function shutdownSignal(): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController()
  const stop = () => controller.abort()
  process.once("SIGINT", stop)
  process.once("SIGTERM", stop)
  return {
    signal: controller.signal,
    dispose: () => {
      process.removeListener("SIGINT", stop)
      process.removeListener("SIGTERM", stop)
    },
  }
}

function requiredFlag(args: ParsedArgs, name: string): string {
  const value = stringFlag(args, name)
  if (!value) throw new Error(`--${name} is required`)
  return value
}
