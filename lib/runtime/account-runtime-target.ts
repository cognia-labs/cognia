import Dexie from "dexie"

import { AccountScopeChangedError } from "@/lib/accounts/active-account-id"
import {
  flushPendingAccountWrites,
  settlePendingAccountWrites,
} from "@/lib/accounts/pending-write-flush"
import { getAccountEpoch, isCurrentAccountEpoch } from "@/lib/accounts/switch-barrier"
import { activateAccountContentCipher } from "@/lib/accounts/content-cipher"
import { classifyWsHost } from "@/lib/connectivity/lan-classify"
import {
  activateAccountDatabase,
  activeDatabaseEpoch,
  activeDatabaseName,
  clearAccountDatabaseSelection,
} from "@/lib/db/schema"
import { getExecutionBroker } from "@/lib/execution/broker"
import { accountDatabaseName } from "./account-database-name"
import { getActiveBrowserVault } from "./browser-vault"
import { getRuntimeSnapshot, setRuntimeSnapshot } from "./runtime-snapshot-store"
import {
  markTargetDatabaseMigrationCompleted,
  migrateAccountDatabaseToTarget,
} from "./target-database-migration"
import {
  clearActiveRuntimeTargetContext,
  getActiveRuntimeTargetContext,
  getRuntimeTargetContextRevision,
  setActiveRuntimeTargetContext,
  type RuntimeTargetScope,
} from "./runtime-target-context"
import {
  runRuntimeTargetTransition,
  runRuntimeTargetTransitionPhase,
  stopRuntimeTargetSubscriptions,
  type RuntimeTargetTransitionContext,
} from "./runtime-target-lifecycle"
import {
  RuntimeTargetRegistry,
  deleteRuntimeTargetDatabases,
  encryptedRuntimeTargetDatabaseName,
  runtimeTargetDatabaseName,
  type RestoreRuntimeTargetSelection,
  type RuntimeTargetRecord,
} from "./target-registry"

interface AccountRuntimeTargetRegistry {
  getActiveTarget(localAccountId: string): Promise<RuntimeTargetRecord | null>
  ensureStandaloneTarget(localAccountId: string): Promise<RuntimeTargetRecord>
  activateTarget: RuntimeTargetRegistry["activateTarget"]
  listTargets(localAccountId: string): Promise<RuntimeTargetRecord[]>
  deleteTarget(localAccountId: string, targetId: string): Promise<void>
  deleteAccountTargets(localAccountId: string): Promise<void>
}

interface PrepareDependencies {
  registry: AccountRuntimeTargetRegistry
  migrate(input: {
    accountId: string
    targetId: string
  }): Promise<{ stage: "verified"; tables: unknown[] }>
  markCompleted(localAccountId: string, targetId: string): Promise<void>
  /**
   * Is there still a plaintext database left to fold into the encrypted
   * target? Injected so the steady-state skip is testable without Dexie.
   */
  hasPendingMigration?(input: { accountId: string; targetId: string }): Promise<boolean>
}

interface RemoveDependencies {
  registry: AccountRuntimeTargetRegistry
  deleteDatabase(name: string): Promise<void>
  databaseExists?(name: string): Promise<boolean>
}

interface TargetMount {
  activateDatabase(localAccountId: string, targetId: string): void
  setContext(localAccountId: string, targetId: string): void
}

interface SwitchDependencies extends TargetMount {
  registry: AccountRuntimeTargetRegistry
  getContext?(): RuntimeTargetScope | null
  hasRunningStandaloneTurn(): boolean
  assertCredentialAvailable(target: RuntimeTargetRecord): Promise<void>
  finalizeCaptures?(
    context: RuntimeTargetTransitionContext,
    assertCurrent: () => void
  ): Promise<void>
  stopSubscriptions(
    context: RuntimeTargetTransitionContext,
    assertCurrent: () => void
  ): Promise<void>
  reloadTransport(target: RuntimeTargetRecord, assertCurrent: () => void): Promise<void>
}

interface DetachDependencies extends TargetMount {
  registry: AccountRuntimeTargetRegistry
  finalizeCaptures?: SwitchDependencies["finalizeCaptures"]
  stopSubscriptions(): Promise<void>
  deleteDatabase(name: string): Promise<void>
  databaseExists?(name: string): Promise<boolean>
}

interface RegisterDependencies extends TargetMount {
  registry: Pick<RuntimeTargetRegistry, "upsertAndActivateCompanionTarget">
  getContext(): RuntimeTargetScope | null
}

