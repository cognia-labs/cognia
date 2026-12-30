"use client"

import { AccountScopeChangedError } from "@/lib/accounts/active-account-id"
import { getAccountEpoch, isCurrentAccountEpoch } from "@/lib/accounts/switch-barrier"
import { useAccountStore } from "@/stores/account/account-store"
import {
  flushPendingAccountWrites,
  settlePendingAccountWrites,
} from "@/lib/accounts/pending-write-flush"
import { classifyWsHost } from "@/lib/connectivity/lan-classify"
import {
  activateAccountDatabase,
  clearAccountDatabaseSelection,
  getDb,
  withDbReadRetry,
} from "@/lib/db/schema"
import type { MobileRuntimeMode } from "@/lib/runtime/standalone-mode"
import type { Platform } from "@/lib/platform/detect"
import {
  runtimeHostSnapshotFromManifest,
  setRuntimeSnapshot,
} from "@/lib/runtime/runtime-snapshot-store"
import {
  clearActiveRuntimeTargetContext,
  setActiveRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"
import {
  runRuntimeTargetTransition,
  runRuntimeTargetTransitionPhase,
  stopRuntimeTargetSubscriptions,
} from "@/lib/runtime/runtime-target-lifecycle"
import {
  RuntimeTargetRegistry,
  type RuntimeTargetRecord,
  type UpsertCompanionTargetInput,
} from "@/lib/runtime/target-registry"
import { runSyncDown } from "@/lib/sync/companion-sync"
import { transport } from "@/lib/tauri"
import type { CompanionConfig } from "@/lib/tauri/companion-storage"
import {
  reloadCompanionConfigForActiveTarget,
  suspendCompanionTransport,
} from "@/lib/tauri/transport-companion"
import {
  activeAccountNamespace,
  companionHostCredentialFromConfig,
  companionHostDraftFromConfig,
  companionCredentialBook,
  hostKeyOf,
  toCompanionConfig,
  type CompanionCredentialBook,
  type CompanionHostRecord,
} from "./credential-book"
import {
  hostSnapshotGrantsNothing,
  type HostRuntimeSnapshot,
  type RuntimeSnapshot,
} from "@/lib/runtime/operation-availability"
import { restartMobileHostBindings, type MobileModeChange } from "./mobile-host-binding-lifecycle"
import { restartWebHostBindings } from "./web-host-binding-lifecycle"

export type CompanionClientPlatform = Extract<Platform, "web" | "mobile">

interface HostRuntimeTargetRegistry {
  getActiveTarget(localAccountId: string): Promise<RuntimeTargetRecord | null>
  listTargets(localAccountId: string): Promise<RuntimeTargetRecord[]>
  upsertCompanionTarget(input: UpsertCompanionTargetInput): Promise<RuntimeTargetRecord>
  activateTarget(localAccountId: string, targetId: string): Promise<RuntimeTargetRecord>
  deleteTarget(localAccountId: string, targetId: string): Promise<void>
  deleteActiveTarget(localAccountId: string, targetId: string): Promise<void>
}

export interface HostOrchestrationDependencies {
  book: CompanionCredentialBook
  registry: HostRuntimeTargetRegistry
  runPhase: typeof runRuntimeTargetTransitionPhase
  activateDatabase(localAccountId: string, targetId: string): void
  setContext(localAccountId: string, targetId: string): void
  reloadTransport(): Promise<CompanionConfig | null>
  negotiateHost(config: CompanionConfig, record: CompanionHostRecord): Promise<HostRuntimeSnapshot>
  authoritativeSync(): Promise<void>
  /** The binding owner publishes its negotiated grants and live connection state. */
  rebindHostServices(
    record: CompanionHostRecord,
    platform: CompanionClientPlatform,
    change?: MobileModeChange
  ): Promise<void>
  readMobileMode(): Promise<MobileRuntimeMode | undefined>
  rebindHandoffs(accountId: string): Promise<void>
  publishSnapshot(snapshot: RuntimeSnapshot): void
  enterOffline(error: AggregateError): Promise<void>
}

export interface SwitchCompanionHostInput {
  accountId: string
  hostId: string
  platform: CompanionClientPlatform
  /** Re-negotiate an updated credential even when the stable Host is unchanged. */
  force?: boolean
}

/**
 * Which leg of {@link pairAndActivateCompanionHost} failed.
 *
 * Pairing is one button but seven steps — write the device key, upsert the Host
 * record, register the runtime target, reload the transport, negotiate the Host
 * feature manifest, run an authoritative sync, rebind Host services — and every
 * one of them can fail for an unrelated reason with an unrelated remedy. Losing
 * that distinction is how `/pair` came to report a locked Browser Vault, an
 * unreachable Host and an incompatible manifest with the single sentence "the
 * device was registered, but its credential couldn't be saved securely".
 *
 * `credential` — the device key could not be stored (locked Vault, quota,
 * secure-storage refusal). `activate` — the key IS stored and the invitation IS
 * spent; only bringing the Host online failed, so retrying pairing with a fresh
 * invitation is the wrong advice.
 */
export type CompanionPairPhase = "credential" | "activate"

export class CompanionPairPhaseError extends Error {
  constructor(
    readonly phase: CompanionPairPhase,
    readonly reason: unknown
  ) {
    super(reason instanceof Error ? reason.message : String(reason), { cause: reason })
    this.name = "CompanionPairPhaseError"
  }
}

/** The phase tag of a caught pairing error, when it carries one. */
export function companionPairPhaseOf(error: unknown): CompanionPairPhase | null {
  return error instanceof CompanionPairPhaseError ? error.phase : null
}

export interface PairAndActivateCompanionHostInput {
  accountId: string
  platform: CompanionClientPlatform
  config: CompanionConfig
}

let transitionTail: Promise<unknown> = Promise.resolve()

async function readSelection(
  { accountId, platform }: Pick<SwitchCompanionHostInput, "accountId" | "platform">,
  deps: HostTransition
) {
  const [host, target, mode] = await Promise.all([
    deps.book.getActive(accountId),
    deps.registry.getActiveTarget(accountId),
    platform === "mobile" ? deps.runtime().readMobileMode() : undefined,
  ])
  return { host, target, mode }
}

type HostStores = Pick<HostOrchestrationDependencies, "book" | "registry">

// Stored pointers belong to a named account and can be restored after a lock.
// The process-wide runtime is available only while its owner is still current.
type HostTransition = HostStores & {
  runtime(): Omit<HostOrchestrationDependencies, keyof HostStores>
  assertCurrent(): void
}

function enqueueHostTransition(
  { accountId }: Pick<SwitchCompanionHostInput, "accountId">,
  dependencies: HostOrchestrationDependencies | undefined,
  start: (deps: HostTransition) => Promise<CompanionHostRecord>
): Promise<CompanionHostRecord> {
  // The account lifetime must survive the queue, but the database and target
  // intentionally change within a successful switch.
  const epoch = getAccountEpoch()
  const revision = useAccountStore.getState().accountRevision
  const assertCurrent = () => {
    const account = useAccountStore.getState()
    const owner = activeAccountNamespace()
    if (
      !isCurrentAccountEpoch(epoch) ||
      account.accountRevision !== revision ||
      account.locked ||
      account.unlockedAccountId !== account.activeAccountId ||
      (account.activeAccountId !== null && account.activeAccountId !== accountId) ||
      (owner !== null && owner !== accountId)
    ) {
      throw new AccountScopeChangedError()
    }
  }
  const run = async () => {
    assertCurrent()
    const ownedRegistry = dependencies ? null : new RuntimeTargetRegistry()
    try {
      const deps = dependencies ?? productionDependencies(ownedRegistry!, assertCurrent)
      return await start({
        book: deps.book,
        registry: deps.registry,
        assertCurrent,
        runtime() {
          assertCurrent()
          return deps
        },
      })
    } finally {
      ownedRegistry?.close()
    }
  }
  const next = transitionTail.then(run, run)
  transitionTail = next.catch(() => undefined)
  return next
}

export function switchCompanionHost(
  input: SwitchCompanionHostInput,
  dependencies?: HostOrchestrationDependencies
): Promise<CompanionHostRecord> {
  return enqueueHostTransition(input, dependencies, async (deps) =>
    switchCompanionHostNow(input, deps, await readSelection(input, deps))
  )
}

export interface RenameCompanionHostInput {
  accountId: string
  hostId: string
  label: string
}

/** Longest Host name kept, in characters. */
const HOST_LABEL_MAX_CHARS = 64

/** Fired after a paired Host's name changes, so lists showing it re-read. */
export const COMPANION_HOST_LABEL_EVENT = "cognia:companion-host-label-changed"

/** Subscribe to Host name changes. Inert outside a browser. */
export function subscribeCompanionHostLabels(onChange: () => void): () => void {
  if (typeof window === "undefined") return () => {}
  window.addEventListener(COMPANION_HOST_LABEL_EVENT, onChange)
  return () => window.removeEventListener(COMPANION_HOST_LABEL_EVENT, onChange)
}

/**
 * Rename a paired Host. The label is the user's: a re-pair keeps it, and the
 * name the Host reports only fills it in for a new pairing. Runs on the same
 * queue as a switch, so it cannot interleave with one rewriting the record.
 * Updates the runtime target too, which is what the Host picker reads.
 */
export function renameCompanionHost(
  input: RenameCompanionHostInput,
  dependencies?: HostStores
): Promise<CompanionHostRecord> {
  const run = async () => {
    const label = Array.from(input.label.replace(/\s+/g, " ").trim())
      .slice(0, HOST_LABEL_MAX_CHARS)
      .join("")
      .trim()
    if (!label) throw new Error("A Host name cannot be empty.")
    const ownedRegistry = dependencies ? null : new RuntimeTargetRegistry()
    const deps = dependencies ?? { book: companionCredentialBook(), registry: ownedRegistry! }
    try {
      const record = await deps.book.get({
        accountNamespace: input.accountId,
        hostId: input.hostId,
      })
      if (!record) throw new Error(`Companion Host ${input.hostId} is not paired.`)
      if (record.label === label) return record
      const saved = await deps.book.upsert({ ...record, label })
      const targets = await deps.registry.listTargets(input.accountId)
      if (targets.some((target) => target.id === saved.hostId)) {
        await deps.registry.upsertCompanionTarget(runtimeTargetInput(saved))
      }
      if (typeof window !== "undefined") {
        window.dispatchEvent(new Event(COMPANION_HOST_LABEL_EVENT))
      }
      return saved
    } finally {
      ownedRegistry?.close()
    }
  }
  const next = transitionTail.then(run, run)
  transitionTail = next.catch(() => undefined)
  return next
}

/** Persist a newly registered device identity, then activate its stable Host. */
export function pairAndActivateCompanionHost(
  input: PairAndActivateCompanionHostInput,
  dependencies?: HostOrchestrationDependencies
): Promise<CompanionHostRecord> {
  return enqueueHostTransition(input, dependencies, (deps) =>
    pairAndActivateCompanionHostNow(input, deps)
  )
}

async function pairAndActivateCompanionHostNow(
  input: PairAndActivateCompanionHostInput,
  deps: HostTransition
): Promise<CompanionHostRecord> {
  if (!input.config.targetId) throw new Error("Pairing response is missing the stable Host id.")
  const key = { accountNamespace: input.accountId, hostId: input.config.targetId }
  const [existing, existingCredential, selection] = await Promise.all([
    deps.book.get(key),
    deps.book.loadCredential(key),
    readSelection(input, deps),
  ])
  deps.assertCurrent()
  const previousHost = selection.host
  const restorePairing = async () => {
    if (existing) {
      await deps.book.upsert(existing)
      if (existingCredential) await deps.book.saveCredential(key, existingCredential)
      await deps.registry.upsertCompanionTarget(runtimeTargetInput(existing))
    } else {
      await discardRuntimeTarget(input.accountId, key.hostId, deps)
      await deps.book.remove(key)
    }
    return previousHost
  }
  // Standalone handoff selection falls back to a single stored record. Undo
  // the pairing before reloading, even when there was no active pointer.
  let restoredBySwitch = false
  const restoreBeforeReload =
    selection.mode === "standalone" || (existing && previousHost?.hostId === existing.hostId)
      ? () => {
          restoredBySwitch = true
          return restorePairing()
        }
      : undefined
  try {
    // Tagged per leg so the caller can tell "the key was never stored" from
    // "the key is stored and the invitation is spent". See CompanionPairPhase.
    const record = await inPhase("credential", async () => {
      await deps.book.saveCredential(key, companionHostCredentialFromConfig(input.config))
      const saved = await deps.book.upsert(
        companionHostDraftFromConfig(
          { ...input.config, accountId: input.accountId },
          input.accountId,
          existing
        )
      )
      await deps.registry.upsertCompanionTarget(runtimeTargetInput(saved))
      return saved
    })
    return await inPhase("activate", () =>
      switchCompanionHostNow(
        {
          accountId: input.accountId,
          hostId: record.hostId,
          platform: input.platform,
          force: true,
        },
        deps,
        selection,
        restoreBeforeReload
      )
    )
  } catch (error) {
    if (restoredBySwitch) throw error
    await restorePairing()
    if (previousHost) await deps.book.setActive(hostKeyOf(previousHost))
    deps.assertCurrent()
    if (
      existing &&
      previousHost?.hostId === existing.hostId &&
      selection.mode !== "standalone" &&
      selection.target?.kind === "companion" &&
      selection.target.id === existing.hostId
    ) {
      try {
        await bindHost(existing, input.platform, deps)
      } catch (restoreError) {
        const aggregate = new AggregateError(
          [error, restoreError],
          "Companion re-pair failed and the previous Host could not be restored."
        )
        await deps.runtime().enterOffline(aggregate)
        throw aggregate
      }
    }
    throw error
  }
}

/**
 * Delete a runtime target that no paired record stands behind.
 *
 * `deleteTarget` refuses to remove the target the active pointer names, and a
 * pairing whose rollback also failed can leave the pointer on the very target
 * being discarded. That account has already been moved offline by
 * {@link HostOrchestrationDependencies.enterOffline}, so clearing the pointer
 * along with the row is the honest end state — `ensureDefaultActiveTarget`
 * restores a standalone target on the next boot.
 */
async function discardRuntimeTarget(
  localAccountId: string,
  targetId: string,
  deps: HostStores
): Promise<void> {
  const active = await deps.registry.getActiveTarget(localAccountId)
  if (active?.id === targetId) await deps.registry.deleteActiveTarget(localAccountId, targetId)
  else await deps.registry.deleteTarget(localAccountId, targetId)
}

/** Run one leg of pairing, tagging whatever it throws with that leg's name. */
async function inPhase<T>(phase: CompanionPairPhase, run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    throw error instanceof CompanionPairPhaseError || error instanceof AccountScopeChangedError
      ? error
      : new CompanionPairPhaseError(phase, error)
  }
}

