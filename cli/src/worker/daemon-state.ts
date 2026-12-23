/**
 * On-disk state of a worker daemon profile: who owns it, what it is doing, how
 * it last ended, and what an operator asked of it.
 */

import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"

import { acquireWriterLease, hasLiveWriter, WriterBusyError } from "@/lib/db/sqlite-indexeddb"

import { readTextFileOrNull, writeAtomicFileSync } from "../util/fs"

/**
 * State lives under `<COGNIA_HOME>/worker/<profile>/`. A profile is one worker
 * device: `default` keeps its identity and workspaces directly under the home,
 * every other profile has its own, so two profiles never share a device and
 * push each other offline.
 *
 * Ownership is a kernel lock (the SQLite lease the durable stores use), never
 * the recorded pid: the kernel drops it when the owner dies, however it dies,
 * and a reused pid cannot hold it. The record is written by the lock's holder,
 * so while the lock is held the pid in it is the owner's.
 */
export interface DaemonPaths {
  root: string
  /** Default identity file of the profile's device. */
  deviceConfigFile: string
  /** Default Task Workspace data directory of the profile. */
  dataDir: string
  logFile: string
  /** Raw output of a detached daemon that died before or beneath its own log. */
  errorLogFile: string
  recordFile: string
  exitFile: string
  controlFile: string
}

/** What a running worker is doing. Only `ready` takes new work. */
export type WorkerPhase =
  | "starting"
  | "connecting"
  /** The socket is open; the Host has not opened the RPC session yet. */
  | "waiting_for_host"
  | "ready"
  | "reconnecting"
  | "draining"
  | "paused"

export interface WorkerFault {
  at: number
  message: string
}

export interface WorkerActivity {
  phase: WorkerPhase
  phaseSince: number
  /** Repositories this worker offered the Host on its last connection. */
  repositories?: number
  maxActiveTurns?: number
  activeTasks?: number
  readyAt?: number
  lastHostContactAt?: number
  nextAttemptAt?: number
  lastError?: WorkerFault
}

export interface DaemonRecord extends WorkerActivity {
  /** One run of the daemon process; log events and the exit record carry it. */
  instanceId: string
  pid: number
  profile: string
  startedAt: number
  version: string
  /** A login service relaunches this process when it exits. */
  supervised: boolean
}

export interface DaemonExit {
  instanceId: string
  startedAt: number
  /** Absent for a crash: nothing was left to write down when it happened. */
  endedAt?: number
  reason: "stopped" | "version_restart" | "failed" | "crashed"
  error?: string
  /** First time this run was ready for work. */
  readyAt?: number
}

export interface DaemonControl {
  paused: boolean
  /** Asks this one run to stop; a later run ignores it. */
  stopInstance?: string
}

const DEFAULT_PROFILE = "default"
const LEASE = "worker-daemon"
/** A status query takes the lock for an instant; a claim outwaits it. */
const CLAIM_ATTEMPTS = 10
const CLAIM_RETRY_MS = 25

/** Validate and normalize a worker daemon profile name, defaulting to `default`. */
export function normalizeProfile(profile: string | undefined): string {
  const value = profile?.trim() || DEFAULT_PROFILE
  // The profile becomes a directory name; anything path-like would let a
  // `--profile ../..` escape the CLI home.
  if (!/^[A-Za-z0-9._-]+$/.test(value) || value === "." || value === "..") {
    throw new Error("--profile may only contain letters, digits, dot, dash, and underscore")
  }
  return value
}

/** Resolve every path a profile owns. */
export function daemonPaths(home: string, profile: string | undefined): DaemonPaths {
  const normalized = normalizeProfile(profile)
  const root = path.join(home, "worker", normalized)
  const isDefault = normalized === DEFAULT_PROFILE
  return {
    root,
    deviceConfigFile: isDefault
      ? path.join(home, "worker-device.json")
      : path.join(root, "device.json"),
    dataDir: isDefault ? path.join(home, "worker-data") : path.join(root, "data"),
    logFile: path.join(root, "daemon.log"),
    errorLogFile: path.join(root, "daemon.err.log"),
    recordFile: path.join(root, "daemon.json"),
    exitFile: path.join(root, "last-exit.json"),
    controlFile: path.join(root, "control.json"),
  }
}