const runtimeTargetRegistry = new RuntimeTargetRegistry()

function isMounted(target: RuntimeTargetRecord, scope: RuntimeTargetScope | null) {
  return (
    scope?.accountId === target.accountId &&
    scope.targetId === target.id &&
    activeDatabaseName() === encryptedRuntimeTargetDatabaseName(target.accountId, target.id)
  )
}

function runtimeTargetOwner(accountId: string) {
  const accountEpoch = getAccountEpoch()
  let databaseEpoch = activeDatabaseEpoch()
  let revision = getRuntimeTargetContextRevision()
  const current = () =>
    isCurrentAccountEpoch(accountEpoch) &&
    activeDatabaseEpoch() === databaseEpoch &&
    getRuntimeTargetContextRevision() === revision &&
    (getActiveRuntimeTargetContext()?.accountId ?? accountId) === accountId
  const assertCurrent = () => {
    if (!current()) throw new AccountScopeChangedError()
  }
  // Only this transition's synchronous database/context replacement advances its ownership.
  const followMount = () => {
    databaseEpoch = activeDatabaseEpoch()
    revision = getRuntimeTargetContextRevision()
  }
  let restore: RestoreRuntimeTargetSelection | undefined
  const captureSelection = (undo: RestoreRuntimeTargetSelection) => {
    restore = undo
  }
  const restoreSelection = async (fallback?: () => Promise<RuntimeTargetRecord>) => {
    if (
      getRuntimeTargetContextRevision() !== revision &&
      getActiveRuntimeTargetContext()?.accountId === accountId
    )
      throw new AccountScopeChangedError()
    // A later window may own the saved selection while this window still needs its own route back.
    if (restore) await restore()
    else if (current()) await fallback?.()
  }
  const mount = async (targetId: string, dependencies: TargetMount, isCurrent?: () => boolean) => {
    assertCurrent()
    await settlePendingAccountWrites()
    if (isCurrent && !isCurrent()) return false
    assertCurrent()
    dependencies.activateDatabase(accountId, targetId)
    dependencies.setContext(accountId, targetId)
    followMount()
    return true
  }
  const offline = async (failures: unknown[]): Promise<never> => {
    assertCurrent()
    try {
      await flushPendingAccountWrites()
    } catch (error) {
      failures.push(error)
    }
    const { suspendCompanionTransport } = await import("@/lib/tauri/transport-companion")
    assertCurrent()
    clearActiveRuntimeTargetContext()
    clearAccountDatabaseSelection()
    followMount()
    try {
      await suspendCompanionTransport()
    } catch (error) {
      failures.push(error)
    }
    assertCurrent()
    setRuntimeSnapshot({ target: null, vaultState: "unavailable", connectionState: "offline" })
    if (failures.length === 1) throw failures[0]
    throw new AggregateError(
      failures,
      "Runtime target activation failed and rollback was incomplete."
    )
  }
  return { current, assertCurrent, mount, captureSelection, restoreSelection, offline }
}

async function migrateEncryptedRuntimeTarget(input: {
  accountId: string
  targetId: string
}): Promise<{ stage: "verified"; tables: unknown[] }> {
  const vault = getActiveBrowserVault()
  if (!vault || vault.localAccountId !== input.accountId) {
    throw new Error("Browser Vault must be unlocked before account content migration.")
  }
  await settlePendingAccountWrites()
  const targetDbName = encryptedRuntimeTargetDatabaseName(input.accountId, input.targetId)
  activateAccountContentCipher(vault.createContentCipher(targetDbName))
  const legacyTargetDbName = runtimeTargetDatabaseName(input.accountId, input.targetId)
  const sourceDbName = (await Dexie.exists(legacyTargetDbName))
    ? legacyTargetDbName
    : accountDatabaseName(input.accountId)
  const result = await migrateAccountDatabaseToTarget({
    ...input,
    sourceDbName,
    targetDbName,
  })
  if (await Dexie.exists(sourceDbName)) {
    await Dexie.delete(sourceDbName)
    if (await Dexie.exists(sourceDbName)) {
      throw new Error(`Plaintext account database deletion could not be verified: ${sourceDbName}`)
    }
  }
  return result
}

