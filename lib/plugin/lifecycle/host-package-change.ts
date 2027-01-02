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
 * A package this Host could not run is refused before it replaces one it can:
 * a manifest discovery would refuse, or a version older than the plugin's
 * data. What can only be seen on disk (a signature, a backup's version, a
 * record that cannot be saved) is checked right after the commit, and the
 * previous package and records are put back.
 *
 * A successful answer means applied: the package is on disk and the plugin is
 * back in its state. A package this Host accepted but could not start answers
 * `plugin_restart_required:` with the new package kept and the plugin stopped.
 * A GitHub install is confirmed (`plugin_finalize_staged_update`) before that
 * start; one that cannot be confirmed is rolled back. A change that can be
 * neither accepted nor rolled back answers `plugin_restart_required:` with the
 * plugin stopped; for a staged package the Host's next start restores the
 * previous one.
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
import type { LocalInstallVia } from "@cognia/plugin-contract/types/plugin/plugin-cogset"
import { loggers } from "@cognia/logging"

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
  /** Throws for a manifest this host's discovery would refuse. */
  assertPackageAccepted(manifest: PluginManifest, context: string): void
  isFrontendTrusted(pluginId: string): boolean
  setFrontendTrust(pluginId: string, next: boolean): Promise<void>
}

export interface HostPackageChangeDeps {
  manager: HostPackageManager
  /** Run the native command as this Host. */
  native: <T>(command: string, args: Record<string, unknown>) => Promise<T>
  /**
   * Make the manager and the saved row hold the manifest now on disk for
   * `pluginId`, and answer its version. Throws when either does not.
   */
  register: (pluginId: string) => Promise<string>
  /** Remember the plugin's row and runtime entry; the answer puts them back. */
  rememberRecords: (pluginId: string) => Promise<() => Promise<void>>
  /** Throws when `version` of the plugin cannot read the data it has here. */
  assertReadsData: (pluginId: string, version: string) => Promise<void>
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
  /** Write down that a package did not come from a source it can be updated from. */
  recordLocalOrigin?: (pluginId: string, version: string, via: LocalInstallVia) => Promise<void>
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

let headlessRegistration: ((pluginId: string) => Promise<string>) | undefined

/**
 * The headless Node backend discovers disk plugins in Node (`cli/src/plugin/host.ts`),
 * which this module cannot import; its plugin runtime provides the lookup.
 */
export function provideHeadlessPackageRegistration(
  register: (pluginId: string) => Promise<string>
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
  const records: Pick<
    HostPackageChangeDeps,
    "rememberRecords" | "assertReadsData" | "recordGithubInstall" | "recordLocalOrigin"
  > = {
    rememberRecords: async (pluginId) => {
      const { deletePlugin, getPlugin, upsertPlugin } = await import("@/lib/db/plugins")
      const entry = manager.getPlugin(pluginId)
      const row = await getPlugin(pluginId)
      return async () => {
        if (row) await upsertPlugin(row)
        else await deletePlugin(pluginId)
        await manager.restorePluginEntry(pluginId, entry)
      }
    },
    assertReadsData: async (pluginId, version) => {
      const [{ assertPackageReadsPluginData }, { getDb }] = await Promise.all([
        import("../dexie/data-rollback"),
        import("@/lib/db/schema"),
      ])
      await assertPackageReadsPluginData(() => getDb(), pluginId, version)
    },
    recordGithubInstall: recordInstall,
    recordLocalOrigin: async (pluginId, version, via) => {
      const { recordInstallOrigin } = await import("../origin/install-origin")
      await recordInstallOrigin({ pluginId, version, origin: { kind: "local", via } })
    },
  }
  if (isTauri()) {
    const { invoke } = await import("@tauri-apps/api/core")
    return {
      ...records,
      manager,
      native: (command, args) => invoke(command, args),
      register: async (pluginId) => {
        const discovered = await manager.scanPlugins()
        const found = discovered.find((entry) => entry.manifest.id === pluginId)
        if (!found) {
          throw new Error(`plugin_not_discovered: ${pluginId} is on disk but discovery refused it`)
        }
        await manager.assertPluginRecorded(pluginId, found.manifest.version)
        return found.manifest.version
      },
      uninstall,
    }
  }
  if (isHeadlessHost()) {
    const { transport } = await import("@/lib/tauri")
    return {
      ...records,
      manager,
      native: (command, args) => transport.call(command, args),
      register: async (pluginId) => {
        if (!headlessRegistration) throw new Error("headless plugin runtime has not started")
        const version = await headlessRegistration(pluginId)
        await manager.assertPluginRecorded(pluginId, version)
        return version
      },
      uninstall,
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

/** One package change, as {@link replace} runs it. */
interface PackageChange<T> {
  /** Names it in messages: `the install of 2.0.0`. */
  label: string
  /** The version about to land, when it is known before it does. */
  version?: string
  /** Put the package on disk, natively. */
  commit: () => Promise<T>
  /**
   * How a package this Host does not accept is undone. Without it, the package
   * stays and the plugin is stopped.
   */
  undo?: {
    /** Put the previous package back. */
    run: () => Promise<void>
    /** Whether a commit that failed needs it too. */
    afterFailedCommit: boolean
    /** Where the previous package is when that fails as well. */
    recovery: () => string
  }
  /** Make an accepted package durable, before it starts. */
  confirm?: () => Promise<void>
  /**
   * Write down where an accepted package came from. Runs whether or not it
   * starts afterwards, because it is what is installed.
   */
  record?: (result: T, version: string) => Promise<void>
  /**
   * The state of a plugin that is new here. A device installing one on its
   * Host means it to run, as the headless reconcile always did; a disabled
   * intent still wins.
   */
  whenNew?: RuntimeResumeState
}

/** Commit natively with the runtime stopped, then bring the plugin back. */
async function replace<T>(
  owner: PackageReplacementOwner,
  deps: HostPackageChangeDeps,
  pluginId: string,
  change: PackageChange<T>,
  signal: AbortSignal | undefined
): Promise<T> {
  const { label, version, undo } = change
  /** Set once the package on disk is the one this change keeps. */
  let kept = false
  /** The version this Host accepted; set before {@link kept} for a change it can undo. */
  let accepted: string | undefined
  const accept = async () => {
    const registered = await deps.register(pluginId)
    await deps.assertReadsData(pluginId, registered)
    accepted = registered
  }
  const commit = async (): Promise<T> => {
    throwIfInstallCancelled(signal)
    if (version) await deps.assertReadsData(pluginId, version)
    const restoreRecords = undo && (await deps.rememberRecords(pluginId))
    const cancelExpectation = deps.expectRuntimeEvent?.(pluginId)
    /**
     * Put back what was replaced before the runtime is restored over it. When
     * even that fails the package on disk is unknown, and the plugin stays
     * stopped.
     */
    const rollBack = async (failure: string, error: unknown): Promise<unknown> => {
      try {
        await undo!.run()
        await restoreRecords!()
      } catch (undoError) {
        return new PluginPackageUnsettledError(
          pluginId,
          `${pluginId}: ${failure}: ${messageOf(error)}; rolling it back also failed: ${messageOf(undoError)}. The plugin stays stopped; ${undo!.recovery()}`,
          { cause: error }
        )
      }
      return error
    }
    let result: T
    try {
      result = await change.commit()
    } catch (error) {
      // Nothing landed, so no event was published for this Host to skip.
      cancelExpectation?.()
      if (!undo?.afterFailedCommit) throw error
      throw await rollBack(`${label} was not committed`, error)
    }
    if (undo) {
      let step = "accepted"
      try {
        await accept()
        step = "confirmed"
        await change.confirm?.()
      } catch (error) {
        const settled = await rollBack(`${label} could not be ${step}`, error)
        if (settled !== error) throw settled
        throw new Error(
          `${pluginId}: ${label} could not be ${step}, so it was rolled back: ${messageOf(error)}`,
          { cause: error }
        )
      }
    }
    kept = true
    return result
  }
  throwIfInstallCancelled(signal)
  try {
    const { result } = await replacePluginPackage(owner, {
      pluginId,
      commit,
      register: async (result) => {
        // A change that can be undone was accepted before it was confirmed.
        if (accepted === undefined) await accept()
        await change.record?.(result, accepted!)
      },
      whenNew: change.whenNew ?? "enabled",
      reason: REASON,
    })
    return result
  } catch (error) {
    // The runtime was left stopped; a restart settles the package.
    if (error instanceof PluginPackageUnsettledError) {
      throw new HostPackageChangeError("plugin_restart_required", error.message, { cause: error })
    }
    if (!kept) throw error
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
  const discard = async () => {
    await deps.native("plugin_discard_staged_update", transaction)
  }
  // Whatever ends this install before its commit runs (a package this Host
  // cannot run, a stop that failed, a graph another operation holds, a runtime
  // that stayed dirty) leaves only the staged files, and nobody else knows of
  // them. From the commit on, the change settles the transaction.
  let commitReached = false
  const needsTrust =
    runsRendererCode(staged.manifest.type) && !deps.manager.isFrontendTrusted(pluginId)
  try {
    const version = staged.manifest.version
    if (!version) {
      throw new Error("plugin_install_from_github: the staged manifest has no version")
    }
    deps.manager.assertPackageAccepted(staged.manifest, "host-install")
    await replace(
      owner,
      deps,
      pluginId,
      {
        label: `the install of ${version}`,
        version,
        commit: async () => {
          commitReached = true
          await deps.native("plugin_commit_staged_update", {
            ...transaction,
            expectedVersion: version,
          })
        },
        undo: {
          run: discard,
          afterFailedCommit: true,
          recovery: () => "the Host's next start restores its previous package",
        },
        // Confirmed now, with the runtime stopped: a Host change keeps its new
        // package even when it cannot start, and left unconfirmed the Host's next
        // start would quietly restore the previous one behind that answer.
        confirm: async () => {
          await deps.native("plugin_finalize_staged_update", transaction)
        },
        record: async () => {
          await deps.recordGithubInstall?.(staged, { subdir: request.subdir })
          // Before the runtime starts: the manager refuses untrusted renderer code.
          if (needsTrust && trustFrontend) await deps.manager.setFrontendTrust(pluginId, true)
        },
        // Starting it untrusted could only fail, and a restart would not help.
        whenNew: needsTrust && !trustFrontend ? "stopped" : "enabled",
      },
      signal
    )
  } catch (error) {
    if (commitReached) throw error
    try {
      await discard()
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

/**
 * Restore a backup the caller names by id alone. Nothing here says which
 * version it holds or what should become of data that version cannot read, so
 * such a backup is refused and the package it replaced put back: the Host's
 * own rollback asks those questions (`rollback.ts`).
 */
async function restoreBackup(
  owner: PackageReplacementOwner,
  deps: HostPackageChangeDeps,
  request: { pluginId: string; backupId: string },
  signal: AbortSignal | undefined
): Promise<unknown> {
  const { pluginId } = request
  const installed = deps.manager.getPlugin(pluginId) !== undefined
  /** A backup of the package being replaced, for as long as it may be needed. */
  let safety: string | undefined
  let needed = false
  const restore = (backupId: string) => deps.native("plugin_backup_restore", { pluginId, backupId })
  try {
    return await replace(
      owner,
      deps,
      pluginId,
      {
        label: `the restore of ${request.backupId}`,
        commit: async () => {
          if (installed) {
            const current = await deps.native<{ backupId: string }>("plugin_backup_create", {
              pluginId,
              label: "before-restore",
            })
            safety = current.backupId
          }
          return restore(request.backupId)
        },
        undo: installed
          ? {
              run: async () => {
                needed = true
                const cancelExpectation = deps.expectRuntimeEvent?.(pluginId)
                try {
                  await restore(safety!)
                } catch (error) {
                  cancelExpectation?.()
                  throw error
                }
                needed = false
              },
              // The native restore swaps the package in one step or not at all.
              afterFailedCommit: false,
              recovery: () => `its previous package is in backup ${safety}`,
            }
          : undefined,
        record: async (_result, version) => deps.recordLocalOrigin?.(pluginId, version, "restored"),
      },
      signal
    )
  } finally {
    if (safety && !needed) {
      await deps
        .native("plugin_backup_delete", { pluginId, backupId: safety })
        .catch((error: unknown) =>
          loggers.plugin.warn(`[plugin:${pluginId}] could not delete backup ${safety}`, {
            error: messageOf(error),
          })
        )
    }
  }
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
      d.manager.assertPackageAccepted(manifest as PluginManifest, "host-install")
      const change: PackageChange<unknown> = {
        label: `the install of ${String(manifest.version)}`,
        ...(typeof manifest.version === "string" ? { version: manifest.version } : {}),
        commit: () => d.native(command, request),
        record: async (_result, version) =>
          d.recordLocalOrigin?.(request.pluginId, version, "manifest-import"),
      }
      return replace(owner, d, request.pluginId, change, signal)
    }
    case "plugin_install_from_github":
      return installFromGithub(owner, d, nativeRequest(parse(command, raw)), signal)
    case "plugin_commit_staged_update": {
      const request = nativeRequest(parse(command, raw))
      const { pluginId, transactionId, expectedVersion: version } = request
      const change: PackageChange<unknown> = {
        label: `the update to ${version}`,
        version,
        commit: () => d.native(command, request),
        undo: {
          run: async () => {
            await d.native("plugin_discard_staged_update", { pluginId, transactionId })
          },
          // The caller staged it and may commit it again.
          afterFailedCommit: false,
          recovery: () => "the Host's next start restores its previous package",
        },
        // The caller staged these files; nothing here says where they came from.
        record: async (_result, accepted) => d.recordLocalOrigin?.(pluginId, accepted, "unpinned"),
      }
      return replace(owner, d, pluginId, change, signal)
    }
    case "plugin_backup_restore":
      return restoreBackup(owner, d, nativeRequest(parse(command, raw)), signal)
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