async function switchCompanionHostNow(
  input: SwitchCompanionHostInput,
  deps: HostTransition,
  selection: Awaited<ReturnType<typeof readSelection>>,
  restoreBeforeReload?: () => Promise<CompanionHostRecord | null>
): Promise<CompanionHostRecord> {
  deps.assertCurrent()
  const key = { accountNamespace: input.accountId, hostId: input.hostId }
  const { host: previousHost, target: previousTarget, mode } = selection
  const [record, credential] = await Promise.all([
    deps.book.get(key),
    deps.book.loadCredential(key),
  ])
  if (!record) throw new Error(`Companion Host ${input.hostId} is not paired.`)
  if (!credential) throw new Error(`Companion Host ${input.hostId} credential is unavailable.`)
  await toCompanionConfig(record, credential)
  deps.assertCurrent()
  if (
    !input.force &&
    previousHost?.hostId === record.hostId &&
    (mode === "standalone" || previousTarget?.id === record.hostId)
  ) {
    return record
  }

  const targets = await deps.registry.listTargets(input.accountId)
  deps.assertCurrent()
  if (!targets.some((target) => target.id === record.hostId)) {
    await deps.registry.upsertCompanionTarget(runtimeTargetInput(record))
  }

  // A standalone phone keeps its database and execution target. The pairing
  // only selects the source of incoming handoffs (ADR-0103).
  if (mode === "standalone") {
    deps.assertCurrent()
    try {
      await deps.book.setActive(key)
      const config = await deps.runtime().reloadTransport()
      if (config?.targetId !== record.hostId) throw new Error("Handoff Host did not activate.")
      await deps.runtime().rebindHandoffs(input.accountId)
      deps.assertCurrent()
      return record
    } catch (error) {
      try {
        const restored = restoreBeforeReload ? await restoreBeforeReload() : previousHost
        if (restored) await deps.book.setActive(hostKeyOf(restored))
        else await deps.book.clearActive?.(input.accountId, record.hostId)
        await deps.runtime().reloadTransport()
        await deps.runtime().rebindHandoffs(input.accountId)
        deps.assertCurrent()
      } catch (restoreError) {
        if (restoreError instanceof AccountScopeChangedError) throw restoreError
        throw new AggregateError([error, restoreError], "Handoff pairing restoration failed.")
      }
      throw error
    }
  }

  const transition = {
    accountId: input.accountId,
    fromTargetId: previousTarget?.id ?? previousHost?.hostId ?? null,
    toTargetId: record.hostId,
  }
  await deps.runtime().runPhase("finalize-captures", transition, deps.assertCurrent)
  deps.assertCurrent()
  return runRuntimeTargetTransition(async () => {
    try {
      await deps.runtime().runPhase("release-subscriptions", transition, deps.assertCurrent)
      deps.assertCurrent()
      await activate(record, input.platform, deps)
      return record
    } catch (activationError) {
      try {
        const restored = restoreBeforeReload ? await restoreBeforeReload() : previousHost
        await rollback(restored, previousTarget, input.platform, deps)
      } catch (rollbackError) {
        deps.assertCurrent()
        const failures = [activationError, rollbackError]
        try {
          await flushPendingAccountWrites()
        } catch (error) {
          failures.push(error)
        }
        const aggregate = new AggregateError(
          failures,
          "Companion Host activation failed and rollback was incomplete."
        )
        await deps.runtime().enterOffline(aggregate)
        throw aggregate
      }
      throw activationError
    }
  })
}

