/**
 * Node.js process backend for spawning and managing external agent runtimes.
 *
 * Validates command allowlists and sandbox policy ceilings, builds isolated
 * child environments and MCP config overlays, and frames stdout/stderr streams.
 */

import {
  validateExternalAgentSandboxPolicy,
  type ExternalAgentProcessSandboxPolicy,
} from "@cognia/agent-contracts"
import {
  isIsolatedLaunch,
  readEngineLaunchProfile,
} from "@cognia/agent-contracts/engine-launch-profile"
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { EventEmitter, once } from "node:events"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import readline from "node:readline"
import { setTimeout as sleep } from "node:timers/promises"
import {
  trackChildProcessGroup,
  type ProcessGroup,
} from "../../../../sidecar/src/platform/process/process-group.ts"
import { killTree } from "../../agent/run-shell"
import { resolveWorkspacePortEnv } from "../workspace-port-env"
import { deleteGatewayTask, gatewayRuntimeEnvironment, prepareGatewayTask } from "./gateway-task"
import { mcpConfigOverlayOf, prepareMcpConfigFile } from "./mcp-config-file"
import { privateBlankCredentials, reviewedEnvRefused, takesPiPackages } from "./launch-descriptor"
import { ISOLATED_SET, admitsRequestKey, inheritedEnvironment } from "./launch-environment"
import {
  applyStateIsolation,
  defaultStateIsolationHost,
  hostAgentStateDataDir,
  type StateIsolationHost,
  type StateIsolationPlan,
} from "./state-isolation"
import {
  AGENT_STATE_KEY_ENV,
  EXTERNAL_AGENT_BINARY_ALLOWLIST,
  EXTERNAL_AGENT_NPX_ALLOWLIST,
} from "@/lib/ai/agent/external/policy/security-policy"

import {
  AGENT_PROCESS_ENV,
  agentProcessMark,
  isAgentProcessId,
  listAgentProcesses,
} from "./agent-processes"
import {
  agentSearchDirs,
  defaultAgentPathRuntime,
  resolveAgentSearchPath,
  type AgentPathRuntime,
} from "./agent-path"
// Single source for the runtime-home layout the launcher exception is pinned to.
import {
  acquireDshProcessLease,
  assertDshWritableRoots,
  defaultDataRoot,
  runtimeHomeFor,
  type DshProcessLease,
} from "./dsh-installer"
import {
  isRegisteredNativeBridgeInvocation,
  registeredHermesProbeStateRoot,
  registeredNativeBridgeId,
  resolveBundledAgentBridge,
  validateNativeBridgeSandbox,
  withNativeBridgeVerificationScope,
} from "./native-bridges"

/**
 * How this agent's stdout is delivered.
 *
 * `"line"` (default) splits with `readline` and emits one string per line on
 * `external-agent://stdout` — what ACP, Codex and OpenCode have always used.
 *
 * `"raw"` forwards undecoded bytes as base64 on `external-agent://stdout-raw`
 * and lets the adapter frame them. Required by `pi-rpc`, because `readline`
 * treats U+2028 / U+2029 as line terminators while `JSON.stringify` leaves
 * them unescaped — one valid Pi frame carrying U+2028 arrives as several
 * unparseable fragments. Base64 rather than a string because the payload
 * crosses an IPC boundary on the desktop host, and because a chunk boundary
 * can fall inside a multi-byte UTF-8 sequence (see ADR-0119).
 */
export type ExternalAgentStdoutFraming = "line" | "raw"

export interface NodeExternalAgentSpawnConfig {
  id: string
  command: string
  args?: string[]
  cwd?: string
  env?: Record<string, string>
  /** Defaults to `"line"`; only `pi-rpc` opts into `"raw"`. */
  framing?: ExternalAgentStdoutFraming
  /** Inert on Windows, which has no external-agent OS sandbox. */
  sandboxPolicy?: ExternalAgentProcessSandboxPolicy
}

/** Same conservative subset rule as Rust SpawnPolicy; never interprets a request as authority. */
export function validateSandboxPolicyCeiling(
  request: ExternalAgentProcessSandboxPolicy | undefined,
  ceiling: ExternalAgentProcessSandboxPolicy
): void {
  validateExternalAgentSandboxPolicy(request)
  validateExternalAgentSandboxPolicy(ceiling)
  const requested = request?.network ?? "full"
  const maximum = ceiling.network ?? "full"
  if (maximum === "full" || requested === "off") return
  if (
    maximum === "allowlist" &&
    requested === "allowlist" &&
    (request?.allowedHosts ?? []).every((host) =>
      (ceiling.allowedHosts ?? []).some(
        (allowed) => allowed.trim().toLowerCase() === host.trim().toLowerCase()
      )
    )
  )
    return
  throw new Error("sandboxPolicy cannot widen the host network policy")
}

export interface ExternalAgentLaunch {
  command: string
  args: string[]
  /** Trusted host runtime overrides, applied after filtering user inputs. */
  env?: Record<string, string>
}

/** Host-resolved launch facts a resolver may need beyond the config itself. */
export interface ExternalAgentLaunchContext {
  /**
   * The configuration's private state root (ADR-0216), resolved by the
   * backend from `COGNIA_AGENT_STATE_KEY`. Never read from the request: a
   * caller must not be able to name its own sandbox roots.
   */
  stateIsolation?: StateIsolationPlan | null
}

export type ExternalAgentLaunchResolver = (
  config: NodeExternalAgentSpawnConfig,
  context?: ExternalAgentLaunchContext
) => Promise<ExternalAgentLaunch>

