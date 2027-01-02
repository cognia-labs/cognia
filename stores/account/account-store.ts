/**
 * Zustand store (`useAccountStore` / `createAccountStore`) managing local
 * Cognia accounts, vault locking/unlocking, and active account scope.
 *
 * Coordinates registry boot reads, account creation and deletion, auto-unlock
 * error reporting, and host-side unlock flows.
 */
import type { PersonalCredentialContext } from "@/lib/execution/personal-credential"
import { notifyAccountScopeChanged } from "@/lib/accounts/active-account-id"
import Dexie from "dexie"
import { create, type UseBoundStore, type StoreApi } from "zustand"

import { LocalAccountRegistry, generateAccountId } from "@/lib/accounts/account-db"
import {
  AccountRegistryBootError,
  readAccountRegistryForBoot,
  type AccountRegistryBootErrorCode,
} from "@/lib/accounts/registry-boot-read"
import type { LocalAccountRecord } from "@/lib/accounts/account-types"
import { withAccountProvisioningLock } from "@/lib/accounts/provisioning-lock"
import {
  bumpAccountEpoch,
  inspectActiveWorkloads,
  runRegisteredAccountTeardownHooks,
  withAccountSwitchLock,
  type ActiveWorkloadSummary,
} from "@/lib/accounts/switch-barrier"
import {
  deviceLocalAccountId,
  isDeviceLocalAccountEnabled,
  isDeviceManagedAccount,
  isDeviceUnlockSupported,
  isRememberedOnDevice,
  desktopLocalAccountPassword,
  clearDesktopLocalAccountPassword,
  readDeviceUnlockSecret,
  saveDeviceUnlockSecret,
  clearDeviceUnlockSecret,
  saveDesktopLocalAccountRecoveryKey,
  readDesktopLocalAccountRecoveryKey,
  clearDesktopLocalAccountRecoveryKey,
} from "@/lib/accounts/desktop-local-account"
import {
  AccountContentCipher,
  activateAccountContentCipher,
  lockAccountContentCipher,
} from "@/lib/accounts/content-cipher"
import {
  createPasswordVerifier,
  recoverNativePassword,
  rotateNativePassword,
  unbindLocalAccount,
  verifyPassword,
} from "@/lib/accounts/password-client"
import { assertPasswordMeetsPolicy } from "@/lib/accounts/password-policy"
import {
  DEV_LOCAL_ACCOUNT_DISPLAY_NAME,
  DEV_LOCAL_ACCOUNT_ID,
  DEV_LOCAL_ACCOUNT_PASSWORD,
  E2E_ACCOUNT_ID,
  E2E_COMPLETED_ONBOARDING,
  E2E_ONBOARDING_KEY,
  isDevAutoUnlockEnabled,
  isDevLocalAccountEnabled,
} from "@/lib/accounts/dev-auto-unlock"
import {
  forgetTabSessionUnlock,
  readTabSessionUnlock,
  rememberTabSessionUnlock,
} from "@/lib/accounts/tab-session-unlock"
import {
  clearQuickUnlockDeviceMaterial,
  enrollQuickUnlock,
  removeQuickUnlock,
  verifyQuickUnlock,
  type QuickUnlockOutcome,
} from "@/lib/accounts/quick-unlock/client"
import { withLockoutCleared } from "@/lib/accounts/quick-unlock/types"
import type { QuickUnlockMethod } from "@/lib/accounts/quick-unlock/types"
import { removeNativeBiometricSecret } from "@/lib/accounts/quick-unlock/native-biometric"
import { withFusionDatabase } from "@/lib/router-fusion/gate/database-name"
import { deletePluginDatabasesForMain } from "@/lib/db/plugin-databases"
import { purgeAccountAppData } from "@/lib/tauri/account-app-data"
import {
  AccountUnlockError,
  asUnlockError,
  codeOf,
  type AccountUnlockErrorCode,
} from "@/lib/accounts/account-unlock-error"
import { publishUnlockStage } from "@/lib/accounts/unlock-progress"
import { isCapacitor, isTauri } from "@/lib/platform/detect"
import {
  changeBrowserVaultPassword,
  browserVaultExists,
  clearPendingVaultRecoveryKey,
  deleteBrowserVault,
  getActiveBrowserVault,
  lockBrowserVault,
  provisionBrowserVault,
  readPendingVaultRecoveryKey,
  resetBrowserVaultPasswordWithRecoveryKey,
  rotateBrowserVaultRecoveryKey,
  unlockBrowserVault,
  verifyBrowserVaultPassword,
} from "@/lib/runtime/browser-vault"
import {
  AccountRegistryError,
  accountDatabaseName,
  encryptedAccountDatabaseName,
} from "@/lib/runtime/account-database-name"
import {
  prepareAccountRuntimeTarget,
  removeAccountRuntimeTargets,
} from "@/lib/runtime/account-runtime-target"
import {
  encryptedRuntimeTargetDatabaseName,
  RuntimeTargetRegistry,
  type RuntimeTargetRecord,
} from "@/lib/runtime/target-registry"
import {
  markTargetDatabaseMigrationCompleted,
  migrateAccountDatabaseToTarget,
} from "@/lib/runtime/target-database-migration"
import {
  clearActiveRuntimeTargetContext,
  getActiveRuntimeTargetContext,
  getRuntimeTargetContextRevision,
  LOCAL_HOST_TARGET_ID,
  setActiveRuntimeTargetContext,
  UNNAMED_PHONE_TARGET_ID,
} from "@/lib/runtime/runtime-target-context"
import {
  runRuntimeTargetTransition,
  stopRuntimeTargetSubscriptions,
} from "@/lib/runtime/runtime-target-lifecycle"
import { publishTopic } from "@/lib/runtime/topics"
import type {} from "@/types/account/events"
import {
  activateAccountDatabase,
  clearAccountDatabaseSelection,
  getDb,
  withDbReadRetry,
} from "@/lib/db/schema"
import {
  flushPendingAccountWrites,
  settlePendingAccountWrites,
} from "@/lib/accounts/pending-write-flush"
import {
  activateAccountStorageLifecycle,
  activateAccountStorageLifecycles,
  clearAccountStorageLifecycles,
  purgeAccountStorageLifecycles,
} from "@/lib/accounts/account-storage-registry"
import { bumpPerformanceSecurityGeneration } from "@/lib/perf/security-generation"
import {
  activatePluginRuntimeAccount,
  clearPluginRuntimeAccount,
} from "@/lib/plugin/security/account-runtime-gate"
import type { ProfileCloudIdentityCleanup } from "@/lib/identity/forget-profile-identity"
import {
  deleteDatabaseAndSecrets,
  forgetSecretsOfDeletedDatabases,
} from "@/lib/settings/provider-secret-store"

export interface CreateLocalAccountInput {
  id?: string
  displayName: string
  password: string
  activate?: boolean
  protection?: LocalAccountRecord["protection"]
}

export interface DeleteLocalAccountOptions {
  credentialContext?: PersonalCredentialContext
  replacementAccountId?: string
}

export interface UnlockAccountOptions {
  /**
   * Desktop only. `true` keeps the password just proved in the native secret
   * store so the profile opens without a prompt from now on, `false` turns
   * that off, absent leaves the choice as it was.
   */
  rememberOnDevice?: boolean
}

/**
 * Why a profile that should have opened on its own did not.
 *
 * Only a remembered password profile produces one: its password still works,
 * so boot falls back to the lock screen and says why instead of failing.
 *
 *  - `secret-store-unavailable`: the native store could not be read (locked,
 *    access denied). The secret is kept, and the next launch tries again.
 *  - `secret-missing`: the store answered but held nothing, so the option was
 *    turned off.
 *  - `secret-rejected`: the stored password no longer opens the profile (it was
 *    changed elsewhere), so the stale copy was forgotten and the option turned
 *    off.
 *  - `unlock-failed`: the secret was fine but activation failed for another
 *    reason, reported in `message`.
 */
export interface AutoUnlockFailure {
  accountId: string
  reason: "secret-store-unavailable" | "secret-missing" | "secret-rejected" | "unlock-failed"
  message?: string
}

export interface AccountStoreState {
  accounts: LocalAccountRecord[]
  activeAccountId: string | null
  unlockedAccountId: string | null
  loaded: boolean
  loading: boolean
  locked: boolean
  error: string | null
  /**
   * The typed bucket of the failure `error` describes. Meaningful only while
   * `error` is set (both are written together, by the one failure path), so a
   * screen can branch on what failed instead of matching prose.
   */
  errorCode: AccountUnlockErrorCode | null
  /** A failed registry boot read must never be treated as an empty registry. */
  bootFailure: { code: AccountRegistryBootErrorCode } | null
  pendingRecoveryKey: string | null
  /**
   * Whose key `pendingRecoveryKey` is. Acknowledging it may delete a stored
   * copy, and only the profile the key belongs to may lose one: the manage
   * dialog creates a second profile without activating it, so the active
   * profile is the wrong thing to ask.
   */
  pendingRecoveryKeyAccountId: string | null
  /** Set when boot could not open a remembered profile on its own. */
  autoUnlockFailure: AutoUnlockFailure | null
  accountRevision: number

  load: () => Promise<void>
  createAccount: (input: CreateLocalAccountInput) => Promise<LocalAccountRecord>
  unlockAccount: (
    localAccountId: string,
    password: string,
    options?: UnlockAccountOptions
  ) => Promise<void>
  /**
   * Turn "unlock automatically on this device" on or off for a password
   * profile. Enabling requires the profile's password, which is exactly the
   * secret that gets stored. Desktop only.
   */
  setRememberOnDevice: (
    localAccountId: string,
    enabled: boolean,
    password?: string
  ) => Promise<LocalAccountRecord>
  /**
   * Open an account with an enrolled PIN, pattern or passkey.
   *
   * Resolves to the outcome rather than throwing on a wrong secret, because
   * the attempt count has to be persisted either way and an exception is how
   * that gets skipped.
   */
  unlockAccountWithQuickMethod: (
    localAccountId: string,
    method: QuickUnlockMethod,
    canonicalSecret: string,
    signal?: AbortSignal
  ) => Promise<QuickUnlockOutcome>
  /** Add a quick-unlock method. Requires the account password. */
  enrollQuickUnlockMethod: (args: {
    localAccountId: string
    method: QuickUnlockMethod
    canonicalSecret: string
    password: string
    verifier?: Record<string, unknown>
    signal?: AbortSignal
  }) => Promise<void>
  /** Remove one method. The password and every other method are untouched. */
  removeQuickUnlockMethod: (localAccountId: string, method: QuickUnlockMethod) => Promise<void>
  /**
   * Re-enable a method disabled by the attempt cap.
   *
   * Requires the password, because proving it is exactly what earns the reset.
   * There is no lock-screen path to this, which is what keeps the cap a cap
   * rather than a speed bump.
   */
  clearQuickUnlockLockout: (
    localAccountId: string,
    method: QuickUnlockMethod,
    password: string
  ) => Promise<void>
  /**
   * Redeem the Vault recovery key and rotate the password in one step across
   * Browser, Tauri desktop, and Capacitor mobile runtimes.
   */
  unlockAccountWithRecoveryKey: (
    localAccountId: string,
    recoveryKey: string,
    newPassword: string
  ) => Promise<void>
  /**
   * Mint and persist a replacement Vault recovery key for an unlocked
   * password-protected profile, invalidating any earlier recovery key.
   */
  rotateRecoveryKey: (localAccountId: string, currentPassword: string) => Promise<string>
  inspectActiveWorkloads: () => ActiveWorkloadSummary
  switchAccount: (localAccountId: string, password?: string) => Promise<void>
  renameAccount: (localAccountId: string, displayName: string) => Promise<LocalAccountRecord>
  changePassword: (
    localAccountId: string,
    currentPassword: string,
    newPassword: string
  ) => Promise<LocalAccountRecord>
  setAccountAvatar: (
    localAccountId: string,
    avatarDataUrl: string | null
  ) => Promise<LocalAccountRecord>
  deleteAccount: (
    localAccountId: string,
    options?: DeleteLocalAccountOptions
  ) => Promise<LocalAccountDeletionResult>
  /**
   * Discard this device's own local workspace when the device can no longer
   * open it (its device credential or vault is gone, e.g. after a system
   * restore or on a new phone), then boot again so a fresh one is provisioned.
   * A device workspace never shows its owner a recovery key, so nothing else
   * can open the old data; restoring means importing a backup afterwards.
   */
  resetDeviceWorkspace: (localAccountId: string) => Promise<void>
  lock: () => Promise<void>
  acknowledgeRecoveryKey: () => void
}

