/**
 * Installing, updating and removing a plugin on the Host this client is paired
 * to, and trusting its unsandboxed code there (ADR-0258 §4).
 *
 * A phone or a web page runs no plugin and holds no package: its `plugins` rows
 * mirror the Host's. So a package change here is a request to that Host, which
 * runs it exactly as its own (`host-package-change.ts`) and answers once it is
 * applied. The rows are then pulled rather than written, because only the Host
 * knows what became of them.
 *
 * Each request carries an admin lease minted from the gesture that sends it
 * (`interactive-approval.ts`). The Host may want a person to approve this
 * device first; `host-approval-prompt.ts` holds the change until they have.
 */

import type {
  PluginManifest,
  PluginRuntimeProfile,
} from "@cognia/plugin-contract/types/plugin/index"
import { loggers } from "@cognia/logging"

import { canUseTauriInvoke } from "@/lib/native/utils"
import { isMirroredPluginClient } from "@/lib/plugin/core/mirrored-client"
import {
  capturePluginRuntimeOwner,
  getPluginRuntimeAccountRevision,
} from "@/lib/plugin/security/account-runtime-gate"
import {
  resolveUserActionAvailability,
  type OperationAvailability,
  type RuntimeSnapshot,
} from "@/lib/runtime/operation-availability"
import { getRuntimeSnapshot } from "@/lib/runtime/runtime-snapshot-store"
import { getRuntimeTargetScopeKey } from "@/lib/runtime/runtime-target-context"
import { getSettledRuntimeTargetRevision } from "@/lib/runtime/runtime-target-lifecycle"
import { transport } from "@/lib/tauri"
import {
  createInteractiveApprovalScope,
  InteractiveApprovalRequiredError,
} from "@/lib/tauri/interactive-approval"

import { authorizeWithHostPrompt } from "./host-approval-prompt"
import { PluginInstallCancelledError, throwIfInstallCancelled } from "./install-cancellation"

/** An update is an install of the newer commit. */
export type PluginPackageChange = "install" | "uninstall" | "trust"

type PairedPackageCommand =
  "plugin_install_from_github" | "plugin_uninstall" | "plugin_frontend_trust_set"

const COMMANDS: Record<PluginPackageChange, PairedPackageCommand> = {
  install: "plugin_install_from_github",
  uninstall: "plugin_uninstall",
  trust: "plugin_frontend_trust_set",
}

/** Why a package cannot be changed from here. Keys of `plugins.compatibility.packageBlocked`. */
export type PluginPackageBlock =
  /** Neither the desktop app nor a paired Host is behind this page. */
  | "noHost"
  | "hostOffline"
  /** The Host cannot take this request from a device yet. */
  | "hostTooOld"
  /** The Host has not given this device the right to administer it. */
  | "notAllowed"

export type PluginPackageRoute =
  /** This process holds the packages: the desktop app. */
  | { kind: "local" }
  /** The paired Host does it. */
  | { kind: "host" }
  | { kind: "blocked"; reason: PluginPackageBlock }

function blockOf(availability: OperationAvailability): PluginPackageBlock {
  switch (availability.state) {
    case "offline":
    case "queued":
    case "read-only":
    case "requires-unlock":
      return "hostOffline"
    case "requires-grant":
      return "notAllowed"
    case "requires-pairing":
      return "noHost"
    case "incompatible":
      return "hostTooOld"
    default:
      return availability.reason === "operation-unavailable" ? "hostTooOld" : "noHost"
  }
}

/** Who carries out `change` for this client, or why nobody does. */
export function pluginPackageRoute(
  change: PluginPackageChange,
  snapshot: RuntimeSnapshot = getRuntimeSnapshot()
): PluginPackageRoute {
  return routeOf(COMMANDS[change], snapshot)
}

function routeOf(command: PairedPackageCommand, snapshot: RuntimeSnapshot): PluginPackageRoute {
  if (canUseTauriInvoke()) return { kind: "local" }
  // A snapshot without a target reads as "this process is the Host", which a
  // plain web page is not.
  if (!isMirroredPluginClient() || snapshot.target?.kind !== "companion") {
    return { kind: "blocked", reason: "noHost" }
  }
  const availability = resolveUserActionAvailability(snapshot, command)
  return availability.state === "available"
    ? { kind: "host" }
    : { kind: "blocked", reason: blockOf(availability) }
}