export interface NodeExternalAgentBackendOptions {
  /** Host-owned runtime data root, independent of the selected workspace. */
  dataRoot?: string
  workspacesRoot?: string
  allowSmokeAgent?: boolean
  /** Host-owned ceiling; spawn requests can only narrow it. Defaults to full. */
  sandboxPolicy?: ExternalAgentProcessSandboxPolicy
  resolveLaunch?: ExternalAgentLaunchResolver
  /** Where per-configuration state roots resolve (ADR-0216). Defaults to this process's host. */
  stateIsolationHost?: StateIsolationHost
}

const CHANNEL = {
  stdout: "external-agent://stdout",
  stdoutRaw: "external-agent://stdout-raw",
  stderr: "external-agent://stderr",
  exit: "external-agent://exit",
  state: "external-agent://state-change",
  spawn: "external-agent://spawn",
} as const

// What the CLI is willing to launch is the security policy's allowlist
// (protocol/external-agent-security-policy.json), the one the desktop reads
// too (`pnpm audit:agent-capabilities`). No second copy lives here.
const BINARY_ALLOWLIST: ReadonlySet<string> = new Set(EXTERNAL_AGENT_BINARY_ALLOWLIST)
const NPX_ALLOWLIST: ReadonlySet<string> = new Set(EXTERNAL_AGENT_NPX_ALLOWLIST)

/**
 * How long the exit event waits for output still in the pipes. Only a
 * descendant that kept them open past the process uses all of it. The Rust
 * host has the same bound (`OUTPUT_DRAIN` in crates/cognia-external-agent).
 */
const OUTPUT_DRAIN_MS = 1_000
/** How long a stopped process group has to end by itself before SIGKILL. */
const STOP_GRACE_MS = 2_000
/** How long a stop then waits to see the group empty. */
const STOP_CONFIRM_MS = 1_000

interface ProcessRecord {
  child: ChildProcessWithoutNullStreams
  /** The process and what it started, for as long as that stays in its group. */
  group: ProcessGroup
  exited: boolean
  /** The stop in progress; resolves to whether the whole group is gone. */
  stop?: Promise<boolean>
  /** Resolves once the exit event is out and the id is free. */
  retired: Promise<void>
}

/** A launch that has no process yet. */
interface PendingStart {
  cancellation: AbortController
  /** Resolves once the start let go of its id. */
  settled: Promise<void>
}

/**
 * Whether a Linux process group still has a member that can run. A container
 * without an init process never reaps orphans, and signal 0 finds their
 * zombies for as long as it lives.
 */
export function linuxGroupIsRunning(groupId: number, procRoot = "/proc"): boolean {
  let entries: string[]
  try {
    entries = fs.readdirSync(procRoot)
  } catch {
    return true // Nothing here can tell a zombie apart.
  }
  return entries.some((entry) => {
    if (!/^\d+$/.test(entry)) return false
    try {
      const stat = fs.readFileSync(path.join(procRoot, entry, "stat"), "latin1")
      // The command name before the last ")" may hold spaces and brackets.
      const [state, , group] = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
      return Number(group) === groupId && state !== "Z" && state !== "X"
    } catch {
      return false // It ended while the directory was being read.
    }
  })
}

/** `work`, given up as soon as the start it belongs to is cancelled. */
async function untilCancelled<T>(cancelled: AbortSignal, work: Promise<T>): Promise<T> {
  let onAbort!: () => void
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(cancelled.reason)
    cancelled.addEventListener("abort", onAbort, { once: true })
  })
  try {
    return await Promise.race([work, aborted])
  } finally {
    cancelled.removeEventListener("abort", onAbort)
  }
}

function baseCommand(command: string): string {
  return command
    .trim()
    .toLowerCase()
    .replace(/\.(?:exe|cmd|bat)$/i, "")
}

/** Refuse a launch the security policy does not allow; exported for its tests. */
export function validateCommand(
  config: Pick<NodeExternalAgentSpawnConfig, "command" | "args">,
  smoke: boolean,
  dataRoot: string = defaultDataRoot()
): void {
  const command = config.command.trim()
  if (!command) throw new Error("empty command")
  if (isRegisteredNativeBridgeInvocation(command, config.args ?? [])) return
  if (command.includes("/") || command.includes("\\")) {
    // A managed launch resolves the exact host Node executable. Keep the
    // exception narrower than arbitrary absolute binaries or arbitrary JS.
    try {
      if (
        fs.realpathSync(command) === fs.realpathSync(process.execPath) &&
        isDshLauncherInvocation(config.args ?? [], dataRoot)
      )
        return
    } catch {
      // Missing paths follow the ordinary rejection below.
    }
    throw new Error(`command must be a bare allowlisted binary name, got a path: ${command}`)
  }
  const base = baseCommand(command)
  if (BINARY_ALLOWLIST.has(base)) return
  if (base === "npx") {
    const pkg = (config.args ?? []).find((arg) => !arg.startsWith("-"))
    if (pkg && NPX_ALLOWLIST.has(pkg)) return
    throw new Error(`npx package ${pkg ?? "<missing>"} is not in the allowlist`)
  }
  const stub = path.basename(config.args?.[0] ?? "") === "stub-acp-agent.mjs"
  if (base === "node" && smoke && stub) return
  // DeepSeek Harness ships no binary of its own, so Cognia supplies the entry
  // point and the spawn is `node <launcher> <composition>`. Admitting bare
  // `node` would defeat the allowlist, so the exception is pinned to a launcher
  // inside Cognia's own runtime home; the launcher then refuses to boot unless
  // DSH_HOME is pinned there too. Mirrors the Rust rule in
  // crates/cognia-external-agent/src/presets.rs.
  if (base === "node" && isDshLauncherInvocation(config.args ?? [], dataRoot)) return
  throw new Error(`binary ${command} is not in the external-agent allowlist`)
}

