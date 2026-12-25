/**
 * Package changes requested by a paired device or remote API caller for a Host
 * to apply locally (ADR-0258).
 *
 * The companion RPC handlers for these commands used to swap the package in Rust
 * and only then tell anyone: a headless Node backend reconciled afterwards by
 * enabling the plugin whatever state it had been in, and a desktop Host kept
 * running the old runtime over the new files until its next reload. Now the
 * Rust handler forwards a device's request to the Host's own TypeScript (the
 * `desktop-write-source` bridge, installed in the desktop renderer and in the
 * headless Node backend), which runs it through the one replacement every environment
 * shares (`replace-package.ts`): stop the runtime, commit natively, register
 * the manifest on disk, and bring the plugin back to the state it was in, a
 * disabled one staying stopped.
 *
 * The native half is reached as the Host itself: the desktop through its Tauri
 * command, the headless Node backend through its service transport, which the Rust handler runs
 * natively because the caller is the service principal.
 *
 * Identity is checked before the package is touched. A staged update commits
 * only at the version the caller reviewed (`expectedVersion`, checked again
 * in Rust against the staged manifest); a manifest install only under the id
 * it names; a GitHub install is staged first so the plugin it turns out to be
 * is known, and stopped, before it lands.
 *
 * A successful answer means applied: the package is on disk and the plugin is
 * back in its state. A failure after the commit answers
 * `plugin_restart_required:` with the new package kept and the plugin stopped.
 * A GitHub install keeps its package that way only once its transaction is
 * confirmed (`plugin_finalize_staged_update`); one that cannot be confirmed
 * is rolled back, and one that can be neither confirmed nor rolled back
 * answers `plugin_restart_required:` with the plugin stopped, because the
 * Host's next start restores the previous package.
 *
 * The caller may name a replacement with `execution: { id }` and cancel it by
 * sending the same command again with `execution: { id, cancel: true }`, the
 * convention plugin calls already use (`cancellable-invoke.ts`). The cancel is
 * honoured until the native commit is sent: the change then answers
 * `plugin_change_cancelled:` with the old package in place, its runtime back,
 * and anything this Host staged for it discarded. A cancel that comes later
 * changes nothing, and the change answers what became of it. An uninstall
 * replaces no package and takes no `execution`.
 */

import { z } from "zod"

import { isHeadlessHost } from "@/lib/platform/detect"
import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"

import { runsRendererCode } from "../core/plugins-policy-storage"
import type { recordGithubInstall } from "../origin/github-install-record"
import { PluginInstallCancelledError, throwIfInstallCancelled } from "./install-cancellation"
import {
  packageOwnerOf,
  PluginPackageUnsettledError,
  replacePluginPackage,
  type PackageReplacementOwner,
} from "./replace-package"
import type { RuntimeResumeState } from "./runtime-state"

export const HOST_PACKAGE_COMMANDS = [
  "plugin_install",
  "plugin_install_from_github",
  "plugin_uninstall",
  "plugin_commit_staged_update",
  "plugin_backup_restore",
] as const

export type HostPackageCommand = (typeof HOST_PACKAGE_COMMANDS)[number]

export function isHostPackageCommand(command: string): command is HostPackageCommand {
  return (HOST_PACKAGE_COMMANDS as readonly string[]).includes(command)
}

const pluginIdSchema = z.string().min(1).max(200)

/** Names one change, so that its caller can cancel it. */
const executionSchema = z
  .object({ id: z.string().min(1).max(200), cancel: z.boolean().optional() })
  .strict()
  .optional()