export interface AccountStoreDependencies {
  registry: LocalAccountRegistry
  dropAccountDatabase: (localAccountId: string) => Promise<void>
  purgeAccountLocalState: (localAccountId: string) => Promise<void>
  /**
   * Remove the files the account keeps under AppData (generated videos,
   * composer staging copies), across all its databases.
   */
  purgeAccountFiles: (localAccountId: string) => Promise<void>
  /** Its GitHub credentials are leftovers from now on, for a person to clear (ADR-0287). */
  forgetGithubCredentialClaims: (localAccountId: string) => Promise<void>
  activateAccountLocalState: (localAccountId: string) => Promise<void>
  clearAccountLocalState: () => void
  prepareRuntimeTarget: (localAccountId: string) => Promise<RuntimeTargetRecord>
  readActiveRuntimeTarget: (localAccountId: string) => Promise<RuntimeTargetRecord | null>
  prepareDatabase: () => Promise<unknown>
  removeRuntimeTargets: (localAccountId: string) => Promise<unknown>
  clearSubscriptionRuntime: (localAccountId: string) => Promise<void>
  /**
   * Release the live per-target subscriptions before the database closes.
   * Wired only into the target-switch path before ADR-0009's lock path was
   * audited; a lock that skips it leaves module-level subscribers running
   * against a database selection that no longer exists.
   */
  stopRuntimeSubscriptions: () => Promise<void>
  /** Stop and revoke every plugin runtime before the LocalProfile changes. */
  teardownPluginRuntime: (localAccountId: string) => Promise<void>
  /** Bind the unlocked account DEK to the exact physical database before open. */
  activateContentCipher: (localAccountId: string, databaseName: string) => void
  /** Copy a legacy desktop profile into its encrypted physical database. */
  migrateLocalContentDatabase: (localAccountId: string) => Promise<void>
  /**
   * Remove the profile's cloud identity: revoke and clear its Logto session,
   * drop its user binding, forget its collaboration server, and tell the host
   * to forget the person when the profile is the one the host holds. Reports
   * per-step outcomes and never throws (ADR-0149 section 9).
   */
  forgetCloudIdentity: (
    localAccountId: string,
    options: { hostBound: boolean; credentialContext?: PersonalCredentialContext }
  ) => Promise<ProfileCloudIdentityCleanup>
}

export interface LocalAccountDeletionResult {
  accountId: string
  wasActive: boolean
  registryDeleted: true
  accountDatabaseDeleted: true
  runtimeTargetsDeleted: boolean
  localStatePurged: true
  /**
   * Whether the account's AppData files are gone. False when one was held
   * open; the retention sweep removes it once its database no longer exists.
   */
  accountFilesPurged: boolean
  browserVaultDeleted: boolean
  /** What happened to the profile's cloud identity. Inspect `failures` and `tokensMayRemainLive`. */
  cloudIdentity: ProfileCloudIdentityCleanup
}

export type AccountStore = UseBoundStore<StoreApi<AccountStoreState>>

const DEFAULT_STATE = {
  accounts: [],
  activeAccountId: null,
  unlockedAccountId: null,
  loaded: false,
  loading: false,
  locked: false,
  error: null,
  errorCode: null,
  bootFailure: null,
  pendingRecoveryKey: null,
  pendingRecoveryKeyAccountId: null,
  autoUnlockFailure: null,
  accountRevision: 0,
}

class MobileSelectionSuperseded extends AccountUnlockError {
  constructor(readonly ownerUnlocked: boolean) {
    super("unknown", "Mobile runtime target changed during unlock")
  }
}