/** `node <launcher.mjs> <composition.yml>`, both canonicalizing under the DSH runtime home. */
export function isDshLauncherInvocation(
  args: readonly string[],
  dataRoot: string = defaultDataRoot()
): boolean {
  if (args.length !== 2) return false
  const [launcher, composition] = args
  if (!path.isAbsolute(launcher) || !path.isAbsolute(composition)) return false
  if (path.basename(launcher) !== "launcher.mjs") return false
  const approved = ["host.sdk-readonly.yml", "host.sdk-workspace.yml", "host.acp.yml"]
  if (!approved.includes(path.basename(composition))) return false
  // Runtime authority comes from the host data root independently of the
  // selected workspace. Its workspace siblings may be agent-writable, so only
  // the managed runtime home can qualify for the `node` exception.
  const runtimeHome = runtimeHomeFor(dataRoot)
  let canonicalRoot: string
  try {
    if (fs.lstatSync(runtimeHome).isSymbolicLink()) return false
    canonicalRoot = fs.realpathSync(runtimeHome)
  } catch {
    return false
  }
  try {
    return (
      fs.realpathSync(launcher) === path.join(canonicalRoot, "launcher.mjs") &&
      fs.realpathSync(composition) === path.join(canonicalRoot, path.basename(composition)) &&
      [launcher, composition].every((file) => fs.statSync(file).isFile())
    )
  } catch {
    return false
  }
}

function validateCwd(root: string, requested?: string): string {
  fs.mkdirSync(root, { recursive: true })
  const canonicalRoot = fs.realpathSync(root)
  const candidate = requested
    ? path.isAbsolute(requested)
      ? requested
      : path.join(canonicalRoot, requested)
    : canonicalRoot
  const canonical = fs.realpathSync(candidate)
  const relative = path.relative(canonicalRoot, canonical)
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`cwd ${canonical} escapes the workspaces root ${canonicalRoot}`)
  }
  return canonical
}

/**
 * An isolated launch's state, cache and temp roots, under its private state
 * root. Shared by child environment construction and sandbox directory
 * provisioning.
 */
export function isolatedRuntimeEnvironment(privateState: string | null): Record<string, string> {
  if (!privateState) return {}
  return Object.fromEntries(
    Object.entries({
      XDG_DATA_HOME: "data",
      XDG_CACHE_HOME: "cache",
      XDG_STATE_HOME: "state",
      TMPDIR: "tmp",
      TMP: "tmp",
      TEMP: "tmp",
      npm_config_cache: "cache/npm",
      npm_config_store_dir: "cache/pnpm-store",
      pnpm_config_store_dir: "cache/pnpm-store",
      pnpm_config_cache_dir: "cache/pnpm",
    }).map(([key, relative]) => [key, path.join(privateState, relative)])
  )
}

/**
 * Plugin Pi package env (ADR-0210) belongs to a Pi process only: the
 * `COGNIA_PIPKG_*` values and the package-roots request never reach an
 * engine that does not take them. Mirrors `scope_pi_package_env` in
 * crates/cognia-external-agent/src/presets.rs.
 */
function isPiPackageOnlyKey(key: string): boolean {
  return key.startsWith("COGNIA_PIPKG_") || key === "COGNIA_TOOLHOST_PI_PACKAGE_ROOTS"
}

function isDshHostProofKey(key: string): boolean {
  return key === "COGNIA_DSH_PROCESS_LEASE" || key === "COGNIA_DSH_PROCESS_LEASE_NONCE"
}

const WRITABLE_REQUEST_ENV = new Set([
  "COGNIA_AGENT_WRITABLE_ROOTS",
  "COGNIA_AGENT_WRITABLE_CEILING",
])

/** What the child env depends on besides the env itself. */
export interface ChildEnvLaunch {
  command: string
  args?: readonly string[]
  /** `node <launcher> <composition>` under the managed DSH runtime home. */
  managedDsh?: boolean
  /** The launch's private state root (ADR-0216), and whether it is an isolated launch's. */
  stateIsolation?: { root: string; isolated: boolean } | null
}

export function buildExternalAgentChildEnv(
  ambient: NodeJS.ProcessEnv,
  overrides: Record<string, string> | undefined,
  launch: ChildEnvLaunch
): NodeJS.ProcessEnv {
  if (launch.managedDsh) {
    const inherited = new Set([
      "PATH",
      "LANG",
      "LC_ALL",
      "LC_CTYPE",
      "TERM",
      "NO_COLOR",
      "FORCE_COLOR",
      "TZ",
      "TMPDIR",
      "HOME",
      "DSH_HOME",
      "DEEPSEEK_API_KEY",
      "DEEPSEEK_BASE_URL",
      "COGNIA_GATEWAY_TASK_CONFIG",
      "COGNIA_GATEWAY_TOKEN",
    ])
    return {
      NODE_ENV: "production",
      ...Object.fromEntries(
        Object.entries(overrides ?? {}).filter(
          ([key]) => inherited.has(key) || key.startsWith("COGNIA_DSH_")
        )
      ),
    }
  }
  const args = launch.args ?? []
  const pi = takesPiPackages(launch.command, args)
  if (overrides?.COGNIA_GATEWAY_TASK_HOME) {
    const env = { ...gatewayRuntimeEnvironment(ambient), ...overrides }
    for (const key of WRITABLE_REQUEST_ENV) delete env[key]
    delete env.COGNIA_GATEWAY_TASK_HOME
    delete env.COGNIA_GATEWAY_TASK_CONFIG
    delete env.COGNIA_DSH_PROCESS_LEASE
    delete env.COGNIA_DSH_PROCESS_LEASE_NONCE
    if (!pi) for (const key of Object.keys(env)) if (isPiPackageOnlyKey(key)) delete env[key]
    return env
  }
  const isolated = launch.stateIsolation?.isolated === true
  const blanked = launch.stateIsolation ? privateBlankCredentials(launch.command, args) : []
  const env: NodeJS.ProcessEnv = { NODE_ENV: ambient.NODE_ENV ?? "production" }
  for (const [key, value] of Object.entries(
    inheritedEnvironment(ambient, isolated ? "isolated" : "owner")
  )) {
    if (blanked.includes(key) || reviewedEnvRefused(launch.command, args, key, true, isolated))
      continue
    env[key] = value
  }
  for (const [key, value] of Object.entries(overrides ?? {})) {
    if (isDshHostProofKey(key) || WRITABLE_REQUEST_ENV.has(key)) continue
    if (!pi && isPiPackageOnlyKey(key)) continue
    if (reviewedEnvRefused(launch.command, args, key, false, isolated)) continue
    if (admitsRequestKey(key)) env[key] = value
  }
  for (const key of blanked) env[key] ??= ""
  if (isolated)
    Object.assign(env, isolatedRuntimeEnvironment(launch.stateIsolation!.root), ISOLATED_SET)
  return env
}