const requestSchemas = {
  plugin_install: z
    .object({
      pluginId: pluginIdSchema,
      source: z.string().min(1),
      payload: z.object({ manifestJson: z.string().min(1) }).strict(),
      execution: executionSchema,
    })
    .strict(),
  plugin_install_from_github: z
    .object({
      repo: z.string().min(1),
      gitRef: z.string().nullish(),
      subdir: z.string().nullish(),
      // The manifest and entry files made for a plugin of another ecosystem.
      generatedFiles: z.record(z.string(), z.string()).nullish(),
      // The person was told that this plugin runs unsandboxed JavaScript here
      // and trusts it to (ADR 0013).
      trustFrontend: z.boolean().nullish(),
      deferCommit: z.boolean().nullish(),
      execution: executionSchema,
    })
    .strict(),
  plugin_uninstall: z
    .object({ pluginId: pluginIdSchema, purgeData: z.boolean().nullish() })
    .strict(),
  plugin_commit_staged_update: z
    .object({
      pluginId: pluginIdSchema,
      transactionId: z.string().uuid(),
      expectedVersion: z.string().min(1),
      execution: executionSchema,
    })
    .strict(),
  plugin_backup_restore: z
    .object({
      pluginId: pluginIdSchema,
      backupId: z.string().min(1),
      execution: executionSchema,
    })
    .strict(),
} satisfies Record<HostPackageCommand, z.ZodType>

/** Thrown with a stable code prefix that the Rust handler and caller read. */
export class HostPackageChangeError extends Error {
  constructor(
    readonly code:
      | "plugin_change_malformed"
      | "plugin_change_cancelled"
      | "plugin_identity_mismatch"
      | "plugin_restart_required",
    detail: string,
    options?: { cause?: unknown }
  ) {
    super(`${code}: ${detail}`, options)
    this.name = "HostPackageChangeError"
  }
}

/** The plugin manager, as far as these commands use it. `PluginManager` satisfies it. */
export type HostPackageManager = Parameters<typeof packageOwnerOf>[0] & {
  isFrontendTrusted(pluginId: string): boolean
  setFrontendTrust(pluginId: string, next: boolean): Promise<void>
}

export interface HostPackageChangeDeps {
  manager: HostPackageManager
  /** Run the native command as this Host. */
  native: <T>(command: string, args: Record<string, unknown>) => Promise<T>
  /** Make the manager hold the manifest now on disk for `pluginId`. */
  register: (pluginId: string) => Promise<void>
  /**
   * Uninstall through the one host uninstall path (`uninstallPluginForHost`),
   * which removes the row, origin and scheduled tasks and records the sync
   * tombstone after the package. `removePackage` removes a package the
   * runtime never registered. `purgeData` also deletes what the plugin stored.
   */
  uninstall: (
    pluginId: string,
    removePackage: () => Promise<void>,
    purgeData: boolean
  ) => Promise<void>
  /** Write down where a committed GitHub install came from, so it can be updated. */
  recordGithubInstall?: typeof recordGithubInstall
  /**
   * Tell the headless Node backend's reconciler that the `plugin://runtime-changed`
   * event this change publishes is already applied. Returns a cancel for a
   * native call that failed (and so published nothing).
   */
  expectRuntimeEvent?: (pluginId: string) => () => void
}

// ── Events this Host applied itself ─────────────────────────────────────────

/** How long an expected event is waited for before a later one is treated as foreign. */
const EXPECTED_EVENT_TTL_MS = 5 * 60_000
const expectedEvents = new Map<string, number[]>()

function pruneExpected(pluginId: string, now: number): number[] {
  const live = (expectedEvents.get(pluginId) ?? []).filter((deadline) => deadline > now)
  if (live.length > 0) expectedEvents.set(pluginId, live)
  else expectedEvents.delete(pluginId)
  return live
}

/** Record that this Host will publish one runtime-changed event for `pluginId` that it already applied. */
export function expectRuntimeEvent(pluginId: string, now = Date.now()): () => void {
  const deadline = now + EXPECTED_EVENT_TTL_MS
  expectedEvents.set(pluginId, [...pruneExpected(pluginId, now), deadline])
  return () => {
    const live = expectedEvents.get(pluginId) ?? []
    const index = live.indexOf(deadline)
    if (index >= 0) live.splice(index, 1)
    if (live.length === 0) expectedEvents.delete(pluginId)
  }
}