export function createAccountStore(
  dependencyOverrides: Partial<AccountStoreDependencies> = {}
): AccountStore {
  const runtimeTargets = new RuntimeTargetRegistry()
  let pendingLock: Promise<void> | null = null
  let authenticationGeneration = 0
  let authenticationTail: Promise<unknown> = Promise.resolve()
  const trackUnlock = <T>(operation: () => Promise<T>): Promise<T> => {
    const generation = authenticationGeneration
    const cleanupAtRequest = pendingLock?.then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error })
    )
    const task = authenticationTail.then(async () => {
      if (cleanupAtRequest) {
        const cleanup = await cleanupAtRequest
        if (!cleanup.ok) throw cleanup.error
      }
      if (pendingLock) await pendingLock
      if (generation !== authenticationGeneration) throw new Error("Account changed during unlock")
      return operation()
    })
    authenticationTail = task.catch(() => undefined)
    return task
  }
  const dependencies: AccountStoreDependencies = {
    registry: new LocalAccountRegistry(),
    dropAccountDatabase: dropDexieAccountDatabase,
    purgeAccountLocalState: purgeLocalStorageForAccount,
    purgeAccountFiles: purgeAccountAppData,
    forgetGithubCredentialClaims: async (localAccountId) => {
      const { forgetGithubCredentialClaims } =
        await import("@/lib/credentials/github-credential-claims")
      await forgetGithubCredentialClaims(localAccountId)
    },
    activateAccountLocalState: activateBrowserAccountLocalState,
    clearAccountLocalState: clearBrowserAccountLocalState,
    prepareRuntimeTarget: prepareAccountRuntimeTarget,
    readActiveRuntimeTarget: (localAccountId) => runtimeTargets.getActiveTarget(localAccountId),
    prepareDatabase: async () => {
      const { ensureActiveDatabaseReady } = await import("@/lib/db/boot")
      return ensureActiveDatabaseReady()
    },
    removeRuntimeTargets: async (localAccountId) => {
      const removed = await removeAccountRuntimeTargets(localAccountId)
      // ADR-0256: what each deleted target database kept in the keyring goes too.
      await forgetSecretsOfDeletedDatabases(removed.deletedDatabases)
      return removed
    },
    stopRuntimeSubscriptions: stopRuntimeTargetSubscriptions,
    teardownPluginRuntime: async (localAccountId) => {
      const { teardownPluginAccountRuntime } =
        await import("@/lib/plugin/security/account-isolation")
      await teardownPluginAccountRuntime(localAccountId)
    },
    activateContentCipher: (localAccountId, databaseName) => {
      const vault = getActiveBrowserVault()
      if (!vault || vault.localAccountId !== localAccountId) {
        throw new AccountUnlockError(
          "vault-not-provisioned",
          "The account content key is not unlocked."
        )
      }
      activateAccountContentCipher(vault.createContentCipher(databaseName))
    },
    migrateLocalContentDatabase: migrateLocalAccountContentDatabase,
    forgetCloudIdentity: async (localAccountId, options) => {
      const { forgetProfileCloudIdentity } = await import("@/lib/identity/forget-profile-identity")
      return forgetProfileCloudIdentity(localAccountId, {
        hostBound: options.hostBound,
        ...(options.credentialContext ? { credentialContext: options.credentialContext } : {}),
      })
    },
    clearSubscriptionRuntime: async (localAccountId) => {
      if (!isTauri() && !isCapacitor()) {
        const { hasWebCompanionTarget } = await import("@/lib/platform/web-companion")
        if (!hasWebCompanionTarget()) return
      }
      const { clearSubscriptionRuntime } = await import("@/lib/subscription/core/transport")
      await clearSubscriptionRuntime(localAccountId)
    },
    ...dependencyOverrides,
  }

  const rollbackNativeAccountActivation = async (
    localAccountId: string,
    cause: unknown
  ): Promise<unknown[]> => {
    if (cause instanceof MobileSelectionSuperseded && cause.ownerUnlocked) return []
    const failures: unknown[] = []
    for (const rollback of [
      () => flushPendingAccountWrites(),
      () => dependencies.teardownPluginRuntime(localAccountId),
      () => unbindLocalAccount(),
      () => lockAccountContentCipher(),
      () => lockBrowserVault(),
      ...(cause instanceof MobileSelectionSuperseded
        ? []
        : [clearActiveRuntimeTargetContext, clearAccountDatabaseSelection]),
    ]) {
      try {
        await rollback()
      } catch (error) {
        failures.push(error)
      }
    }
    return failures
  }

  return create<AccountStoreState>((set, get) => {
    const setFailure = (error: unknown): Error => {
      if (error instanceof MobileSelectionSuperseded && error.ownerUnlocked) return error
      const normalized = toError(error)
      // A boot whose rollback also failed wraps the cause first.
      const cause =
        error instanceof AggregateError && error.errors.length > 0 ? error.errors[0] : error
      set({ error: normalized.message, errorCode: codeOf(cause), loading: false })
      return normalized
    }

    const findAccount = async (localAccountId: string): Promise<LocalAccountRecord> => {
      const existing = get().accounts.find((account) => account.id === localAccountId)
      if (existing) return existing
      const accounts = await dependencies.registry.listAccounts()
      const account = accounts.find((candidate) => candidate.id === localAccountId)
      if (!account) {
        throw new Error(`Local account ${localAccountId} does not exist.`)
      }
      set((state) => ({
        accounts,
        locked: computeLocked(accounts, state.activeAccountId, state.unlockedAccountId),
      }))
      return account
    }

    const prepareSelectedDatabase = async (
      localAccountId: string,
      targetId?: string,
      assertCurrent?: () => void
    ) => {
      await settlePendingAccountWrites()
      assertCurrent?.()
      const databaseName = targetId
        ? encryptedRuntimeTargetDatabaseName(localAccountId, targetId)
        : encryptedAccountDatabaseName(localAccountId)
      dependencies.activateContentCipher(localAccountId, databaseName)
      if (!targetId) {
        await dependencies.migrateLocalContentDatabase(localAccountId)
        assertCurrent?.()
      }
      activateSelectedDatabase(localAccountId, targetId)
      await dependencies.prepareDatabase()
      assertCurrent?.()
    }

    const activateMobileDatabase = async (accountId: string, assertCurrent?: () => void) => {
      const accountRevision = get().accountRevision
      const routeRevision = getRuntimeTargetContextRevision()
      const assertSelection = () => {
        if (getRuntimeTargetContextRevision() !== routeRevision) {
          const owner = getActiveRuntimeTargetContext()
          if (owner) {
            const ownerUnlocked =
              get().unlockedAccountId === owner.accountId &&
              getActiveBrowserVault()?.localAccountId === owner.accountId
            throw new MobileSelectionSuperseded(ownerUnlocked)
          }
          throw new Error("Account changed during unlock")
        }
        if (get().accountRevision !== accountRevision)
          throw new Error("Account changed during unlock")
        assertCurrent?.()
      }
      const active = getActiveRuntimeTargetContext()
      if (active?.accountId === accountId && get().unlockedAccountId === accountId) {
        const current = active.targetId === UNNAMED_PHONE_TARGET_ID ? undefined : active.targetId
        return prepareSelectedDatabase(accountId, current, assertSelection)
      }
      return runRuntimeTargetTransition(async () => {
        const readMode = async () =>
          (await withDbReadRetry(() => getDb().settings.get("singleton")))?.mobileRuntimeMode
        let targetId: string | undefined
        try {
          targetId = (await dependencies.readActiveRuntimeTarget(accountId))?.id
          assertSelection()
          await prepareSelectedDatabase(accountId, targetId, assertSelection)
          if (targetId && (await readMode()) === "standalone") {
            assertSelection()
            targetId = undefined
            await prepareSelectedDatabase(accountId, targetId, assertSelection)
            if ((await readMode()) !== "standalone") {
              const { saveSettings } = await import("@/lib/db/settings")
              assertSelection()
              await saveSettings({ mobileRuntimeMode: "standalone" }, { mirrorToHost: false })
            }
          }
        } finally {
          assertSelection()
        }
        setActiveRuntimeTargetContext(accountId, targetId ?? UNNAMED_PHONE_TARGET_ID)
      })
    }

    /**
     * `rememberSecret` is the password the caller just proved, handed down so
     * the browser tab-session resume can reuse it after a reload. It is stored
     * only once the whole activation has succeeded, and only in a browser.
     * Callers that already unlocked from a remembered secret pass nothing.
     */
    const activateUnlockedAccount = async (
      localAccountId: string,
      rememberSecret?: string,
      assertCurrent?: () => void,
      commitSession?: () => void
    ): Promise<void> => {
      assertCurrent?.()
      const previousUnlockedAccountId = get().unlockedAccountId
      if (previousUnlockedAccountId && previousUnlockedAccountId !== localAccountId) {
        notifyAccountScopeChanged()
        await settlePendingAccountWrites()
        assertCurrent?.()
        await dependencies.teardownPluginRuntime(previousUnlockedAccountId)
        assertCurrent?.()
        await dependencies.clearSubscriptionRuntime(previousUnlockedAccountId)
        assertCurrent?.()
        dependencies.clearAccountLocalState()
      }
      await dependencies.registry.setActiveAccountId(localAccountId)
      notifyAccountScopeChanged()
      assertCurrent?.()
      let target: RuntimeTargetRecord | null = null
      if (shouldUseBrowserVault()) {
        publishUnlockStage(localAccountId, "preparing-runtime")
        target = await dependencies.prepareRuntimeTarget(localAccountId)
        assertCurrent?.()
      }
      // The long pole. `lock()` closed the cached Dexie connection, so this
      // re-opens the schema, re-adopts plugin tables and re-seeds — seconds of
      // work that the lock screen has to be able to name.
      publishUnlockStage(localAccountId, "opening-database")
      if (isCapacitor()) {
        await activateMobileDatabase(localAccountId, assertCurrent)
      } else {
        await prepareSelectedDatabase(localAccountId, target?.id)
        assertCurrent?.()
        setActiveRuntimeTargetContext(localAccountId, target?.id ?? LOCAL_HOST_TARGET_ID)
        if (
          process.env.NEXT_PUBLIC_E2E === "1" &&
          localAccountId === E2E_ACCOUNT_ID &&
          target?.kind === "standalone" &&
          isDevAutoUnlockEnabled() &&
          !isTauri() &&
          window.sessionStorage.getItem(E2E_ONBOARDING_KEY) === "1"
        ) {
          window.sessionStorage.removeItem(E2E_ONBOARDING_KEY)
          const current = await withDbReadRetry(() => getDb().settings.get("singleton"))
          if (!current?.onboardingProgress) {
            const { saveSettings } = await import("@/lib/db/settings")
            assertCurrent?.()
            await saveSettings(E2E_COMPLETED_ONBOARDING, { mirrorToHost: false })
          }
          assertCurrent?.()
        }
      }
      publishUnlockStage(localAccountId, "activating")
      await dependencies.activateAccountLocalState(localAccountId)
      assertCurrent?.()
      const record = get().accounts.find((account) => account.id === localAccountId)
      const pendingDesktopRecovery =
        (isTauri() || isCapacitor()) &&
        localAccountId === deviceLocalAccountId() &&
        record?.protection === "password"
          ? await readDesktopLocalAccountRecoveryKey().catch(() => null)
          : null
      const pendingVaultRecovery =
        !pendingDesktopRecovery && record?.protection !== "device"
          ? await readPendingVaultRecoveryKey(localAccountId).catch(() => null)
          : null
      const pendingHandoverKey = pendingDesktopRecovery ?? pendingVaultRecovery
      assertCurrent?.()
      // Ownership transfers before publishing unlocked state: that update
      // unmounts the unlock view and aborts its now-completed request.
      commitSession?.()
      set((state) => ({
        activeAccountId: localAccountId,
        unlockedAccountId: localAccountId,
        locked: false,
        error: null,
        autoUnlockFailure: null,
        accountRevision: state.accountRevision + 1,
        // A recovery key still waiting in the secret store or vault is surfaced
        // here until it is acknowledged. An unreadable store must not fail an
        // unlock the password already proved: the key is simply shown on a
        // later unlock, once the store answers.
        ...(pendingHandoverKey
          ? {
              pendingRecoveryKey: pendingHandoverKey,
              pendingRecoveryKeyAccountId: localAccountId,
            }
          : {}),
      }))
      if (rememberSecret) rememberTabSessionUnlock(localAccountId, rememberSecret)
      publishUnlockStage(localAccountId, "ready")
    }

    /**
     * Re-open the vault from a secret this tab already used successfully.
     *
     * Returns the unlocked account id, or null to leave the gate up. Every
     * failure path is silent and forgets the secret rather than throwing: a
     * stale or wrong remembered value must degrade to "type your password",
     * never to a boot that cannot settle. See `lib/accounts/tab-session-unlock.ts`.
     */
    const resumeTabSessionUnlock = async (
      accounts: LocalAccountRecord[],
      activeAccountId: string | null
    ): Promise<string | null> => {
      if (!activeAccountId) return null
      if (!accounts.some((account) => account.id === activeAccountId)) return null
      const password = readTabSessionUnlock(activeAccountId)
      if (!password) return null
      try {
        if (!(await browserVaultExists(activeAccountId))) {
          forgetTabSessionUnlock(activeAccountId)
          return null
        }
        await unlockBrowserVault(activeAccountId, password)
        await activateUnlockedAccount(activeAccountId)
        return activeAccountId
      } catch {
        forgetTabSessionUnlock(activeAccountId)
        publishUnlockStage(activeAccountId, "failed")
        return null
      }
    }

    /**
     * Forget a stored device secret the profile no longer opens with, and turn
     * the option off so boot stops trying it. Best-effort on both halves: a
     * stale secret is harmless beyond the one refused attempt it costs.
     */
    const forgetRejectedDeviceSecret = async (localAccountId: string): Promise<void> => {
      await clearDeviceUnlockSecret(localAccountId).catch(() => undefined)
      try {
        const updated = await dependencies.registry.updateRememberOnDevice(localAccountId, false)
        set((state) => ({ accounts: upsertAccount(state.accounts, updated) }))
      } catch {
        // The registry refusing leaves the flag on; the next boot finds no
        // secret and reports `secret-missing`, which turns it off again.
      }
    }

    /**
     * Turn "unlock automatically on this device" on or off. The caller has
     * already proven `password`.
     *
     * Enabling writes the secret first and the registry flag second, so boot
     * never sees the flag without a secret behind it; a refused registry write
     * takes the secret back out. Disabling runs the other way round: the flag
     * is what boot consults, so clearing it is what turns the option off, and
     * the secret is removed after it on a best-effort basis.
     */
    const applyRememberOnDevice = async (
      localAccountId: string,
      enabled: boolean,
      password?: string
    ): Promise<LocalAccountRecord> => {
      if (!enabled) {
        const updated = await dependencies.registry.updateRememberOnDevice(localAccountId, false)
        set((state) => ({ accounts: upsertAccount(state.accounts, updated) }))
        await clearDeviceUnlockSecret(localAccountId).catch(() => undefined)
        return updated
      }
      if (!isDeviceUnlockSupported()) {
        throw new AccountUnlockError(
          "secret-store-unavailable",
          "Automatic unlock needs this device's secure credential store, which this runtime does not have."
        )
      }
      assertPasswordProvided(password)
      try {
        await saveDeviceUnlockSecret(localAccountId, password)
      } catch (error) {
        throw new AccountUnlockError(
          "secret-store-unavailable",
          `This device's credential store did not keep the password: ${toError(error).message}`
        )
      }
      try {
        const updated = await dependencies.registry.updateRememberOnDevice(localAccountId, true)
        set((state) => ({ accounts: upsertAccount(state.accounts, updated) }))
        return updated
      } catch (error) {
        await clearDeviceUnlockSecret(localAccountId).catch(() => undefined)
        throw error
      }
    }

    /**
     * Open a remembered password profile from the native secret store.
     *
     * Never throws. The profile's password still works, so every failure ends
     * on the ordinary lock screen with `autoUnlockFailure` saying why, rather
     * than on a boot error the owner cannot act on.
     */
    const openRememberedAccount = async (account: LocalAccountRecord): Promise<string | null> => {
      let secret: string | null
      try {
        secret = await readDeviceUnlockSecret(account.id)
      } catch (error) {
        set({
          autoUnlockFailure: {
            accountId: account.id,
            reason: "secret-store-unavailable",
            message: toError(error).message,
          },
        })
        return null
      }
      if (!secret) {
        await forgetRejectedDeviceSecret(account.id)
        set({ autoUnlockFailure: { accountId: account.id, reason: "secret-missing" } })
        return null
      }
      try {
        await get().unlockAccount(account.id, secret)
        return account.id
      } catch (error) {
        const unlockError = asUnlockError(error)
        if (unlockError.code === "invalid-password") {
          await forgetRejectedDeviceSecret(account.id)
          set({
            error: null,
            autoUnlockFailure: { accountId: account.id, reason: "secret-rejected" },
          })
        } else {
          set({
            error: null,
            autoUnlockFailure: {
              accountId: account.id,
              reason: "unlock-failed",
              message: unlockError.message,
            },
          })
        }
        return null
      }
    }

    /**
     * May this runtime stand up the disposable development account?
     *
     * Deliberately the same line `resolveE2EAutoUnlockTarget` draws. Under
     * Tauri the account password binds the OS keyring, so a constant one has
     * no business there, and Capacitor keeps its own runtime chooser.
     */
    const devLocalAccountAllowed = (): boolean =>
      !isTauri() && !isCapacitor() && isDevLocalAccountEnabled()

    /**
     * Create the deterministic development account and leave it unlocked.
     *
     * Returns null on any failure, which simply leaves first-run setup on
     * screen. Dev convenience must never be able to make a boot worse.
     */
    const provisionDevLocalAccount = async (): Promise<string | null> => {
      try {
        const account = await get().createAccount({
          id: DEV_LOCAL_ACCOUNT_ID,
          displayName: DEV_LOCAL_ACCOUNT_DISPLAY_NAME,
          password: DEV_LOCAL_ACCOUNT_PASSWORD,
          activate: true,
        })
        // The recovery-key screen is the last of the six first-run
        // interactions, and this key wraps a throwaway database whose password
        // is a constant in the bundle. Surfacing it would defeat the point.
        await clearPendingVaultRecoveryKey(account.id).catch(() => undefined)
        set({ pendingRecoveryKey: null, pendingRecoveryKeyAccountId: null, error: null })
        return account.id
      } catch {
        // `createAccount` already recorded the failure through `setFailure`.
        // Clear it so the gate offers first-run setup rather than an error the
        // developer has no way to act on.
        set({ error: null })
        return null
      }
    }

    /**
     * Re-open the development account from its constant password.
     *
     * Unlike `resumeTabSessionUnlock` this needs nothing remembered, which is
     * the whole point: `sessionStorage` dies with the tab, so a second window
     * or a fresh agent context would otherwise be back at the lock screen.
     */
    const openDevLocalAccount = async (): Promise<string | null> => {
      try {
        if (!(await browserVaultExists(DEV_LOCAL_ACCOUNT_ID))) return null
        await unlockBrowserVault(DEV_LOCAL_ACCOUNT_ID, DEV_LOCAL_ACCOUNT_PASSWORD)
        await activateUnlockedAccount(DEV_LOCAL_ACCOUNT_ID)
        return DEV_LOCAL_ACCOUNT_ID
      } catch {
        publishUnlockStage(DEV_LOCAL_ACCOUNT_ID, "failed")
        return null
      }
    }

    /**
     * The whole account deletion, shared by `deleteAccount` and the reset of a
     * device workspace this device can no longer open. Only the latter may
     * remove the registry's last account (`allowLastAccount`), and it re-runs
     * boot straight after so the device workspace is provisioned again.
     */
    const removeAccount = async (
      localAccountId: string,
      options: DeleteLocalAccountOptions,
      allowLastAccount: boolean
    ): Promise<LocalAccountDeletionResult> => {
      const credentialContext = options.credentialContext && { ...options.credentialContext }
      set({ error: null })
      try {
        const wasActive = get().activeAccountId === localAccountId
        const replacementAccountId = options.replacementAccountId
        const wasUnlocked = get().unlockedAccountId === localAccountId
        const biometricKeyId = get()
          .accounts.find((account) => account.id === localAccountId)
          ?.quickUnlock?.find((entry) => entry.method === "biometric")?.verifier.nativeKeyId
        // The registry delete carries every refusal (last account, missing
        // replacement), so it runs before anything irreversible. The cloud
        // identity goes next, while the profile is still the host's bound
        // namespace: `lock()` unbinds the host, and after that the host
        // can no longer be told whose person to forget.
        await dependencies.registry.deleteAccount(localAccountId, {
          replacementAccountId,
          ...(allowLastAccount ? { allowLastAccount: true } : {}),
        })
        if (typeof biometricKeyId === "string") {
          await removeNativeBiometricSecret(localAccountId, biometricKeyId).catch(() => undefined)
        }
        const cloudIdentity = await dependencies.forgetCloudIdentity(localAccountId, {
          hostBound: wasUnlocked,
          ...(credentialContext ? { credentialContext } : {}),
        })
        const failures: unknown[] = []
        const attempt = async (step: () => void | Promise<void>) => {
          try {
            await step()
          } catch (error) {
            failures.push(error)
          }
        }
        // Registry deletion is committed. A lock reports flush/teardown
        // failures after revoking access, so keep attempting every cleanup.
        if (wasActive && wasUnlocked) {
          await attempt(() => get().lock())
        } else if (wasActive) {
          await settlePendingAccountWrites()
        }
        await attempt(() => dependencies.dropAccountDatabase(localAccountId))
        let runtimeTargetsDeleted = false
        if (shouldUseBrowserVault()) {
          await attempt(async () => {
            await dependencies.removeRuntimeTargets(localAccountId)
            runtimeTargetsDeleted = true
          })
        }
        await attempt(() => dependencies.purgeAccountLocalState(localAccountId))
        // The database these files belong to is gone, so a file held open
        // must not fail the deletion; the retention sweep retries it.
        const accountFilesPurged = await dependencies
          .purgeAccountFiles(localAccountId)
          .then(() => true)
          .catch(() => false)
        await attempt(() => deleteBrowserVault(localAccountId))
        if (localAccountId === deviceLocalAccountId()) {
          await attempt(() => clearDesktopLocalAccountPassword())
          await attempt(() => clearDesktopLocalAccountRecoveryKey())
        } else if (isTauri()) {
          // A remembered password outlives nothing it could open once the
          // vault and database are gone, so a store that cannot be reached
          // right now does not get to fail a deletion that has already
          // destroyed the data.
          await clearDeviceUnlockSecret(localAccountId).catch(() => undefined)
        }
        await dependencies.forgetGithubCredentialClaims(localAccountId).catch(() => undefined)
        const browserVaultDeleted = true

        set((state) => {
          const accounts = state.accounts.filter((account) => account.id !== localAccountId)
          const activeAccountId = wasActive
            ? (replacementAccountId ?? accounts[0]?.id ?? null)
            : state.activeAccountId
          const unlockedAccountId =
            wasActive || state.unlockedAccountId === localAccountId ? null : state.unlockedAccountId
          return {
            accounts,
            activeAccountId,
            unlockedAccountId,
            locked: computeLocked(accounts, activeAccountId, unlockedAccountId),
            error: null,
            accountRevision: wasActive ? state.accountRevision + 1 : state.accountRevision,
          }
        })

        if (wasActive) {
          await attempt(() => clearActiveRuntimeTargetContext())
          await attempt(() => clearAccountDatabaseSelection())
          await attempt(() => dependencies.clearAccountLocalState())
        }
        if (failures.length > 0) {
          throw new AggregateError(failures, "Account deletion cleanup was incomplete.")
        }
        return {
          accountId: localAccountId,
          wasActive,
          registryDeleted: true,
          accountDatabaseDeleted: true,
          runtimeTargetsDeleted,
          localStatePurged: true,
          accountFilesPurged,
          browserVaultDeleted,
          cloudIdentity,
        }
      } catch (error) {
        throw setFailure(error)
      }
    }

    const assertStoredPasswordMatches = async (
      account: LocalAccountRecord,
      password: string
    ): Promise<void> => {
      const ok = shouldUseBrowserVault()
        ? await verifyBrowserVaultPassword(account.id, password)
        : await verifyPassword(password, account.passwordVerifier)
      if (!ok) {
        throw new AccountUnlockError("invalid-password", "Invalid local account password.")
      }
    }

    const resolveDeviceManagedSecret = async (account: LocalAccountRecord): Promise<string> => {
      if (
        !(isTauri() || isCapacitor()) ||
        account.id !== deviceLocalAccountId() ||
        !(await browserVaultExists(account.id))
      ) {
        throw new AccountUnlockError(
          "vault-not-provisioned",
          "The local workspace vault is missing."
        )
      }
      const deviceSecret = await desktopLocalAccountPassword()
      if (!deviceSecret) {
        // Not "password required": nobody ever typed one. The store
        // answered and holds no credential for this workspace (a
        // restored or separate store, e.g. a debug build's dev store).
        throw new AccountUnlockError(
          "vault-not-provisioned",
          "The local workspace's device credential is missing from this device's credential store."
        )
      }
      return deviceSecret
    }

    const verifyAndOpenPasswordVault = async (
      account: LocalAccountRecord,
      password: string,
      opts: {
        assertCurrent?: () => void
        onNativeActivated: () => void
        onInvalidPassword?: () => Promise<void>
      }
    ): Promise<void> => {
      if (shouldUseBrowserVault()) {
        await unlockBrowserVault(account.id, password)
        return
      }
      const ok = await verifyPassword(password, account.passwordVerifier, account.id)
      if (!ok) {
        await opts.onInvalidPassword?.()
        throw new AccountUnlockError("invalid-password", "Invalid local account password.")
      }
      opts.onNativeActivated()
      opts.assertCurrent?.()
      if (await browserVaultExists(account.id)) {
        await unlockBrowserVault(account.id, password)
      } else {
        if (await Dexie.exists(encryptedAccountDatabaseName(account.id))) {
          throw new AccountUnlockError(
            "vault-not-provisioned",
            "This profile's encrypted database exists, but its local vault key record is missing. Restore from backup or reset local data instead of replacing the key."
          )
        }
        const recoveryKey = await provisionBrowserVault(account.id, password)
        set({ pendingRecoveryKey: recoveryKey, pendingRecoveryKeyAccountId: account.id })
      }
    }

    return {
      ...DEFAULT_STATE,

      load: async () => {
        // `loaded` means the boot read has SETTLED, not that it succeeded — the
        // gate keys its loading shell off it, so a failure must flip it too or
        // the app hangs on "Loading accounts…" forever. The `!error` term is
        // what keeps that from making a transient registry failure permanent:
        // a settled-but-failed load can still be retried.
        //
        // An unlocked session is never re-decided, whatever `error` says. Any
        // failed action (a wrong current password in Settings, say) leaves
        // `error` set, and re-running the boot read then recomputed
        // `unlockedAccountId` from scratch, which locked the app out from
        // under someone who was using it.
        if (get().loading) return
        if (get().loaded && !get().bootFailure && (!get().error || get().unlockedAccountId)) return
        set({ loading: true, error: null, bootFailure: null, autoUnlockFailure: null })
        let desktopBootstrapAttempted = false
        try {
          let [accounts, registryState] = await readAccountRegistryForBoot(dependencies.registry)
          let desktopLocalAccountId: string | null = null
          if (isDeviceLocalAccountEnabled()) {
            desktopLocalAccountId = await withAccountProvisioningLock(
              deviceLocalAccountId(),
              async () => {
                const [current, currentState] = await readAccountRegistryForBoot(
                  dependencies.registry
                )
                const selected = current.find(
                  (record) => record.id === currentState.activeAccountId
                )
                if (current.length === 0) {
                  desktopBootstrapAttempted = true
                  // An orphaned vault is data, not permission to mint a new DEK.
                  if (await browserVaultExists(deviceLocalAccountId())) {
                    throw new AccountUnlockError(
                      "vault-not-provisioned",
                      "The local workspace registry is missing; restore it before continuing."
                    )
                  }
                  const password = (await desktopLocalAccountPassword(true)) ?? undefined
                  assertPasswordProvided(password)
                  const created = await get().createAccount({
                    id: deviceLocalAccountId(),
                    displayName: "Local",
                    password,
                    protection: "device",
                  })
                  set({ pendingRecoveryKey: null, pendingRecoveryKeyAccountId: null })
                  return created.id
                }
                if (!isDeviceManagedAccount(selected)) return null
                desktopBootstrapAttempted = true
                set({ accounts: current, activeAccountId: selected.id, locked: true })
                if (!(await browserVaultExists(selected.id))) {
                  throw new AccountUnlockError(
                    "vault-not-provisioned",
                    "The local workspace vault is missing; restore it before continuing."
                  )
                }
                await get().unlockAccount(selected.id, "")
                return selected.id
              }
            )
            if (desktopLocalAccountId) {
              ;[accounts, registryState] = await readAccountRegistryForBoot(dependencies.registry)
            }
          }
          // A password profile whose owner chose "unlock automatically on this
          // device". Its password still works, so any failure here ends on the
          // ordinary lock screen with `autoUnlockFailure` explaining it, never
          // on a failed boot.
          let rememberedAccountId: string | null = null
          if (!desktopLocalAccountId && isDeviceUnlockSupported()) {
            const selected = accounts.find((record) => record.id === registryState.activeAccountId)
            if (isRememberedOnDevice(selected)) {
              rememberedAccountId = await openRememberedAccount(selected)
              // A rejected or missing secret turned the option off in the
              // registry, so the list this boot publishes must say so too.
              ;[accounts, registryState] = await readAccountRegistryForBoot(dependencies.registry)
            }
          }
          // Only the browser fixture opens with the E2E password. An account the
          // device opened above has its own secret, so this one would fail there.
          const e2eAutoUnlockAccountId =
            desktopLocalAccountId || rememberedAccountId
              ? null
              : resolveE2EAutoUnlockTarget(accounts, registryState.activeAccountId)
          if (e2eAutoUnlockAccountId) {
            if (await browserVaultExists(e2eAutoUnlockAccountId)) {
              await unlockBrowserVault(e2eAutoUnlockAccountId, E2E_ACCOUNT_PASSWORD)
            } else {
              await provisionBrowserVault(e2eAutoUnlockAccountId, E2E_ACCOUNT_PASSWORD)
            }
            await activateUnlockedAccount(e2eAutoUnlockAccountId)
          }
          // `pnpm dev` in a browser. An empty registry gets the disposable
          // account stood up, and an existing one gets re-opened from its
          // constant password, so neither a fresh profile nor a second tab
          // has to walk through first-run setup. Both paths degrade to null,
          // which leaves the real gate exactly where it was.
          let devLocalAccountId: string | null = null
          if (!e2eAutoUnlockAccountId && devLocalAccountAllowed()) {
            if (accounts.length === 0) {
              // Two tabs booting a fresh profile both read an empty registry.
              // Whoever loses the race must ADOPT the account the winner just
              // created rather than stand a second one up over its vault, so
              // the decision is re-made inside the lock, not out here.
              devLocalAccountId = await withAccountProvisioningLock(
                DEV_LOCAL_ACCOUNT_ID,
                async () => {
                  const [current] = await readAccountRegistryForBoot(dependencies.registry)
                  return current.some((record) => record.id === DEV_LOCAL_ACCOUNT_ID)
                    ? openDevLocalAccount()
                    : provisionDevLocalAccount()
                }
              )
              if (devLocalAccountId) {
                ;[accounts, registryState] = await readAccountRegistryForBoot(dependencies.registry)
              }
            } else if (resolveDevLocalUnlockTarget(accounts, registryState.activeAccountId)) {
              devLocalAccountId = await openDevLocalAccount()
            }
          }
          const activeAccountId =
            desktopLocalAccountId ??
            rememberedAccountId ??
            e2eAutoUnlockAccountId ??
            devLocalAccountId ??
            registryState.activeAccountId
          // Browser tab-session resume, one tab, one typed password. Never
          // provisions a vault: a remembered secret may only re-open a vault
          // that already exists, so account creation stays a deliberate choice.
          const unlockedAccountId =
            desktopLocalAccountId ??
            rememberedAccountId ??
            e2eAutoUnlockAccountId ??
            devLocalAccountId ??
            (await resumeTabSessionUnlock(accounts, activeAccountId))
          set((state) => ({
            accounts,
            activeAccountId,
            unlockedAccountId,
            loaded: true,
            loading: false,
            locked: computeLocked(accounts, activeAccountId, unlockedAccountId),
            error: null,
            bootFailure: null,
            accountRevision: state.accountRevision,
          }))
        } catch (error) {
          if (error instanceof MobileSelectionSuperseded && error.ownerUnlocked) {
            set({ loading: false })
            throw error
          }
          let bootFailureCode = error instanceof AccountRegistryBootError ? error.code : null
          let rollbackAccountsPatch: Partial<AccountStoreState> = {}
          if (desktopBootstrapAttempted) {
            const rollbackFailures = await rollbackNativeAccountActivation(
              deviceLocalAccountId(),
              error
            )
            try {
              dependencies.clearAccountLocalState()
            } catch (rollbackError) {
              rollbackFailures.push(rollbackError)
            }
            try {
              const [accounts, registryState] = await readAccountRegistryForBoot(
                dependencies.registry
              )
              rollbackAccountsPatch = {
                accounts,
                activeAccountId: registryState.activeAccountId,
              }
            } catch (registryError) {
              if (registryError instanceof AccountRegistryBootError)
                bootFailureCode = registryError.code
              rollbackFailures.push(registryError)
            }
            if (rollbackFailures.length > 0) {
              error = new AggregateError(
                [error, ...rollbackFailures],
                "Local workspace startup failed and cleanup was incomplete."
              )
            }
          }
          const normalized = toError(error)
          const cause =
            error instanceof AggregateError && error.errors.length > 0 ? error.errors[0] : error
          // Commit rollback + bootFailure + error state in ONE set() transaction.
          set({
            ...rollbackAccountsPatch,
            ...(desktopBootstrapAttempted ? { unlockedAccountId: null, locked: true } : {}),
            loaded: true,
            ...(bootFailureCode ? { bootFailure: { code: bootFailureCode }, locked: true } : {}),
            error: normalized.message,
            errorCode: codeOf(cause),
            loading: false,
          })
          throw normalized
        }
      },

      createAccount: async (input) => {
        set({ error: null })
        try {
          if (
            input.protection === "device" &&
            (!(isTauri() || isCapacitor()) || input.id !== deviceLocalAccountId())
          ) {
            throw new Error(
              "Device-managed protection is reserved for this native device workspace."
            )
          }
          const existingAccounts = get().loaded
            ? get().accounts
            : await dependencies.registry.listAccounts()
          const isFirstAccount = existingAccounts.length === 0
          const shouldActivate = input.activate ?? isFirstAccount
          const localAccountId = input.id ?? generateAccountId()
          const passwordVerifier = await createPasswordVerifier(input.password)
          const useBrowserVault = shouldUseBrowserVault()
          // The check, the vault write and the registry row are ONE critical
          // section, held across every context that shares this origin. A
          // caller-named id can collide, and `provisionBrowserVault` REPLACES
          // the vault record outright: two contexts that both pass the check
          // both mint a fresh DEK, and the loser's rollback below then deletes
          // the vault the winner is signed in against. Re-checking without the
          // lock only narrows that window. Holding it closes it. See
          // `lib/accounts/provisioning-lock.ts`.
          const { account, recoveryKey } = await withAccountProvisioningLock(
            localAccountId,
            async () => {
              // Re-read INSIDE the lock: the read that got us here is exactly
              // the one the loser of the race took before the winner wrote.
              if (input.id) {
                const onRecord = await dependencies.registry.listAccounts()
                if (onRecord.some((record) => record.id === localAccountId)) {
                  throw new AccountRegistryError(
                    "account-exists",
                    `Account ${localAccountId} already exists.`
                  )
                }
              }
              if (input.protection === "device" && (await browserVaultExists(localAccountId))) {
                throw new AccountUnlockError(
                  "vault-not-provisioned",
                  "An existing local workspace vault cannot be replaced."
                )
              }
              if (shouldActivate) await settlePendingAccountWrites()
              const provisioned = shouldActivate
                ? await provisionBrowserVault(localAccountId, input.password)
                : await provisionBrowserVault(localAccountId, input.password, false)
              let created: LocalAccountRecord
              try {
                if (input.protection === "device") {
                  await saveDesktopLocalAccountRecoveryKey(provisioned)
                  await clearPendingVaultRecoveryKey(localAccountId).catch(() => undefined)
                }
                created = await dependencies.registry.createAccount({
                  id: localAccountId,
                  displayName: input.displayName,
                  passwordVerifier,
                  activate: shouldActivate,
                  ...(input.protection ? { protection: input.protection } : {}),
                })
              } catch (error) {
                await deleteBrowserVault(localAccountId).catch(() => {})
                throw error
              }
              return { account: created, recoveryKey: provisioned }
            }
          )

          if (!useBrowserVault && shouldActivate) {
            const verified =
              input.protection === "device"
                ? await verifyPassword(input.password, passwordVerifier, account.id)
                : await verifyPassword(input.password, passwordVerifier, account.id, recoveryKey)
            if (!verified) {
              await dependencies.registry.deleteAccount(account.id).catch(() => {})
              await deleteBrowserVault(account.id).catch(() => {})
              throw new AccountUnlockError(
                "invalid-password",
                "The native account session could not be established."
              )
            }
          }

          if (shouldActivate) await settlePendingAccountWrites()
          if (shouldActivate && isCapacitor()) await activateMobileDatabase(account.id)
          set((state) => {
            const accounts = upsertAccount(state.accounts, account)
            return {
              accounts,
              loaded: state.loaded,
              activeAccountId: shouldActivate ? account.id : state.activeAccountId,
              unlockedAccountId: shouldActivate ? account.id : state.unlockedAccountId,
              locked: shouldActivate
                ? false
                : computeLocked(accounts, state.activeAccountId, state.unlockedAccountId),
              error: null,
              // Surface the key on EVERY runtime. `provisionBrowserVault` now
              // runs everywhere, so the account content DEK sits behind a
              // recovery wrap on desktop and mobile too — discarding the only
              // key that opens it left the user with a secret they were never
              // shown. The unlock path already surfaces it on those runtimes
              // (see `unlockAccount`), so gating it here was an inconsistency.
              pendingRecoveryKey: input.protection === "device" ? null : recoveryKey,
              pendingRecoveryKeyAccountId: input.protection === "device" ? null : account.id,
              accountRevision: shouldActivate ? state.accountRevision + 1 : state.accountRevision,
            }
          })

          if (shouldActivate) {
            if (!isCapacitor()) {
              const target = useBrowserVault
                ? await dependencies.prepareRuntimeTarget(account.id)
                : null
              await prepareSelectedDatabase(account.id, target?.id)
              setActiveRuntimeTargetContext(account.id, target?.id ?? LOCAL_HOST_TARGET_ID)
            }
            await dependencies.activateAccountLocalState(account.id)
            // Creation leaves the account unlocked without going through
            // `activateUnlockedAccount`, so the tab resume has to be seeded
            // here too. Without it the very first navigation after first-run
            // setup asks for the password that was typed seconds earlier.
            rememberTabSessionUnlock(account.id, input.password)
          }

          return account
        } catch (error) {
          throw setFailure(error)
        }
      },

      unlockAccount: (localAccountId, password, options = {}) =>
        trackUnlock(async () => {
          if (pendingLock) await pendingLock
          const revision = get().accountRevision
          const assertCurrent = () => {
            if (get().accountRevision !== revision) throw new Error("Account changed during unlock")
          }
          set({ error: null })
          let nativeAccountActivated = false
          try {
            const account = await findAccount(localAccountId)
            assertCurrent()
            if (isDeviceManagedAccount(account)) {
              password = await resolveDeviceManagedSecret(account)
            }
            assertPasswordProvided(password)
            publishUnlockStage(account.id, "verifying")
            await verifyAndOpenPasswordVault(account, password, {
              assertCurrent,
              onNativeActivated: () => {
                nativeAccountActivated = true
              },
            })
            // After the password is proven and before anything opens: a store
            // that refuses the secret fails this attempt with its own code, so
            // the owner can untick the option and get in, rather than landing in
            // an app that silently did not keep the choice they just made.
            if (options.rememberOnDevice !== undefined && !isDeviceManagedAccount(account)) {
              await applyRememberOnDevice(account.id, options.rememberOnDevice, password)
            }
            assertCurrent()
            await activateUnlockedAccount(account.id, password, assertCurrent)
          } catch (error) {
            if (nativeAccountActivated) {
              const rollbackFailures = await rollbackNativeAccountActivation(localAccountId, error)
              if (rollbackFailures.length > 0) {
                error = new AggregateError(
                  [error, ...rollbackFailures],
                  "Account unlock failed and native rollback was incomplete."
                )
              }
            }
            publishUnlockStage(localAccountId, "failed")
            throw setFailure(asUnlockError(error))
          }
        }),

      setRememberOnDevice: async (localAccountId, enabled, password) => {
        set({ error: null })
        try {
          const account = await findAccount(localAccountId)
          if (isDeviceManagedAccount(account)) {
            throw new AccountUnlockError(
              "invalid-password",
              "The local workspace already opens on this device; set a password to require one."
            )
          }
          if (!enabled) {
            return await applyRememberOnDevice(account.id, false)
          }
          assertPasswordProvided(password)
          // Proving the password is what earns the stored copy: a secret the
          // profile does not open with would only fail at the next launch.
          // Verified without an account id, so the host binding of the
          // session that is already unlocked is left exactly as it is.
          await assertStoredPasswordMatches(account, password)
          return await applyRememberOnDevice(account.id, true, password)
        } catch (error) {
          throw setFailure(error)
        }
      },

      unlockAccountWithQuickMethod: (localAccountId, method, canonicalSecret, signal) =>
        trackUnlock(async () => {
          if (pendingLock) await pendingLock
          set({ error: null })
          const start = get()
          let revokeSession: (() => void) | undefined
          const revokePendingSession = () => revokeSession?.()
          const isCurrent = () =>
            !signal?.aborted &&
            get().accountRevision === start.accountRevision &&
            get().activeAccountId === start.activeAccountId &&
            get().unlockedAccountId === start.unlockedAccountId
          const assertCurrent = () => {
            if (!isCurrent()) {
              revokeSession?.()
              throw new Error("Account changed during biometric unlock")
            }
          }
          const account = await findAccount(localAccountId)
          assertCurrent()
          const enrollment = (account.quickUnlock ?? []).find((entry) => entry.method === method)
          if (!enrollment) {
            throw setFailure(
              new AccountUnlockError("invalid-password", "That unlock method is not enrolled.")
            )
          }

          publishUnlockStage(account.id, "verifying")
          try {
            const outcome = await verifyQuickUnlock({
              accountId: account.id,
              enrollment,
              canonicalSecret,
              passwordVerifier: account.passwordVerifier,
              isCurrent,
              onSessionOpened: (revoke: () => void) => {
                revokeSession = revoke
                signal?.addEventListener("abort", revokePendingSession, { once: true })
                if (!isCurrent()) revoke()
              },
            })
            assertCurrent()

            // Persisted BEFORE the success branch runs. The attempt count is the
            // entire protection for a 20-bit secret, so it must survive even if
            // activation then fails.
            const nextEnrollments = (account.quickUnlock ?? []).map((entry) =>
              entry.method === method ? outcome.enrollment : entry
            )
            const stored = await dependencies.registry.updateQuickUnlock(
              account.id,
              nextEnrollments,
              Date.now(),
              method === "biometric" ? (account.quickUnlock ?? []) : undefined
            )
            assertCurrent()
            set((state) => ({ accounts: upsertAccount(state.accounts, stored) }))

            if (!outcome.ok) {
              publishUnlockStage(account.id, "failed")
              return outcome
            }

            await activateUnlockedAccount(account.id, undefined, assertCurrent, () => {
              signal?.removeEventListener("abort", revokePendingSession)
              revokeSession = undefined
            })
            return outcome
          } catch (error) {
            revokeSession?.()
            publishUnlockStage(account.id, "failed")
            throw setFailure(asUnlockError(error))
          } finally {
            signal?.removeEventListener("abort", revokePendingSession)
          }
        }),

      enrollQuickUnlockMethod: async ({
        localAccountId,
        method,
        canonicalSecret,
        password,
        verifier,
        signal,
      }) => {
        set({ error: null })
        const enrollmentRevision = get().accountRevision
        const account = await findAccount(localAccountId)
        const assertEnrollmentScope = () => {
          if (
            method === "biometric" &&
            (signal?.aborted ||
              get().activeAccountId !== account.id ||
              get().unlockedAccountId !== account.id ||
              get().locked ||
              get().accountRevision !== enrollmentRevision)
          ) {
            throw new Error("Account locked or changed during biometric enrollment")
          }
        }
        assertEnrollmentScope()
        let stored: LocalAccountRecord | undefined
        try {
          await enrollQuickUnlock({
            accountId: account.id,
            method,
            canonicalSecret,
            password,
            passwordVerifier: account.passwordVerifier,
            persist: async (enrollment) => {
              assertEnrollmentScope()
              // Native key ids and passkey credential ids come from the
              // authenticator, while the client owns the vault-wrap metadata.
              const merged = verifier
                ? { ...enrollment, verifier: { ...enrollment.verifier, ...verifier } }
                : enrollment
              const others = (account.quickUnlock ?? []).filter((entry) => entry.method !== method)
              stored = await dependencies.registry.updateQuickUnlock(
                account.id,
                [...others, merged],
                Date.now(),
                account.quickUnlock ?? []
              )
              assertEnrollmentScope()
            },
          })
        } catch (error) {
          if (stored) {
            // Registry and vault live in separate databases. If the vault
            // transaction fails after registry persistence, restore only our
            // candidate; CAS protects a replacement committed by another tab.
            try {
              const current = (await dependencies.registry.listAccounts()).find(
                (entry) => entry.id === account.id
              )
              const candidate = stored.quickUnlock?.find((entry) => entry.method === method)
              const currentEntry = current?.quickUnlock?.find((entry) => entry.method === method)
              if (
                current &&
                candidate &&
                JSON.stringify(currentEntry) === JSON.stringify(candidate)
              ) {
                const previous = account.quickUnlock?.find((entry) => entry.method === method)
                const restored = await dependencies.registry.updateQuickUnlock(
                  account.id,
                  [
                    ...(current.quickUnlock ?? []).filter((entry) => entry.method !== method),
                    ...(previous ? [previous] : []),
                  ],
                  Date.now(),
                  current.quickUnlock ?? []
                )
                set((state) => ({ accounts: upsertAccount(state.accounts, restored) }))
              } else if (current) {
                set((state) => ({ accounts: upsertAccount(state.accounts, current) }))
              }
            } catch (rollbackError) {
              throw new AggregateError(
                [error, rollbackError],
                "Quick unlock enrollment failed and its registry rollback could not complete"
              )
            }
          }
          throw error
        }
        if (!stored) throw new Error("Quick unlock enrollment was not persisted")
        const persistedAccount = stored
        set((state) => ({ accounts: upsertAccount(state.accounts, persistedAccount) }))
        const previousBiometric = account.quickUnlock?.find((entry) => entry.method === "biometric")
        const currentBiometric = stored.quickUnlock?.find((entry) => entry.method === "biometric")
        if (
          method === "biometric" &&
          typeof previousBiometric?.verifier.nativeKeyId === "string" &&
          previousBiometric.verifier.nativeKeyId !== currentBiometric?.verifier.nativeKeyId
        ) {
          // The replacement is already durable; stale-key cleanup cannot undo it.
          await removeNativeBiometricSecret(
            account.id,
            previousBiometric.verifier.nativeKeyId
          ).catch(() => undefined)
        }
      },

      removeQuickUnlockMethod: async (localAccountId, method) => {
        set({ error: null })
        const account = await findAccount(localAccountId)
        await removeQuickUnlock(
          account.id,
          method,
          account.quickUnlock?.find((entry) => entry.method === method)?.verifier
        )
        const remaining = (account.quickUnlock ?? []).filter((entry) => entry.method !== method)
        const stored = await dependencies.registry.updateQuickUnlock(account.id, remaining)
        set((state) => ({ accounts: upsertAccount(state.accounts, stored) }))
        // The device material is per account, so it only goes once the last
        // method does. Dropping it early would break the others.
        if (remaining.length === 0) {
          await clearQuickUnlockDeviceMaterial(account.id).catch(() => {})
        }
      },

      clearQuickUnlockLockout: async (localAccountId, method, password) => {
        set({ error: null })
        const account = await findAccount(localAccountId)
        // Proving the password is what earns the reset. Without this check the
        // attempt cap would be trivially resettable from the same screen an
        // attacker already reached.
        try {
          await assertStoredPasswordMatches(account, password)
        } catch (error) {
          throw setFailure(error)
        }
        const next = (account.quickUnlock ?? []).map((entry) =>
          entry.method === method ? withLockoutCleared(entry) : entry
        )
        const stored = await dependencies.registry.updateQuickUnlock(account.id, next)
        set((state) => ({ accounts: upsertAccount(state.accounts, stored) }))
      },

      unlockAccountWithRecoveryKey: (localAccountId, recoveryKey, newPassword) =>
        trackUnlock(async () => {
          if (pendingLock) await pendingLock
          const revision = get().accountRevision
          const assertCurrent = () => {
            if (get().accountRevision !== revision) throw new Error("Account changed during unlock")
          }
          set({ error: null })
          let nativeAccountActivated = false
          try {
            const trimmedKey = recoveryKey.trim()
            if (!trimmedKey) {
              throw new AccountUnlockError(
                "invalid-recovery-key",
                "Vault recovery key is required."
              )
            }
            assertPasswordProvided(newPassword)
            assertPasswordMeetsPolicy(newPassword)
            const account = await findAccount(localAccountId)
            assertCurrent()
            publishUnlockStage(account.id, "verifying")
            // Rotating the password is part of redeeming the key, not a follow-up
            // step: unlocking alone leaves `passwordWrap` keyed to the password
            // the user just proved they no longer have.
            await resetBrowserVaultPasswordWithRecoveryKey(account.id, trimmedKey, newPassword)
            let passwordVerifier: LocalAccountRecord["passwordVerifier"]
            if (isTauri()) {
              passwordVerifier = await recoverNativePassword(
                account.id,
                trimmedKey,
                account.passwordVerifier,
                newPassword
              )
              nativeAccountActivated = true
            } else {
              passwordVerifier = await createPasswordVerifier(newPassword)
              if (!shouldUseBrowserVault()) {
                const verified = await verifyPassword(newPassword, passwordVerifier, account.id)
                if (!verified) {
                  throw new AccountUnlockError(
                    "invalid-password",
                    "The mobile account session could not be established."
                  )
                }
              }
            }
            const deviceManaged = isDeviceManagedAccount(account)
            // A completed rewrap must update its registry verifier even when
            // a later lock has revoked activation.
            const updated = deviceManaged
              ? await dependencies.registry.updatePasswordVerifier(
                  account.id,
                  passwordVerifier,
                  undefined,
                  "password"
                )
              : await dependencies.registry.updatePasswordVerifier(account.id, passwordVerifier)
            set((state) => ({ accounts: upsertAccount(state.accounts, updated) }))
            if (deviceManaged) {
              await clearDesktopLocalAccountPassword().catch(() => undefined)
            }
            if (isRememberedOnDevice(account)) {
              await forgetRejectedDeviceSecret(account.id)
            }
            assertCurrent()
            await activateUnlockedAccount(account.id, newPassword, assertCurrent)
          } catch (error) {
            if (nativeAccountActivated) {
              const rollbackFailures = await rollbackNativeAccountActivation(localAccountId, error)
              if (rollbackFailures.length > 0) {
                error = new AggregateError(
                  [error, ...rollbackFailures],
                  "Account recovery unlock failed and native rollback was incomplete."
                )
              }
            }
            publishUnlockStage(localAccountId, "failed")
            throw setFailure(asUnlockError(error))
          }
        }),

      rotateRecoveryKey: async (localAccountId, currentPassword) => {
        set({ error: null })
        try {
          assertPasswordProvided(currentPassword)
          const account = await findAccount(localAccountId)
          if (isDeviceManagedAccount(account)) {
            throw new AccountUnlockError(
              "invalid-password",
              "Set a password before rotating this workspace's recovery key."
            )
          }
          if (isTauri() && get().unlockedAccountId !== localAccountId) {
            throw new AccountUnlockError(
              "invalid-password",
              "Switch to and unlock this profile before rotating its recovery key."
            )
          }
          await assertStoredPasswordMatches(account, currentPassword)
          const nextRecoveryKey = await rotateBrowserVaultRecoveryKey(
            localAccountId,
            currentPassword
          )
          if (isTauri()) {
            await rotateNativePassword(
              localAccountId,
              currentPassword,
              account.passwordVerifier,
              currentPassword,
              account.passwordVerifier,
              nextRecoveryKey
            )
          }
          set({
            pendingRecoveryKey: nextRecoveryKey,
            pendingRecoveryKeyAccountId: localAccountId,
            error: null,
          })
          return nextRecoveryKey
        } catch (error) {
          throw setFailure(error)
        }
      },

      inspectActiveWorkloads: () => inspectActiveWorkloads(),

      switchAccount: (localAccountId, password) =>
        withAccountSwitchLock(async () => {
          set({ error: null })
          let nativeAccountActivated = false
          let crossedBoundary = false
          try {
            if (get().unlockedAccountId === localAccountId) {
              await activateUnlockedAccount(localAccountId)
              return
            }
            // Work out what the target opens with BEFORE locking anything or
            // advancing accountEpoch. A switch with no password and no stored
            // secret fails cleanly without aborting the active account's work.
            const account = await findAccount(localAccountId)
            let credentialFromDevice = false
            if (
              !password &&
              isDeviceManagedAccount(account) &&
              account.id === deviceLocalAccountId() &&
              (isTauri() || isCapacitor())
            ) {
              password = await resolveDeviceManagedSecret(account)
            } else if (!password && isDeviceUnlockSupported() && isRememberedOnDevice(account)) {
              password = (await readDeviceUnlockSecret(account.id).catch(() => null)) ?? undefined
              credentialFromDevice = password !== undefined
            }
            assertPasswordProvided(password)
            // ADR-0272 P9-2: bump monotonic accountEpoch only once the switch
            // actually crosses the security boundary (not on no-op / preflight).
            crossedBoundary = true
            bumpAccountEpoch()
            // Switching begins at the security boundary, not after the target
            // password succeeds. This prevents a surviving plugin runtime from
            // observing the target account's native permission ledger during the
            // verification window. A failed target unlock therefore leaves the
            // application locked, which is the fail-closed state.
            if (get().unlockedAccountId) {
              await get().lock()
            }
            publishUnlockStage(account.id, "verifying")
            await verifyAndOpenPasswordVault(account, password, {
              onNativeActivated: () => {
                nativeAccountActivated = true
              },
              onInvalidPassword: credentialFromDevice
                ? () => forgetRejectedDeviceSecret(account.id)
                : undefined,
            })
            await activateUnlockedAccount(account.id, password)
            bumpAccountEpoch()
          } catch (error) {
            if (crossedBoundary) bumpAccountEpoch()
            if (nativeAccountActivated) {
              const rollbackFailures = await rollbackNativeAccountActivation(localAccountId, error)
              if (rollbackFailures.length > 0) {
                error = new AggregateError(
                  [error, ...rollbackFailures],
                  "Account switch failed and native rollback was incomplete."
                )
              }
            }
            publishUnlockStage(localAccountId, "failed")
            throw setFailure(asUnlockError(error))
          }
        }),

      renameAccount: async (localAccountId, displayName) => {
        set({ error: null })
        try {
          const renamed = await dependencies.registry.renameAccount(localAccountId, displayName)
          set((state) => {
            const accounts = upsertAccount(state.accounts, renamed)
            return {
              accounts,
              locked: computeLocked(accounts, state.activeAccountId, state.unlockedAccountId),
              error: null,
            }
          })
          return renamed
        } catch (error) {
          throw setFailure(error)
        }
      },

      changePassword: async (localAccountId, currentPassword, newPassword) => {
        set({ error: null })
        try {
          assertPasswordProvided(newPassword)
          const account = await findAccount(localAccountId)
          const deviceManaged = isDeviceManagedAccount(account)
          let managedRecoveryKey: string | null = null
          if (deviceManaged) {
            if (
              !(isTauri() || isCapacitor()) ||
              account.id !== deviceLocalAccountId() ||
              get().unlockedAccountId !== localAccountId
            ) {
              throw new AccountUnlockError(
                "invalid-password",
                "Unlock the local workspace before setting its password."
              )
            }
            currentPassword = (await desktopLocalAccountPassword()) ?? ""
            managedRecoveryKey = await readDesktopLocalAccountRecoveryKey()
            if (!managedRecoveryKey) {
              throw new AccountUnlockError(
                "vault-not-provisioned",
                "The local workspace recovery key is unavailable."
              )
            }
          }
          assertPasswordProvided(currentPassword)
          const useBrowserVault = shouldUseBrowserVault()
          let passwordVerifier: LocalAccountRecord["passwordVerifier"]
          let updated: LocalAccountRecord
          // Only the DESKTOP host owns a native verifier pin, so only it needs
          // `rotateNativePassword`. Capacitor is `!useBrowserVault` too but has
          // no native rotation command — routing it down that branch made
          // `rotateNativePassword` throw "only available in the desktop
          // runtime" before anything committed, so mobile users could not
          // change their password at all. Mobile rotates the registry verifier
          // and the vault exactly like the browser does; the only difference is
          // which credential store proves the current password.
          if (useBrowserVault || !isTauri()) {
            const ok = useBrowserVault
              ? await verifyBrowserVaultPassword(localAccountId, currentPassword)
              : await verifyPassword(currentPassword, account.passwordVerifier, localAccountId)
            if (!ok) {
              throw new AccountUnlockError("invalid-password", "Invalid local account password.")
            }
            passwordVerifier = await createPasswordVerifier(newPassword)
            updated = deviceManaged
              ? await dependencies.registry.updatePasswordVerifier(
                  localAccountId,
                  passwordVerifier,
                  undefined,
                  "password"
                )
              : await dependencies.registry.updatePasswordVerifier(localAccountId, passwordVerifier)
            try {
              await changeBrowserVaultPassword(localAccountId, currentPassword, newPassword)
            } catch (vaultError) {
              try {
                await (deviceManaged
                  ? dependencies.registry.updatePasswordVerifier(
                      localAccountId,
                      account.passwordVerifier,
                      undefined,
                      "device"
                    )
                  : dependencies.registry.updatePasswordVerifier(
                      localAccountId,
                      account.passwordVerifier
                    ))
              } catch (rollbackError) {
                throw new AggregateError(
                  [vaultError, rollbackError],
                  "Browser Vault password update failed and the registry verifier could not be rolled back."
                )
              }
              throw vaultError
            }
            if (useBrowserVault && get().unlockedAccountId === localAccountId) {
              rememberTabSessionUnlock(localAccountId, newPassword)
            }
          } else {
            passwordVerifier = managedRecoveryKey
              ? await rotateNativePassword(
                  localAccountId,
                  currentPassword,
                  account.passwordVerifier,
                  newPassword,
                  undefined,
                  managedRecoveryKey
                )
              : await rotateNativePassword(
                  localAccountId,
                  currentPassword,
                  account.passwordVerifier,
                  newPassword
                )
            try {
              await changeBrowserVaultPassword(localAccountId, currentPassword, newPassword)
            } catch (vaultError) {
              try {
                await rotateNativePassword(
                  localAccountId,
                  newPassword,
                  passwordVerifier,
                  currentPassword,
                  account.passwordVerifier
                )
              } catch (rollbackError) {
                throw new AggregateError(
                  [vaultError, rollbackError],
                  "Content key rewrap failed and the native verifier could not be rolled back."
                )
              }
              throw vaultError
            }
            try {
              updated = deviceManaged
                ? await dependencies.registry.updatePasswordVerifier(
                    localAccountId,
                    passwordVerifier,
                    undefined,
                    "password"
                  )
                : await dependencies.registry.updatePasswordVerifier(
                    localAccountId,
                    passwordVerifier
                  )
            } catch (registryError) {
              const rollbackErrors: unknown[] = []
              try {
                await changeBrowserVaultPassword(localAccountId, newPassword, currentPassword)
              } catch (rollbackError) {
                rollbackErrors.push(rollbackError)
              }
              try {
                await rotateNativePassword(
                  localAccountId,
                  newPassword,
                  passwordVerifier,
                  currentPassword,
                  account.passwordVerifier
                )
              } catch (rollbackError) {
                rollbackErrors.push(rollbackError)
              }
              if (rollbackErrors.length > 0) {
                throw new AggregateError(
                  [registryError, ...rollbackErrors],
                  "Password rotation committed but the registry update and compensating rollback were incomplete."
                )
              }
              throw registryError
            }
          }
          set((state) => {
            const accounts = upsertAccount(state.accounts, updated)
            return {
              accounts,
              locked: computeLocked(accounts, state.activeAccountId, state.unlockedAccountId),
              error: null,
              ...(managedRecoveryKey
                ? {
                    pendingRecoveryKey: managedRecoveryKey,
                    pendingRecoveryKeyAccountId: localAccountId,
                  }
                : {}),
            }
          })
          if (deviceManaged) {
            // Best-effort: the vault is already rekeyed and the profile is a
            // password profile now, so the device secret opens nothing (unlock
            // only consults it for `protection: "device"`). A locked store
            // must not report the committed change as a failure.
            await clearDesktopLocalAccountPassword().catch(() => undefined)
          }
          // A remembered profile must keep opening on its own, so the stored
          // copy follows the new password. If the store refuses, the old copy
          // would be rejected at the next launch; turning the option off now
          // says so plainly instead of surprising the owner then.
          if (isDeviceUnlockSupported() && isRememberedOnDevice(account)) {
            try {
              await saveDeviceUnlockSecret(localAccountId, newPassword)
            } catch (storeError) {
              const disabled = await applyRememberOnDevice(localAccountId, false)
              set((state) => ({ accounts: upsertAccount(state.accounts, disabled) }))
              throw new AccountUnlockError(
                "secret-store-unavailable",
                `The password was changed, but automatic unlock could not be updated and was turned off: ${toError(storeError).message}`
              )
            }
          }
          return updated
        } catch (error) {
          throw setFailure(error)
        }
      },

      setAccountAvatar: async (localAccountId, avatarDataUrl) => {
        set({ error: null })
        try {
          const updated = await dependencies.registry.updateAvatar(localAccountId, avatarDataUrl)
          set((state) => {
            const accounts = upsertAccount(state.accounts, updated)
            return {
              accounts,
              locked: computeLocked(accounts, state.activeAccountId, state.unlockedAccountId),
              error: null,
            }
          })
          return updated
        } catch (error) {
          throw setFailure(error)
        }
      },

      deleteAccount: (localAccountId, options = {}) =>
        removeAccount(localAccountId, options, false),

      resetDeviceWorkspace: async (localAccountId) => {
        const account = await findAccount(localAccountId)
        if (
          !isDeviceManagedAccount(account) ||
          !(isTauri() || isCapacitor()) ||
          account.id !== deviceLocalAccountId()
        ) {
          throw setFailure(
            new Error("Only this device's own local workspace can be reset from the lock screen.")
          )
        }
        if (get().unlockedAccountId === account.id) {
          throw setFailure(new Error("An open workspace is not reset from the lock screen."))
        }
        const replacement = get().accounts.find((candidate) => candidate.id !== account.id)
        await removeAccount(
          account.id,
          replacement ? { replacementAccountId: replacement.id } : {},
          !replacement
        )
        // Boot provisions a fresh device workspace when the registry has none,
        // or opens the replacement profile when one remains. `load` skips a
        // settled boot, so mark it unsettled: the registry it read is gone.
        set({ loaded: false })
        await get().load()
      },

      /**
       * Lock the active account.
       *
       * Flush the user's pending edits to their own encrypted database before
       * revoking its cipher/vault. This phase shares a bounded 1.5 s budget;
       * failures join teardown failures and cannot prevent revocation.
       *
       * Two properties this deliberately guarantees, both of which the earlier
       * version did not:
       *
       * 1. **Subscriptions stop before the database does.** `lock()` clears the
       *    database selection, and `getDb()` falls back to the LEGACY database
       *    name when no account is selected — so any live subscriber that
       *    outlived the gate's unmount and called `getDb()` afterwards silently
       *    re-opened `cognia-claude` and kept reading and writing there. Killing
       *    the subscriptions first is what makes the lock actually cut access.
       *
       * 2. **It cannot fail open.** Every teardown step is best-effort and the
       *    locked state is committed unconditionally. Previously a throw in any
       *    step returned before `set(...)`, so the vault could be locked while
       *    the UI still believed the account was unlocked — the one outcome a
       *    lock must never produce. A failed step is still reported.
       */
      lock: () => {
        if (pendingLock) return pendingLock
        authenticationGeneration += 1
        bumpAccountEpoch()
        const operation = (async () => {
          const failures: unknown[] = []
          const flushing = flushPendingAccountWrites()
          if (flushing) {
            try {
              await flushing
            } catch (error) {
              failures.push(error)
            }
          }
          // Once pending edits settle (or time out), preserve revocation and
          // subscription/database teardown ordering. With no writers this is
          // still synchronous, before publishing the lock.
          for (const revoke of [lockAccountContentCipher, lockBrowserVault]) {
            try {
              revoke()
            } catch (error) {
              failures.push(error)
            }
          }
          const unlockedAccountId = get().unlockedAccountId
          // Invalidate pending native enrollment/unlock before teardown yields.
          // Prevent a scoped runtime from being recreated while async cleanup
          // still has the old account's database and vault selected.
          set((state) => ({
            accountRevision: state.accountRevision + 1,
            locked: Boolean(unlockedAccountId) || state.locked,
          }))
          if (unlockedAccountId) {
            bumpPerformanceSecurityGeneration(unlockedAccountId, "account-locked")
          }
          notifyAccountScopeChanged()
          const attempt = async (step: () => void | Promise<void>) => {
            try {
              await step()
            } catch (error) {
              failures.push(error)
            }
          }

          // First, and outside `attempt`: a lock that left the tab's remembered
          // secret behind would be undone by the very next reload, which is the
          // one outcome a lock must never produce. Clearing storage cannot throw
          // in a way the helper does not already swallow.
          forgetTabSessionUnlock()

          await attempt(() => dependencies.stopRuntimeSubscriptions())
          await attempt(async () => {
            const hookErrors = await runRegisteredAccountTeardownHooks()
            if (hookErrors.length > 0) throw hookErrors[0]
          })
          if (unlockedAccountId) {
            await attempt(() => dependencies.teardownPluginRuntime(unlockedAccountId))
            await attempt(() => dependencies.clearSubscriptionRuntime(unlockedAccountId))
          }
          await attempt(() => unbindLocalAccount())
          await attempt(() => clearActiveRuntimeTargetContext())
          await attempt(() => clearAccountDatabaseSelection())
          await attempt(() => dependencies.clearAccountLocalState())

          set((state) => ({
            unlockedAccountId: null,
            locked: computeLocked(state.accounts, state.activeAccountId, null),
            error: null,
          }))

          if (failures.length > 0) {
            throw setFailure(
              failures.length === 1
                ? failures[0]
                : new AggregateError(failures, "Account lock teardown was incomplete.")
            )
          }
        })()
        const joined = operation.finally(() => {
          if (pendingLock === joined) pendingLock = null
        })
        pendingLock = joined
        return joined
      },

      acknowledgeRecoveryKey: () => {
        // Keyed on whose key is on screen, never on the active profile: a
        // second profile created from the manage dialog is not activated, and
        // acknowledging ITS key used to delete the Local workspace's stored
        // one, which "set a password" then needed and could not find.
        const targetAccountId = get().pendingRecoveryKeyAccountId
        if (targetAccountId) {
          void clearPendingVaultRecoveryKey(targetAccountId).catch(() => undefined)
        }
        if ((isTauri() || isCapacitor()) && targetAccountId === deviceLocalAccountId()) {
          void clearDesktopLocalAccountRecoveryKey()
            .then(() =>
              set({ pendingRecoveryKey: null, pendingRecoveryKeyAccountId: null, error: null })
            )
            .catch((error) => {
              setFailure(error)
            })
          return
        }
        set({ pendingRecoveryKey: null, pendingRecoveryKeyAccountId: null })
      },
    }
  })
}

