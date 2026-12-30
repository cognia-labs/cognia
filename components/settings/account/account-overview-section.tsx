"use client"

/**
 * Desktop account overview — the unified identity surface desktop users get
 * in place of the mobile `/me` hub (the desktop `/me` route redirects here,
 * and `?section=profile` now redirects here too).
 *
 * # One block per object
 *
 * A person can have an unlocked profile, an offline cloud session and a live
 * host pairing at once; folding them into one "signed in" boolean hid the way
 * back from each. The page shows them apart, in this order, and every block
 * links to the object's own page:
 *
 * 1. **Local profile** — the encryption and unlock boundary (account store):
 *    its name, lock and switch, the idle lock actually in effect, and the
 *    recovery material that belongs to each layer. Then the app profile
 *    editor (`<ProfileSection />`, the single owner of avatar/name/pronouns/
 *    status/bio/timezone), which is stored with this profile's settings.
 * 2. **Cognia cloud account** (`CloudAccountBlock`) — read from the cloud
 *    identity, not from any subscription credential.
 * 3. **Devices & connections** — companion pairing and account sync.
 * 4. **Model subscription** — the Anthropic subscription credential, with its
 *    own refresh / deactivate actions. It is a model service, never the
 *    Cognia sign-in, and its copy says so.
 *
 * Each name on the page says which record it is: the local profile's, the
 * app profile's, the cloud account's or the subscription's email. Renaming
 * one changes only that record.
 *
 * # The idle lock line
 *
 * Described from `resolveIdleLockPolicy`, the decision `useAutoLockOnIdle`
 * arms on, so a remembered profile or a development build is never promised
 * a countdown the hook does not run, and the line says why there is none.
 *
 * Layout: a flat `SettingsStack`, not a stack of cards. `now` is sourced from
 * a ticking state (never `Date.now()` in render) so the usage reset countdown
 * stays accurate without a purity violation, and the server + first client
 * render agree.
 */

import { useEffect, useState, type MouseEvent } from "react"
import { useRouter, useSearchParams } from "next/navigation"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import {
  CopyIcon,
  KeyRoundIcon,
  LockIcon,
  LogOutIcon,
  MonitorSmartphoneIcon,
  RefreshCwIcon,
  UsersRoundIcon,
} from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { AccountSyncSummary } from "@/components/account/sync/account-sync-summary"
import { Button } from "@/components/ui/button"
import { Progress } from "@/components/ui/progress"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import {
  AccountManageDialog,
  type AccountManageDialogProps,
} from "@/components/account/account-manage-dialog"
import { useConfirmDialog } from "@/components/shared/confirm-dialog"
import {
  SettingsBlock,
  SettingsField,
  SettingsStack,
} from "@/components/settings/common/settings-block"
import { accountSyncEnabled } from "@/lib/account-sync/feature-flag"
import { isDeviceManagedAccount, unlocksWithoutPrompt } from "@/lib/accounts/desktop-local-account"
import {
  currentIdleLockEnvironment,
  resolveIdleLockPolicy,
  type IdleLockInactiveReason,
} from "@/lib/accounts/idle-lock-policy"
import { isCapacitor } from "@/lib/platform/detect"
import { writeClipboardText } from "@/lib/tauri/clipboard"
import { useActiveAnthropicCredential, useAnthropicUsage } from "@/lib/subscription/anthropic/hooks"
import { useCompanionConfig } from "@/hooks/companion/use-companion-config"
import { selectActiveAccount, useAccountStore } from "@/stores/account/account-store"
import { useSettingsStore } from "@/stores/settings"

import { ProfileSection } from "../profile/profile-section"
import { CloudAccountBlock } from "./cloud-account-block"

/**
 * The settings finder control (`components/settings/finder/control-registry.ts`)
 * for account sync and the recovery key. Its `data-setting-id` anchor is the
 * Manage accounts button, and a `?focus=` for it opens the dialog on the
 * Identity tab, where the sync controls live.
 */
const ACCOUNT_SYNC_CONTROL_ID = "account-sync"