async function mountTarget(
  accountId: string,
  targetId: string,
  deps: HostTransition
): Promise<void> {
  await deps.registry.activateTarget(accountId, targetId)
  deps.assertCurrent()
  await settlePendingAccountWrites()
  const runtime = deps.runtime()
  runtime.activateDatabase(accountId, targetId)
  runtime.setContext(accountId, targetId)
}

async function activate(
  record: CompanionHostRecord,
  platform: CompanionClientPlatform,
  deps: HostTransition
): Promise<void> {
  await deps.book.setActive(hostKeyOf(record))
  deps.assertCurrent()
  await mountTarget(record.accountNamespace, record.hostId, deps)
  await bindHost(record, platform, deps)
}

async function bindHost(
  record: CompanionHostRecord,
  platform: CompanionClientPlatform,
  deps: HostTransition
): Promise<void> {
  deps.runtime().publishSnapshot(connectingSnapshot(record, platform))
  const config = await deps.runtime().reloadTransport()
  if (!config || config.targetId !== record.hostId) {
    throw new Error(`Companion transport did not activate Host ${record.hostId}.`)
  }
  const host = await deps.runtime().negotiateHost(config, record)
  if (!host.compatible) throw new Error(`Companion Host ${record.hostId} is incompatible.`)
  if (!hostSnapshotGrantsNothing(host)) await deps.runtime().authoritativeSync()
  try {
    await deps
      .runtime()
      .rebindHostServices(
        record,
        platform,
        platform === "mobile" ? { accountId: record.accountNamespace, mode: "paired" } : undefined
      )
  } catch (error) {
    deps.assertCurrent()
    await stopRuntimeTargetSubscriptions()
    throw error
  }
  deps.assertCurrent()
}

