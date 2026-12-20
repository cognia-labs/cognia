/**
 * Isolated installer, verifier, and recovery manager for the DeepSeek Harness (DSH) runtime.
 *
 * Handles staging runtime artifacts, verifying dependency digests, managing
 * process leases, running health diagnostics, and recovering or removing
 * installed DSH runtime homes without modifying user projects.
 */

import { execFileSync, spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"

import type {
  DshDoctorReport,
  DshInstalledRuntimeFacts,
  DshRecoveryInfo,
  DshSlotInspection,
} from "@cognia/agent-dsh/install"
import {
  buildDshChannelManifest,
  doctorDshRuntime,
  DSH_REQUIRED_EXTRA_PACKAGES,
  DSH_REQUIRED_UPSTREAM_PACKAGES,
  DSH_UPSTREAM_VERSION,
  dshPlatformKey,
} from "@cognia/agent-dsh/install"
import type { DshProfileId, DshRuntimeChannel } from "@cognia/agent-dsh/channel"

import { createRuntimeHasher, hashHex } from "../crypto-hasher"

/** Files copied from `packages/agent-dsh/runtime/` into the runtime home. */
export const RUNTIME_ARTIFACTS = [
  "package.json",
  "launcher.mjs",
  "managed-plugins.mjs",
  "ops-worker",
  "ops-worker.json",
  "ops-worker.LICENSE",
  "host.root.yml",
  "host.sdk-readonly.yml",
  "host.sdk-workspace.yml",
  "host.acp.yml",
] as const

/** Source payloads coexist across build targets; installed names stay stable. */
export function runtimeArtifactSourceName(
  artifact: string,
  platform = `${process.platform}-${process.arch}`
): string {
  return artifact.startsWith("ops-worker")
    ? artifact.replace("ops-worker", `ops-worker-${platform}`)
    : artifact
}

/** Files whose bytes make up the composition digest, in a stable order. */
const COMPOSITION_DIGEST_FILES = [
  "launcher.mjs",
  "managed-plugins.mjs",
  "ops-worker",
  "ops-worker.json",
  "host.root.yml",
  "host.sdk-readonly.yml",
  "host.sdk-workspace.yml",
  "host.acp.yml",
] as const

export const CHANNEL_MANIFEST_FILE = "cognia-channel.json"
export {
  DSH_UPSTREAM_VERSION as UPSTREAM_VERSION,
  DSH_NODE_MAJOR_REQUIRED as NODE_MAJOR_REQUIRED,
  DSH_CONFORMANCE_SUITE_VERSION as CONFORMANCE_SUITE_VERSION,
} from "@cognia/agent-dsh/install"

/** Filesystem paths locating the DSH data root and staged runtime source artifacts. */
export interface DshInstallPaths {
  /** Cognia data root, e.g. `~/.cognia`. */
  dataRoot: string
  /** Source directory holding the artifacts (repo `packages/agent-dsh/runtime/`). */
  sourceDir: string
}

export function runtimeHomeFor(dataRoot: string): string {
  return path.join(dataRoot, "deepseek-harness")
}

export function dshHomeFor(dataRoot: string): string {
  // Inside the runtime home, which is what the launcher's containment check
  // requires. DSH's own default (~/.dsh) would be user-writable.
  return path.join(runtimeHomeFor(dataRoot), "dsh-home")
}

function sha256(data: string | Buffer): string {
  return hashHex("sha256", data)
}

/**
 * Digest over the composition and launcher bytes.
 *
 * Each file contributes its name and length as well as its content, so moving
 * bytes between two files cannot produce the same digest.
 */
export function computeCompositionDigest(dir: string): string {
  const hash = createRuntimeHasher("sha256")
  for (const name of COMPOSITION_DIGEST_FILES) {
    const content = fs.readFileSync(path.join(dir, name))
    hash.update(name).update("\0").update(String(content.length)).update("\0").update(content)
  }
  return hash.digest("hex")
}

export function computeLockfileDigest(runtimeHome: string): string {
  return sha256(fs.readFileSync(path.join(runtimeHome, "package-lock.json")))
}

/** Options for staging and installing a DSH runtime home. */
export interface InstallOptions extends DshInstallPaths {
  signal?: AbortSignal
  /** Emits progress lines. Never receives credential material. */
  onProgress?: (line: string) => void
  /** Overridable for tests; defaults to spawning real npm. */
  runNpmInstall?: (cwd: string, signal?: AbortSignal) => Promise<void>
  /** Overridable for tests; defaults to running `node launcher.mjs --self-check`. */
  verifyStagedStartup?: (stagingDir: string, signal?: AbortSignal) => Promise<void>
  /** Profile validated before activation; defaults to `cognia-sdk-readonly`. */
  profileId?: DshProfileId
  nodeVersion?: string
  platform?: string
}

/** Error thrown when DSH runtime installation or verification fails. */
export class DshInstallError extends Error {}

const INSTALL_READY_FILE = ".cognia-install.json"
const ROLLBACK_MARKER_FILE = ".cognia-rollback.json"
const SAFE_INSTALL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

interface OwnershipRecord {
  schemaVersion: 1 | 2
  pid: number
  operationId?: string
  processId?: string
  childPid?: number
  nonceDigest?: string
  bootId?: string
  retirementRequired?: boolean
  retired?: boolean
  legacyRecord?: string
}

function validBootId(value: unknown): value is string {
  return typeof value === "string" && SAFE_INSTALL_ID.test(value) && value === value.toLowerCase()
}

let cachedBootId: string | null = null

/** Only a kernel boot identifier may invalidate uncertain ownership. */
export function dshBootId(): string {
  if (cachedBootId !== null) return cachedBootId
  let value: string
  if (process.platform === "linux")
    value = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8")
  else if (process.platform === "darwin")
    value = execFileSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], { encoding: "utf8" })
  else throw new DshInstallError("DeepSeek Harness ownership requires a supported boot identity")
  const identity = value.trim().toLowerCase()
  if (!validBootId(identity)) throw new DshInstallError("Cannot verify system boot identity")
  cachedBootId = identity
  return identity
}

function ownedDirectory(dir: string): void {
  if (
    fs.existsSync(dir) &&
    (fs.lstatSync(dir).isSymbolicLink() || !fs.lstatSync(dir).isDirectory())
  ) {
    throw new DshInstallError(`Runtime control directory is not an owned directory: ${dir}`)
  }
  fs.mkdirSync(dir, { recursive: true })
}

export function dshControlRootFor(dataRoot: string): string {
  return path.join(dataRoot, ".deepseek-harness-control")
}

function canonicalDshPath(candidate: string): string {
  try {
    return fs.realpathSync(candidate)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    const absolute = path.resolve(candidate)
    const parent = path.dirname(absolute)
    if (parent === absolute) throw error
    return path.join(canonicalDshPath(parent), path.basename(absolute))
  }
}