/** The settings page that owns the idle lock interval. */
const SECURITY_HREF = "/settings?section=security"
/** The settings page that owns model subscriptions. */
const SUBSCRIPTION_HREF = "/settings?section=subscription&subTab=accounts"
/** The phone's cloud account page, where the account manager dialog does not run. */
const MOBILE_CLOUD_ACCOUNT_HREF = "/me/cloud-account"

/** Why no idle lock is in effect, as the key of the line that says so. */
const IDLE_LOCK_REASON_KEY: Record<IdleLockInactiveReason, string> = {
  off: "idleLock.off",
  "no-unlocked-profile": "idleLock.noProfile",
  "device-managed": "idleLock.deviceManaged",
  "remembered-on-device": "idleLock.remembered",
  "development-build": "idleLock.development",
  "secondary-window": "idleLock.secondaryWindow",
}

/** Format the time until `resetAt` relative to `now`. `now === 0` (pre-mount) → null. */
function formatResetAt(resetAt: number | undefined, now: number): string | null {
  if (!resetAt || now === 0) return null
  const delta = resetAt - now
  if (delta <= 0) return null
  const hours = Math.floor(delta / 3_600_000)
  const minutes = Math.floor((delta % 3_600_000) / 60_000)
  if (hours >= 24) return `${Math.floor(hours / 24)}d`
  if (hours >= 1) return `${hours}h ${minutes}m`
  return `${minutes}m`
}

function UsageRow({
  label,
  utilization,
  resetAt,
  resetLabel,
  now,
}: {
  label: string
  utilization: number | null
  resetAt: number | undefined
  resetLabel: string
  now: number
}) {
  if (utilization === null) return null
  const pct = Math.round(Math.max(0, Math.min(1, utilization)) * 100)
  const reset = formatResetAt(resetAt, now)
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between text-[11px]">
        <span className="font-medium">{label}</span>
        <span className="text-muted-foreground">
          {pct}%{reset ? ` · ${resetLabel.replace("{remaining}", reset)}` : ""}
        </span>
      </div>
      <Progress value={pct} className="h-1.5" aria-label={label} />
    </div>
  )
}