async function defaultResolveLaunch(
  config: NodeExternalAgentSpawnConfig,
  context?: ExternalAgentLaunchContext
): Promise<ExternalAgentLaunch> {
  const { resolveSandboxedExternalAgentLaunch } = await import("./sandbox-launcher")
  return resolveSandboxedExternalAgentLaunch(config, undefined, context?.stateIsolation ?? null)
}

export class NodeExternalAgentBackend {
  private readonly events = new EventEmitter()
  private readonly processes = new Map<string, ProcessRecord>()
  private readonly workspacesRoot: string
  private readonly dataRoot: string
  private readonly fixedWorkspaceBoundary: boolean
  private selectedWorkspaceRoot?: string
  private readonly networkCeiling: ExternalAgentProcessSandboxPolicy
  private readonly allowSmokeAgent: boolean
  private readonly resolveLaunch: ExternalAgentLaunchResolver
  private readonly stateIsolationHost: StateIsolationHost

  constructor(options: NodeExternalAgentBackendOptions = {}) {
    this.dataRoot = path.resolve(options.dataRoot ?? defaultDataRoot())
    this.fixedWorkspaceBoundary =
      options.workspacesRoot !== undefined || process.env.COGNIA_WORKSPACES_DIR !== undefined
    this.workspacesRoot = path.resolve(
      options.workspacesRoot ?? process.env.COGNIA_WORKSPACES_DIR ?? process.cwd()
    )
    validateExternalAgentSandboxPolicy(options.sandboxPolicy)
    this.networkCeiling = {
      ...options.sandboxPolicy,
      allowedHosts: options.sandboxPolicy?.allowedHosts?.slice(),
    }
    this.allowSmokeAgent = options.allowSmokeAgent ?? process.env.COGNIA_SMOKE_AGENT === "1"
    this.resolveLaunch = options.resolveLaunch ?? defaultResolveLaunch
    this.stateIsolationHost = options.stateIsolationHost ?? defaultStateIsolationHost()
  }

  /** Local UI authority only; intentionally not exposed through agentInvoke. */
  selectWorkspace(requested: string): void {
    const canonical = fs.realpathSync(path.resolve(requested))
    if (!fs.statSync(canonical).isDirectory()) throw new Error(`Not a directory: ${requested}`)
    fs.accessSync(canonical, fs.constants.R_OK | fs.constants.X_OK)
    // An explicit deployment confinement remains authoritative. The implicit
    // process.cwd() default, however, must follow a user's workspace selection.
    if (this.fixedWorkspaceBoundary) validateCwd(this.workspacesRoot, canonical)
    this.selectedWorkspaceRoot = canonical
  }

  listen<T>(channel: string, handler: (payload: T) => void): () => void {
    this.events.on(channel, handler)
    let active = true
    return () => {
      if (!active) return
      active = false
      this.events.off(channel, handler)
    }
  }