async function rollback(
  previousHost: CompanionHostRecord | null,
  previousTarget: RuntimeTargetRecord | null,
  platform: CompanionClientPlatform,
  deps: HostTransition
): Promise<void> {
  if (previousHost) await deps.book.setActive(hostKeyOf(previousHost))
  else if (deps.book.clearActive)
    await deps.book.clearActive(previousTarget?.accountId ?? "", undefined)

  if (!previousTarget) throw new Error("No previous runtime target is available for rollback.")
  await mountTarget(previousTarget.accountId, previousTarget.id, deps)
  if (previousTarget.kind === "companion") {
    if (!previousHost) throw new Error("Previous Companion Host could not be restored.")
    await bindHost(previousHost, platform, deps)
    return
  }
  await deps.runtime().reloadTransport()
  deps.runtime().publishSnapshot({
    target: { id: previousTarget.id, kind: previousTarget.kind, platform },
    vaultState: "unlocked",
    connectionState: "online",
  })
}

function productionDependencies(
  registry: RuntimeTargetRegistry,
  assertCurrent: () => void
): HostOrchestrationDependencies {
  return {
    book: companionCredentialBook(),
    registry,
    runPhase: runRuntimeTargetTransitionPhase,
    activateDatabase: activateAccountDatabase,
    setContext: setActiveRuntimeTargetContext,
    // Host services are rebound explicitly after manifest negotiation and
    // authoritative sync. Suppress the generic config event here so it cannot
    // race that ordered transition; direct endpoint refreshes still notify.
    reloadTransport: () => reloadCompanionConfigForActiveTarget({ notify: false }),
    negotiateHost: async () =>
      runtimeHostSnapshotFromManifest(await transport.call("host_feature_manifest", {})),
    // The outcomes array is the sync's own detail; this seam only promises that
    // the pass completed.
    authoritativeSync: async () => {
      await runSyncDown()
    },
    readMobileMode: async () =>
      (await withDbReadRetry(() => getDb().settings.get("singleton")))?.mobileRuntimeMode,
    rebindHandoffs: (accountId) => restartMobileHostBindings({ accountId, mode: "standalone" }),
    rebindHostServices: async (_record, platform, change) => {
      if (platform === "mobile") await restartMobileHostBindings(change)
      else await restartWebHostBindings()
    },
    publishSnapshot: setRuntimeSnapshot,
    enterOffline: async () => {
      clearActiveRuntimeTargetContext()
      clearAccountDatabaseSelection()
      await suspendCompanionTransport()
      assertCurrent()
      setRuntimeSnapshot({ target: null, vaultState: "unavailable", connectionState: "offline" })
    },
  }
}

function runtimeTargetInput(record: CompanionHostRecord): UpsertCompanionTargetInput {
  return {
    accountId: record.accountNamespace,
    id: record.hostId,
    label: record.label,
    hostKind: classifyWsHost(record.endpoints.baseUrl) === "ws-lan" ? "desktop" : "cloud",
    baseUrl: record.endpoints.baseUrl,
    deviceId: record.deviceId,
    serverVersion: record.serverVersion,
    serverFingerprint: record.tlsPin ?? undefined,
    credentialRef: `companion-host:${encodeURIComponent(record.accountNamespace)}:${encodeURIComponent(record.hostId)}:device-private-jwk`,
  }
}

function connectingSnapshot(
  record: CompanionHostRecord,
  platform: CompanionClientPlatform
): RuntimeSnapshot {
  return {
    target: {
      id: record.hostId,
      kind: "companion",
      platform,
      hostKind: classifyWsHost(record.endpoints.baseUrl) === "ws-lan" ? "desktop" : "cloud",
    },
    vaultState: "unlocked",
    connectionState: "connecting",
  }
}