/** Enforced before any resolver so native workspace-write cannot alter host authority. */
export function assertDshWritableRoots(dataRoot: string, roots: readonly string[]): void {
  const runtime = fs.realpathSync(runtimeHomeFor(dataRoot))
  const control = canonicalDshPath(dshControlRootFor(dataRoot))
  const data = canonicalDshPath(dataRoot)
  const state = [path.join(runtime, "dsh-home"), path.join(runtime, "sessions")]
  const inside = (candidate: string, parent: string) => {
    const relative = path.relative(parent, candidate)
    return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
  }
  for (const root of roots) {
    if (!path.isAbsolute(root))
      throw new DshInstallError("Managed DSH writable roots must be absolute")
    const canonical = canonicalDshPath(root)
    const reserved = path.relative(data, canonical).split(path.sep)[0]
    const overlapsInactiveCode =
      reserved === "deepseek-harness.previous" ||
      reserved === "deepseek-harness.staging" ||
      reserved.startsWith("deepseek-harness.staging-") ||
      reserved.startsWith("deepseek-harness.superseded-")
    const overlapsControl = inside(canonical, control) || inside(control, canonical)
    const overlapsRuntime = inside(canonical, runtime) || inside(runtime, canonical)
    if (
      overlapsControl ||
      overlapsInactiveCode ||
      (overlapsRuntime && !state.some((dir) => inside(canonical, dir)))
    ) {
      throw new DshInstallError(
        "Managed DeepSeek Harness writable roots overlap host control or runtime code"
      )
    }
  }
}

function controlDirectories(dataRoot: string) {
  const control = dshControlRootFor(dataRoot)
  ownedDirectory(control)
  const maintenance = path.join(control, "maintenance")
  const processes = path.join(control, "processes")
  ownedDirectory(maintenance)
  ownedDirectory(processes)
  return { maintenance, processes }
}

function publishRecord(file: string, record: OwnershipRecord, createOnly = false): void {
  const temporary = path.join(path.dirname(file), `${randomUUID()}.tmp`)
  try {
    fs.writeFileSync(temporary, JSON.stringify(record), { flag: "wx", mode: 0o600 })
    if (createOnly) {
      try {
        fs.linkSync(temporary, file)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      }
    } else fs.renameSync(temporary, file)
  } finally {
    fs.rmSync(temporary, { force: true })
  }
}

function pidIsLive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH"
  }
}

function validLegacyBinding(filename: string, legacyRecord: unknown): boolean {
  if (legacyRecord === undefined) return !filename.startsWith("legacy-")
  return (
    typeof legacyRecord === "string" &&
    legacyRecord.endsWith(".json") &&
    path.basename(legacyRecord) === legacyRecord &&
    filename === `legacy-${sha256(legacyRecord)}.json`
  )
}

function validateOwnershipRecord(
  record: OwnershipRecord,
  file: string,
  kind: "maintenance" | "processes"
): void {
  if (
    record?.schemaVersion !== (kind === "processes" ? 2 : 1) ||
    !Number.isSafeInteger(record.pid) ||
    record.pid <= 0 ||
    (kind === "maintenance" &&
      (typeof record.operationId !== "string" || !SAFE_INSTALL_ID.test(record.operationId))) ||
    (record.childPid !== undefined &&
      (!Number.isSafeInteger(record.childPid) || record.childPid <= 0)) ||
    (record.processId !== undefined && typeof record.processId !== "string") ||
    (record.nonceDigest !== undefined &&
      (typeof record.nonceDigest !== "string" || !/^[0-9a-f]{64}$/.test(record.nonceDigest))) ||
    (record.schemaVersion === 1 && record.legacyRecord !== undefined)
  )
    throw new Error("invalid ownership record")
  if (
    record.schemaVersion === 2 &&
    (!validBootId(record.bootId) ||
      record.retirementRequired !== true ||
      record.retired !== false ||
      !validLegacyBinding(path.basename(file), record.legacyRecord))
  )
    throw new Error("invalid retirement record")
}

function quarantineObservedProcess(dir: string, name: string, currentBoot: string): void {
  const shadow = path.join(dir, `legacy-${sha256(name)}.json`)
  publishRecord(
    shadow,
    {
      pid: process.pid,
      schemaVersion: 2,
      bootId: currentBoot,
      retirementRequired: true,
      retired: false,
      legacyRecord: name,
    },
    true
  )
  const metadata = fs.lstatSync(shadow)
  if (!metadata.isFile() || metadata.isSymbolicLink())
    throw new DshInstallError("Cannot establish quarantined runtime retirement")
  const quarantine = JSON.parse(fs.readFileSync(shadow, "utf8")) as OwnershipRecord
  validateOwnershipRecord(quarantine, shadow, "processes")
  if (
    quarantine.schemaVersion !== 2 ||
    quarantine.legacyRecord !== name ||
    !validBootId(quarantine.bootId)
  )
    throw new DshInstallError("Cannot establish quarantined runtime retirement")
}

function hasLiveOwner(dir: string, kind: "maintenance" | "processes", own?: string): boolean {
  const currentBoot = kind === "processes" ? dshBootId() : undefined
  for (const name of fs.readdirSync(dir)) {
    if (name.endsWith(".tmp")) continue
    const file = path.join(dir, name)
    if (file === own) continue
    let record: OwnershipRecord
    try {
      const stat = fs.lstatSync(file)
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("not a regular record")
      record = JSON.parse(fs.readFileSync(file, "utf8")) as OwnershipRecord
      validateOwnershipRecord(record, file, kind)
    } catch (error) {
      if (kind === "processes") quarantineObservedProcess(dir, name, currentBoot!)
      throw new DshInstallError(
        `Cannot establish runtime ownership from ${file}: ${(error as Error).message}`
      )
    }
    if (record.schemaVersion === 2) {
      if (record.bootId !== currentBoot) continue
      return true
    }
    if (pidIsLive(record.pid) || (record.childPid !== undefined && pidIsLive(record.childPid)))
      return true
  }
  return false
}

/** Active process lease guard preventing concurrent DSH runtime mutations. */
export interface DshProcessLease {
  readonly leaseId: string
  readonly nonce: string
  updateChildPid(childPid: number): void
  release(): void
}