/** Consume one expected event: true when this Host already applied the change it reports. */
export function takeExpectedRuntimeEvent(pluginId: string, now = Date.now()): boolean {
  const live = pruneExpected(pluginId, now)
  if (live.length === 0) return false
  live.shift()
  if (live.length === 0) expectedEvents.delete(pluginId)
  return true
}

/** @internal */
export function __resetExpectedRuntimeEventsForTests(): void {
  expectedEvents.clear()
}

// ── Cancelling a change its caller named ────────────────────────────────────

/**
 * How long a cancel waits for a change that has not started yet: the two are
 * separate requests, so nothing orders their arrival.
 */
const EARLY_CANCEL_TTL_MS = 30_000
/** Most cancels remembered at once; the oldest goes first. */
const MAX_EARLY_CANCELS = 256
const runningChanges = new Map<string, AbortController>()
/** Cancels that found no running change, by the time they are forgotten. */
const earlyCancels = new Map<string, number>()

function cancelChange(key: string): void {
  const running = runningChanges.get(key)
  if (running) {
    running.abort()
    return
  }
  const now = Date.now()
  for (const [early, deadline] of earlyCancels) if (deadline <= now) earlyCancels.delete(early)
  while (earlyCancels.size >= MAX_EARLY_CANCELS)
    earlyCancels.delete(earlyCancels.keys().next().value!)
  earlyCancels.set(key, now + EARLY_CANCEL_TTL_MS)
}

/** Run `change` with the signal a cancel naming `key` aborts. */
async function runCancellable<T>(
  key: string,
  change: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  if (runningChanges.has(key)) {
    throw new HostPackageChangeError(
      "plugin_change_malformed",
      "execution.id already names a running change"
    )
  }
  const controller = new AbortController()
  if ((earlyCancels.get(key) ?? 0) > Date.now()) controller.abort()
  earlyCancels.delete(key)
  runningChanges.set(key, controller)
  try {
    return await change(controller.signal)
  } finally {
    runningChanges.delete(key)
  }
}

/** @internal */
export function __resetPackageChangeCancelsForTests(): void {
  runningChanges.clear()
  earlyCancels.clear()
}

// ── Registration on a headless Host ─────────────────────────────────────────

let headlessRegistration: ((pluginId: string) => Promise<void>) | undefined

/**
 * The headless Node backend discovers disk plugins in Node (`cli/src/plugin/host.ts`),
 * which this module cannot import; its plugin runtime provides the lookup.
 */
export function provideHeadlessPackageRegistration(
  register: (pluginId: string) => Promise<void>
): () => void {
  headlessRegistration = register
  return () => {
    if (headlessRegistration === register) headlessRegistration = undefined
  }
}

/** This Host's manager, native commands, and registration for the desktop or headless Node backend. */
export async function hostPackageChangeDeps(): Promise<HostPackageChangeDeps> {
  const [{ getPluginManager }, { isTauri }] = await Promise.all([
    import("@/lib/plugin/core/manager"),
    import("@/lib/tauri"),
  ])
  const manager = getPluginManager()
  const recordInstall: HostPackageChangeDeps["recordGithubInstall"] = async (...args) => {
    const { recordGithubInstall } = await import("../origin/github-install-record")
    await recordGithubInstall(...args)
  }
  const uninstall: HostPackageChangeDeps["uninstall"] = async (
    pluginId,
    removePackage,
    purgeData
  ) => {
    const { uninstallPluginForHost } = await import("./uninstall-plugin")
    await uninstallPluginForHost(pluginId, {
      removeUnregisteredPackage: removePackage,
      ...(purgeData ? { cascade: true } : {}),
    })
  }
  if (isTauri()) {
    const { invoke } = await import("@tauri-apps/api/core")
    return {
      manager,
      native: (command, args) => invoke(command, args),
      register: async (pluginId) => {
        const discovered = await manager.scanPlugins()
        if (!discovered.some((entry) => entry.manifest.id === pluginId)) {
          throw new Error(`plugin_not_discovered: ${pluginId} is on disk but discovery refused it`)
        }
      },
      uninstall,
      recordGithubInstall: recordInstall,
    }
  }
  if (isHeadlessHost()) {
    const { transport } = await import("@/lib/tauri")
    return {
      manager,
      native: (command, args) => transport.call(command, args),
      register: async (pluginId) => {
        if (!headlessRegistration) throw new Error("headless plugin runtime has not started")
        await headlessRegistration(pluginId)
      },
      uninstall,
      recordGithubInstall: recordInstall,
      expectRuntimeEvent,
    }
  }
  throw new Error("headless_host: only a desktop or headless host changes plugin packages")
}

