"use client"

import type { FormEvent, ReactNode } from "react"
import { useId, useMemo, useState, useSyncExternalStore } from "react"
import { useTranslations } from "next-intl"
import { CheckIcon, CopyIcon, DownloadIcon, UserRoundPlusIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { PageLoading } from "@/components/ui/loading-states"
import { isCapacitor } from "@/lib/tauri"
import { getWindowRole, isSecondaryOverlayRole } from "@/lib/platform/window-role"
import { downloadFile } from "@/lib/files/download"
import { PASSWORD_MIN_LENGTH } from "@/lib/accounts/password-policy"
import {
  isDeviceManagedAccount,
  isDeviceUnlockSupported,
} from "@/lib/accounts/desktop-local-account"
import { classifySecretStoreError } from "@/lib/credentials/secret-store-readiness"
import { codeOf, type AccountUnlockErrorCode } from "@/lib/accounts/account-unlock-error"
import { useConfirmDialog } from "@/components/shared/confirm-dialog"
import { unlockSecretStore } from "@/lib/tauri/recovery"
import {
  selectActiveAccount,
  useAccountStore,
  usesBrowserVault,
} from "@/stores/account/account-store"
import { useCopy } from "@/hooks/ui/use-copy"
import {
  useLockedAccountTheme,
  useLockedShellChrome,
} from "@/hooks/account/use-locked-shell-chrome"
import { HOST_MODE_OFF, readHostMode, subscribeHostMode } from "@/lib/tauri/host-mode"
import { AccountLockScreen } from "./account-lock-screen"
import { PasswordStrengthMeter } from "./password-strength-meter"

export interface AccountGateProps {
  children: ReactNode
}

export function AccountGate({ children }: AccountGateProps) {
  const t = useTranslations("account.gate")
  const accounts = useAccountStore((state) => state.accounts)
  const loaded = useAccountStore((state) => state.loaded)
  const loading = useAccountStore((state) => state.loading)
  const locked = useAccountStore((state) => state.locked)
  const activeAccountId = useAccountStore((state) => state.activeAccountId)
  const storeError = useAccountStore((state) => state.error)
  const storeErrorCode = useAccountStore((state) => state.errorCode)
  const bootFailure = useAccountStore((state) => state.bootFailure)
  const pendingRecoveryKey = useAccountStore((state) => state.pendingRecoveryKey)
  const autoUnlockFailure = useAccountStore((state) => state.autoUnlockFailure)
  const createAccount = useAccountStore((state) => state.createAccount)
  const unlockAccount = useAccountStore((state) => state.unlockAccount)
  const unlockAccountWithRecoveryKey = useAccountStore(
    (state) => state.unlockAccountWithRecoveryKey
  )
  const unlockAccountWithQuickMethod = useAccountStore(
    (state) => state.unlockAccountWithQuickMethod
  )
  const acknowledgeRecoveryKey = useAccountStore((state) => state.acknowledgeRecoveryKey)
  const resetDeviceWorkspace = useAccountStore((state) => state.resetDeviceWorkspace)
  const { confirm: confirmWorkspaceReset, dialog: workspaceResetDialog } = useConfirmDialog()
  const activeAccount = useAccountStore(selectActiveAccount)
  const hostMode = useSyncExternalStore(subscribeHostMode, readHostMode, () => HOST_MODE_OFF)

  const displayNameId = useId()
  const passwordId = useId()
  const [displayName, setDisplayName] = useState("")
  const [password, setPassword] = useState("")
  const [actionError, setActionError] = useState<string | null>(null)
  // The typed bucket of `actionError`, read only while that message is shown.
  const [actionErrorCode, setActionErrorCode] = useState<AccountUnlockErrorCode | null>(null)
  // Latched once a device workspace proves unopenable: a reset clears the
  // store's error while it runs, and the screen must not fall back to "open"
  // mid-reset or after a failed one.
  const [unopenableAccountId, setUnopenableAccountId] = useState<string | null>(null)
  const [workspaceResetError, setWorkspaceResetError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [savedRecoveryKey, setSavedRecoveryKey] = useState<string | null>(null)
  const recoverySaved = pendingRecoveryKey !== null && savedRecoveryKey === pendingRecoveryKey
  const { copied, isCopying, copy } = useCopy({ scope: "account recovery key" })

  const [unlockTargetId, setUnlockTargetId] = useState<string | null>(null)
  if (!locked && unlockTargetId !== null) setUnlockTargetId(null)
  const targetAccount = useMemo(
    () =>
      accounts.find((account) => account.id === unlockTargetId) ??
      activeAccount ??
      accounts[0] ??
      null,
    [accounts, activeAccount, unlockTargetId]
  )
  const visibleError = actionError ?? storeError
  const visibleErrorCode =
    actionError !== null ? actionErrorCode : storeError !== null ? storeErrorCode : null

  if (!loaded || loading) {
    // The boot screen's `accounts` step names this wait; the heading stays the
    // shared "Preparing your workspace" so the hand-over to the next owner
    // (recovery / onboarding gates, then the shell) reads as one screen.
    return <PageLoading variant="workspace" milestone="accounts" allowReload />
  }

  if (bootFailure) {
    // A failed read says nothing about which accounts exist. Keep creation
    // and account activation behind a successful retry, including stale rows
    // left by an earlier attempt.
    return (
      <GateShell>
        <section className="flex w-full max-w-sm flex-col gap-4">
          <h1 className="text-lg font-semibold">{t("registryFailureTitle")}</h1>
          <ErrorText>
            {t(
              bootFailure.code === "registry-timeout"
                ? "registryTimeoutDescription"
                : "registryUnavailableDescription"
            )}
          </ErrorText>
          <Button
            disabled={submitting}
            onClick={async () => {
              setSubmitting(true)
              try {
                await useAccountStore.getState().load()
              } catch {
                // The store records the next localized boot failure. Never
                // turn a registry diagnostic into raw on-screen prose.
              } finally {
                setSubmitting(false)
              }
            }}
          >
            {t("retryRegistry")}
          </Button>
          <Button variant="outline" onClick={() => window.location.reload()}>
            {t("reloadWindow")}
          </Button>
        </section>
      </GateShell>
    )
  }

  // Mobile now provisions its encrypted local workspace during account boot.
  // A failed secure-store read must stay at this gate, before paired-host sync.
  if (isCapacitor() && !targetAccount) {
    return (
      <GateShell>
        <section className="flex w-full max-w-sm flex-col gap-4">
          <p>{t("localWorkspaceUnavailable")}</p>
          {visibleError && <ErrorText>{visibleError}</ErrorText>}
          <Button
            disabled={submitting}
            onClick={async () => {
              setSubmitting(true)
              setActionError(null)
              try {
                await useAccountStore.getState().load()
              } catch (error) {
                setActionError(toErrorMessage(error, t("operationFailed")))
              } finally {
                setSubmitting(false)
              }
            }}
          >
            {t("openLocalWorkspace")}
          </Button>
        </section>
      </GateShell>
    )
  }

  if (pendingRecoveryKey) {
    const recoverySavedId = `${passwordId}-recovery-saved`
    return (
      <GateShell>
        <section
          aria-label={t("recoveryForm")}
          data-testid="account-vault-recovery"
          className="flex w-full max-w-lg flex-col gap-4"
        >
          <div>
            <h1 className="text-lg font-semibold">{t("recoveryTitle")}</h1>
            <p className="mt-1 text-sm text-muted-foreground">{t("recoveryDescription")}</p>
            <p
              className="mt-1.5 text-xs text-muted-foreground"
              data-testid="account-vault-recovery-distinction"
            >
              {t("recoveryKeyDistinction")}
            </p>
          </div>
          <code className="select-all break-all rounded-md border border-transparent bg-muted/80 p-4 font-mono text-sm">
            {pendingRecoveryKey}
          </code>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <Button
              type="button"
              variant="outline"
              disabled={submitting || isCopying}
              onClick={() => void copy(pendingRecoveryKey)}
            >
              {copied ? (
                <CheckIcon data-icon="inline-start" />
              ) : (
                <CopyIcon data-icon="inline-start" />
              )}
              <span aria-live="polite">{t(copied ? "recoveryCopied" : "recoveryCopy")}</span>
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={submitting}
              onClick={() => downloadRecoveryKey(pendingRecoveryKey)}
            >
              <DownloadIcon data-icon="inline-start" />
              {t("recoveryDownload")}
            </Button>
          </div>
          <div className="flex items-start gap-2">
            <Checkbox
              id={recoverySavedId}
              checked={recoverySaved}
              disabled={submitting}
              onCheckedChange={(checked) =>
                setSavedRecoveryKey(checked === true ? pendingRecoveryKey : null)
              }
            />
            <Label htmlFor={recoverySavedId}>{t("recoverySaved")}</Label>
          </div>
          <Button
            type="button"
            data-testid="account-vault-recovery-continue"
            disabled={submitting || !recoverySaved}
            onClick={() => acknowledgeRecoveryKey()}
          >
            {t("recoveryContinue")}
          </Button>
          {visibleError && <ErrorText>{visibleError}</ErrorText>}
        </section>
      </GateShell>
    )
  }

  // The desktop-pet overlay / popup windows load this same root layout but are
  // presentation-only companions (they read pet state from Dexie and award no
  // XP). Gating them behind the account lock is both wrong — an opaque
  // lock/create form fills what must be a transparent paint-through window —
  // and pointless. Pass through so the sprite always paints. Placed after the
  // `loaded` gate for the same server/first-client hydration agreement as the
  // `isTauri()` passthrough above (role reads Tauri internals post-hydration).
  const petRole = getWindowRole()
  if (isSecondaryOverlayRole(petRole)) {
    return <>{children}</>
  }

  if (accounts.length === 0) {
    const handleCreate = async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault()
      // Read the visible controls before a pending/error render can restore
      // stale state after a native keyboard or autofill update.
      const data = new FormData(event.currentTarget)
      const submittedName = String(data.get("displayName") ?? "").trim()
      const submittedPassword = String(data.get("password") ?? "")
      setDisplayName(submittedName)
      setPassword(submittedPassword)
      if (submittedPassword.length < PASSWORD_MIN_LENGTH) {
        setActionError(t("passwordTooShort", { min: PASSWORD_MIN_LENGTH }))
        return
      }
      if (!submittedName) {
        setActionError(t("displayNameRequired"))
        return
      }
      setSubmitting(true)
      setActionError(null)
      try {
        await createAccount({
          displayName: submittedName,
          password: submittedPassword,
        })
        setPassword("")
      } catch (error) {
        setActionError(toErrorMessage(error, t("operationFailed")))
      } finally {
        setSubmitting(false)
      }
    }

    return (
      <GateShell>
        <form
          aria-label={t("firstRunForm")}
          className="flex w-full max-w-sm flex-col gap-4"
          onSubmit={(event) => void handleCreate(event)}
        >
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center gap-3">
              <div className="flex size-10 items-center justify-center rounded-lg bg-primary/10 text-primary">
                <UserRoundPlusIcon className="size-5" aria-hidden="true" />
              </div>
              <h1 className="text-lg font-semibold">{t("firstRunTitle")}</h1>
            </div>
            <p className="text-xs text-muted-foreground" data-testid="account-gate-first-run-hint">
              {t("firstRunDescription")}
            </p>
          </div>
          <FieldBlock>
            <Label htmlFor={displayNameId}>{t("displayNameLabel")}</Label>
            <Input
              id={displayNameId}
              name="displayName"
              value={displayName}
              placeholder={t("displayNamePlaceholder")}
              autoComplete="name"
              onInput={(event) => setDisplayName(event.currentTarget.value)}
              onChange={(event) => setDisplayName(event.target.value)}
            />
          </FieldBlock>
          <FieldBlock>
            <Label htmlFor={passwordId}>{t("passwordLabel")}</Label>
            <Input
              id={passwordId}
              name="password"
              value={password}
              placeholder={t("passwordPlaceholder")}
              type="password"
              autoComplete="new-password"
              onInput={(event) => setPassword(event.currentTarget.value)}
              onChange={(event) => setPassword(event.target.value)}
            />
            <PasswordStrengthMeter password={password} />
          </FieldBlock>
          {visibleError && <ErrorText>{visibleError}</ErrorText>}
          <Button type="submit" disabled={submitting}>
            {t("createAccount")}
          </Button>
        </form>
      </GateShell>
    )
  }

  if (locked && targetAccount && isDeviceManagedAccount(targetAccount)) {
    // Nothing failed (a pairing step or a deleted profile locked it): say it
    // is locked and offer to open it. Something failed: say that, and when the
    // cause is the credential store itself, offer the one action that can fix
    // it, the explicit unlock that is allowed to show the OS prompt. Retrying
    // the silent read alone only replays the cached refusal.
    const credentialStoreBlocked =
      visibleError !== null && classifySecretStoreError(visibleError) !== null
    // The store answered and this device holds no credential (or no vault) for
    // the workspace — the state an Android system restore or a new phone
    // leaves, since the device credential is excluded from backups. A device
    // workspace never shows its owner a recovery key, so retrying can only
    // fail the same way; the one way forward is to start over.
    const reportsUnopenable =
      !credentialStoreBlocked && visibleErrorCode === "vault-not-provisioned"
    if (reportsUnopenable && unopenableAccountId !== targetAccount.id) {
      // React's "adjust state while rendering" pattern: latch the verdict.
      setUnopenableAccountId(targetAccount.id)
    }
    const workspaceUnopenable =
      !credentialStoreBlocked && (reportsUnopenable || unopenableAccountId === targetAccount.id)
    const openWorkspace = async () => {
      setSubmitting(true)
      setActionError(null)
      try {
        if (credentialStoreBlocked) await unlockSecretStore()
        await unlockAccount(targetAccount.id, "")
        setUnopenableAccountId(null)
      } catch (error) {
        setActionErrorCode(codeOf(error))
        setActionError(toErrorMessage(error, t("operationFailed")))
      } finally {
        setSubmitting(false)
      }
    }
    const resetWorkspace = async () => {
      const confirmed = await confirmWorkspaceReset({
        title: t("localWorkspaceResetConfirmTitle"),
        description: t("localWorkspaceResetConfirm"),
        confirmLabel: t("localWorkspaceReset"),
        destructive: true,
        testid: "account-device-workspace-reset-confirm",
      })
      if (!confirmed) return
      setSubmitting(true)
      setWorkspaceResetError(null)
      try {
        await resetDeviceWorkspace(targetAccount.id)
        setUnopenableAccountId(null)
      } catch (error) {
        setWorkspaceResetError(toErrorMessage(error, t("operationFailed")))
      } finally {
        setSubmitting(false)
      }
    }
    const otherProfiles = accounts.length > 1 && (
      <div className="flex flex-col gap-2">
        <p className="text-sm text-muted-foreground">{t("switchAccountLabel")}</p>
        {accounts
          .filter((account) => account.id !== targetAccount.id)
          .map((account) => (
            <Button
              key={account.id}
              variant="outline"
              disabled={submitting}
              onClick={() => setUnlockTargetId(account.id)}
            >
              {account.displayName}
            </Button>
          ))}
      </div>
    )
    if (workspaceUnopenable) {
      return (
        <GateShell localAccountId={targetAccount.id}>
          <section
            className="flex w-full max-w-sm flex-col gap-4"
            data-testid="account-device-workspace-unopenable"
          >
            <p>{t("localWorkspaceUnopenable")}</p>
            <p className="text-sm text-muted-foreground">{t("localWorkspaceResetHint")}</p>
            {workspaceResetError && <ErrorText>{workspaceResetError}</ErrorText>}
            <Button
              variant="destructive"
              disabled={submitting}
              data-testid="account-device-workspace-reset"
              onClick={() => void resetWorkspace()}
            >
              {t(submitting ? "localWorkspaceResetting" : "localWorkspaceReset")}
            </Button>
            <Button
              variant="outline"
              disabled={submitting}
              data-testid="account-device-workspace-open"
              onClick={() => void openWorkspace()}
            >
              {t("openLocalWorkspace")}
            </Button>
            {otherProfiles}
            {workspaceResetDialog}
          </section>
        </GateShell>
      )
    }
    return (
      <GateShell localAccountId={targetAccount.id}>
        <section
          className="flex w-full max-w-sm flex-col gap-4"
          data-testid="account-device-workspace"
        >
          <p>{t(visibleError ? "localWorkspaceUnavailable" : "localWorkspaceLocked")}</p>
          {visibleError && <ErrorText>{visibleError}</ErrorText>}
          <Button
            disabled={submitting}
            data-testid="account-device-workspace-open"
            onClick={() => void openWorkspace()}
          >
            {t(credentialStoreBlocked ? "allowCredentialStoreAccess" : "openLocalWorkspace")}
          </Button>
          {otherProfiles}
        </section>
      </GateShell>
    )
  }

  if (locked || !targetAccount) {
    // The unlock screen owns its own submit lifecycle (pending stages, watchdog,
    // attempt backoff, recovery-key mode), so it takes the store actions rather
    // than this component's shared `submitting` / `actionError` state — which
    // belong to the first-run and recovery-key-handover forms above.
    return (
      <GateShell>
        {hostMode.enabled && (
          <p
            role="status"
            data-testid="account-gate-host-paused"
            className="w-full max-w-sm rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300"
          >
            {t("hostPausedWhileLocked")}
          </p>
        )}
        <AccountLockScreen
          accounts={accounts}
          activeAccountId={targetAccount?.id ?? activeAccountId}
          supportsRecoveryKey={true}
          usesBrowserVault={usesBrowserVault()}
          supportsRememberOnDevice={isDeviceUnlockSupported()}
          autoUnlockFailure={autoUnlockFailure}
          onSelectAccount={setUnlockTargetId}
          onUnlock={unlockAccount}
          onRecoveryUnlock={unlockAccountWithRecoveryKey}
          onQuickUnlock={unlockAccountWithQuickMethod}
          onResetLocalStorage={resetRefusedLocalDatabase}
        />
      </GateShell>
    )
  }

  return <>{children}</>
}

/**
 * Delete the local database boot refused, then reload into a clean first run.
 *
 * Imported lazily so the storage-layout module (and Dexie with it) stays off
 * the gate's render path, which runs on every launch including the healthy one.
 */
async function resetRefusedLocalDatabase(): Promise<void> {
  const [{ getDb }, { resetLocalDatabase }] = await Promise.all([
    import("@/lib/db/schema"),
    import("@/lib/db/storage-layout"),
  ])
  const databaseName = getDb().name
  await resetLocalDatabase(databaseName)
  window.location.reload()
}

function GateShell({
  children,
  localAccountId = null,
}: {
  children: ReactNode
  localAccountId?: string | null
}) {
  useLockedAccountTheme(localAccountId)
  useLockedShellChrome()
  return (
    <main
      className="flex min-h-dvh flex-col items-center bg-background px-5 pt-[max(env(safe-area-inset-top),1.5rem)] pb-[max(env(safe-area-inset-bottom),1.5rem)] text-foreground"
      data-testid="account-gate-shell"
    >
      {/* Optical centre, not geometric: the column sits on 2:3 spacers, a
          little above the middle. Dead-centred, a short header over a tall
          form read as sinking to the bottom of a phone screen. The spacers
          shrink first when the soft keyboard takes the lower half. */}
      <div aria-hidden="true" className="min-h-4 flex-[2]" />
      <div className="flex w-full flex-col items-center gap-6">{children}</div>
      <div aria-hidden="true" className="min-h-4 flex-[3]" />
    </main>
  )
}

function FieldBlock({ children }: { children: ReactNode }) {
  return <div className="flex flex-col gap-2">{children}</div>
}

function ErrorText({ children }: { children: ReactNode }) {
  return (
    <p
      role="alert"
      className="rounded-md border border-destructive/30 bg-destructive/10 p-2 text-sm text-destructive"
    >
      {children}
    </p>
  )
}

function toErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error) return error.message
  if (typeof error === "string") return error
  return fallback
}

function downloadRecoveryKey(recoveryKey: string): void {
  downloadFile("cognia-recovery-key.txt", `${recoveryKey}\n`, "text/plain;charset=utf-8")
}

export default AccountGate
