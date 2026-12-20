"use client"

/**
 * The icon rail's avatar: who you are, and everything that hangs off that.
 *
 * ADR-0270 §2 puts the account at the bottom of the always-visible rail, above
 * the settings gear, and makes it the account's one door. It replaces the
 * expanded sidebar's user card and footer (which only existed on `/` while the
 * sidebar folded the rail away) and the status bar's account segment, which
 * is hidden by default now.
 *
 * Two identities meet here and neither is dropped. The local profile
 * (`useAccountStore`) is what the vault is keyed to and is always present. The
 * cloud identity (ADR-0149) is present only once the profile is bound to a
 * Logto session, and it is what the name and the organization badge come from
 * when it is. A profile with no cloud binding says so and offers the way in
 * rather than showing a blank.
 *
 * The menu holds the account (organization, usage, sign-in, profiles, the Host
 * this window runs on), the theme switch, and lock — Cognia's sign-out. It does
 * not repeat Settings: the gear right below it and ⌘, are that door.
 *
 * The usage meter is read lazily, on open. `StatusBarUsage` already queries the
 * same aggregate on mount, and both go through the shared coalescer, so asking
 * again here at mount time would buy a number nobody is looking at yet.
 */

import { useCallback, useId, useState } from "react"
import { useRouter } from "next/navigation"
import { useTheme } from "next-themes"
import { useTranslations } from "next-intl"
import {
  CloudIcon,
  GaugeIcon,
  LaptopIcon,
  LockKeyholeIcon,
  MoonIcon,
  SunIcon,
  SunMoonIcon,
  UserRoundIcon,
  UsersRoundIcon,
} from "lucide-react"
import { toast } from "sonner"

import type { AppTheme } from "@cognia/agent-config-types"
import { keepOpenWhileNestedDialogFocused } from "@/components/shared/confirm-dialog"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Separator } from "@/components/ui/separator"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import {
  AccountManageDialog,
  type AccountManageDialogProps,
} from "@/components/account/account-manage-dialog"
import { RuntimeTargetMenuSection } from "@/components/account/runtime-target-menu-section"
import { SidebarOrgSection } from "@/components/shell/sidebar-org-section"
import { unlocksWithoutPrompt } from "@/lib/accounts/desktop-local-account"
import { requestCloudSignIn } from "@/lib/identity/sign-in-request"
import { useSidebarIdentity } from "@/hooks/shell/use-sidebar-identity"
import { avatarColor } from "@/lib/ui/avatar"
import { cn } from "@/lib/utils"
import { useSettingsStore } from "@/stores/settings"
import { selectActiveAccount, useAccountStore } from "@/stores/account/account-store"
import { useOverlaySide } from "./rail-overlay-side"
import { useSidebarRowRoving } from "./sidebar-row-roving"

/** The same stops the phone's quick toggles offer, in the same order. */
const THEME_OPTIONS: readonly AppTheme[] = ["system", "light", "dark"]

const THEME_ICON: Record<AppTheme, typeof SunIcon> = {
  system: SunMoonIcon,
  light: SunIcon,
  dark: MoonIcon,
}

/** One line of the account menu. Shaped like the rail's rows, at menu scale. */
function MenuRow({
  icon,
  label,
  detail,
  onClick,
  testId,
}: {
  icon: React.ReactNode
  label: string
  detail?: React.ReactNode
  onClick: () => void
  testId: string
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      data-testid={testId}
      className="flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-[13px] text-foreground transition-colors hover:bg-accent"
    >
      <span className="flex size-4 shrink-0 items-center justify-center text-muted-foreground">
        {icon}
      </span>
      <span className="min-w-0 flex-1 truncate text-left">{label}</span>
      {detail ? (
        <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{detail}</span>
      ) : null}
    </button>
  )
}

/**
 * System · Light · Dark as one row of three choices. The sidebar footer used to
 * cycle through them on one button, which named the theme you would get rather
 * than the one you had.
 */