async function claim(root: string, name: `worker-${string}`): Promise<(() => void) | null> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return acquireWriterLease(root, name)
    } catch (error) {
      if (!(error instanceof WriterBusyError)) throw error
      if (attempt === CLAIM_ATTEMPTS) return null
      await new Promise((resolve) => setTimeout(resolve, CLAIM_RETRY_MS))
    }
  }
}

/** Become the only daemon of a profile, or learn (null) that one already runs. */
export function claimProfile(paths: DaemonPaths): Promise<(() => void) | null> {
  return claim(paths.root, LEASE)
}

/** Whether a live process owns the profile. */
export function profileIsOwned(paths: DaemonPaths): boolean {
  return hasLiveWriter(paths.root, LEASE)
}

/**
 * Become the only process connecting with a device identity. The Host keeps one
 * connection per device, so a second one would only push the first offline.
 */
export async function claimDevice(deviceConfigPath: string): Promise<() => void> {
  if (!fs.existsSync(deviceConfigPath)) {
    throw new Error(
      `no worker device is enrolled at ${deviceConfigPath}; run \`cognia-agent worker enroll\` first`
    )
  }
  const real = fs.realpathSync(deviceConfigPath)
  const key = createHash("sha256").update(path.basename(real)).digest("hex").slice(0, 16)
  const release = await claim(path.dirname(real), `worker-device-${key}`)
  if (!release) {
    throw new Error(
      `another worker process is already connected with ${deviceConfigPath}; ` +
        "enroll a separate device with `worker enroll --profile <name>`"
    )
  }
  return release
}

/** A record cut short by a kill reads as absent instead of failing every command. */
function readJson<T>(file: string): T | null {
  const raw = readTextFileOrNull(file)
  if (raw === null) return null
  try {
    const value: unknown = JSON.parse(raw)
    return value !== null && typeof value === "object" ? (value as T) : null
  } catch {
    return null
  }
}

function writeJson(file: string, value: unknown): void {
  writeAtomicFileSync(file, `${JSON.stringify(value, null, 2)}\n`)
}

export function readRecord(paths: DaemonPaths): DaemonRecord | null {
  const record = readJson<DaemonRecord>(paths.recordFile)
  return record && Number.isInteger(record.pid) ? record : null
}

export function writeRecord(paths: DaemonPaths, record: DaemonRecord): void {
  writeJson(paths.recordFile, record)
}

export function readExit(paths: DaemonPaths): DaemonExit | null {
  return readJson<DaemonExit>(paths.exitFile)
}

/** Replace the live record with how the run ended. Call it while owning the profile. */
export function recordExit(paths: DaemonPaths, exit: DaemonExit): void {
  writeJson(paths.exitFile, exit)
  fs.rmSync(paths.recordFile, { force: true })
}

/** A record without an owner is a run that died before it could write its exit. */
export function crashOf(record: DaemonRecord): DaemonExit {
  return {
    instanceId: record.instanceId,
    startedAt: record.startedAt,
    reason: "crashed",
    ...(record.readyAt ? { readyAt: record.readyAt } : {}),
    ...(record.lastError ? { error: record.lastError.message } : {}),
  }
}

export function readControl(paths: DaemonPaths): DaemonControl {
  const control = readJson<DaemonControl>(paths.controlFile)
  return {
    paused: control?.paused === true,
    ...(control?.stopInstance ? { stopInstance: control.stopInstance } : {}),
  }
}

export function writeControl(paths: DaemonPaths, control: DaemonControl): void {
  fs.mkdirSync(paths.root, { recursive: true, mode: 0o700 })
  writeJson(paths.controlFile, control)
}

/** Call `onChange` whenever an operator rewrites the control file. */
export function watchControl(
  paths: DaemonPaths,
  onChange: (control: DaemonControl) => void
): () => void {
  // The file is replaced by rename, so the directory is what can be watched.
  const watcher = fs.watch(paths.root, (_event, name) => {
    if (name === null || name === path.basename(paths.controlFile)) onChange(readControl(paths))
  })
  return () => watcher.close()
}