// ── The commands ────────────────────────────────────────────────────────────

const REASON = "host-package-change"

function strip(raw: unknown): Record<string, unknown> {
  const {
    adminLease: _lease,
    admin_lease: _leaseSnake,
    callerDeviceId: _caller,
    ...rest
  } = (raw ?? {}) as Record<string, unknown>
  return rest
}

function parse<C extends HostPackageCommand>(
  command: C,
  raw: unknown
): z.infer<(typeof requestSchemas)[C]> {
  const parsed = requestSchemas[command].safeParse(strip(raw))
  if (!parsed.success) {
    throw new HostPackageChangeError(
      "plugin_change_malformed",
      `${command}: ${parsed.error.issues.map((issue) => `${issue.path.join(".")} ${issue.message}`).join("; ")}`
    )
  }
  return parsed.data as z.infer<(typeof requestSchemas)[C]>
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Commit natively with the runtime stopped, then bring the plugin back.
 *
 * `commit` calls `landed` once its native change is on disk (and its
 * runtime-changed event published) even if a later step of the commit fails;
 * a commit that resolves has landed.
 */
async function replace<T>(
  owner: PackageReplacementOwner,
  deps: HostPackageChangeDeps,
  pluginId: string,
  commit: (landed: () => void) => Promise<T>,
  signal: AbortSignal | undefined,
  // A device installing a plugin on its Host means it to run, as the
  // headless reconcile always did; a disabled intent still wins.
  whenNew: RuntimeResumeState = "enabled"
): Promise<{ result: T; runtime: RuntimeResumeState }> {
  let cancelExpectation: (() => void) | undefined
  let committed = false
  throwIfInstallCancelled(signal)
  try {
    return await replacePluginPackage(owner, {
      pluginId,
      commit: async () => {
        throwIfInstallCancelled(signal)
        cancelExpectation = deps.expectRuntimeEvent?.(pluginId)
        let landed = false
        try {
          const result = await commit(() => {
            landed = true
          })
          committed = true
          return result
        } catch (error) {
          // A change that landed published its event: this Host still
          // applies it, so the reconciler must not apply it a second time.
          if (!landed) cancelExpectation?.()
          throw error
        }
      },
      register: () => deps.register(pluginId),
      whenNew,
      reason: REASON,
    })
  } catch (error) {
    // The runtime was left stopped; a restart settles the package.
    if (error instanceof PluginPackageUnsettledError) {
      throw new HostPackageChangeError("plugin_restart_required", error.message, { cause: error })
    }
    if (!committed) throw error
    // The new package stays; the replacement left its runtime stopped.
    throw new HostPackageChangeError(
      "plugin_restart_required",
      `${pluginId}: the package was replaced but could not be started: ${messageOf(error)}`,
      { cause: error }
    )
  }
}

interface StagedGithubInstall {
  manifest: PluginManifest
  transactionId?: string | null
  readme?: string | null
  licenseText?: string | null
  repo: string
  gitRef?: string | null
  [key: string]: unknown
}

async function installFromGithub(
  owner: PackageReplacementOwner,
  deps: HostPackageChangeDeps,
  asked: Omit<z.infer<(typeof requestSchemas)["plugin_install_from_github"]>, "execution">,
  signal: AbortSignal | undefined
): Promise<unknown> {
  // This Host's own policy, not something the native download knows.
  const { trustFrontend, ...request } = asked
  throwIfInstallCancelled(signal)
  // Staging only: nothing on disk under a plugin changes. The caller learns
  // of the transaction from the answer, so a cancelled one is discarded here.
  if (request.deferCommit) {
    const staged = await deps.native<StagedGithubInstall>("plugin_install_from_github", request)
    if (signal?.aborted && staged.transactionId) {
      await deps.native("plugin_discard_staged_update", {
        pluginId: staged.manifest.id,
        transactionId: staged.transactionId,
      })
      throwIfInstallCancelled(signal)
    }
    return staged
  }
  const staged = await deps.native<StagedGithubInstall>("plugin_install_from_github", {
    ...request,
    deferCommit: true,
  })
  const transactionId = staged.transactionId
  const pluginId = staged.manifest?.id
  if (!transactionId || !pluginId) {
    throw new Error("plugin_install_from_github: the Host returned an invalid staged install")
  }
  const transaction = { pluginId, transactionId }
  /**
   * Put back what the transaction replaced before the runtime is restored
   * over it. When even that fails, the package on disk is unknown: the
   * plugin stays stopped and the Host's next start rolls the transaction back.
   */
  const rollBack = async (failure: string, error: unknown): Promise<unknown> => {
    try {
      await deps.native("plugin_discard_staged_update", transaction)
    } catch (discardError) {
      return new PluginPackageUnsettledError(
        pluginId,
        `${pluginId}: ${failure}: ${messageOf(error)}; rolling it back also failed: ${messageOf(discardError)}. The plugin stays stopped; the Host's next start restores its previous package`,
        { cause: error }
      )
    }
    return error
  }
  // Whatever ends this install before its commit runs (a stop that failed, a
  // graph another operation holds, a runtime that stayed dirty) leaves only
  // the staged files, and nobody else knows of them. From the commit on,
  // `rollBack` settles the transaction.
  let commitReached = false
  let confirmed = false
  const needsTrust =
    runsRendererCode(staged.manifest.type) && !deps.manager.isFrontendTrusted(pluginId)
  try {
    const version = staged.manifest.version
    if (!version) {
      throw new Error("plugin_install_from_github: the staged manifest has no version")
    }
    const commit = async (landed: () => void) => {
      commitReached = true
      try {
        await deps.native("plugin_commit_staged_update", {
          ...transaction,
          expectedVersion: version,
        })
      } catch (error) {
        throw await rollBack(`the install of ${version} was not committed`, error)
      }
      landed()
      // Confirmed now, with the runtime stopped: a Host change keeps its new
      // package even when it cannot start, and left unconfirmed the Host's next
      // start would quietly restore the previous one behind that answer.
      try {
        await deps.native("plugin_finalize_staged_update", transaction)
      } catch (error) {
        const rolledBack = await rollBack(`the install of ${version} could not be confirmed`, error)
        if (rolledBack !== error) throw rolledBack
        throw new Error(
          `plugin_install_from_github: ${pluginId}@${version} could not be confirmed, so the install was rolled back: ${messageOf(error)}`,
          { cause: error }
        )
      }
      confirmed = true
      // Before the runtime starts: the manager refuses untrusted renderer code.
      if (needsTrust && trustFrontend) await deps.manager.setFrontendTrust(pluginId, true)
    }
    // Starting it untrusted could only fail, and a restart would not help.
    const whenNew = needsTrust && !trustFrontend ? "stopped" : "enabled"
    await replace(owner, deps, pluginId, commit, signal, whenNew)
    await deps.recordGithubInstall?.(staged, { subdir: request.subdir })
  } catch (error) {
    // A confirmed package that could not start is still what is installed.
    if (confirmed) await deps.recordGithubInstall?.(staged, { subdir: request.subdir })
    if (commitReached) throw error
    try {
      await deps.native("plugin_discard_staged_update", transaction)
    } catch (discardError) {
      throw new AggregateError(
        [error, discardError],
        `${messageOf(error)}; discarding the staged install also failed: ${messageOf(discardError)}`,
        { cause: error }
      )
    }
    throw error
  }
  return { ...staged, transactionId: null }
}

/** The `desktop-write-source` command handler for every {@link HOST_PACKAGE_COMMANDS} command. */
export async function applyHostPackageChange(
  command: HostPackageCommand,
  raw: unknown,
  deps?: HostPackageChangeDeps
): Promise<unknown> {
  const request = parse(command, raw)
  const execution = "execution" in request ? request.execution : undefined
  if (!execution) return changePackage(command, raw, undefined, deps)
  // The RPC layer stamps the authenticated device, so one device cannot cancel
  // another's change by naming its id.
  const { callerDeviceId } = raw as { callerDeviceId?: unknown }
  const key = JSON.stringify([callerDeviceId ?? null, command, execution.id])
  if (execution.cancel) {
    cancelChange(key)
    return null
  }
  try {
    return await runCancellable(key, (signal) => changePackage(command, raw, signal, deps))
  } catch (error) {
    if (!(error instanceof PluginInstallCancelledError)) throw error
    throw new HostPackageChangeError(
      "plugin_change_cancelled",
      `${command} was cancelled before anything was replaced`,
      { cause: error }
    )
  }
}

/** The request without the id its caller cancels it by, which no native command takes. */
function nativeRequest<T extends { execution?: unknown }>(request: T): Omit<T, "execution"> {
  const { execution: _execution, ...rest } = request
  return rest
}

async function changePackage(
  command: HostPackageCommand,
  raw: unknown,
  signal: AbortSignal | undefined,
  deps?: HostPackageChangeDeps
): Promise<unknown> {
  const d = deps ?? (await hostPackageChangeDeps())
  const owner = packageOwnerOf(d.manager)
  switch (command) {
    case "plugin_install": {
      const request = nativeRequest(parse(command, raw))
      let manifest: { id?: unknown; version?: unknown }
      try {
        manifest = JSON.parse(request.payload.manifestJson) as typeof manifest
      } catch (error) {
        throw new HostPackageChangeError(
          "plugin_change_malformed",
          `plugin_install.payload.manifestJson: ${messageOf(error)}`
        )
      }
      if (manifest.id !== request.pluginId) {
        throw new HostPackageChangeError(
          "plugin_identity_mismatch",
          `the manifest names ${String(manifest.id)}, not ${request.pluginId}`
        )
      }
      const commit = () => d.native(command, request)
      return (await replace(owner, d, request.pluginId, commit, signal)).result
    }
    case "plugin_install_from_github":
      return installFromGithub(owner, d, nativeRequest(parse(command, raw)), signal)
    case "plugin_commit_staged_update":
    case "plugin_backup_restore": {
      const request = nativeRequest(parse(command, raw))
      const commit = () => d.native(command, request)
      return (await replace(owner, d, request.pluginId, commit, signal)).result
    }
    case "plugin_uninstall": {
      const request = parse(command, raw)
      // The uninstall every surface runs: the manager unloads the runtime
      // before removing the package (or the package goes natively when the
      // runtime never registered it), then the row, origin and scheduled
      // tasks go and the tombstone tells paired clients. The headless Node
      // backend's reconciliation of the event that follows finds nothing left.
      const removePackage = async () => {
        await d.native(command, request)
      }
      await d.uninstall(request.pluginId, removePackage, request.purgeData === true)
      // The trust was for the package that is gone.
      await d.manager.setFrontendTrust(request.pluginId, false)
      return null
    }
  }
}