/** The runtime a plugin is judged against on the paired Host. */
export function pairedHostRuntimeProfile(
  snapshot: RuntimeSnapshot = getRuntimeSnapshot()
): PluginRuntimeProfile {
  return snapshot.host?.platform === "headless" ? "headless" : "tauri"
}

/** Raised when the paired Host cannot be asked. `use-plugin-error-message.ts` words it. */
export class PairedHostPackageError extends Error {
  constructor(readonly reason: PluginPackageBlock) {
    super(`The plugin cannot be changed from this device: ${reason}`)
    this.name = "PairedHostPackageError"
  }
}

// ── The approved call ───────────────────────────────────────────────────────

type ApprovalScope = ReturnType<typeof createInteractiveApprovalScope>

/** One lease per command and Host, so a batch asks for approval once. */
const scopes = new Map<PairedPackageCommand, { key: string; scope: ApprovalScope }>()
/** The approval a scope waits for, shared by every change that needs it. */
const approvals = new Map<ApprovalScope, Promise<void>>()

function scopeFor(command: PairedPackageCommand): ApprovalScope {
  const key = JSON.stringify([
    getRuntimeTargetScopeKey(),
    getSettledRuntimeTargetRevision(),
    getPluginRuntimeAccountRevision(),
  ])
  const held = scopes.get(command)
  if (held?.key === key) return held.scope
  const scope = createInteractiveApprovalScope([command])
  scopes.set(command, { key, scope })
  return scope
}

function authorize(scope: ApprovalScope, signal: AbortSignal | undefined): Promise<void> {
  const waiting = approvals.get(scope)
  if (waiting) return waiting
  const approval = requestApproval(scope, signal).finally(() => approvals.delete(scope))
  approvals.set(scope, approval)
  return approval
}

async function requestApproval(
  scope: ApprovalScope,
  signal: AbortSignal | undefined
): Promise<void> {
  const approved = await authorizeWithHostPrompt(
    scope,
    () => throwIfInstallCancelled(signal),
    signal
  )
  if (!approved) throw new PluginInstallCancelledError()
}

function codeOf(error: unknown): string | null {
  const code =
    error && typeof error === "object" && "code" in error
      ? (error as { code?: unknown }).code
      : undefined
  return typeof code === "string" ? code : null
}

async function callHost<T>(
  command: PairedPackageCommand,
  args: Record<string, unknown>,
  signal: AbortSignal
): Promise<T> {
  throwIfInstallCancelled(signal)
  const route = routeOf(command, getRuntimeSnapshot())
  if (route.kind !== "host") {
    throw new PairedHostPackageError(route.kind === "blocked" ? route.reason : "noHost")
  }
  for (let approved = false; ; approved = true) {
    const scope = scopeFor(command)
    try {
      return await scope.call<T>(command, args)
    } catch (error) {
      const code = codeOf(error)
      if (error instanceof InteractiveApprovalRequiredError && code === "approval_target_changed") {
        throwIfInstallCancelled(signal)
        if (scopes.get(command)?.scope === scope) scopes.delete(command)
      } else if (code !== "interactive_approval_required") {
        throw error
      }
      // Refused before it ran, so asking again repeats nothing.
      if (approved) throw error
      throwIfInstallCancelled(signal)
      await authorize(scopeFor(command), signal)
      throwIfInstallCancelled(signal)
    }
  }
}

/** Read the Host's `plugins` rows again. A failure leaves them to the next sync. */
async function finishHostChange(
  owner: ReturnType<typeof capturePluginRuntimeOwner>
): Promise<void> {
  try {
    if (owner.signal.aborted) return
    const { runSyncDown } = await import("@/lib/sync/companion-sync")
    if (!owner.signal.aborted) await runSyncDown({ only: ["plugins"] })
  } catch (error) {
    loggers.plugin.warn("[paired-host] could not read the Host's plugins after a change", {
      error: error instanceof Error ? error.message : String(error),
    })
  } finally {
    owner.dispose()
  }
}

// ── The changes ─────────────────────────────────────────────────────────────

