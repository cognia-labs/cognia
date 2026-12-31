/**
 * The native side of persistent processes (ADR-0277): what the desktop Host
 * records about them, and the commands that work on them.
 *
 * Only this Host's own processes are reachable. A desktop that drives a remote
 * Cognia, a paired browser and a phone have none.
 */

import { invoke } from "@tauri-apps/api/core"

import type {
  PersistentProcessErrorShape,
  PersistentProcessOutput,
  PersistentProcessReadOptions,
  PersistentProcessReason,
  PersistentProcessScope,
  PersistentProcessSnapshot,
  PersistentProcessStartOptions,
  PersistentProcessState,
  PluginPersistentProcessDef,
  PluginProcessAccessRule,
  PythonHostSettings,
} from "@cognia/plugin-contract/types/plugin/index"
import { PERSISTENT_PROCESS_REASONS } from "@cognia/plugin-contract/types/plugin/plugin-persistent-process"
import { canUseTauriInvoke } from "@/lib/native/utils"

/** Carries a {@link PersistentProcessRecord} after every change. */
export const PERSISTENT_PROCESS_EVENT = "plugin://persistent-process"

/** What a start was given, as far as it can be given again. */
export type RepeatableStartOptions = Pick<PersistentProcessStartOptions, "directory" | "params">

/** An instance as the Host stores it (`ProcessRecord` in `crates/cognia-jobs`). */
export interface PersistentProcessRecord {
  instanceId: string
  accountId: string
  /** The plugin. */
  ownerId: string
  declarationId: string
  scope: PersistentProcessScope
  /** The workspace directory, or the plugin's own one for the scope `app`. */
  root: string
  /** The value of `keyParam`. Empty without one. */
  key: string
  label: string
  /** The command line, for display. */
  command: string
  cwd: string
  declarationDigest: string
  optionsDigest: string
  options?: RepeatableStartOptions
  state: PersistentProcessState
  reason?: PersistentProcessReason
  detail?: string
  ports: Record<string, number>
  rules: { exposure: "loopback" | "network"; startTimeoutMs: number; stdin: "closed" | "open" }
  jobId?: string
  pid?: number
  startedAt: number
  readyAt?: number
  endedAt?: number
  exitCode?: number
  /** Bytes at the start of the output that can no longer be read. */
  outputOffset: number
  /** Set while the process waits for this Host to take it over. */
  releasedUntil?: number
  /** Grows with every change of the instance. */
  revision: number
  /** The Host could not store this state yet and keeps trying. */
  unsaved?: boolean
}

/** One argument of a start: text, or the number of a port that the Host assigns. */
export type PersistentProcessStartToken = { text: string } | { port: string; prefix: string }

export interface PersistentProcessStartRequest {
  declarationId: string
  root?: string
  directory?: string
  key: string
  program?: string
  args: PersistentProcessStartToken[]
  env: Record<string, string>
  optionsDigest: string
  /** Kept with the instance, for {@link PersistentProcessRecord.options}. */
  options: RepeatableStartOptions
  networkAcknowledged: boolean
}

export interface PersistentProcessApprovalState {
  approved: boolean
  /** The real path of the directory that the scope stands for. */
  root: string
  exposure: "loopback" | "network"
}

/** One agreement of the user to a start. */
export interface GivenProcessApproval {
  /** Null when the declaration has changed since. The next start asks again. */
  declarationId: string | null
  root: string
  approvedAt: number
}

export class PersistentProcessError extends Error implements PersistentProcessErrorShape {
  readonly name = "PersistentProcessError"
  readonly reason?: PersistentProcessReason

  constructor(reason: PersistentProcessReason | undefined, detail: string) {
    super(detail || reason || "The persistent process failed")
    if (reason) this.reason = reason
  }
}

/**
 * Why a process was refused. Also for an error that wraps the refusal, as the
 * failure of a plugin's tool does.
 */
export function processFailureReason(error: unknown): PersistentProcessReason | undefined {
  for (let at = error, depth = 0; at instanceof Error && depth < 5; at = at.cause, depth += 1) {
    if (at instanceof PersistentProcessError) return at.reason
  }
  // Out of a Python tool only the text comes back.
  const named = error instanceof Error && /\bHostCallError: ([a-z_]+): /.exec(error.message)?.[1]
  return PERSISTENT_PROCESS_REASONS.find((reason) => reason === named)
}

/** Every native error is `{ reason, detail }`. Anything else is no refusal. */
function toError(error: unknown): PersistentProcessError {
  if (error instanceof PersistentProcessError) return error
  if (error && typeof error === "object" && "detail" in error) {
    const { reason, detail } = error as {
      reason?: PersistentProcessReason | null
      detail: unknown
    }
    return new PersistentProcessError(reason ?? undefined, String(detail))
  }
  return new PersistentProcessError(undefined, error instanceof Error ? error.message : `${error}`)
}

async function call<T>(command: string, args: Record<string, unknown> = {}): Promise<T> {
  if (!canUseTauriInvoke()) {
    throw new PersistentProcessError(
      "not_supported",
      "Persistent processes run in the desktop app only"
    )
  }
  try {
    return await invoke<T>(`plugin_persistent_process_${command}`, args)
  } catch (error) {
    throw toError(error)
  }
}

let supported: Promise<boolean> | undefined