/** Publish before checking maintenance, including the pending-launch interval. */
export function acquireDshProcessLease(dataRoot: string, processId?: string): DshProcessLease {
  const dirs = controlDirectories(dataRoot)
  const leaseId = randomUUID()
  const nonce = randomUUID()
  const file = path.join(dirs.processes, `${leaseId}.json`)
  const record: OwnershipRecord = {
    schemaVersion: 2,
    pid: process.pid,
    nonceDigest: sha256(nonce),
    bootId: dshBootId(),
    retirementRequired: true,
    retired: false,
    ...(processId ? { processId } : {}),
  }
  publishRecord(file, record)
  let released = false
  const release = () => {
    if (released) return
    if (record.childPid !== undefined) return
    fs.rmSync(file, { force: true })
    released = true
  }
  try {
    if (hasLiveOwner(dirs.maintenance, "maintenance"))
      throw new DshInstallError("Runtime maintenance is in progress")
  } catch (error) {
    release()
    throw error
  }
  return {
    leaseId,
    nonce,
    updateChildPid(childPid) {
      if (released || !Number.isSafeInteger(childPid) || childPid <= 0)
        throw new DshInstallError("Invalid runtime child lease")
      record.childPid = childPid
      publishRecord(file, record)
    },
    release,
  }
}

function acquireMaintenance(dataRoot: string): () => void {
  const dirs = controlDirectories(dataRoot)
  const operationId = randomUUID()
  const file = path.join(dirs.maintenance, `${operationId}.json`)
  publishRecord(file, { schemaVersion: 1, pid: process.pid, operationId })
  const release = () => fs.rmSync(file, { force: true })
  try {
    if (hasLiveOwner(dirs.maintenance, "maintenance", file))
      throw new DshInstallError("Runtime maintenance is already in progress")
    if (hasLiveOwner(dirs.processes, "processes"))
      throw new DshInstallError(
        "Runtime process leases remain active or retirement is unverified; restart the system before runtime maintenance if retirement cannot be proved"
      )
    return release
  } catch (error) {
    release()
    throw error
  }
}

function directoryHasEntries(dir: string): boolean {
  try {
    const stat = fs.lstatSync(dir)
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false
    return fs.readdirSync(dir).length > 0
  } catch {
    return false
  }
}

function isRollbackArchive(dir: string): boolean {
  const markerPath = path.join(dir, ROLLBACK_MARKER_FILE)
  try {
    const stat = fs.lstatSync(markerPath)
    if (!stat.isFile() || stat.isSymbolicLink()) return false
    const marker = JSON.parse(fs.readFileSync(markerPath, "utf8")) as {
      schemaVersion?: unknown
      channelId?: unknown
      upstreamVersion?: unknown
      lockfileDigest?: unknown
      compositionDigest?: unknown
    }
    if (
      marker.schemaVersion !== 1 ||
      typeof marker.channelId !== "string" ||
      !marker.channelId ||
      typeof marker.upstreamVersion !== "string" ||
      !marker.upstreamVersion ||
      typeof marker.lockfileDigest !== "string" ||
      !marker.lockfileDigest ||
      typeof marker.compositionDigest !== "string" ||
      !marker.compositionDigest
    ) {
      return false
    }
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, CHANNEL_MANIFEST_FILE), "utf8")) as {
      channelId?: unknown
      upstreamVersion?: unknown
      lockfileDigest?: unknown
      compositionDigest?: unknown
    }
    const lockfileDigest = computeLockfileDigest(dir)
    const compositionDigest = computeCompositionDigest(dir)
    return (
      manifest.channelId === marker.channelId &&
      manifest.upstreamVersion === marker.upstreamVersion &&
      manifest.lockfileDigest === marker.lockfileDigest &&
      manifest.compositionDigest === marker.compositionDigest &&
      marker.lockfileDigest === lockfileDigest &&
      marker.compositionDigest === compositionDigest
    )
  } catch {
    return false
  }
}

function writeRollbackMarker(dir: string): void {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, CHANNEL_MANIFEST_FILE), "utf8")) as {
      channelId?: unknown
      upstreamVersion?: unknown
    }
    if (typeof parsed.channelId !== "string" || typeof parsed.upstreamVersion !== "string") return
    const lockfileDigest = computeLockfileDigest(dir)
    const compositionDigest = computeCompositionDigest(dir)
    const markerPath = path.join(dir, ROLLBACK_MARKER_FILE)
    const tempPath = path.join(dir, `${ROLLBACK_MARKER_FILE}.${randomUUID()}.tmp`)
    try {
      fs.writeFileSync(
        tempPath,
        JSON.stringify({
          schemaVersion: 1,
          channelId: parsed.channelId,
          upstreamVersion: parsed.upstreamVersion,
          lockfileDigest,
          compositionDigest,
        }),
        { flag: "wx", mode: 0o600 }
      )
      fs.renameSync(tempPath, markerPath)
    } finally {
      if (fs.existsSync(tempPath)) fs.rmSync(tempPath, { force: true })
    }
  } catch {
    // Non-fatal; conflict checks fail closed if a verified marker could not be written.
  }
}

/**
 * Verify that `dir` holds `launcher.mjs`, every required pinned
 * `@deepseek-ai/*` package at `DSH_UPSTREAM_VERSION`, and the real
 * `@deepseek-ai/dsh/lib/bin.js` entrypoint inside `dir`.
 */