  async invoke<T = unknown>(name: string, args: Record<string, unknown>): Promise<T> {
    switch (name) {
      case "agent_vendor_roots": {
        const { vendorRootsFromEnv } = await import("@/lib/agent-roots")
        return vendorRootsFromEnv(
          os.homedir(),
          {
            CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
            CODEX_HOME: process.env.CODEX_HOME,
            XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
            XDG_DATA_HOME: process.env.XDG_DATA_HOME,
            PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
            PI_CODING_AGENT_SESSION_DIR: process.env.PI_CODING_AGENT_SESSION_DIR,
            PI_CONFIG_DIR: process.env.PI_CONFIG_DIR,
            OMP_PROFILE: process.env.OMP_PROFILE,
            PI_PROFILE: process.env.PI_PROFILE,
            APPDATA: process.env.APPDATA,
          },
          process.platform === "darwin"
            ? "macos"
            : process.platform === "win32"
              ? "windows"
              : "linux"
        ) as T
      }
      case "external_agent_delete_gateway_task": {
        const taskId = String(args.taskId)
        const prefix = `gateway-task-${taskId}`
        if (
          [...this.processes.keys(), ...this.starting.keys()].some(
            (id) => id === prefix || id.startsWith(`${prefix}:`)
          )
        )
          throw new Error("Stop the gateway task before deleting its state")
        deleteGatewayTask(taskId)
        return undefined as T
      }
      case "spawn_external_agent":
        return (await this.spawn(args.config as NodeExternalAgentSpawnConfig)) as T
      case "send_to_external_agent":
        await this.send(String(args.agentId), String(args.message))
        return undefined as T
      case "kill_external_agent":
        await this.kill(String(args.agentId))
        return undefined as T
      case "get_external_agent_info": {
        const record = this.processes.get(String(args.agentId))
        if (!record) throw new Error(`agent not found: ${String(args.agentId)}`)
        return {
          id: String(args.agentId),
          pid: record.child.pid,
          state: record.exited ? "Stopped" : record.stop ? "Stopping" : "Running",
        } as T
      }
      case "external_agent_processes": {
        const agentId = String(args.agentId)
        return (await listAgentProcesses({
          agentId,
          leaders: [...this.processes]
            .filter(([id, { exited }]) => !exited && isAgentProcessId(id, agentId))
            .flatMap(([, { child }]) => child.pid ?? []),
          ...(typeof args.workspace === "string" ? { workspace: args.workspace } : {}),
          ...(Array.isArray(args.known) ? { known: args.known.map(String) } : {}),
        })) as T
      }
      case "resolve_bundled_agent_bridge":
        return resolveBundledAgentBridge(String(args.id)) as T
      case "check_command_exists":
        return (await commandExists(String(args.command))) as T
      // Version certification runs on every host. The caller names a catalog
      // id; the command, its arguments and its timeout are read from the
      // shared catalog here, exactly as the desktop host reads them from its
      // compiled-in copy, so neither arm can widen into arbitrary exec.
      case "external_agent_probe_runtime_version": {
        const { probeRuntimeVersion } = await import("./version-probe")
        return (await probeRuntimeVersion(String(args.runtimeId))) as T
      }
      // The Pi adapter cannot touch the filesystem itself (it also runs in the
      // renderer under static export), so each host answers "is the bundled
      // extension the one we shipped?" in its own way behind one command name.
      // The desktop's answer is `pi_extension::resolve_pi_extension`; both emit
      // the same tagged verdict.
      case "resolve_pi_extension": {
        const { verifyPiExtension } = await import("../../agent/tool-host/pi-extension")
        return verifyPiExtension() as T
      }
      // Pi's RPC has no session listing, so the host reads Pi's own store
      // (headers only). The desktop answer is `pi_sessions::list_pi_sessions`.
      case "list_pi_sessions": {
        const { listPiSessions } = await import("../../agent/tool-host/pi-sessions")
        const cwd = typeof args.cwd === "string" && args.cwd.trim() ? args.cwd : undefined
        const agentDir =
          typeof args.agentDir === "string" && args.agentDir.trim() ? args.agentDir : undefined
        const sessionDir =
          typeof args.sessionDir === "string" && args.sessionDir.trim()
            ? args.sessionDir
            : undefined
        return listPiSessions({
          ...(cwd ? { cwd } : {}),
          ...(agentDir ? { agentDir } : {}),
          ...(sessionDir ? { sessionDir } : {}),
        }) as T
      }
      // DeepSeek Harness is the one backend Cognia installs itself, so its
      // lifecycle is served here rather than by an external CLI on PATH. The
      // surface mirrors the Tauri commands exactly (facts -> stage -> finalize),
      // so the renderer runs one flow on every host.
      case "dsh_runtime_facts": {
        const { gatherDshRuntimeFacts } = await import("./dsh-installer")
        return gatherDshRuntimeFacts(this.dataRoot) as T
      }
      case "dsh_runtime_install": {
        const { stageDshInstall } = await import("./dsh-installer")
        const { resolveRuntimeSourceDir } = await import("../../cli/backend-command")
        return (await stageDshInstall({
          dataRoot: this.dataRoot,
          sourceDir: resolveRuntimeSourceDir(import.meta.url),
        })) as T
      }
      case "dsh_runtime_finalize": {
        const { finalizeDshInstall, recoverDshRuntime } = await import("./dsh-installer")
        if (typeof args.recoveryTarget === "string") {
          const target = args.recoveryTarget
          if (target !== "previous" && target !== "live") {
            throw new Error("recoveryTarget must be 'previous' or 'live'")
          }
          if (typeof args.activeSessionCount !== "number") {
            throw new Error("activeSessionCount is required for runtime recovery")
          }
          recoverDshRuntime({
            dataRoot: this.dataRoot,
            target,
            activeSessionCount: args.activeSessionCount,
          })
          return undefined as T
        }
        finalizeDshInstall(this.dataRoot, String(args.manifestJson), String(args.installId))
        return undefined as T
      }
      // Per-configuration state roots (ADR-0216). Local-only, like the
      // desktop's `external_agent_state_root_*` Tauri commands: the root is on
      // this machine's disk.
      case "external_agent_state_root_info": {
        const { stateRootInfo } = await import("./state-isolation")
        return stateRootInfo(String(args.key), this.stateIsolationHost) as T
      }
      case "external_agent_state_root_remove": {
        const { removeStateRoot } = await import("./state-isolation")
        if (typeof args.isolated !== "boolean")
          throw new Error("external_agent_state_root_remove needs isolated")
        removeStateRoot(String(args.key), args.isolated, this.stateIsolationHost)
        return undefined as T
      }
      case "dsh_runtime_remove": {
        const { removeDshRuntime } = await import("./dsh-installer")
        removeDshRuntime({
          dataRoot: this.dataRoot,
          activeSessionCount:
            typeof args.activeSessionCount === "number" ? args.activeSessionCount : 0,
          preserveData: typeof args.preserveData === "boolean" ? args.preserveData : true,
        })
        return undefined as T
      }
      default:
        throw new Error(`unsupported external-agent command: ${name}`)
    }
  }

  private emit(channel: string, payload: unknown): void {
    this.events.emit(channel, payload)
  }