/**
 * Which credential store this runtime authenticates against.
 *
 * Exported because the lock screen has to agree with the store on it: the
 * unlock stage ladder, the recovery-key entry point and the runtime badge all
 * differ between the desktop host (Argon2id verifier, no recovery wrap) and a
 * browser (PBKDF2 Browser Vault). Two copies of this predicate would drift.
 */
export function usesBrowserVault(): boolean {
  return shouldUseBrowserVault()
}

function shouldUseBrowserVault(): boolean {
  return !isTauri() && !isCapacitor()
}

function activateSelectedDatabase(localAccountId: string, targetId?: string): void {
  if (targetId) {
    activateAccountDatabase(localAccountId, targetId)
  } else {
    activateAccountDatabase(localAccountId)
  }
}

export const useAccountStore = createAccountStore()

// The lock state is a topic as well (`types/account/events.ts`), so a layer
// below the account (the hosting predicate) reads it without importing this
// store (ADR-0250 §14). The topic drops a repeated value, so only real changes
// reach its readers.
publishTopic("account.locked", useAccountStore.getState().locked)
useAccountStore.subscribe((state, previous) => {
  if (state.locked !== previous.locked) publishTopic("account.locked", state.locked)
})

/**
 * ADR-0059 — unlock a local account for a HEADLESS HOST process (the
 * `cognia-agent serve` brain). The headless account has no interactive
 * password flow: the host process owns the whole database file, so unlock
 * is an assertion of host identity, not an authentication.
 *
 * Guarded: refuses unless the `__COGNIA_HEADLESS__` marker is set (the serve
 * boot sets it before any lib code runs). In a real browser/WebView the
 * marker never exists, so this can never bypass the password unlock there.
 * The guard is unit-tested.
 */