function ThemeRow() {
  const t = useTranslations("desktop.sidebarUser")
  const { theme, setTheme } = useTheme()
  const save = useSettingsStore((s) => s.save)
  const current: AppTheme =
    theme === "light" || theme === "dark" || theme === "system" ? theme : "system"
  const label = (option: AppTheme) =>
    option === "light" ? t("themeLight") : option === "dark" ? t("themeDark") : t("themeSystem")
  const choose = (next: AppTheme) => {
    // next-themes gives instant feedback; the settings write is what survives
    // the next `SettingsSyncProvider` re-apply (the "flashes then snaps back"
    // bug the mobile tile documents).
    setTheme(next)
    void save({ theme: next })
  }
  return (
    <div className="flex items-center gap-2.5 px-2 py-1" data-testid="rail-account-theme">
      <span className="min-w-0 flex-1 truncate text-[13px]">{t("theme")}</span>
      <div role="radiogroup" aria-label={t("themeAria")} className="flex items-center gap-0.5">
        {THEME_OPTIONS.map((option) => {
          const Icon = THEME_ICON[option]
          const selected = option === current
          return (
            <button
              key={option}
              type="button"
              role="radio"
              aria-checked={selected}
              aria-label={label(option)}
              title={label(option)}
              onClick={() => choose(option)}
              data-testid={`rail-account-theme-${option}`}
              className={cn(
                "flex size-7 items-center justify-center rounded-md transition-colors",
                selected
                  ? "bg-accent text-foreground"
                  : "text-muted-foreground hover:bg-accent/60 hover:text-foreground"
              )}
            >
              <Icon className="size-4" aria-hidden />
            </button>
          )
        })}
      </div>
    </div>
  )
}