export function AccountOverviewSection() {
  const t = useTranslations("settings.account")
  const tSub = useTranslations("subscription")
  const router = useRouter()
  const { activeAccountId, credential, refresh, signOut } = useActiveAnthropicCredential()
  const { latest } = useAnthropicUsage(activeAccountId, 1)
  const { paired, shortDeviceId } = useCompanionConfig()
  const accounts = useAccountStore((state) => state.accounts)
  const activeAccount = useAccountStore(selectActiveAccount)
  const unlockedAccountId = useAccountStore((state) => state.unlockedAccountId)
  const unlockedAccount = useAccountStore(
    (state) => state.accounts.find((account) => account.id === state.unlockedAccountId) ?? null
  )
  // The profile the runtime serves: what the cloud block reads and signs in for.
  const servedAccountId = useAccountStore(
    (state) => state.unlockedAccountId ?? state.activeAccountId
  )
  const lockAccounts = useAccountStore((state) => state.lock)
  const switchAccount = useAccountStore((state) => state.switchAccount)
  const autoLockMinutes = useSettingsStore((state) => state.settings?.accountAutoLockMinutes ?? 0)
  const { confirm, dialog: confirmDialog } = useConfirmDialog()
  // A finder jump to account sync opens the manage dialog on Identity. The
  // focus hook strips `?focus=` once it has highlighted the anchor, so this
  // reacts to the param arriving (on mount, or on a later search while the
  // section is already showing) rather than to its presence.
  const focus = useSearchParams().get("focus")
  const focusOpensSync = focus === ACCOUNT_SYNC_CONTROL_ID
  const [manageOpen, setManageOpen] = useState(focusOpensSync)
  const [manageTab, setManageTab] = useState<AccountManageDialogProps["initialTab"]>(
    focusOpensSync ? "identity" : undefined
  )
  const [handledFocus, setHandledFocus] = useState(focus)
  if (focus !== handledFocus) {
    setHandledFocus(focus)
    if (focusOpensSync) {
      setManageTab("identity")
      setManageOpen(true)
    }
  }
  const openManage = () => {
    setManageTab(undefined)
    setManageOpen(true)
  }
  const onManageOpenChange = (open: boolean) => {
    setManageOpen(open)
    if (!open) setManageTab(undefined)
  }
  // The cloud account's own page: the manager's Identity tab, which also
  // names or changes a self-hosted deployment. The phone has no manager
  // dialog; its cloud account page is a route.
  const openCloudIdentity = () => {
    if (isCapacitor()) {
      router.push(MOBILE_CLOUD_ACCOUNT_HREF)
      return
    }
    setManageTab("identity")
    setManageOpen(true)
  }
  const [busy, setBusy] = useState<"refresh" | "signOut" | null>(null)
  // Local profiles & the account manager run on both Tauri and Web (mobile
  // uses `/me/cloud-account`); resolve post-hydration so SSR and first client
  // render agree.
  const [localAccountsReady, setLocalAccountsReady] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setLocalAccountsReady(!isCapacitor()), 0)
    return () => clearTimeout(timer)
  }, [])
  // Ticking clock for the usage countdown — set post-mount, refreshed each
  // minute. Kept out of render so there's no `Date.now()` purity violation;
  // the initial write is deferred into a timer (never a synchronous setState
  // in the effect body).
  const [now, setNow] = useState(0)
  useEffect(() => {
    const update = () => setNow(Date.now())
    const initial = setTimeout(update, 0)
    const interval = setInterval(update, 60_000)
    return () => {
      clearTimeout(initial)
      clearInterval(interval)
    }
  }, [])

  const accountCount = accounts.length
  const email = credential?.email ?? ""
  const planLabel = credential
    ? credential.plan
      ? credential.plan.toUpperCase()
      : t("subscription.connected")
    : t("subscription.notConnected")
  const expiry = credential ? new Date(credential.expiresAtMs).toLocaleString() : null
  const fiveHour = latest?.fiveHour ?? null
  const sevenDay = latest?.sevenDay ?? null

  const copyEmail = async () => {
    if (!email) return
    try {
      await writeClipboardText(email)
      toast.success(t("emailCopied"))
    } catch {
      toast.error(t("emailCopyFailed"))
    }
  }

  const onRefresh = async () => {
    setBusy("refresh")
    try {
      await refresh()
      toast.success(t("subscription.refreshed"))
    } catch {
      toast.error(t("subscription.actionFailed"))
    } finally {
      setBusy(null)
    }
  }

  const onDeactivate = async (event: MouseEvent<HTMLButtonElement>) => {
    const trigger = event.currentTarget
    const account = email || t("subscription.unnamed")
    // Names the target, what changes and what stays; cancelling hands focus
    // back to the Deactivate button.
    const confirmed = await confirm({
      title: t("subscription.confirmTitle", { account }),
      description: t("subscription.confirmChanges", { account }),
      details: (
        <p className="text-muted-foreground" data-testid="account-subscription-confirm-keeps">
          {t("subscription.confirmKeeps")}
        </p>
      ),
      confirmLabel: tSub("account.signOut"),
      destructive: true,
      restoreFocus: () => trigger,
      testid: "account-subscription-deactivate-confirm",
    })
    if (!confirmed) return
    setBusy("signOut")
    try {
      await signOut()
      toast.success(t("subscription.deactivated"))
    } catch {
      toast.error(t("subscription.actionFailed"))
    } finally {
      setBusy(null)
    }
  }

  const lockNow = async () => {
    // `lock()` is async and can reject on a partial teardown. Firing it bare and
    // toasting success unconditionally reported "locked" for a lock that had
    // failed, and left an unhandled rejection behind. The account still ends up
    // locked either way — the store commits that unconditionally — so the toast
    // reflects whether the teardown was clean.
    try {
      await lockAccounts()
      toast.success(t("lockedNow"))
    } catch {
      toast.error(t("lockIncomplete"))
    }
  }

  // Switching to a password-protected account can't happen inline — route the
  // user to the manage dialog's unlock flow instead of building a new one.
  const handleSwitch = async (accountId: string) => {
    if (accountId === activeAccount?.id) return
    try {
      await switchAccount(accountId)
    } catch {
      toast.error(t("switchAccountRequiresUnlock"))
      openManage()
    }
  }

  // Read only once mounted on a shell with local profiles: the window role
  // and the device unlock store are client facts.
  const idleLock = localAccountsReady
    ? resolveIdleLockPolicy(
        { minutes: autoLockMinutes, unlockedAccountId, unlockedAccount },
        currentIdleLockEnvironment()
      )
    : null
  const idleLockDescription = idleLock
    ? idleLock.applies
      ? t("idleLock.on", { minutes: idleLock.minutes })
      : t(IDLE_LOCK_REASON_KEY[idleLock.reason])
    : null

  return (
    <div className="flex min-w-0 flex-col gap-5" data-testid="account-overview-section">
      <div className="min-w-0 space-y-1">
        <h2 className="text-base font-semibold tracking-tight">{t("title")}</h2>
        <p className="text-xs text-pretty text-muted-foreground">{t("description")}</p>
      </div>

      <SettingsStack>
        {/* ── Local profile (desktop & web) ──────────────────────────────── */}
        {localAccountsReady ? (
          <SettingsBlock
            icon={<UsersRoundIcon />}
            title={t("local.title")}
            description={t("local.description")}
            headingLevel={3}
            testid="account-local-block"
            action={
              <div className="flex items-center gap-2">
                {unlockedAccountId && !unlocksWithoutPrompt(activeAccount) ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="gap-1.5"
                    onClick={() => void lockNow()}
                    data-testid="account-overview-lock-now"
                  >
                    <LockIcon className="size-3.5" />
                    {t("lockNow")}
                  </Button>
                ) : null}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={openManage}
                  data-testid="account-overview-manage-local"
                  data-setting-id={ACCOUNT_SYNC_CONTROL_ID}
                >
                  {t("local.manage")}
                </Button>
              </div>
            }
          >
            <SettingsField label={t("local.nameLabel")} description={t("local.nameHint")}>
              <div className="flex flex-col items-start gap-0.5 @md/settings-stack:items-end">
                <span
                  className="max-w-full truncate text-sm font-medium"
                  data-testid="account-overview-local-name"
                >
                  {activeAccount?.displayName ?? t("local.noProfile")}
                </span>
                <span
                  className="text-xs text-muted-foreground"
                  data-testid="account-overview-local-summary"
                >
                  {t("local.count", { count: accountCount })}
                </span>
              </div>
            </SettingsField>
            {accounts.length > 1 ? (
              <SettingsField label={t("switchAccountAria")} stacked>
                <Select value={activeAccount?.id ?? undefined} onValueChange={handleSwitch}>
                  <SelectTrigger
                    className="w-full"
                    aria-label={t("switchAccountAria")}
                    data-testid="account-overview-switch"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {accounts.map((account) => (
                      <SelectItem key={account.id} value={account.id}>
                        {account.displayName}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </SettingsField>
            ) : null}
            <SettingsField
              label={t("idleLock.label")}
              description={idleLockDescription ?? undefined}
              testid="account-overview-security-summary"
            >
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => router.push(SECURITY_HREF)}
                data-testid="account-overview-manage-security"
                data-idle-lock={idleLock?.applies ? "on" : (idleLock?.reason ?? "unknown")}
              >
                {t("idleLock.manage")}
              </Button>
            </SettingsField>
            <SettingsField label={t("recovery.label")} stacked testid="account-overview-recovery">
              {/* Three materials for three layers. What a password reset does to
                  each is what the code does (see the account store and the
                  Browser Vault), not a promise. */}
              <ul className="flex flex-col gap-1.5 text-xs text-pretty text-muted-foreground">
                <li data-testid="account-overview-recovery-local">
                  {isDeviceManagedAccount(activeAccount)
                    ? t("recovery.localDeviceManaged")
                    : t("recovery.local")}
                </li>
                {accountSyncEnabled() ? (
                  <li data-testid="account-overview-recovery-sync">{t("recovery.sync")}</li>
                ) : null}
                <li data-testid="account-overview-recovery-cloud">{t("recovery.cloud")}</li>
              </ul>
            </SettingsField>
          </SettingsBlock>
        ) : null}

        {/* ── App profile editor (stored with this local profile) ────────── */}
        <ProfileSection showEmail={false} />

        {/* ── Cognia cloud account ───────────────────────────────────────── */}
        <CloudAccountBlock localAccountId={servedAccountId} onOpenIdentity={openCloudIdentity} />

        {/* ── Devices & connections ──────────────────────────────────────── */}
        <SettingsBlock
          icon={<MonitorSmartphoneIcon />}
          title={t("devices.title")}
          description={t("devices.description")}
          headingLevel={3}
          testid="account-devices-block"
        >
          <SettingsField
            label={t("devicesTitle")}
            description={
              paired && shortDeviceId
                ? t("devicePaired", { id: shortDeviceId })
                : t("deviceUnpaired")
            }
          >
            {paired ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => router.push("/settings?section=companion")}
                data-testid="account-overview-manage-devices"
              >
                {t("devicesManage")}
              </Button>
            ) : (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => router.push("/pair")}
                data-testid="account-overview-pair"
              >
                {t("pair")}
              </Button>
            )}
          </SettingsField>
          <AccountSyncSummary />
        </SettingsBlock>

        {/* ── Model subscription (an external authorization) ─────────────── */}
        <SettingsBlock
          icon={<KeyRoundIcon />}
          title={t("subscription.title")}
          description={t("subscription.description")}
          headingLevel={3}
          testid="account-subscription-block"
          attributes={{ "data-connected": credential ? "true" : "false" }}
          action={
            <div className="flex flex-wrap items-center gap-2">
              {credential ? (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="gap-1.5"
                    onClick={() => void onRefresh()}
                    disabled={busy !== null}
                    aria-busy={busy === "refresh"}
                    data-testid="account-overview-refresh"
                  >
                    <RefreshCwIcon
                      className={`size-3.5 ${busy === "refresh" ? "animate-spin" : ""}`}
                    />
                    {tSub("account.refresh")}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="gap-1.5"
                    onClick={(event) => void onDeactivate(event)}
                    disabled={busy !== null}
                    aria-busy={busy === "signOut"}
                    data-testid="account-overview-signout"
                  >
                    <LogOutIcon className="size-3.5" />
                    {tSub("account.signOut")}
                  </Button>
                </>
              ) : null}
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => router.push(SUBSCRIPTION_HREF)}
                data-testid="account-overview-manage-subscription"
              >
                {t("subscription.manage")}
              </Button>
            </div>
          }
        >
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
            <Badge variant="outline" className="text-[10px]" data-testid="account-overview-plan">
              {planLabel}
            </Badge>
            {credential && expiry ? (
              <span
                className="text-[11px] text-muted-foreground"
                data-testid="account-overview-expiry"
              >
                {tSub("account.expiresLabel")}: {expiry}
              </span>
            ) : null}
            {email ? (
              <span className="flex min-w-0 items-center gap-1">
                <span
                  className="truncate text-xs text-muted-foreground"
                  data-testid="account-overview-email"
                >
                  {t("subscription.emailLabel")}: {email}
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="size-5 shrink-0 text-muted-foreground"
                  onClick={() => void copyEmail()}
                  aria-label={t("emailCopyAria")}
                  data-testid="account-overview-copy-email"
                >
                  <CopyIcon className="size-3" />
                </Button>
              </span>
            ) : null}
          </div>
          {fiveHour || sevenDay ? (
            <div className="flex flex-col gap-2 border-t border-border/50 pt-3">
              <UsageRow
                label={t("usageFiveHour")}
                utilization={fiveHour?.utilization ?? null}
                resetAt={fiveHour?.resetAt}
                resetLabel={t("usageReset")}
                now={now}
              />
              <UsageRow
                label={t("usageSevenDay")}
                utilization={sevenDay?.utilization ?? null}
                resetAt={sevenDay?.resetAt}
                resetLabel={t("usageReset")}
                now={now}
              />
            </div>
          ) : null}
        </SettingsBlock>
      </SettingsStack>

      {localAccountsReady ? (
        <AccountManageDialog
          open={manageOpen}
          onOpenChange={onManageOpenChange}
          initialTab={manageTab}
        />
      ) : null}
      {confirmDialog}
    </div>
  )
}