export function verifyDshRuntimeDependencies(
  dir: string
): { ok: true } | { ok: false; detail: string } {
  let canonicalRoot: string
  try {
    canonicalRoot = fs.realpathSync(dir)
  } catch (error) {
    return { ok: false, detail: `runtime directory unreadable: ${(error as Error).message}` }
  }
  const insideRoot = (candidate: string): boolean => {
    const rel = path.relative(canonicalRoot, candidate)
    return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
  }
  const launcherPath = path.join(dir, "launcher.mjs")
  try {
    const stat = fs.lstatSync(launcherPath)
    if (!stat.isFile() || stat.isSymbolicLink()) {
      return { ok: false, detail: "managed launcher.mjs must be a regular file" }
    }
  } catch {
    return { ok: false, detail: "managed launcher.mjs is missing" }
  }
  const scopeDir = path.join(dir, "node_modules", "@deepseek-ai")
  for (const pkgName of DSH_REQUIRED_UPSTREAM_PACKAGES) {
    const pkgJsonPath = path.join(scopeDir, pkgName, "package.json")
    try {
      const stat = fs.lstatSync(pkgJsonPath)
      if (!stat.isFile() || stat.isSymbolicLink()) {
        return {
          ok: false,
          detail: `required package @deepseek-ai/${pkgName}/package.json must be a regular file`,
        }
      }
      if (!insideRoot(fs.realpathSync(pkgJsonPath))) {
        return {
          ok: false,
          detail: `required package @deepseek-ai/${pkgName} escapes the managed runtime root`,
        }
      }
      const parsed = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8")) as { version?: unknown }
      if (parsed.version !== DSH_UPSTREAM_VERSION) {
        return {
          ok: false,
          detail: `package @deepseek-ai/${pkgName} has version '${String(parsed.version ?? "")}', expected '${DSH_UPSTREAM_VERSION}'`,
        }
      }
    } catch {
      return {
        ok: false,
        detail: `required package @deepseek-ai/${pkgName} is missing from node_modules`,
      }
    }
  }
  const binPath = path.join(scopeDir, "dsh", "lib", "bin.js")
  try {
    const stat = fs.lstatSync(binPath)
    if (!stat.isFile() || stat.isSymbolicLink()) {
      return {
        ok: false,
        detail: "required entrypoint @deepseek-ai/dsh/lib/bin.js must be a regular file",
      }
    }
    if (!insideRoot(fs.realpathSync(binPath))) {
      return {
        ok: false,
        detail: "required entrypoint @deepseek-ai/dsh/lib/bin.js escapes the managed runtime root",
      }
    }
  } catch {
    return { ok: false, detail: "required entrypoint @deepseek-ai/dsh/lib/bin.js is missing" }
  }
  for (const [pkgName, expectedVersion] of DSH_REQUIRED_EXTRA_PACKAGES) {
    const pkgJsonPath = path.join(dir, "node_modules", ...pkgName.split("/"), "package.json")
    try {
      const stat = fs.lstatSync(pkgJsonPath)
      if (!stat.isFile() || stat.isSymbolicLink()) {
        return {
          ok: false,
          detail: `required package ${pkgName}/package.json must be a regular file`,
        }
      }
      if (!insideRoot(fs.realpathSync(pkgJsonPath))) {
        return {
          ok: false,
          detail: `required package ${pkgName} escapes the managed runtime root`,
        }
      }
      const parsed = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8")) as { version?: unknown }
      if (parsed.version !== expectedVersion) {
        return {
          ok: false,
          detail: `package ${pkgName} has version '${String(parsed.version ?? "")}', expected '${expectedVersion}'`,
        }
      }
    } catch {
      return {
        ok: false,
        detail: `required package ${pkgName} is missing from node_modules`,
      }
    }
  }
  return { ok: true }
}

/**
 * Run `node launcher.mjs --self-check` in a scrubbed, credential-free
 * environment before activating a staged installation.
 */
async function defaultVerifyStagedStartup(stagingDir: string, signal?: AbortSignal): Promise<void> {
  const scrubbedEnv: NodeJS.ProcessEnv = { NODE_ENV: "production" }
  for (const key of ["PATH", "TMPDIR", "SYSTEMROOT", "WINDIR"]) {
    const value = process.env[key]
    if (value) scrubbedEnv[key] = value
  }
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(stagingDir, "launcher.mjs"), "--self-check"], {
      cwd: stagingDir,
      env: scrubbedEnv,
      signal,
      stdio: ["ignore", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try {
        child.kill("SIGKILL")
      } catch {
        // ignore
      }
      reject(new DshInstallError("Staged DeepSeek Harness launcher self-check timed out after 15s"))
    }, 15_000)
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString()
    })
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString()
    })
    child.on("error", (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(
        new DshInstallError(`Cannot launch staged DeepSeek Harness self-check: ${error.message}`)
      )
    })
    child.on("close", (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (code !== 0) {
        const detail = stderr.trim() || `exit ${String(code)}`
        reject(new DshInstallError(`Staged DeepSeek Harness launcher self-check failed: ${detail}`))
        return
      }
      try {
        const parsed = JSON.parse(stdout.trim()) as { ok?: unknown; version?: unknown }
        if (parsed.ok !== true || parsed.version !== DSH_UPSTREAM_VERSION) {
          reject(
            new DshInstallError(
              "Staged DeepSeek Harness launcher self-check returned an unexpected verdict"
            )
          )
          return
        }
        resolve()
      } catch (error) {
        reject(
          new DshInstallError(`Malformed launcher self-check output: ${(error as Error).message}`)
        )
      }
    })
  })
}

function inspectSlot(dir: string, checkRollbackMarker: boolean): DshSlotInspection {
  let exists = false
  try {
    const stat = fs.lstatSync(dir)
    exists = stat.isDirectory() && !stat.isSymbolicLink()
  } catch {
    exists = false
  }
  if (!exists) {
    return {
      exists: false,
      manifestValid: false,
      dependenciesReady: false,
      hasDurableData: false,
      ...(checkRollbackMarker ? { isRollbackArchive: false } : {}),
    }
  }
  const hasDurableData =
    directoryHasEntries(path.join(dir, "sessions")) ||
    directoryHasEntries(path.join(dir, "dsh-home"))
  let channelId: string | undefined
  let upstreamVersion: string | undefined
  let manifestValid = false
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, CHANNEL_MANIFEST_FILE), "utf8")) as {
      channelId?: unknown
      upstreamVersion?: unknown
    }
    if (typeof manifest.channelId === "string") channelId = manifest.channelId
    if (typeof manifest.upstreamVersion === "string") upstreamVersion = manifest.upstreamVersion
    const expected = buildDshChannelManifest({
      lockfileDigest: computeLockfileDigest(dir),
      compositionDigest: computeCompositionDigest(dir),
    })
    manifestValid = isDeepStrictEqual(manifest, expected)
  } catch {
    manifestValid = false
  }
  const deps = verifyDshRuntimeDependencies(dir)
  return {
    exists: true,
    ...(channelId ? { channelId } : {}),
    ...(upstreamVersion ? { upstreamVersion } : {}),
    manifestValid,
    dependenciesReady: deps.ok,
    hasDurableData,
    ...(checkRollbackMarker ? { isRollbackArchive: isRollbackArchive(dir) } : {}),
  }
}

/** Read-only inspection of `live` and `.previous` slots for rollback & crash recovery. */
export function inspectDshRecovery(dataRoot: string): DshRecoveryInfo {
  const live = inspectSlot(runtimeHomeFor(dataRoot), false)
  const previous = inspectSlot(`${runtimeHomeFor(dataRoot)}.previous`, true)
  const conflict = live.exists && previous.exists && previous.isRollbackArchive !== true
  const canRollback = previous.exists && previous.manifestValid && previous.dependenciesReady
  return { conflict, canRollback, live, previous }
}

function copyDurableTree(
  source: string,
  target: string,
  canonicalSourceRoot: string,
  canonicalTargetRoot: string
): void {
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const srcPath = path.join(source, entry.name)
    const dstPath = path.join(target, entry.name)
    if (entry.isSymbolicLink()) {
      const resolved = fs.realpathSync(srcPath)
      const relInSource = path.relative(canonicalSourceRoot, resolved)
      if (
        relInSource === ".." ||
        relInSource.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relInSource)
      ) {
        throw new DshInstallError(`Durable runtime link escapes its runtime: ${srcPath}`)
      }
      const rawLink = fs.readlinkSync(srcPath)
      // Rewrite internal absolute symlinks into relative links anchored inside
      // the target slot so upgrade/rollback never leaves cross-slot symlinks.
      const targetLink = path.isAbsolute(rawLink)
        ? path.relative(path.dirname(dstPath), path.join(canonicalTargetRoot, relInSource))
        : rawLink
      fs.symlinkSync(targetLink, dstPath)
    } else if (entry.isDirectory()) {
      fs.mkdirSync(dstPath)
      copyDurableTree(srcPath, dstPath, canonicalSourceRoot, canonicalTargetRoot)
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath)
    } else {
      throw new DshInstallError(`Unsupported durable runtime state entry: ${srcPath}`)
    }
  }
}