export async function unlockAccountForHost(
  localAccountId: string,
  accountContentKey?: Uint8Array
): Promise<void> {
  const marker = (globalThis as Record<string, unknown>).__COGNIA_HEADLESS__
  if (marker !== true) {
    throw new Error(
      "unlockAccountForHost is reserved for headless host processes (__COGNIA_HEADLESS__ not set)"
    )
  }
  if (accountContentKey?.length !== 32) {
    throw new Error("Headless account content key must be exactly 32 bytes.")
  }
  await settlePendingAccountWrites()
  const databaseName = encryptedAccountDatabaseName(localAccountId)
  const contentKey = accountContentKey.slice()
  try {
    activateAccountContentCipher(
      await AccountContentCipher.fromRawKey(localAccountId, databaseName, contentKey)
    )
  } finally {
    contentKey.fill(0)
  }
  activateAccountStorageLifecycle("plugin-store", localAccountId)
  activatePluginRuntimeAccount(localAccountId)
  activateAccountDatabase(localAccountId)
  setActiveRuntimeTargetContext(localAccountId, LOCAL_HOST_TARGET_ID)
  useAccountStore.setState((state) => ({
    activeAccountId: localAccountId,
    unlockedAccountId: localAccountId,
    locked: false,
    error: null,
    accountRevision: state.accountRevision + 1,
  }))
}