/**
 * Cheap steady-state probe: two `Dexie.exists` calls, no database is opened.
 *
 * Migration is a ONE-TIME fold of a plaintext database into its encrypted
 * replacement, but it sat on the unlock path with no guard — so every unlock
 * of an already-migrated account re-activated the cipher, opened the journal
 * plus both databases and wrote a full `copying`→`verified` cycle to copy
 * nothing, during the stage the lock screen already calls the long pole. It
 * also made an unlocked Vault a hard precondition for a path that previously
 * needed none.
 */
async function plaintextSourceExists(input: {
  accountId: string
  targetId: string
}): Promise<boolean> {
  return (
    (await Dexie.exists(runtimeTargetDatabaseName(input.accountId, input.targetId))) ||
    (await Dexie.exists(accountDatabaseName(input.accountId)))
  )
}

export interface CompanionRuntimeConfigMetadata {
  baseUrl: string
  deviceId: string
  serverVersion: string
  serverFingerprint?: string
  targetId?: string
  /** Account captured when pairing began; avoids re-reading mutable boot context after persistence. */
  accountId?: string
}

export async function prepareAccountRuntimeTarget(
  localAccountId: string,
  dependencies: PrepareDependencies = {
    registry: runtimeTargetRegistry,
    migrate: migrateEncryptedRuntimeTarget,
    markCompleted: markTargetDatabaseMigrationCompleted,
  }
): Promise<RuntimeTargetRecord> {
  const active = await dependencies.registry.getActiveTarget(localAccountId)
  if (active) {
    const pending = await (dependencies.hasPendingMigration ?? plaintextSourceExists)({
      accountId: localAccountId,
      targetId: active.id,
    })
    if (pending) {
      await dependencies.migrate({ accountId: localAccountId, targetId: active.id })
      await dependencies.markCompleted(localAccountId, active.id)
    }
    return active
  }

  const target = await dependencies.registry.ensureStandaloneTarget(localAccountId)
  await dependencies.migrate({ accountId: localAccountId, targetId: target.id })
  const activated = await dependencies.registry.activateTarget(localAccountId, target.id)
  await dependencies.markCompleted(localAccountId, target.id)
  return activated
}

export async function removeAccountRuntimeTargets(
  localAccountId: string,
  dependencies: RemoveDependencies = {
    registry: runtimeTargetRegistry,
    deleteDatabase: (name) => Dexie.delete(name),
  }
): Promise<RuntimeTargetDeletionResult> {
  const targets = await dependencies.registry.listTargets(localAccountId)
  const deletedDatabases: string[] = []
  const databaseExists = dependencies.databaseExists ?? ((name: string) => Dexie.exists(name))
  for (const target of targets) {
    deletedDatabases.push(
      ...(await deleteRuntimeTargetDatabases(localAccountId, target.id, {
        deleteDatabase: dependencies.deleteDatabase,
        databaseExists,
      }))
    )
  }
  await dependencies.registry.deleteAccountTargets(localAccountId)
  const remainingTargets = await dependencies.registry.listTargets(localAccountId)
  if (remainingTargets.length > 0) {
    throw new Error(
      `Runtime target registry deletion could not be verified for ${localAccountId}: ${remainingTargets.length} row(s) remain.`
    )
  }
  return {
    accountId: localAccountId,
    targetIds: targets.map((target) => target.id),
    deletedDatabases,
    registryRowsDeleted: targets.length,
  }
}

export interface RuntimeTargetDeletionResult {
  accountId: string
  targetIds: string[]
  deletedDatabases: string[]
  registryRowsDeleted: number
}

export async function deriveCompanionRuntimeTargetId(
  config: Pick<CompanionRuntimeConfigMetadata, "baseUrl" | "serverFingerprint">
): Promise<string> {
  const identity = config.serverFingerprint?.trim().toLowerCase() || config.baseUrl
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity))
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(
    ""
  )
  return `companion-${hex.slice(0, 24)}`
}

export async function releasePreviousRuntimeTarget(
  accountId: string,
  toTargetId: string,
  scope = getActiveRuntimeTargetContext()
): Promise<void> {
  if (!scope || scope.accountId !== accountId || scope.targetId === toTargetId) return
  const { assertCurrent } = runtimeTargetOwner(accountId)
  assertCurrent()
  await runRuntimeTargetTransitionPhase(
    "release-subscriptions",
    {
      accountId,
      fromTargetId: scope.targetId,
      toTargetId,
    },
    assertCurrent
  )
  assertCurrent()
}