function copyDurableStateInto(sourceRoot: string, targetRoot: string): void {
  const canonicalSource = fs.realpathSync(sourceRoot)
  const canonicalTarget = fs.realpathSync(targetRoot)
  for (const name of ["sessions", "dsh-home"]) {
    const source = path.join(sourceRoot, name)
    if (!fs.existsSync(source)) continue
    validateDurableTree(source, sourceRoot)
    const target = path.join(canonicalTarget, name)
    fs.rmSync(target, { recursive: true, force: true })
    fs.mkdirSync(target)
    copyDurableTree(source, target, canonicalSource, canonicalTarget)
  }
}

function recoverPrevious(dataRoot: string): string | undefined {
  const home = runtimeHomeFor(dataRoot)
  const previous = `${home}.previous`
  if (!fs.existsSync(previous)) return undefined
  if (fs.lstatSync(previous).isSymbolicLink() || !fs.lstatSync(previous).isDirectory()) {
    throw new DshInstallError(`Previous runtime backup is not an owned directory: ${previous}`)
  }
  if (fs.existsSync(home)) {
    if (isRollbackArchive(previous)) {
      const superseded = `${home}.superseded-${randomUUID()}`
      fs.renameSync(previous, superseded)
      return superseded
    }
    throw new DshInstallError(
      `Runtime recovery requires inspection of both ${home} and ${previous}; neither was deleted`
    )
  }
  fs.rmSync(path.join(previous, ROLLBACK_MARKER_FILE), { force: true })
  fs.renameSync(previous, home)
  return undefined
}

/** Preserve internal links without importing files or authority from sibling trees. */
function validateDurableTree(dir: string, home: string, root = true): void {
  const stat = fs.lstatSync(dir)
  if (stat.isSymbolicLink()) {
    if (root) throw new DshInstallError(`Durable runtime root must not be a symlink: ${dir}`)
    const relative = path.relative(fs.realpathSync(home), fs.realpathSync(dir))
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new DshInstallError(`Durable runtime link escapes its runtime: ${dir}`)
    }
  } else if (stat.isDirectory()) {
    for (const name of fs.readdirSync(dir)) validateDurableTree(path.join(dir, name), home, false)
  } else if (root) {
    throw new DshInstallError(`Durable runtime root must be a directory: ${dir}`)
  }
}

/**
 * Install or reinstall the runtime.
 *
 * Atomic in the sense that matters: the new tree is built beside the live one
 * and swapped in only after `npm install` succeeds, so a failed install leaves
 * the previously certified runtime untouched.
 */
export async function installDshRuntime(options: InstallOptions): Promise<DshRuntimeChannel> {
  options.onProgress?.("Installing DeepSeek Harness packages…")
  const staged = await stageDshInstall(options)
  const channel = buildDshChannelManifest(staged)
  const preflight = doctorDshRuntime(
    channel,
    {
      lockfileDigest: staged.lockfileDigest,
      compositionDigest: staged.compositionDigest,
      nodeVersion: options.nodeVersion ?? process.version,
      platform: options.platform ?? dshPlatformKey(process.platform, process.arch),
      strayPatchPaths: [],
      hasNativeToolchain: hasNativeToolchain(),
      dependenciesReady: staged.dependenciesReady,
      startupCheckPassed: staged.startupCheckPassed,
    },
    options.profileId ?? "cognia-sdk-readonly"
  )
  if (options.signal?.aborted || !preflight.healthy) {
    fs.rmSync(`${runtimeHomeFor(options.dataRoot)}.staging-${staged.installId}`, {
      recursive: true,
      force: true,
    })
    options.signal?.throwIfAborted()
    throw new DshInstallError(
      `Staged DeepSeek Harness runtime failed usability check before activation: ${preflight.findings.map((finding) => `${finding.code} (${finding.detail})`).join("; ")}`
    )
  }
  finalizeDshInstall(options.dataRoot, `${JSON.stringify(channel, null, 2)}\n`, staged.installId)
  options.onProgress?.(`Installed channel ${channel.channelId}`)
  return channel
}

async function defaultNpmInstall(cwd: string, signal?: AbortSignal): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      "npm",
      [
        "install",
        // koffi is a hard dependency of dsh-fs-local but is imported only from a
        // Windows-only code path, so it is installed and never built. Skipping
        // scripts also removes an arbitrary-code-execution step from install.
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--package-lock-only=false",
      ],
      { cwd, signal, stdio: ["ignore", "ignore", "pipe"] }
    )
    let stderr = ""
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString()
    })
    child.on("error", reject)
    child.on("close", (code) => {
      if (code === 0) resolve()
      else reject(new Error(`npm exited ${code}: ${stderr.slice(-2000)}`))
    })
  })
}

/**
 * Paths under `DSH_HOME` that DSH would apply as user patch layers.
 *
 * These apply after every bundle layer and may run arbitrary JavaScript through
 * the `!!js` YAML tag, so their presence means the composition digest no longer
 * describes what will actually be mounted.
 */
export function findStrayPatchLayers(dshHome: string): string[] {
  const found: string[] = []
  const exists = (file: string) => {
    try {
      return fs.lstatSync(file)
    } catch {
      return undefined
    }
  }
  for (const name of ["cordis.patch.yml", ".env"]) {
    const candidate = path.join(dshHome, name)
    if (exists(candidate)) found.push(candidate)
  }
  const profilesDir = path.join(dshHome, "profiles")
  const profilesStat = exists(profilesDir)
  if (!profilesStat) return found
  if (!profilesStat.isDirectory() || profilesStat.isSymbolicLink()) return [...found, profilesDir]
  for (const entry of fs.readdirSync(profilesDir, { withFileTypes: true })) {
    // The official CLI installs a dependency lookup link alongside profiles.
    if (entry.name === "node_modules") continue
    const profileDir = path.join(profilesDir, entry.name)
    if (entry.isSymbolicLink()) {
      found.push(profileDir)
      continue
    }
    if (!entry.isDirectory()) continue
    for (const name of ["cordis.patch.yml", "package.json"]) {
      const candidate = path.join(profileDir, name)
      const stat = exists(candidate)
      if (!stat) continue
      let managed = false
      if (
        name === "package.json" &&
        stat.isFile() &&
        !stat.isSymbolicLink() &&
        ["cognia-sdk-readonly", "cognia-sdk-workspace", "cognia-acp"].includes(entry.name)
      ) {
        try {
          // Mirrors launcher.mjs managedProfileManifest; no dependencies or extra fields.
          managed = isDeepStrictEqual(JSON.parse(fs.readFileSync(candidate, "utf8")), {
            name: entry.name,
            private: true,
            type: "module",
            dsh: { profile: { bundles: ["@deepseek-ai/dsh-sdk-minimal"], patchReload: "startup" } },
          })
        } catch {
          managed = false
        }
      }
      if (!managed) found.push(candidate)
    }
  }
  return found.sort()
}