export function selectActiveAccount(state: AccountStoreState): LocalAccountRecord | null {
  return state.accounts.find((account) => account.id === state.activeAccountId) ?? null
}

const E2E_ACCOUNT_PASSWORD = "cognia-e2e-local-account"

function resolveE2EAutoUnlockTarget(
  accounts: LocalAccountRecord[],
  activeAccountId: string | null
): string | null {
  if (isTauri() || !isDevAutoUnlockEnabled()) return null
  if (activeAccountId !== E2E_ACCOUNT_ID) return null
  return accounts.some((account) => account.id === activeAccountId) ? activeAccountId : null
}

/**
 * The development account, when boot may open it without a prompt.
 *
 * An active account that exists and is not this one is a deliberate choice by
 * the developer, so it keeps the real password prompt. A dangling or absent
 * active id falls back to the development account.
 */
function resolveDevLocalUnlockTarget(
  accounts: LocalAccountRecord[],
  activeAccountId: string | null
): string | null {
  if (!accounts.some((account) => account.id === DEV_LOCAL_ACCOUNT_ID)) return null
  if (activeAccountId && activeAccountId !== DEV_LOCAL_ACCOUNT_ID) {
    return accounts.some((account) => account.id === activeAccountId) ? null : DEV_LOCAL_ACCOUNT_ID
  }
  return DEV_LOCAL_ACCOUNT_ID
}