/** What `fetchGithubPluginPreview` found and the user reviewed. */
export interface HostGithubInstall {
  manifest: Pick<PluginManifest, "id" | "version">
  ref: { owner: string; repo: string; ref?: string; subdir?: string }
  generatedFiles: Record<string, string>
}

/**
 * Have the Host install what the user reviewed, or replace the installed
 * version with it. Resolves once the plugin is back in its state there.
 * `trustFrontend` says the user was told it runs unsandboxed JavaScript there
 * and trusts it to; without it the Host installs such a plugin stopped.
 * `signal` cancels until the Host commits the package; a cancel that comes
 * later changes nothing.
 */
export async function installGithubPluginOnHost(
  reviewed: HostGithubInstall,
  options: { signal?: AbortSignal; trustFrontend?: true } = {}
): Promise<{ pluginId: string; version: string }> {
  const { signal } = options
  const { owner, repo, ref, subdir } = reviewed.ref
  const id = crypto.randomUUID()
  const request = {
    repo: `${owner}/${repo}`,
    ...(ref ? { gitRef: ref } : {}),
    ...(subdir ? { subdir } : {}),
    ...(Object.keys(reviewed.generatedFiles).length > 0
      ? { generatedFiles: reviewed.generatedFiles }
      : {}),
    ...(options.trustFrontend ? { trustFrontend: true } : {}),
  }
  const change = capturePluginRuntimeOwner()
  const cancel = () => {
    if (change.signal.aborted) return
    void scopeFor("plugin_install_from_github")
      .call("plugin_install_from_github", {
        repo: request.repo,
        execution: { id, cancel: true },
      })
      // Not approved yet, or already answered: there is nothing to stop.
      .catch(() => undefined)
  }
  signal?.addEventListener("abort", cancel, { once: true })
  try {
    const answer = await callHost<{ manifest?: { id?: unknown; version?: unknown } }>(
      "plugin_install_from_github",
      { ...request, execution: { id } },
      signal ? AbortSignal.any([signal, change.signal]) : change.signal
    )
    const installed = answer?.manifest
    if (installed?.id !== reviewed.manifest.id || typeof installed.version !== "string") {
      throw new Error(
        `The Host installed "${String(installed?.id)}" instead of the reviewed "${reviewed.manifest.id}"`
      )
    }
    return { pluginId: reviewed.manifest.id, version: installed.version }
  } catch (error) {
    if (codeOf(error) === "plugin_change_cancelled") {
      throw new PluginInstallCancelledError(undefined, { cause: error })
    }
    throw error
  } finally {
    signal?.removeEventListener("abort", cancel)
    // Also after a failure: the Host may keep a package it could not start.
    await finishHostChange(change)
  }
}

/** Have the Host uninstall `pluginId`, with what it stored when `purgeData`. */
export async function uninstallPluginOnHost(pluginId: string, purgeData: boolean): Promise<void> {
  const owner = capturePluginRuntimeOwner()
  try {
    await callHost(
      "plugin_uninstall",
      { pluginId, ...(purgeData ? { purgeData } : {}) },
      owner.signal
    )
  } finally {
    await finishHostChange(owner)
  }
}

/** Whether the Host trusts `pluginId` to run its unsandboxed code there. */
export async function readFrontendTrustOnHost(pluginId: string): Promise<boolean> {
  const answer = await transport.call<{ trusted: boolean }>("plugin_frontend_trust_get", {
    pluginId,
  })
  return answer.trusted
}

/**
 * Have the Host trust `pluginId`'s unsandboxed code, or stop trusting it, which
 * also stops the plugin there. Resolves with what the Host now holds.
 */
export async function setFrontendTrustOnHost(pluginId: string, trusted: boolean): Promise<boolean> {
  const owner = capturePluginRuntimeOwner()
  try {
    const answer = await callHost<{ trusted: boolean }>(
      "plugin_frontend_trust_set",
      {
        pluginId,
        trusted,
      },
      owner.signal
    )
    return answer.trusted
  } finally {
    await finishHostChange(owner)
  }
}

/** @internal */
export function __resetPairedHostPackagesForTests(): void {
  scopes.clear()
  approvals.clear()
}