/** Whether a C/C++ toolchain is present, for profiles needing a node-pty build. */
export function hasNativeToolchain(): boolean {
  return ["cc", "gcc", "clang"].some((binary) =>
    (process.env.PATH ?? "")
      .split(path.delimiter)
      .some((dir) => dir && fs.existsSync(path.join(dir, binary)))
  )
}

/** Options for running health diagnostics on an installed DSH runtime. */
export interface DoctorOptions extends Pick<DshInstallPaths, "dataRoot"> {
  profileId: DshProfileId
  nodeVersion?: string
  platform?: string
}

/** Gather facts from disk and hand them to the pure verdict function. */
export function doctorInstalledDshRuntime(options: DoctorOptions): DshDoctorReport {
  const runtimeHome = runtimeHomeFor(options.dataRoot)
  const manifestPath = path.join(runtimeHome, CHANNEL_MANIFEST_FILE)
  const nodeVersion = options.nodeVersion ?? process.version
  const platform = options.platform ?? dshPlatformKey(process.platform, process.arch)
  const nativeToolchain = hasNativeToolchain()

  if (!fs.existsSync(manifestPath)) {
    // Still evaluate host-level prerequisites (platform, Node major, native
    // toolchain) so callers do not offer to install on an incompatible host.
    const baseline = buildDshChannelManifest({
      lockfileDigest: "0".repeat(64),
      compositionDigest: "0".repeat(64),
    })
    const hostPrereqs = doctorDshRuntime(
      baseline,
      {
        lockfileDigest: baseline.lockfileDigest,
        compositionDigest: baseline.compositionDigest,
        nodeVersion,
        platform,
        strayPatchPaths: [],
        hasNativeToolchain: nativeToolchain,
      },
      options.profileId
    ).findings.filter(
      (finding) =>
        finding.code === "platform-unsupported" ||
        finding.code === "node-version-unsupported" ||
        finding.code === "native-toolchain-missing"
    )
    return {
      healthy: false,
      findings: [
        {
          code: "channel-malformed",
          severity: "error",
          detail: "no runtime is installed",
        },
        ...hostPrereqs,
      ],
    }
  }

  let manifest: unknown
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"))
  } catch (error) {
    return {
      healthy: false,
      findings: [
        { code: "channel-malformed", severity: "error", detail: (error as Error).message },
      ],
    }
  }

  const deps = verifyDshRuntimeDependencies(runtimeHome)
  const facts: DshInstalledRuntimeFacts = {
    lockfileDigest: safe(() => computeLockfileDigest(runtimeHome)),
    compositionDigest: safe(() => computeCompositionDigest(runtimeHome)),
    nodeVersion,
    platform,
    strayPatchPaths: findStrayPatchLayers(path.join(runtimeHome, "dsh-home")),
    hasNativeToolchain: nativeToolchain,
    dependenciesReady: deps.ok,
    ...(deps.ok ? {} : { dependenciesDetail: deps.detail }),
  }
  return doctorDshRuntime(manifest, facts, options.profileId)
}

/** A missing or unreadable file yields a digest that cannot match, never a throw. */
function safe(compute: () => string): string {
  try {
    return compute()
  } catch {
    return "unreadable"
  }
}

/** Options for uninstalling the managed DSH runtime home. */
export interface RemoveOptions extends Pick<DshInstallPaths, "dataRoot"> {
  /** Sessions still using the runtime; removal is refused while any is live. */
  activeSessionCount?: number
  /** Keep `sessions/` and `dsh-home/` across uninstall (default `true`). Pass `false` to purge all local data. */
  preserveData?: boolean
}

export function removeDshRuntime(options: RemoveOptions): void {
  if ((options.activeSessionCount ?? 0) > 0) {
    throw new DshInstallError(
      `Refusing to remove the runtime while ${options.activeSessionCount} session(s) are still using it.`
    )
  }
  const preserveData = options.preserveData !== false
  const release = acquireMaintenance(options.dataRoot)
  try {
    const runtimeHome = runtimeHomeFor(options.dataRoot)
    const previous = `${runtimeHome}.previous`
    if (
      preserveData &&
      fs.existsSync(runtimeHome) &&
      fs.existsSync(previous) &&
      !isRollbackArchive(previous)
    ) {
      throw new DshInstallError(
        `Runtime recovery requires inspection of both ${runtimeHome} and ${previous}; run recovery before removing or pass --purge-data`
      )
    }

    fs.rmSync(`${runtimeHome}.staging`, { recursive: true, force: true })
    if (fs.existsSync(options.dataRoot)) {
      for (const name of fs.readdirSync(options.dataRoot)) {
        const stagingId = name.startsWith("deepseek-harness.staging-")
          ? name.slice("deepseek-harness.staging-".length)
          : name.startsWith("deepseek-harness.superseded-")
            ? name.slice("deepseek-harness.superseded-".length)
            : undefined
        if (stagingId && SAFE_INSTALL_ID.test(stagingId)) {
          fs.rmSync(path.join(options.dataRoot, name), { recursive: true, force: true })
        }
      }
    }

    if (!preserveData) {
      fs.rmSync(runtimeHome, { recursive: true, force: true })
      fs.rmSync(previous, { recursive: true, force: true })
      return
    }

    if (fs.existsSync(previous)) {
      if (!fs.existsSync(runtimeHome)) {
        const prevHasData =
          directoryHasEntries(path.join(previous, "sessions")) ||
          directoryHasEntries(path.join(previous, "dsh-home"))
        if (prevHasData) {
          fs.mkdirSync(runtimeHome, { recursive: true })
          copyDurableStateInto(previous, runtimeHome)
        }
      }
      fs.rmSync(previous, { recursive: true, force: true })
    }

    if (fs.existsSync(runtimeHome)) {
      if (fs.lstatSync(runtimeHome).isSymbolicLink() || !fs.lstatSync(runtimeHome).isDirectory()) {
        throw new DshInstallError(`Runtime home is not an owned directory: ${runtimeHome}`)
      }
      for (const entry of fs.readdirSync(runtimeHome)) {
        const entryPath = path.join(runtimeHome, entry)
        if (entry === "sessions" || entry === "dsh-home") {
          if (!directoryHasEntries(entryPath)) {
            fs.rmSync(entryPath, { recursive: true, force: true })
          }
          continue
        }
        fs.rmSync(entryPath, { recursive: true, force: true })
      }
      if (!directoryHasEntries(runtimeHome)) {
        fs.rmSync(runtimeHome, { recursive: true, force: true })
      }
    }
  } finally {
    release()
  }
}