function computeLocked(
  accounts: LocalAccountRecord[],
  activeAccountId: string | null,
  unlockedAccountId: string | null
): boolean {
  if (accounts.length === 0) return false
  if (!activeAccountId) return true
  return activeAccountId !== unlockedAccountId
}

function upsertAccount(
  accounts: LocalAccountRecord[],
  account: LocalAccountRecord
): LocalAccountRecord[] {
  const index = accounts.findIndex((candidate) => candidate.id === account.id)
  if (index < 0) return [...accounts, account]
  return accounts.map((candidate) => (candidate.id === account.id ? account : candidate))
}

function assertPasswordProvided(password: string | undefined): asserts password is string {
  if (!password?.trim()) {
    throw new AccountUnlockError("password-required", "Local account password is required.")
  }
}

/** Delete an account's databases, including per-plugin siblings and the Router + Fusion ledger. */
export async function dropDexieAccountDatabase(localAccountId: string): Promise<void> {
  for (const mainName of [
    accountDatabaseName(localAccountId),
    encryptedAccountDatabaseName(localAccountId),
  ]) {
    await deletePluginDatabasesForMain(mainName, { verifyDeleted: true })
  }
  for (const databaseName of [
    accountDatabaseName(localAccountId),
    ...withFusionDatabase(encryptedAccountDatabaseName(localAccountId)),
  ]) {
    // ADR-0256: the database's provider and sync credentials live beside it.
    await deleteDatabaseAndSecrets(databaseName)
    if (await Dexie.exists(databaseName)) {
      throw new Error(`Account database deletion could not be verified: ${databaseName}`)
    }
  }
}