  private async spawn(config: NodeExternalAgentSpawnConfig): Promise<string> {
    const lease = isDshLauncherInvocation(config.args ?? [], this.dataRoot)
      ? acquireDshProcessLease(this.dataRoot, config.id)
      : undefined
    let childOwnsLease = false
    try {
      if (lease)
        config = {
          ...config,
          env: {
            ...config.env,
            COGNIA_DSH_PROCESS_LEASE: lease.leaseId,
            COGNIA_DSH_PROCESS_LEASE_NONCE: lease.nonce,
          },
        }
      else {
        config = { ...config, env: { ...config.env } }
        delete config.env!.COGNIA_DSH_PROCESS_LEASE
        delete config.env!.COGNIA_DSH_PROCESS_LEASE_NONCE
      }
      return await this.spawnLeased(config, lease, () => {
        childOwnsLease = true
      })
    } catch (error) {
      if (!childOwnsLease) lease?.release()
      throw error
    }
  }

  private readonly starting = new Map<string, PendingStart>()

  private async spawnLeased(
    config: NodeExternalAgentSpawnConfig,
    lease: DshProcessLease | undefined,
    transferLease: () => void
  ): Promise<string> {
    const requestedId = config.id
    if (this.processes.has(requestedId) || this.starting.has(requestedId)) {
      throw new Error(`Agent ${requestedId} is already running`)
    }
    const cancellation = new AbortController()
    let settle!: () => void
    this.starting.set(requestedId, {
      cancellation,
      settled: new Promise((resolve) => {
        settle = resolve
      }),
    })
    try {
      validateSandboxPolicyCeiling(config.sandboxPolicy, this.networkCeiling)
      // A personal launch reaches this host's own services on loopback, which
      // only a host that already grants full network lets a caller reach.
      if (
        readEngineLaunchProfile(config.env).kind === "personal" &&
        (this.networkCeiling.network ?? "full") !== "full"
      )
        throw new Error(
          "a personal launch needs loopback access this host's network policy does not grant"
        )
      // Scope 1: deduplicate redundant bridge verify() walks across the
      // synchronous pre-await admission & preparation burst. Seals immediately
      // before any `await` or child process creation.
      const { bridgeId, cwd, cleanup, stateIsolation, preparedConfig } =
        withNativeBridgeVerificationScope(() => {
          validateCommand(config, this.allowSmokeAgent, this.dataRoot)
          const resolvedBridgeId = registeredNativeBridgeId(config.command, config.args ?? [])
          validateNativeBridgeSandbox(resolvedBridgeId, config.sandboxPolicy?.network)
          const root = this.selectedWorkspaceRoot ?? this.workspacesRoot
          if (this.selectedWorkspaceRoot && fs.realpathSync(root) !== root) {
            throw new Error(`Selected workspace changed on disk: ${root}`)
          }
          const resolvedCwd = validateCwd(root, config.cwd)
          let nextConfig = config
          if (lease) {
            nextConfig = {
              ...nextConfig,
              env: this.managedDshEnvironment(resolvedCwd, nextConfig.env, lease),
            }
            this.validateDshWritableScope(resolvedCwd, nextConfig.env)
          }
          const gateway = prepareGatewayTask({ ...nextConfig, cwd: resolvedCwd })
          let prepared: ReturnType<typeof prepareMcpConfigFile>
          try {
            prepared = prepareMcpConfigFile(gateway.config)
          } catch (error) {
            gateway.cleanup()
            throw error
          }
          const release = () => {
            prepared.cleanup()
            gateway.cleanup()
          }
          nextConfig = prepared.config
          let isolation: StateIsolationPlan | null
          try {
            // Resolved before the launcher so the Kimi / Cline / Qoder rebasing
            // reads the isolated home from the config env.
            const helperRoot = registeredHermesProbeStateRoot(
              nextConfig.command,
              nextConfig.args ?? [],
              nextConfig.env,
              hostAgentStateDataDir(this.stateIsolationHost)
            )
            if (helperRoot) isolation = null
            else
              ({ config: nextConfig, plan: isolation } = applyStateIsolation(
                nextConfig,
                this.stateIsolationHost
              ))
          } catch (error) {
            release()
            throw error
          }
          return {
            bridgeId: resolvedBridgeId,
            cwd: resolvedCwd,
            cleanup: release,
            stateIsolation: isolation,
            preparedConfig: nextConfig,
          }
        })
      config = preparedConfig
      let launch: ExternalAgentLaunch
      let workspaceEnv: Record<string, string>
      try {
        // A caller-selected host resolver cannot remove a bridge's OS/network
        // boundary. The production launcher fails closed if its sandbox is absent.
        launch = await untilCancelled(
          cancellation.signal,
          bridgeId === "codebuff" || bridgeId === "hermes-probe" || bridgeId === "hermes-acp"
            ? defaultResolveLaunch(config, { stateIsolation })
            : this.resolveLaunch(config, { stateIsolation })
        )
        workspaceEnv = await untilCancelled(cancellation.signal, resolveWorkspacePortEnv(cwd))
        // Nothing awaits from here until the process is registered, so a stop
        // finds either this start to cancel or that process to signal.
        cancellation.signal.throwIfAborted()
      } catch (error) {
        cleanup()
        throw error
      }
      this.emit(CHANNEL.spawn, { agentId: config.id, status: "starting" })
      this.emit(CHANNEL.state, { agentId: config.id, state: "Starting" })
      // Scope 2: fresh post-await integrity re-verification shared only between
      // `buildExternalAgentChildEnv` and the pre-spawn `validateCommand` TOCTOU
      // check; sealed BEFORE `spawn()` creates any child/stdio AsyncResources.
      const mcpOverlay = mcpConfigOverlayOf(config)
      let env: NodeJS.ProcessEnv
      try {
        env = withNativeBridgeVerificationScope(() => {
          const nextEnv = buildExternalAgentChildEnv(process.env, config.env, {
            command: config.command,
            args: config.args,
            managedDsh: isDshLauncherInvocation(config.args ?? [], this.dataRoot),
            stateIsolation: stateIsolation && {
              root: stateIsolation.root,
              isolated: isIsolatedLaunch(config.env),
            },
          })
          // The isolated homes are host-resolved, so they are applied after the
          // user-input filter (which drops e.g. XDG_DATA_HOME from the request).
          if (stateIsolation) Object.assign(nextEnv, stateIsolation.env)
          // The key is a request to this host, never child input — not even when
          // this process inherited one.
          delete nextEnv[AGENT_STATE_KEY_ENV]
          Object.assign(nextEnv, launch.env)
          // The overlay root is host-resolved, so it is applied after the filter.
          if (mcpOverlay) nextEnv[mcpOverlay.rootEnv] = mcpOverlay.root
          // The launcher child (and the sandboxed exec it starts) resolves the agent
          // binary from PATH, so it must see the SAME enriched search path the
          // readiness probe used — otherwise a binary the probe found in a fallback
          // install root (Homebrew, ~/.cargo/bin, a native installer's dir) would be
          // reported present yet fail to spawn.
          nextEnv.PATH = resolveAgentSearchPath()
          Object.assign(nextEnv, workspaceEnv)
          nextEnv[AGENT_PROCESS_ENV] = agentProcessMark(requestedId)
          if (lease) {
            Object.assign(nextEnv, this.managedDshEnvironment(cwd, nextEnv, lease))
            this.validateDshWritableScope(cwd, nextEnv)
          } else {
            delete nextEnv.COGNIA_DSH_PROCESS_LEASE
            delete nextEnv.COGNIA_DSH_PROCESS_LEASE_NONCE
          }
          // Launch preparation can await filesystem/host work; repeat integrity
          // admission immediately before creating the child.
          validateCommand(config, this.allowSmokeAgent, this.dataRoot)
          return nextEnv
        })
      } catch (error) {
        cleanup()
        this.emit(CHANNEL.state, { agentId: config.id, state: "Error", message: String(error) })
        throw error
      }
      let child: ChildProcessWithoutNullStreams
      try {
        validateNativeBridgeSandbox(bridgeId, config.sandboxPolicy?.network)
        child = spawn(launch.command, launch.args, {
          cwd,
          env,
          stdio: ["pipe", "pipe", "pipe"],
          detached: process.platform !== "win32",
        })
      } catch (error) {
        cleanup()
        throw error
      }
      child.once("exit", () => lease?.release())
      // Kept for the life of the child: a signal that cannot be delivered is
      // reported here too, and an unheard `error` would end this host.
      child.on("error", () => {
        if (!child.pid) lease?.release()
      })
      transferLease()
      try {
        if (child.pid) lease?.updateChildPid(child.pid)
      } catch (error) {
        child.kill("SIGKILL")
        cleanup()
        throw error
      }
      const group = trackChildProcessGroup(child)
      const record: ProcessRecord = {
        child,
        group,
        exited: false,
        retired: new Promise((resolve) => {
          child.once("exit", (code, signal) => {
            record.exited = true
            // A crashed ACP leader can leave MCP descendants alive with its tokens.
            if (mcpOverlay) group.signal("SIGKILL")
            void this.retire(requestedId, record, cleanup, { code, signal }).then(resolve)
          })
        }),
      }
      this.processes.set(requestedId, record)
      try {
        await once(child, "spawn")
      } catch (error) {
        this.processes.delete(requestedId)
        cleanup()
        this.emit(CHANNEL.state, { agentId: requestedId, state: "Failed" })
        throw error
      }
      this.emit(CHANNEL.state, { agentId: requestedId, state: "Running" })
      // A child that closed its stdin fails the write, which `send` reports.
      child.stdin.on("error", () => {})
      if (config.framing === "raw") {
        child.stdout.on("data", (chunk: Buffer) => {
          this.emit(CHANNEL.stdoutRaw, { agentId: requestedId, data: chunk.toString("base64") })
        })
      } else {
        readline.createInterface({ input: child.stdout }).on("line", (data) => {
          this.emit(CHANNEL.stdout, { agentId: requestedId, data })
        })
      }
      // stderr stays line-framed regardless: it is diagnostic output only and
      // never participates in protocol parsing, so losing exotic separators in
      // a log line is harmless where losing them in a frame is not.
      readline.createInterface({ input: child.stderr }).on("line", (data) => {
        this.emit(CHANNEL.stderr, { agentId: requestedId, data })
      })
      return requestedId
    } finally {
      this.starting.delete(requestedId)
      settle()
    }
  }