/** Options for cleaning up interrupted or corrupted DSH install state. */
export interface RecoverOptions extends Pick<DshInstallPaths, "dataRoot"> {
  /** `"previous"` rolls back / restores `.previous`; `"live"` keeps verified live and clears `.previous`. */
  target: "previous" | "live"
  activeSessionCount?: number
}

export function recoverDshRuntime(options: RecoverOptions): void {
  if ((options.activeSessionCount ?? 0) > 0) {
    throw new DshInstallError(
      `Refusing to recover the runtime while ${options.activeSessionCount} session(s) are still using it.`
    )
  }
  const release = acquireMaintenance(options.dataRoot)
  try {
    const home = runtimeHomeFor(options.dataRoot)
    const previous = `${home}.previous`
    if (options.target === "previous") {
      if (!fs.existsSync(previous)) {
        throw new DshInstallError("No previous DeepSeek Harness runtime is available to restore.")
      }
      if (fs.lstatSync(previous).isSymbolicLink() || !fs.lstatSync(previous).isDirectory()) {
        throw new DshInstallError(`Previous runtime backup is not an owned directory: ${previous}`)
      }
      const prevSlot = inspectSlot(previous, true)
      if (!prevSlot.manifestValid || !prevSlot.dependenciesReady) {
        throw new DshInstallError(
          "Previous DeepSeek Harness runtime failed integrity verification; refusing to restore."
        )
      }
      const liveExists = fs.existsSync(home)
      const liveSlot = inspectSlot(home, false)
      if (liveExists) {
        if (fs.lstatSync(home).isSymbolicLink() || !fs.lstatSync(home).isDirectory()) {
          throw new DshInstallError(`Live runtime is not an owned directory: ${home}`)
        }
        if (liveSlot.hasDurableData) {
          copyDurableStateInto(home, previous)
        }
      }
      fs.rmSync(path.join(previous, ROLLBACK_MARKER_FILE), { force: true })
      const tempLive = liveExists ? `${home}.superseded-${randomUUID()}` : undefined
      if (tempLive) fs.renameSync(home, tempLive)
      try {
        fs.renameSync(previous, home)
      } catch (error) {
        if (tempLive && fs.existsSync(tempLive)) fs.renameSync(tempLive, home)
        throw new DshInstallError(`Cannot restore previous runtime: ${(error as Error).message}`)
      }
      if (tempLive) {
        if (liveSlot.manifestValid && liveSlot.dependenciesReady) {
          try {
            fs.renameSync(tempLive, previous)
            writeRollbackMarker(previous)
          } catch {
            fs.rmSync(tempLive, { recursive: true, force: true })
          }
        } else {
          fs.rmSync(tempLive, { recursive: true, force: true })
        }
      }
      return
    }
    if (options.target === "live") {
      if (!fs.existsSync(home)) {
        throw new DshInstallError("No live DeepSeek Harness runtime exists to keep.")
      }
      const liveSlot = inspectSlot(home, false)
      if (!liveSlot.manifestValid || !liveSlot.dependenciesReady) {
        throw new DshInstallError(
          "Live DeepSeek Harness runtime failed integrity verification; restore previous or reinstall."
        )
      }
      if (fs.existsSync(previous)) {
        if (fs.lstatSync(previous).isSymbolicLink() || !fs.lstatSync(previous).isDirectory()) {
          throw new DshInstallError(`Previous backup is not an owned directory: ${previous}`)
        }
        fs.rmSync(previous, { recursive: true, force: true })
      }
      return
    }
    throw new DshInstallError("Recovery target must be 'previous' or 'live'.")
  } finally {
    release()
  }
}

/** Relocated host data root, otherwise the CLI's `~/.cognia` convention. */
export function defaultDataRoot(): string {
  return process.env.COGNIA_DATA_DIR?.trim() || path.join(os.homedir(), ".cognia")
}

// ── Host surface shared with the Tauri commands ──────────────────────────────
//
// `dsh_runtime_facts` / `dsh_runtime_install` / `dsh_runtime_finalize` /
// `dsh_runtime_remove` exist in both hosts with the same shapes, so the
// renderer runs one flow everywhere and the verdict is always rendered by the
// shared `doctorDshRuntime()`.

/** SHA digests recorded for staged DSH runtime composition and lockfile verification. */
export interface DshInstallDigests {
  installId: string
  lockfileDigest: string
  compositionDigest: string
  dependenciesReady: boolean
  startupCheckPassed: boolean
}

/** Gather install facts; never throws, so a broken install stays diagnosable. */
export function gatherDshRuntimeFacts(dataRoot: string): {
  runtimeHome: string
  nodePath: string
  defaultWorkspace: string
  parentEnv: Record<string, string>
  manifestJson: string | null
  lockfileDigest: string
  compositionDigest: string
  nodeVersion: string
  platform: string
  strayPatchPaths: string[]
  hasNativeToolchain: boolean
  dependenciesReady: boolean
  dependenciesDetail?: string
  hasSessionsData: boolean
  hasDshHomeData: boolean
  recovery: DshRecoveryInfo
} {
  const home = runtimeHomeFor(dataRoot)
  let manifestJson: string | null = null
  try {
    manifestJson = fs.readFileSync(path.join(home, CHANNEL_MANIFEST_FILE), "utf8")
  } catch {
    manifestJson = null
  }
  const deps = manifestJson
    ? verifyDshRuntimeDependencies(home)
    : ({ ok: false, detail: "no runtime is installed" } as const)
  return {
    runtimeHome: home,
    nodePath: process.execPath,
    defaultWorkspace: process.cwd(),
    parentEnv: Object.fromEntries(
      ["PATH", "LANG", "LC_ALL", "TZ", "TMPDIR"].flatMap((key) =>
        process.env[key] ? [[key, process.env[key]!]] : []
      )
    ),
    manifestJson,
    // "unreadable" can never equal a certified digest, so the verdict function
    // reports a mismatch rather than the whole check throwing.
    lockfileDigest: safe(() => computeLockfileDigest(home)),
    compositionDigest: safe(() => computeCompositionDigest(home)),
    nodeVersion: process.version,
    platform: dshPlatformKey(process.platform, process.arch),
    strayPatchPaths: findStrayPatchLayers(dshHomeFor(dataRoot)),
    hasNativeToolchain: hasNativeToolchain(),
    dependenciesReady: deps.ok,
    ...(deps.ok ? {} : { dependenciesDetail: deps.detail }),
    hasSessionsData: directoryHasEntries(path.join(home, "sessions")),
    hasDshHomeData: directoryHasEntries(path.join(home, "dsh-home")),
    recovery: inspectDshRecovery(dataRoot),
  }
}