export async function registerCompanionRuntimeTarget(
  config: CompanionRuntimeConfigMetadata,
  dependencies: RegisterDependencies = {
    registry: runtimeTargetRegistry,
    getContext: getActiveRuntimeTargetContext,
    activateDatabase: activateAccountDatabase,
    setContext: setActiveRuntimeTargetContext,
  },
  isCurrent?: () => boolean
): Promise<RuntimeTargetRecord | null> {
  const scope = dependencies.getContext()
  const localAccountId = config.accountId ?? scope?.accountId
  if (!localAccountId) return null
  const owner = runtimeTargetOwner(localAccountId)
  const canRegister = () => owner.current() && (isCurrent?.() ?? true)
  const targetId = config.targetId ?? (await deriveCompanionRuntimeTargetId(config))
  if (isCurrent && !isCurrent()) return null
  owner.assertCurrent()
  const hostname = new URL(config.baseUrl).hostname
  const input = {
    accountId: localAccountId,
    id: targetId,
    label: hostname,
    hostKind:
      classifyWsHost(config.baseUrl) === "ws-lan" ? ("desktop" as const) : ("cloud" as const),
    baseUrl: config.baseUrl,
    deviceId: config.deviceId,
    serverVersion: config.serverVersion,
    serverFingerprint: config.serverFingerprint,
    credentialRef: `companion-host:${encodeURIComponent(localAccountId)}:${encodeURIComponent(targetId)}:device-private-jwk`,
  }
  const activate = async () => {
    owner.assertCurrent()
    await releasePreviousRuntimeTarget(localAccountId, targetId, scope)
    if (isCurrent && !isCurrent()) return null
    owner.assertCurrent()
    const activated = await dependencies.registry.upsertAndActivateCompanionTarget(
      input,
      canRegister,
      owner.captureSelection
    )
    if (canRegister()) {
      if (isMounted(activated, dependencies.getContext())) return activated
      if (await owner.mount(activated.id, dependencies, canRegister)) return activated
    }
    await owner.restoreSelection()
    if (!isCurrent || isCurrent()) owner.assertCurrent()
    return null
  }
  return scope?.accountId === localAccountId && scope.targetId !== targetId
    ? runRuntimeTargetTransition(activate)
    : activate()
}

export async function switchAccountRuntimeTarget(
  localAccountId: string,
  targetId: string,
  dependencies: SwitchDependencies = {
    registry: runtimeTargetRegistry,
    getContext: getActiveRuntimeTargetContext,
    hasRunningStandaloneTurn: () =>
      getRuntimeSnapshot().target?.kind === "standalone" &&
      getExecutionBroker()
        .list()
        .some((leg) => leg.resource === "ai-turn" && leg.state === "running"),
    activateDatabase: activateAccountDatabase,
    setContext: setActiveRuntimeTargetContext,
    assertCredentialAvailable: async (target) => {
      if (target.kind !== "companion") return
      const vault = getActiveBrowserVault()
      if (!vault || vault.localAccountId !== target.accountId) {
        throw new Error("Browser Vault must be unlocked before switching to a Companion target.")
      }
      if (!target.credentialRef || !(await vault.loadSecret(target.credentialRef))) {
        throw new Error("Companion target credentials are unavailable.")
      }
    },
    finalizeCaptures: (context, assertCurrent) =>
      runRuntimeTargetTransitionPhase("finalize-captures", context, assertCurrent),
    stopSubscriptions: (context, assertCurrent) =>
      runRuntimeTargetTransitionPhase("release-subscriptions", context, assertCurrent),
    reloadTransport: async (target, assertCurrent) => {
      const { reloadCompanionConfigForActiveTarget } =
        await import("@/lib/tauri/transport-companion")
      assertCurrent()
      const config = await reloadCompanionConfigForActiveTarget()
      if (target.kind === "companion" ? config?.targetId !== target.id : config) {
        throw new Error(`Companion transport did not activate runtime target ${target.id}.`)
      }
    },
  }
): Promise<RuntimeTargetRecord> {
  const owner = runtimeTargetOwner(localAccountId)
  owner.assertCurrent()
  if (dependencies.hasRunningStandaloneTurn()) {
    throw new Error("A standalone chat turn must stop or finish before switching runtime targets.")
  }
  const loadTarget = async (id: string) => {
    owner.assertCurrent()
    const targets = await dependencies.registry.listTargets(localAccountId)
    const target = targets.find((candidate) => candidate.id === id)
    if (!target) {
      throw new Error(`Runtime target ${id} does not exist for account ${localAccountId}.`)
    }
    return target
  }
  const saved = await dependencies.registry.getActiveTarget(localAccountId)
  const target = await loadTarget(targetId)
  owner.assertCurrent()
  const scope = dependencies.getContext?.()
  if (saved?.id === target.id && isMounted(target, scope ?? null)) return target
  const fromTargetId = scope === undefined ? (saved?.id ?? null) : (scope?.targetId ?? null)
  await dependencies.assertCredentialAvailable(target)
  owner.assertCurrent()

  const transition = {
    accountId: localAccountId,
    fromTargetId,
    toTargetId: target.id,
  }
  const bind = async (record: RuntimeTargetRecord) => {
    await owner.mount(record.id, dependencies)
    owner.assertCurrent()
    await dependencies.reloadTransport(record, owner.assertCurrent)
    owner.assertCurrent()
  }
  await dependencies.finalizeCaptures?.(transition, owner.assertCurrent)
  owner.assertCurrent()
  return runRuntimeTargetTransition(async () => {
    owner.assertCurrent()
    await dependencies.stopSubscriptions(transition, owner.assertCurrent)
    owner.assertCurrent()
    const activated = await dependencies.registry.activateTarget(
      localAccountId,
      target.id,
      undefined,
      owner.captureSelection
    )
    try {
      await bind(activated)
      return activated
    } catch (error) {
      try {
        if (owner.current() && fromTargetId) {
          await dependencies.stopSubscriptions(
            {
              accountId: localAccountId,
              fromTargetId: activated.id,
              toTargetId: fromTargetId,
            },
            owner.assertCurrent
          )
        }
        await owner.restoreSelection(
          saved ? () => dependencies.registry.activateTarget(localAccountId, saved.id) : undefined
        )
        if (fromTargetId) await bind(await loadTarget(fromTargetId))
      } catch (rollbackError) {
        return owner.offline([error, rollbackError])
      }
      if (!fromTargetId) return owner.offline([error])
      throw error
    }
  })
}