  /**
   * Publish the end of a process. The id stays taken until its output is
   * drained, a stop has dealt with its whole group and its private files are
   * gone, so whoever sees the exit event may start the next one under it.
   */
  private async retire(
    agentId: string,
    record: ProcessRecord,
    cleanup: () => void,
    exit: { code: number | null; signal: NodeJS.Signals | null }
  ): Promise<void> {
    const { child } = record
    await new Promise<void>((resolve) => {
      const limit = setTimeout(resolve, OUTPUT_DRAIN_MS)
      child.once("close", () => {
        clearTimeout(limit)
        resolve()
      })
    })
    // Asked for while the process was ending, too: that stop is for the rest.
    await record.stop
    // Nothing a descendant still writes may arrive after the exit event.
    child.stdout.destroy()
    child.stderr.destroy()
    try {
      cleanup()
    } finally {
      this.processes.delete(agentId)
      this.emit(CHANNEL.state, { agentId, state: "Stopped" })
      this.emit(CHANNEL.exit, { agentId, code: exit.code ?? 0, signal: exit.signal })
    }
  }

  private validateDshWritableScope(
    cwd: string,
    env: Readonly<Record<string, string | undefined>> | undefined
  ): void {
    const roots = [cwd]
    if (env?.COGNIA_DSH_WORKSPACE !== undefined) roots.push(env.COGNIA_DSH_WORKSPACE)
    if (env?.COGNIA_DSH_ADDITIONAL_DIRECTORIES !== undefined) {
      const additional: unknown = JSON.parse(env.COGNIA_DSH_ADDITIONAL_DIRECTORIES)
      if (!Array.isArray(additional) || additional.some((root) => typeof root !== "string"))
        throw new Error("Managed DSH additional writable roots must be paths")
      roots.push(...additional)
    }
    assertDshWritableRoots(this.dataRoot, roots)
  }