async function migrateLocalAccountContentDatabase(localAccountId: string): Promise<void> {
  const sourceDbName = accountDatabaseName(localAccountId)
  if (!(await Dexie.exists(sourceDbName))) return
  const targetDbName = encryptedAccountDatabaseName(localAccountId)
  const result = await migrateAccountDatabaseToTarget({
    accountId: localAccountId,
    targetId: LOCAL_HOST_TARGET_ID,
    sourceDbName,
    targetDbName,
  })
  await markTargetDatabaseMigrationCompleted(localAccountId, LOCAL_HOST_TARGET_ID)
  if (result.stage !== "verified") {
    throw new Error("Account content migration did not reach verified state.")
  }
  await Dexie.delete(sourceDbName)
  if (await Dexie.exists(sourceDbName)) {
    throw new Error(`Plaintext account database deletion could not be verified: ${sourceDbName}`)
  }
}

async function purgeLocalStorageForAccount(localAccountId: string): Promise<void> {
  purgeAccountStorageLifecycles(localAccountId)
}

async function activateBrowserAccountLocalState(localAccountId: string): Promise<void> {
  activateAccountStorageLifecycles(localAccountId)
  activatePluginRuntimeAccount(localAccountId)
}

function clearBrowserAccountLocalState(): void {
  clearPluginRuntimeAccount()
  clearAccountStorageLifecycles()
}

function toError(error: unknown): Error {
  if (error instanceof Error) return error
  if (typeof error === "string") return new Error(error)
  return new Error("Local account operation failed.")
}