/**
 * Stage a runtime and install its dependencies, returning the digests.
 *
 * The live runtime is untouched until {@link finalizeDshInstall}.
 */
export async function stageDshInstall(options: InstallOptions): Promise<DshInstallDigests> {
  const { dataRoot, sourceDir, signal } = options
  signal?.throwIfAborted()
  const installId = randomUUID()
  const staging = `${runtimeHomeFor(dataRoot)}.staging-${installId}`

  for (const artifact of RUNTIME_ARTIFACTS) {
    if (!fs.existsSync(path.join(sourceDir, runtimeArtifactSourceName(artifact)))) {
      throw new DshInstallError(`Runtime artifact missing from source: ${artifact}`)
    }
  }

  const release = acquireMaintenance(dataRoot)
  try {
    // Check for crash conflict (unmarked `.previous` + live) before spending time installing.
    const home = runtimeHomeFor(dataRoot)
    const previous = `${home}.previous`
    if (fs.existsSync(previous) && fs.existsSync(home) && !isRollbackArchive(previous)) {
      throw new DshInstallError(
        `Runtime recovery requires inspection of both ${home} and ${previous}; neither was deleted`
      )
    }
    if (fs.existsSync(previous) && !fs.existsSync(home)) {
      fs.rmSync(path.join(previous, ROLLBACK_MARKER_FILE), { force: true })
      fs.renameSync(previous, home)
    }

    fs.mkdirSync(staging)
    for (const artifact of RUNTIME_ARTIFACTS) {
      fs.copyFileSync(
        path.join(sourceDir, runtimeArtifactSourceName(artifact)),
        path.join(staging, artifact)
      )
    }
    fs.mkdirSync(path.join(staging, "dsh-home"))
    await (options.runNpmInstall ?? defaultNpmInstall)(staging, signal)
    signal?.throwIfAborted()
    if (!fs.existsSync(path.join(staging, "package-lock.json"))) {
      throw new DshInstallError("npm install produced no package-lock.json; refusing to certify.")
    }
    const deps = verifyDshRuntimeDependencies(staging)
    if (!deps.ok) {
      throw new DshInstallError(
        `Staged DeepSeek Harness dependencies are incomplete; the previous runtime was left in place. ${deps.detail}`
      )
    }
    await (options.verifyStagedStartup ?? defaultVerifyStagedStartup)(staging, signal)
    signal?.throwIfAborted()
    const digests: DshInstallDigests = {
      installId,
      lockfileDigest: computeLockfileDigest(staging),
      compositionDigest: computeCompositionDigest(staging),
      dependenciesReady: true,
      startupCheckPassed: true,
    }
    fs.writeFileSync(
      path.join(staging, INSTALL_READY_FILE),
      JSON.stringify({ schemaVersion: 1, ...digests }),
      { flag: "wx" }
    )
    return digests
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true })
    signal?.throwIfAborted()
    if (error instanceof DshInstallError) throw error
    throw new DshInstallError(
      `npm install failed; the previous runtime was left in place. ${(error as Error).message}`
    )
  } finally {
    release()
  }
}

/** Write the renderer-built manifest and activate the staged runtime. */
export function finalizeDshInstall(
  dataRoot: string,
  manifestJson: string,
  installId: string
): void {
  if (!SAFE_INSTALL_ID.test(installId))
    throw new DshInstallError("Invalid runtime install identifier")
  const home = runtimeHomeFor(dataRoot)
  const staging = `${home}.staging-${installId}`
  const previous = `${home}.previous`
  const release = acquireMaintenance(dataRoot)
  let superseded: string | undefined
  try {
    superseded = recoverPrevious(dataRoot)
    if (!fs.existsSync(staging) || fs.lstatSync(staging).isSymbolicLink()) {
      throw new DshInstallError("No owned staged runtime to finalize.")
    }
    const ready = JSON.parse(fs.readFileSync(path.join(staging, INSTALL_READY_FILE), "utf8"))
    const manifest = JSON.parse(manifestJson)
    if (
      ready.schemaVersion !== 1 ||
      ready.installId !== installId ||
      ready.lockfileDigest !== computeLockfileDigest(staging) ||
      ready.compositionDigest !== computeCompositionDigest(staging) ||
      manifest.lockfileDigest !== ready.lockfileDigest ||
      manifest.compositionDigest !== ready.compositionDigest
    )
      throw new DshInstallError(
        "Staged runtime digests do not match its ready marker and channel manifest"
      )
    if (!isDeepStrictEqual(manifest, buildDshChannelManifest(ready)))
      throw new DshInstallError("Channel manifest does not match the current runtime certification")
    const deps = verifyDshRuntimeDependencies(staging)
    if (!deps.ok) {
      throw new DshInstallError(`Staged runtime dependencies are invalid: ${deps.detail}`)
    }
    if (fs.existsSync(home)) {
      copyDurableStateInto(home, staging)
    }
    fs.writeFileSync(path.join(staging, CHANNEL_MANIFEST_FILE), manifestJson)
    const archivedLiveIsRunnable =
      fs.existsSync(home) && fs.existsSync(path.join(home, CHANNEL_MANIFEST_FILE))
    if (fs.existsSync(home)) fs.renameSync(home, previous)
    try {
      fs.renameSync(staging, home)
    } catch (error) {
      if (fs.existsSync(previous)) fs.renameSync(previous, home)
      if (superseded && fs.existsSync(superseded) && !fs.existsSync(previous)) {
        fs.renameSync(superseded, previous)
      }
      throw error
    }
    if (archivedLiveIsRunnable && fs.existsSync(previous)) {
      writeRollbackMarker(previous)
    } else if (fs.existsSync(previous)) {
      fs.rmSync(previous, { recursive: true, force: true })
    }
    if (superseded && fs.existsSync(superseded)) {
      fs.rmSync(superseded, { recursive: true, force: true })
    }
  } catch (error) {
    if (superseded && fs.existsSync(superseded) && !fs.existsSync(previous)) {
      try {
        fs.renameSync(superseded, previous)
      } catch {
        // leave for manual inspection
      }
    }
    if (error instanceof DshInstallError) throw error
    throw new DshInstallError(`Cannot activate staged runtime: ${(error as Error).message}`)
  } finally {
    release()
  }
}