/** Whether this Host can run persistent processes. The answer never changes. */
export function persistentProcessesSupported(): Promise<boolean> {
  if (!canUseTauriInvoke()) return Promise.resolve(false)
  return (supported ??= call<boolean>("supported").catch(() => {
    supported = undefined
    return false
  }))
}

export function __resetPersistentProcessSupportForTesting(): void {
  supported = undefined
}

/**
 * Hand over what the plugin declares. Its processes from before go on when their
 * declaration is still the same. Returns the plugin's instances.
 */
export function declarePersistentProcesses(
  pluginId: string,
  declarations: readonly PluginPersistentProcessDef[],
  networkRules: readonly PluginProcessAccessRule[]
): Promise<PersistentProcessRecord[]> {
  return call("declare", { pluginId, declarations, networkRules })
}

export function readPersistentProcessApproval(
  pluginId: string,
  declarationId: string,
  root: string | undefined
): Promise<PersistentProcessApprovalState> {
  return call("approval", { pluginId, declarationId, root: root ?? null })
}

/** Only the approval dialog's answer may lead here. */
export function approvePersistentProcess(
  pluginId: string,
  declarationId: string,
  root: string | undefined
): Promise<void> {
  return call("approve", { pluginId, declarationId, root: root ?? null })
}

/** What the user has agreed to for this plugin, the latest first. */
export function listPersistentProcessApprovals(pluginId: string): Promise<GivenProcessApproval[]> {
  return call("approvals", { pluginId })
}

/** Forget what the user agreed to for this plugin. Its processes go on. */
export function withdrawPersistentProcessApprovals(pluginId: string): Promise<void> {
  return call("withdraw", { pluginId })
}

export function startNativePersistentProcess(
  pluginId: string,
  request: PersistentProcessStartRequest,
  pythonSettings?: PythonHostSettings
): Promise<PersistentProcessRecord> {
  return call("start", { pluginId, request, pythonSettings: pythonSettings ?? null })
}

/** `pluginId` limits a call to that plugin's own instances. The Host's own views leave it out. */
export function stopNativePersistentProcess(
  instanceId: string,
  pluginId?: string
): Promise<PersistentProcessRecord> {
  return call("stop", { pluginId: pluginId ?? null, instanceId })
}

export function listNativePersistentProcesses(
  pluginId?: string
): Promise<PersistentProcessRecord[]> {
  return call("list", { pluginId: pluginId ?? null })
}

/** The Host's own limit for one read. */
export const MAX_PERSISTENT_PROCESS_READ_BYTES = 256 * 1024

export function readPersistentProcessOutput(
  instanceId: string,
  options: PersistentProcessReadOptions = {},
  pluginId?: string
): Promise<PersistentProcessOutput> {
  const whole = (value: number | undefined, fallback: number) =>
    Number.isFinite(value) ? Math.max(0, Math.trunc(value as number)) : fallback
  return call("read_output", {
    pluginId: pluginId ?? null,
    instanceId,
    stream: options.stream ?? "log",
    fromOffset: whole(options.fromOffset, 0),
    maxBytes: Math.min(
      whole(options.maxBytes, MAX_PERSISTENT_PROCESS_READ_BYTES),
      MAX_PERSISTENT_PROCESS_READ_BYTES
    ),
    // The Host has a limit of its own.
    waitMs: whole(options.waitMs, 0),
  })
}

/** Resolves when the process has taken the text. Only its plugin writes to it. */
export function writePersistentProcessInput(
  pluginId: string,
  instanceId: string,
  text: string,
  end: boolean
): Promise<void> {
  return call("write", { pluginId, instanceId, text, end })
}

/**
 * Stop the plugin's processes, because it was disabled or updated. With `forget`
 * also drop their rows, their output and the user's agreements.
 */
export function releasePersistentProcesses(pluginId: string, forget: boolean): Promise<void> {
  return call("release", { pluginId, forget })
}

export function isLiveProcessState(state: PersistentProcessState): boolean {
  return state !== "stopped" && state !== "exited" && state !== "failed"
}

/** Whether its stop could not be proven: it may still run, and it keeps its place. */
export function isUnconfirmedStop(
  record: Pick<PersistentProcessRecord, "state" | "reason">
): boolean {
  return record.state === "failed" && record.reason === "stop_unconfirmed"
}

/** Whether there is something to stop. The Host tries an unconfirmed stop again. */
export function mayStopProcess(record: Pick<PersistentProcessRecord, "state" | "reason">): boolean {
  return isLiveProcessState(record.state) || isUnconfirmedStop(record)
}

/** The part of a record that a plugin sees. */
export function toPersistentProcessSnapshot(
  record: PersistentProcessRecord
): PersistentProcessSnapshot {
  return {
    instanceId: record.instanceId,
    declarationId: record.declarationId,
    scope: record.scope,
    ...(record.key ? { key: record.key } : {}),
    ...(record.scope === "workspace" ? { root: record.root } : {}),
    state: record.state,
    ...(record.reason ? { reason: record.reason } : {}),
    ...(record.detail ? { detail: record.detail } : {}),
    ports: { ...record.ports },
    exposure: record.rules.exposure,
    startedAt: record.startedAt,
    ...(record.readyAt !== undefined ? { readyAt: record.readyAt } : {}),
    ...(record.endedAt !== undefined ? { endedAt: record.endedAt } : {}),
    ...(record.exitCode !== undefined ? { exitCode: record.exitCode } : {}),
  }
}