  private managedDshEnvironment(
    cwd: string,
    env: Readonly<Record<string, string | undefined>> | undefined,
    lease: DshProcessLease
  ): Record<string, string> {
    const runtime = fs.realpathSync(runtimeHomeFor(this.dataRoot))
    const expected: Record<string, string> = {
      COGNIA_DSH_RUNTIME_HOME: runtime,
      DSH_HOME: path.join(runtime, "dsh-home"),
      COGNIA_DSH_SESSION_ROOT: path.join(runtime, "sessions"),
    }
    for (const [key, value] of Object.entries(expected)) {
      const supplied = env?.[key]
      if (supplied !== undefined) {
        const lexical = path.join(
          runtimeHomeFor(this.dataRoot),
          key === "DSH_HOME" ? "dsh-home" : key === "COGNIA_DSH_SESSION_ROOT" ? "sessions" : ""
        )
        if (
          !path.isAbsolute(supplied) ||
          (path.resolve(supplied) !== value && path.resolve(supplied) !== lexical)
        )
          throw new Error(`Invalid managed DeepSeek Harness ${key}`)
      }
      if (fs.existsSync(value) && fs.realpathSync(value) !== value)
        throw new Error(`Invalid managed DeepSeek Harness state symlink: ${key}`)
    }
    return {
      ...Object.fromEntries(
        Object.entries(env ?? {}).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string"
        )
      ),
      ...expected,
      HOME: runtime,
      COGNIA_DSH_WORKSPACE: env?.COGNIA_DSH_WORKSPACE ?? cwd,
      COGNIA_DSH_PROCESS_LEASE: lease.leaseId,
      COGNIA_DSH_PROCESS_LEASE_NONCE: lease.nonce,
    }
  }

  private async send(agentId: string, message: string): Promise<void> {
    const record = this.processes.get(agentId)
    if (!record || record.exited) throw new Error(`agent not running: ${agentId}`)
    await new Promise<void>((resolve, reject) => {
      record.child.stdin.write(message.endsWith("\n") ? message : `${message}\n`, (error) =>
        error ? reject(error) : resolve()
      )
    })
  }

  /** Stop a process and what it started, or the start that would create it. */
  private async kill(agentId: string): Promise<void> {
    const record = this.processes.get(agentId)
    if (!record) {
      const start = this.starting.get(agentId)
      if (!start) throw new Error(`agent not running: ${agentId}`)
      start.cancellation.abort(new Error(`Agent ${agentId} was stopped before it started`))
      await start.settled
      return
    }
    const gone = await (record.stop ??= this.stop(agentId, record))
    await (record.exited ? record.retired : this.starting.get(agentId)?.settled)
    if (!gone) {
      // A process that is still there can be stopped again.
      record.stop = undefined
      throw new Error(`agent ${agentId} left processes behind that could not be stopped`)
    }
  }

  private async stop(agentId: string, record: ProcessRecord): Promise<boolean> {
    const { child, group } = record
    const gone = (): boolean => {
      // Only a failed start that has not been reported yet has no pid.
      if (child.pid === undefined) return true
      if (!record.exited) return false
      // Windows has no group to observe; its tree kill is all that is known.
      if (process.platform === "win32" || !group.isLive()) return true
      return process.platform === "linux" && !linuxGroupIsRunning(child.pid)
    }
    const signalled = async (name: NodeJS.Signals, budgetMs: number): Promise<boolean> => {
      if (process.platform === "win32") killTree(child, name)
      else group.signal(name)
      const deadline = performance.now() + budgetMs
      for (let wait = 10; !gone(); wait = Math.min(wait * 2, 200)) {
        if (performance.now() >= deadline) return false
        await sleep(wait)
      }
      return true
    }
    this.emit(CHANNEL.state, { agentId, state: "Stopping" })
    return (
      (await signalled("SIGTERM", STOP_GRACE_MS)) || (await signalled("SIGKILL", STOP_CONFIRM_MS))
    )
  }
}

export async function commandExists(
  command: string,
  runtime: AgentPathRuntime = defaultAgentPathRuntime()
): Promise<boolean> {
  const trimmed = command.trim()
  if (!trimmed || trimmed.includes("/") || trimmed.includes("\\")) return false
  // Search the enriched set — process PATH plus the well-known install roots a
  // minimal (non-login-shell) environment omits — so an installed agent binary
  // is never reported missing merely because PATH was stripped. Mirrors the Rust
  // `command_resolver::check_command_exists`.
  const dirs = agentSearchDirs(runtime)
  const extensions =
    runtime.platform === "win32" ? (runtime.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";") : [""]
  return dirs.some((dir) =>
    extensions.some((extension) => {
      try {
        fs.accessSync(path.join(dir, `${trimmed}${extension}`), fs.constants.X_OK)
        return true
      } catch {
        return false
      }
    })
  )
}