/**
 * Remove the active Web Companion target after its credentials have been
 * revoked. The active pointer and physical database are switched first so no
 * repository or queue can continue writing into the detached target.
 */
export async function detachActiveCompanionRuntimeTarget(
  dependencies: DetachDependencies = {
    registry: runtimeTargetRegistry,
    activateDatabase: activateAccountDatabase,
    setContext: setActiveRuntimeTargetContext,
    finalizeCaptures: (context, assertCurrent) =>
      runRuntimeTargetTransitionPhase("finalize-captures", context, assertCurrent),
    stopSubscriptions: stopRuntimeTargetSubscriptions,
    deleteDatabase: (name) => Dexie.delete(name),
  }
): Promise<RuntimeTargetRecord | null> {
  const scope = getActiveRuntimeTargetContext()
  if (!scope) return null
  const owner = runtimeTargetOwner(scope.accountId)
  const active = await dependencies.registry.getActiveTarget(scope.accountId)
  owner.assertCurrent()
  if (!active || active.id !== scope.targetId || active.kind !== "companion") {
    return active
  }

  const standalone = await dependencies.registry.ensureStandaloneTarget(scope.accountId)
  owner.assertCurrent()
  await dependencies.finalizeCaptures?.(
    {
      accountId: scope.accountId,
      fromTargetId: active.id,
      toTargetId: standalone.id,
    },
    owner.assertCurrent
  )
  owner.assertCurrent()
  const activated = await runRuntimeTargetTransition(async () => {
    owner.assertCurrent()
    await dependencies.stopSubscriptions()
    owner.assertCurrent()
    const activated = await dependencies.registry.activateTarget(scope.accountId, standalone.id)
    await owner.mount(activated.id, dependencies)
    return activated
  })
  owner.assertCurrent()
  await dependencies.registry.deleteTarget(scope.accountId, active.id)
  owner.assertCurrent()
  // The detached target's encrypted database — the one this window ran against
  // — and its Router + Fusion ledger go with the plaintext name.
  await deleteRuntimeTargetDatabases(scope.accountId, active.id, {
    deleteDatabase: (name) => {
      owner.assertCurrent()
      return dependencies.deleteDatabase(name)
    },
    databaseExists: dependencies.databaseExists ?? ((name) => Dexie.exists(name)),
  })
  owner.assertCurrent()
  return activated
}