export function RailAccountMenu({ className }: { className?: string }) {
  const t = useTranslations("desktop.sidebarUser")
  const router = useRouter()
  const overlaySide = useOverlaySide()
  const lock = useAccountStore((state) => state.lock)
  const activeAccount = useAccountStore(selectActiveAccount)
  const [open, setOpen] = useState(false)
  const [manageOpen, setManageOpen] = useState(false)
  const [manageTab, setManageTab] = useState<AccountManageDialogProps["initialTab"]>(undefined)
  const identity = useSidebarIdentity(open)
  // One tab stop for the whole rail; the avatar is never the "active" item.
  const roving = useSidebarRowRoving("guild-account", false)

  const displayName = identity.displayName ?? activeAccount?.displayName ?? t("noProfile")
  const nameSource = identity.displayName
    ? t("nameSourceCloud")
    : activeAccount
      ? t("nameSourceLocal")
      : undefined
  const initial = displayName.trim().charAt(0).toUpperCase() || "?"
  const tint = avatarColor({ name: displayName })
  const standingId = useId()
  // Where this profile stands, in one line. A profile with no cloud binding is
  // not an error state and does not get an alarm, it gets the word for what
  // it is. A lapsed binding does get a mark: that is the state a sign-in fixes.
  const standing =
    identity.standing === "org"
      ? t("standingOrg")
      : identity.standing === "cloud"
        ? (identity.email ?? t("standingCloud"))
        : t("standingLocal")

  const go = useCallback(
    (href: string) => {
      setOpen(false)
      router.push(href)
    },
    [router]
  )

  const lockVault = useCallback(() => {
    void Promise.resolve(lock())
      .then(() => setOpen(false))
      .catch((cause: unknown) =>
        toast.error(cause instanceof Error ? cause.message : t("lockFailed"))
      )
  }, [lock, t])

  const avatar = (size: "rail" | "menu") => (
    <span
      aria-hidden
      className={cn(
        "flex shrink-0 items-center justify-center rounded-full font-semibold text-white",
        size === "rail" ? "size-7 text-[11px]" : "size-8 text-xs"
      )}
      style={{ backgroundColor: tint }}
      data-testid={size === "rail" ? "rail-account-avatar" : "rail-account-menu-avatar"}
    >
      {/* The same picture in both places — a menu that opened on a photo and
          headed itself with a letter read as someone else. */}
      {activeAccount?.avatarDataUrl ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={activeAccount.avatarDataUrl}
          alt=""
          className={cn("rounded-full object-cover", size === "rail" ? "size-7" : "size-8")}
        />
      ) : (
        initial
      )}
    </span>
  )

  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <Tooltip delayDuration={300}>
          <TooltipTrigger asChild>
            <PopoverTrigger asChild>
              <button
                type="button"
                {...roving.rowProps}
                tabIndex={roving.tabIndex}
                onKeyDown={roving.onKeyDown}
                onFocus={roving.onFocus}
                aria-label={t("menuAria", { name: displayName })}
                aria-describedby={standingId}
                data-testid="rail-account"
                data-standing={identity.standing}
                className={cn(
                  "relative flex size-9 items-center justify-center rounded-panel transition-colors hover:bg-foreground/[0.05]",
                  className
                )}
              >
                {avatar("rail")}
                <span id={standingId} className="sr-only">
                  {standing}
                </span>
                {identity.needsReauth ? (
                  <span
                    aria-hidden
                    data-testid="rail-account-reauth"
                    className="absolute top-1 right-1 size-2 rounded-full bg-amber-500 ring-2 ring-background"
                  />
                ) : null}
              </button>
            </PopoverTrigger>
          </TooltipTrigger>
          <TooltipContent side={overlaySide}>
            <span className="block font-medium">{displayName}</span>
            <span className="block opacity-70">{standing}</span>
          </TooltipContent>
        </Tooltip>
        <PopoverContent
          side={overlaySide}
          align="end"
          sideOffset={8}
          className="w-64 p-1"
          data-testid="rail-account-menu"
          // The runtime-target section confirms Host removal in a dialog.
          onFocusOutside={keepOpenWhileNestedDialogFocused}
        >
          <div className="flex items-center gap-2.5 px-2 py-2">
            {avatar("menu")}
            <span className="flex min-w-0 flex-1 flex-col">
              {/* Which record the name is: the cloud account's, or the local
                  profile's (also while a bound session cannot name anyone). */}
              <span
                className="truncate text-sm font-medium"
                title={nameSource}
                data-testid="rail-account-menu-name"
                data-name-source={
                  identity.displayName ? "cloud" : activeAccount ? "local-profile" : "none"
                }
              >
                {displayName}
                {nameSource ? <span className="sr-only"> ({nameSource})</span> : null}
              </span>
              <span className="flex items-center gap-1 truncate text-[11px] text-muted-foreground">
                {identity.standing === "local" ? (
                  <LaptopIcon className="size-3 shrink-0" aria-hidden />
                ) : identity.standing === "org" ? (
                  <UsersRoundIcon className="size-3 shrink-0" aria-hidden />
                ) : (
                  <CloudIcon className="size-3 shrink-0" aria-hidden />
                )}
                <span className="truncate" data-testid="rail-account-standing">
                  {identity.email ??
                    (identity.standing === "local" ? t("standingLocal") : t("standingCloud"))}
                </span>
              </span>
            </span>
          </div>
          <Separator className="my-1" />
          {/* Which org this profile works in and the others it could switch
              to. Only for a profile bound to an org: a local or personal
              cloud profile has nothing to switch between. */}
          {identity.standing === "org" && activeAccount ? (
            <>
              <SidebarOrgSection
                localAccountId={activeAccount.id}
                open={open}
                onSwitched={() => setOpen(false)}
              />
              <Separator className="my-1" />
            </>
          ) : null}
          {/* `null` means nothing is measured on this install, and a row
              reading "Usage" with no figure beside it is worse than no row. */}
          {identity.usagePercent !== null ? (
            <MenuRow
              icon={<GaugeIcon className="size-4" />}
              label={t("usage")}
              detail={t("usageLeft", { percent: 100 - identity.usagePercent })}
              onClick={() => go("/settings?section=subscription")}
              testId="rail-account-usage"
            />
          ) : null}
          {/* Also for a binding whose token lapsed or could not be read: that
              is exactly the state a sign-in answers. Not for `offline`, which
              needs patience rather than a trip to Settings. */}
          {identity.standing === "local" || identity.needsReauth ? (
            <MenuRow
              icon={<CloudIcon className="size-4" />}
              label={t("signIn")}
              onClick={() => {
                setOpen(false)
                if (activeAccount) {
                  requestCloudSignIn(activeAccount.id)
                } else {
                  setManageTab("identity")
                  setManageOpen(true)
                }
              }}
              testId="rail-account-sign-in"
            />
          ) : null}
          <MenuRow
            icon={<UserRoundIcon className="size-4" />}
            label={t("manageAccounts")}
            onClick={() => {
              setOpen(false)
              setManageTab(undefined)
              setManageOpen(true)
            }}
            testId="rail-account-manage"
          />
          {/* Only draws anything once a companion Host exists, so a desktop
              install that has never paired sees no dead section. */}
          <RuntimeTargetMenuSection requireCompanion onSwitched={() => setOpen(false)} />
          <Separator className="my-1" />
          <ThemeRow />
          {/* Cognia's "sign out": the vault closes and every decrypted store
              goes with it. Signing out of the cloud identity alone would leave
              the local data open, which is the opposite of what the gesture
              means here. */}
          {!unlocksWithoutPrompt(activeAccount) && (
            <>
              <Separator className="my-1" />
              <MenuRow
                icon={<LockKeyholeIcon className="size-4" />}
                label={t("lock")}
                onClick={lockVault}
                testId="rail-account-lock"
              />
            </>
          )}
        </PopoverContent>
      </Popover>
      <AccountManageDialog
        open={manageOpen}
        onOpenChange={(next) => {
          setManageOpen(next)
          if (!next) setManageTab(undefined)
        }}
        initialTab={manageTab}
      />
    </>
  )
}
