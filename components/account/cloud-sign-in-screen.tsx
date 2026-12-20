"use client"

/**
 * The Unified Cloud Sign-In Card shown by `CloudSignInGate`.
 *
 * Presentation only: every auth decision belongs to the gate and every server
 * call belongs to the flow helpers. All sign-in states (Official Cloud,
 * Self-Hosted, in-place Server Picker, Browser Handoff + progressive callback
 * paste, Organization picker, Unaffiliated segmented tabs, G2 ownership
 * conflict, G15 invitation recovery, Unavailable) live inside one anchored
 * 440px card with five consistent zones:
 *   1. Persistent Server Context Bar (+ in-place server switcher)
 *   2. Conditional Context Banners (pending invitation, reauth, errors)
 *   3. In-Place Stage Body
 *   4. Progressive Fallback Drawer (desktop callback paste)
 *   5. Quiet Footer (local profile switcher popover left + Continue offline right)
 */

import { useId, useRef, useState, type FormEvent, type ReactNode } from "react"
import { useTranslations } from "next-intl"
import {
  ArrowLeftIcon,
  ArrowLeftRightIcon,
  ArrowRightIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CloudIcon,
  CopyIcon,
  ExternalLinkIcon,
  KeyRoundIcon,
  LockIcon,
  LogInIcon,
  LogOutIcon,
  MailWarningIcon,
  RefreshCwIcon,
  SearchCheckIcon,
  ServerIcon,
  ShieldAlertIcon,
  SparklesIcon,
  UserRoundIcon,
  UserRoundXIcon,
  UsersIcon,
  WifiOffIcon,
} from "lucide-react"

import { BrandIcon, hasBrandIcon } from "@/components/icons/brand-icon"
import { AvatarBadge } from "@/components/shared/avatar-badge"
import { Surface } from "@/components/surface/surface"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Separator } from "@/components/ui/separator"
import { Spinner } from "@/components/ui/spinner"
import { useCopy } from "@/hooks/ui/use-copy"
import { PRIVACY_URL, TERMS_URL } from "@/lib/constants/external-urls"
import { extractCallback } from "@/lib/logto/extract-callback"
import { isInvitationTokenShaped } from "@/lib/identity/pending-invitation"
import { normalizeDeploymentSource, type DeploymentSource } from "@/lib/identity/deployment-source"
import { openExternal } from "@/lib/tauri/opener"
import { cn } from "@/lib/utils"

import type { CollabAccountMembership, CollabExternalIdentity } from "@/lib/collab/client"
import {
  KNOWN_SOCIAL_PROVIDERS,
  type DeploymentDiscovery,
  type ReadyDeployment,
  type SocialProvider,
} from "@/lib/identity/deployment-discovery"
import type { CloudSessionReauthReason } from "@/lib/identity/cloud-session"
import type { OfficialDeployment, OfficialSocialProvider } from "@/lib/identity/official-deployment"
import type { LogtoClientConfig } from "@/lib/logto/client"

export type SignInTransportKind = "desktop" | "web" | "mobile"

export interface LocalProfileSummary {
  id: string
  displayName: string
  avatar?: string | null
  unlocksWithoutPrompt?: boolean
}

export type CloudSignInView =
  | { kind: "checking"; canContinueOffline?: boolean }
  | {
      kind: "sign-in"
      deployment: ReadyDeployment
      /** Why a previous session is not enough, when there was one. */
      reauth?: CloudSessionReauthReason
      canContinueOffline: boolean
    }
  | {
      /** The official Cognia account: personal, its providers only, no advanced form. */
      kind: "official"
      deployment: OfficialDeployment
      reauth?: CloudSessionReauthReason
      /** Live enabled providers from `/api/account/config`, when resolved. */
      enabledProviders?: OfficialSocialProvider[]
      passkeyRecovery?: boolean
    }
  | { kind: "awaiting-code" }
  | { kind: "signing-in"; canContinueOffline?: boolean }
  | { kind: "settling" }
  | {
      kind: "choose"
      memberships: CollabAccountMembership[]
      identities?: CollabExternalIdentity[]
    }
  | { kind: "unaffiliated"; deployment: ReadyDeployment; allowClaim: boolean }
  /**
   * A person already in an organization opened an invitation and redeeming
   * it failed. They keep their current organization: retry, or continue.
   */
  | {
      kind: "invitation-failed"
      needsDeployment?: boolean
      /**
       * The session is kept but the identity service is unreachable. The
       * invitation continues by itself when the network or the app comes
       * back; retry is still offered.
       */
      waitingForNetwork?: boolean
    }
  /**
   * The sign-in named a different person than the one this profile belongs
   * to. Refused before anything was saved. The way forward is the owner's own
   * sign-in or another profile, never signing the owner out.
   */
  | { kind: "bound-to-another"; ownerName: string | null }
  | { kind: "unavailable"; baseUrl: string | null; message: string; canContinueOffline: boolean }

export interface CloudSignInScreenProps {
  view: CloudSignInView
  error: string | null
  busy: boolean
  /** Shown once a session exists, so the person knows who they are joining as. */
  personName?: string | null
  /** Shell transport shape for contextual handoff wording. */
  transport?: SignInTransportKind
  /** Provider currently being authenticated during handoff. */
  activeProvider?: string | null
  /** Live authorization URL for Reopen / Copy actions during handoff. */
  activeAuthUrl?: string | null
  /** Reopen the active authorization URL in the external/popup browser. */
  onReopenBrowser?: () => void
  /** Last provider used on this local profile (rendered as a subtle muted tag). */
  lastUsedProvider?: string | null
  /** Whether a pending organization invitation is waiting for sign-in (G15). */
  hasPendingInvitation?: boolean
  /** Whether this build offers the official Cognia Cloud server. */
  officialAvailable?: boolean
  /** Active server host label when not implied directly by `view`. */
  currentServerHost?: string | null
  /** Probe a candidate self-hosted gateway (`GET /api/auth/config`). */
  onProbeServer?: (source: DeploymentSource) => Promise<DeploymentDiscovery>
  /** Save and switch to a verified self-hosted gateway in-place. */
  onSelectServer?: (source: DeploymentSource) => void
  /** Switch back to the official Cognia Cloud server in-place. */
  onUseOfficialServer?: () => void
  /** Active local profile displayed quietly in the left side of the card footer. */
  activeLocalProfile?: LocalProfileSummary | null
  /** Local profiles on this device for the footer upward popover. */
  localProfiles?: LocalProfileSummary[]
  /** Switch to another local profile from the footer popover. */
  onSelectLocalProfile?: (profileId: string) => void
  onSocial: (provider: SocialProvider) => void
  onOfficialProvider: (provider: OfficialSocialProvider | "passkey") => void
  onLogto: () => void
  onManual: (config: LogtoClientConfig) => void
  onSubmitCode: (pasted: string) => void
  onCancelCode: () => void
  onCancelSignIn?: () => void
  onRetry?: () => void
  onContinueOffline: () => void
  onChoose: (membership: CollabAccountMembership) => void
  onRedeem: (token: string) => void
  /** Redeem the kept invitation again (`invitation-failed`). */
  onRetryInvitation?: () => void
  /** Leave the failed invitation and enter the current organization. */
  onContinueCurrent?: () => void
  onClaim: (input: { credential: string; orgName: string }) => void
  onSignOut: () => void
  /** `bound-to-another`: back to the sign-in, to sign in as the owner. */
  onSignInAsOwner?: () => void
  /** Open the local profiles dialog to switch to another profile or create one. */
  onManageProfiles?: () => void
}

function safeHost(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

function canContinueOfflineFor(view: CloudSignInView): boolean {
  switch (view.kind) {
    case "official":
    case "awaiting-code":
    case "choose":
    case "unaffiliated":
    case "bound-to-another":
      return true
    case "sign-in":
    case "unavailable":
      return view.canContinueOffline
    case "checking":
    case "signing-in":
      return Boolean(view.canContinueOffline)
    case "settling":
    case "invitation-failed":
      return false
  }
}

function canOpenServerPickerFor(view: CloudSignInView): boolean {
  return (
    view.kind === "official" ||
    view.kind === "sign-in" ||
    view.kind === "unavailable" ||
    (view.kind === "invitation-failed" && Boolean(view.needsDeployment))
  )
}

interface ServerHeaderMeta {
  dot: "official" | "custom" | "error" | "checking"
  name: string
  host: string | null
  isOfficial: boolean
}

function resolveServerHeader(
  view: CloudSignInView,
  currentServerHost: string | null | undefined,
  t: ReturnType<typeof useTranslations<"account.cloud">>
): ServerHeaderMeta {
  if (view.kind === "official") {
    return {
      dot: "official",
      name: t("serverBar.officialName"),
      host: safeHost(view.deployment.issuer),
      isOfficial: true,
    }
  }
  if (view.kind === "sign-in") {
    const host = view.deployment.config.oidc?.issuer
      ? safeHost(view.deployment.config.oidc.issuer)
      : safeHost(view.deployment.baseUrl)
    return {
      dot: "custom",
      name: host,
      host: safeHost(view.deployment.baseUrl),
      isOfficial: false,
    }
  }
  if (view.kind === "unaffiliated") {
    const host = safeHost(view.deployment.baseUrl)
    return { dot: "custom", name: host, host, isOfficial: false }
  }
  if (view.kind === "unavailable") {
    return {
      dot: "error",
      name: t("serverBar.unavailable"),
      host: view.baseUrl ? safeHost(view.baseUrl) : (currentServerHost ?? null),
      isOfficial: false,
    }
  }
  if (view.kind === "checking") {
    return {
      dot: "checking",
      name: currentServerHost ?? t("serverBar.checking"),
      host: currentServerHost ?? null,
      isOfficial: false,
    }
  }
  return {
    dot: currentServerHost && currentServerHost !== "id.cognia.cn" ? "custom" : "official",
    name: currentServerHost ?? t("serverBar.officialName"),
    host: currentServerHost ?? null,
    isOfficial: !currentServerHost || currentServerHost === "id.cognia.cn",
  }
}

export function CloudSignInScreen(props: CloudSignInScreenProps) {
  const t = useTranslations("account.cloud")
  const { view, error, busy } = props
  const [pickerOpen, setPickerOpen] = useState(false)

  const serverSwitchingAvailable = Boolean(
    props.onProbeServer || props.onSelectServer || props.onUseOfficialServer
  )
  const allowPicker = serverSwitchingAvailable && canOpenServerPickerFor(view)
  const showPicker = pickerOpen && allowPicker
  const serverMeta = resolveServerHeader(view, props.currentServerHost, t)

  const showOffline = !showPicker && canContinueOfflineFor(view)
  const showSignedInStrip =
    !showPicker &&
    (view.kind === "choose" ||
      view.kind === "unaffiliated" ||
      (view.kind === "invitation-failed" && !view.needsDeployment))
  const showFooter = Boolean(props.activeLocalProfile) || showOffline
  const showPendingInviteBanner =
    Boolean(props.hasPendingInvitation) && !showPicker && view.kind !== "invitation-failed"

  const offlineHint =
    view.kind === "official"
      ? t("official.offlineHint")
      : showOffline
        ? t("continueOfflineHint")
        : null

  return (
    <main
      className="flex min-h-dvh items-center justify-center bg-background text-foreground safe-area-py safe-area-px"
      data-bg-target="global"
      data-testid="cloud-sign-in"
      data-view={view.kind}
    >
      {/* Keep `px-4 py-6` on `<section>`, not `<main>`: `.safe-area-px/py`
          in globals.css override Tailwind padding utilities on the same node,
          collapsing horizontal padding to 0px in portrait mode. */}
      <section className="flex w-full max-w-[440px] flex-col gap-3.5 px-4 py-6">
        {/* Quiet brand wordmark above the card — no floating profile pill here */}
        <div className="flex items-center justify-center gap-2 select-none" aria-hidden="true">
          <span className="flex size-7 items-center justify-center rounded-lg bg-primary text-xs font-bold text-primary-foreground shadow-xs">
            C
          </span>
          {/* i18n-exempt: product brand name, identical in every locale */}
          <span className="text-[15px] font-semibold tracking-tight text-foreground">Cognia</span>
        </div>

        <Surface
          layer="raised"
          radius="stage"
          elevation={1}
          className="rounded-2xl border border-border/80 shadow-sm"
        >
          {/* Zone 1: Persistent Server Context Bar */}
          <ServerContextBar
            meta={serverMeta}
            allowPicker={allowPicker}
            pickerOpen={showPicker}
            onTogglePicker={() => setPickerOpen((open) => !open)}
          />

          {/* Zone 2 & 3: Contextual Banners + In-Place Stage */}
          <div className="flex flex-col gap-4 p-5 sm:p-6">
            {showPendingInviteBanner ? (
              <div
                role="status"
                data-testid="cloud-sign-in-pending-invitation"
                className="flex items-start gap-2.5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2.5 text-xs text-amber-800 dark:text-amber-300"
              >
                <SparklesIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                <span>{t("pendingInvitationBanner")}</span>
              </div>
            ) : null}

            {showPicker ? (
              <ServerPickerBody
                isOfficialCurrent={serverMeta.isOfficial}
                officialAvailable={props.officialAvailable !== false}
                initialUrl={
                  view.kind === "sign-in"
                    ? view.deployment.baseUrl
                    : view.kind === "unavailable" && view.baseUrl
                      ? view.baseUrl
                      : ""
                }
                busy={busy}
                onProbeServer={props.onProbeServer}
                onSelectServer={(source) => {
                  setPickerOpen(false)
                  props.onSelectServer?.(source)
                }}
                onUseOfficialServer={
                  props.onUseOfficialServer
                    ? () => {
                        setPickerOpen(false)
                        props.onUseOfficialServer?.()
                      }
                    : undefined
                }
              />
            ) : null}

            {!showPicker && view.kind === "checking" ? (
              <div className="flex flex-col items-center gap-3 py-6 text-center">
                <Pending label={t("checking")} />
              </div>
            ) : null}

            {!showPicker &&
            (view.kind === "signing-in" ||
              view.kind === "awaiting-code" ||
              view.kind === "settling") ? (
              <HandoffBody
                view={view}
                busy={busy}
                transport={props.transport ?? "desktop"}
                activeProvider={props.activeProvider ?? null}
                activeAuthUrl={props.activeAuthUrl ?? null}
                onReopenBrowser={props.onReopenBrowser}
                onSubmitCode={props.onSubmitCode}
                onCancel={view.kind === "awaiting-code" ? props.onCancelCode : props.onCancelSignIn}
              />
            ) : null}

            {!showPicker && view.kind === "sign-in" ? <SignInBody {...props} view={view} /> : null}

            {!showPicker && view.kind === "official" ? (
              <OfficialBody {...props} view={view} />
            ) : null}

            {!showPicker && view.kind === "choose" ? (
              <ChooseBody memberships={view.memberships} busy={busy} onChoose={props.onChoose} />
            ) : null}

            {!showPicker && view.kind === "unaffiliated" ? (
              <UnaffiliatedBody
                allowClaim={view.allowClaim}
                busy={busy}
                onRedeem={props.onRedeem}
                onClaim={props.onClaim}
              />
            ) : null}

            {!showPicker && view.kind === "bound-to-another" ? (
              <BoundToAnotherBody
                ownerName={view.ownerName}
                busy={busy}
                onSignInAsOwner={props.onSignInAsOwner}
                onManageProfiles={props.onManageProfiles}
              />
            ) : null}

            {!showPicker && view.kind === "invitation-failed" ? (
              <InvitationFailedBody
                view={view}
                busy={busy}
                onRetryInvitation={props.onRetryInvitation}
                onContinueCurrent={props.onContinueCurrent}
                onSwitchServer={allowPicker ? () => setPickerOpen(true) : undefined}
              />
            ) : null}

            {!showPicker && view.kind === "unavailable" ? (
              <UnavailableBody
                view={view}
                onRetry={props.onRetry}
                onSwitchServer={allowPicker ? () => setPickerOpen(true) : undefined}
              />
            ) : null}

            {error ? (
              <Surface asChild layer="raised" radius="control">
                <p
                  role="alert"
                  className="border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive"
                  data-testid="cloud-sign-in-error"
                >
                  {error}
                </p>
              </Surface>
            ) : null}

            {showSignedInStrip ? (
              <div className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/35 px-3 py-2 text-xs text-muted-foreground">
                <span className="min-w-0 truncate" data-testid="cloud-sign-in-person">
                  {props.personName
                    ? t("signedInAs", { name: props.personName })
                    : t("signedInNoName")}
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 shrink-0 px-2 text-xs"
                  disabled={busy}
                  onClick={props.onSignOut}
                  data-testid="cloud-sign-in-sign-out"
                >
                  <LogOutIcon data-icon="inline-start" aria-hidden />
                  {t("signOut")}
                </Button>
              </div>
            ) : null}
          </div>

          {/* Zone 5: Quiet Footer (local profile switcher left + continue offline right) */}
          {showFooter ? (
            <CardFooter
              activeLocalProfile={props.activeLocalProfile ?? null}
              localProfiles={props.localProfiles ?? []}
              onSelectLocalProfile={props.onSelectLocalProfile}
              onManageProfiles={props.onManageProfiles}
              showOffline={showOffline}
              onContinueOffline={props.onContinueOffline}
            />
          ) : null}
        </Surface>

        {/* Quiet offline reassurance caption outside the card */}
        {offlineHint ? (
          <p className="px-2 text-center text-xs text-muted-foreground">{offlineHint}</p>
        ) : null}
      </section>
    </main>
  )
}

function ServerContextBar({
  meta,
  allowPicker,
  pickerOpen,
  onTogglePicker,
}: {
  meta: ServerHeaderMeta
  allowPicker: boolean
  pickerOpen: boolean
  onTogglePicker: () => void
}) {
  const t = useTranslations("account.cloud")
  const dotClass =
    meta.dot === "official"
      ? "bg-emerald-500 ring-emerald-500/20"
      : meta.dot === "custom"
        ? "bg-primary ring-primary/20"
        : meta.dot === "error"
          ? "bg-destructive ring-destructive/20"
          : "bg-muted-foreground/60 ring-muted-foreground/20 animate-pulse"

  return (
    <div
      className="flex items-center justify-between gap-2 rounded-t-2xl border-b border-border/70 bg-muted/35 px-4 py-2.5"
      data-testid="cloud-sign-in-server-bar"
    >
      <div className="flex min-w-0 items-center gap-2">
        <span className={cn("size-2 shrink-0 rounded-full ring-4", dotClass)} aria-hidden="true" />
        <div className="flex min-w-0 items-baseline gap-1.5">
          <span className="truncate text-xs font-medium text-foreground">{meta.name}</span>
          {meta.host && meta.host !== meta.name ? (
            <span className="hidden truncate font-mono text-[11px] text-muted-foreground sm:inline">
              {meta.host}
            </span>
          ) : null}
        </div>
      </div>

      {allowPicker ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-7 shrink-0 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
          onClick={onTogglePicker}
          data-testid="cloud-sign-in-switch-server"
        >
          {pickerOpen ? (
            <>
              <ArrowLeftIcon className="size-3" aria-hidden />
              {t("serverBar.back")}
            </>
          ) : (
            <>
              <ArrowLeftRightIcon className="size-3" aria-hidden />
              {t("serverBar.switch")}
            </>
          )}
        </Button>
      ) : null}
    </div>
  )
}

function ServerPickerBody({
  isOfficialCurrent,
  officialAvailable,
  initialUrl,
  busy,
  onProbeServer,
  onSelectServer,
  onUseOfficialServer,
}: {
  isOfficialCurrent: boolean
  officialAvailable: boolean
  initialUrl: string
  busy: boolean
  onProbeServer?: (source: DeploymentSource) => Promise<DeploymentDiscovery>
  onSelectServer: (source: DeploymentSource) => void
  onUseOfficialServer?: () => void
}) {
  const t = useTranslations("account.cloud")
  const id = useId()
  const [url, setUrl] = useState(initialUrl)
  const [fingerprint, setFingerprint] = useState("")
  const [tlsOpen, setTlsOpen] = useState(false)
  const [probing, setProbing] = useState(false)
  const [probeError, setProbeError] = useState<string | null>(null)
  const [probed, setProbed] = useState<{
    source: DeploymentSource
    result: DeploymentDiscovery
  } | null>(null)
  const probeSeqRef = useRef(0)

  const runProbe = async (event?: FormEvent) => {
    event?.preventDefault()
    const source = normalizeDeploymentSource({ baseUrl: url, fingerprint })
    if (!source) {
      setProbeError(t("deployment.error.invalid"))
      setProbed(null)
      return
    }
    if (!onProbeServer) {
      onSelectServer(source)
      return
    }
    const seq = ++probeSeqRef.current
    setProbing(true)
    setProbeError(null)
    try {
      const result = await onProbeServer(source)
      if (seq !== probeSeqRef.current) return
      setProbed({ source, result })
    } catch (cause) {
      if (seq !== probeSeqRef.current) return
      setProbed(null)
      setProbeError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (seq === probeSeqRef.current) setProbing(false)
    }
  }

  return (
    <div className="flex flex-col gap-4" data-testid="cloud-sign-in-server-picker">
      <div className="flex flex-col gap-1">
        <Heading icon={<ServerIcon className="size-4" aria-hidden />}>
          {t("serverPicker.title")}
        </Heading>
        <p className="text-sm text-muted-foreground">{t("serverPicker.description")}</p>
      </div>

      {officialAvailable ? (
        <div
          className={cn(
            "flex items-center justify-between gap-3 rounded-xl border p-3.5 transition-colors",
            isOfficialCurrent ? "border-primary/40 bg-primary/5" : "border-border/80 bg-muted/20"
          )}
        >
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className="size-2 rounded-full bg-emerald-500" aria-hidden />
              <span className="text-sm font-medium">{t("serverPicker.officialTitle")}</span>
              {isOfficialCurrent ? (
                <Badge variant="secondary" className="h-5 px-1.5 text-[10px]">
                  {t("serverPicker.active")}
                </Badge>
              ) : null}
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              {t("serverPicker.officialDescription")}
            </p>
          </div>
          {!isOfficialCurrent && onUseOfficialServer ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy || probing}
              onClick={onUseOfficialServer}
              data-testid="cloud-sign-in-use-official"
            >
              {t("serverPicker.useOfficial")}
            </Button>
          ) : null}
        </div>
      ) : null}

      <form
        className="flex flex-col gap-3 rounded-xl border border-border/80 bg-muted/15 p-3.5"
        onSubmit={(event) => void runProbe(event)}
      >
        <div className="flex flex-col gap-0.5">
          <span className="text-sm font-medium">{t("serverPicker.selfHostedTitle")}</span>
          <span className="text-xs text-muted-foreground">
            {t("serverPicker.selfHostedDescription")}
          </span>
        </div>

        <div className="flex flex-col gap-1.5">
          <Label htmlFor={`${id}-url`} className="text-xs">
            {t("deployment.field.url")}
          </Label>
          <div className="flex gap-2">
            <Input
              id={`${id}-url`}
              value={url}
              placeholder={t("deployment.field.urlPlaceholder")}
              onChange={(event) => {
                setUrl(event.target.value)
                setProbeError(null)
                setProbed(null)
              }}
              className="font-mono text-xs"
              data-testid="cloud-sign-in-server-url"
            />
            <Button
              type="submit"
              variant="secondary"
              disabled={busy || probing || !url.trim()}
              data-testid="cloud-sign-in-server-probe"
            >
              {probing ? (
                <Spinner className="size-3.5" />
              ) : (
                <SearchCheckIcon className="size-3.5" aria-hidden />
              )}
              {probing ? t("deployment.checking") : t("deployment.check")}
            </Button>
          </div>
        </div>

        <div className="flex flex-col gap-2">
          <button
            type="button"
            className="flex items-center gap-1 self-start text-xs text-muted-foreground transition-colors hover:text-foreground"
            aria-expanded={tlsOpen}
            onClick={() => setTlsOpen((open) => !open)}
            data-testid="cloud-sign-in-server-tls-toggle"
          >
            {tlsOpen ? (
              <ChevronUpIcon className="size-3.5" aria-hidden />
            ) : (
              <ChevronDownIcon className="size-3.5" aria-hidden />
            )}
            {t("serverPicker.advancedTls")}
          </button>
          {tlsOpen ? (
            <div className="flex flex-col gap-1">
              <Label htmlFor={`${id}-fp`} className="text-xs">
                {t("deployment.field.fingerprint")}
              </Label>
              <Input
                id={`${id}-fp`}
                value={fingerprint}
                placeholder={t("deployment.field.fingerprintPlaceholder")}
                onChange={(event) => {
                  setFingerprint(event.target.value)
                  setProbeError(null)
                  setProbed(null)
                }}
                className="font-mono text-xs"
                data-testid="cloud-sign-in-server-fingerprint"
              />
              <p className="text-[11px] text-muted-foreground">
                {t("deployment.field.fingerprintHint")}
              </p>
            </div>
          ) : null}
        </div>

        {probeError ? (
          <p
            role="alert"
            className="text-xs text-destructive"
            data-testid="cloud-sign-in-probe-error"
          >
            {probeError}
          </p>
        ) : null}

        {probed ? (
          <div
            className={cn(
              "flex flex-col gap-2.5 rounded-lg border p-3 text-xs",
              probed.result.status === "ready"
                ? "border-emerald-500/30 bg-emerald-500/10"
                : probed.result.status === "unavailable"
                  ? "border-destructive/30 bg-destructive/10 text-destructive"
                  : "border-border bg-muted/40 text-muted-foreground"
            )}
            data-testid="cloud-sign-in-server-probe-result"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-foreground">
                {t(
                  `deployment.result.status.${
                    probed.result.status === "ready"
                      ? "ready"
                      : probed.result.status === "unavailable"
                        ? "unavailable"
                        : "none"
                  }`
                )}
              </span>
              <span className="font-mono text-[11px] text-muted-foreground">
                {safeHost(probed.source.baseUrl)}
              </span>
            </div>

            {probed.result.status === "ready" ? (
              <>
                <div className="flex flex-wrap items-center gap-1.5">
                  {probed.result.social.length > 0 ? (
                    probed.result.social.map((provider) => (
                      <Badge
                        key={provider.provider}
                        variant="secondary"
                        className="gap-1 text-[11px]"
                      >
                        <ProviderMark provider={provider.provider} size={13} />
                        {KNOWN_SOCIAL_PROVIDERS.has(provider.provider)
                          ? t(`provider.${provider.provider}`)
                          : provider.provider}
                      </Badge>
                    ))
                  ) : (
                    <Badge variant="secondary" className="text-[11px]">
                      {t("deployment.result.providersNone")}
                    </Badge>
                  )}
                </div>
                <Button
                  type="button"
                  size="sm"
                  disabled={busy}
                  onClick={() => onSelectServer(probed.source)}
                  data-testid="cloud-sign-in-server-connect"
                >
                  {t("serverPicker.connect")}
                </Button>
              </>
            ) : probed.result.status === "unavailable" ? (
              <p>{t("deployment.result.unavailableMessage", { message: probed.result.message })}</p>
            ) : (
              <p>{t("deployment.result.singleUser")}</p>
            )}
          </div>
        ) : null}
      </form>
    </div>
  )
}

function Heading({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <div className="flex items-center gap-2.5">
      <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
        {icon}
      </div>
      <h1 className="text-base font-semibold tracking-tight">{children}</h1>
    </div>
  )
}

function Pending({ label }: { label: string }) {
  return (
    <div className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
      <Spinner className="size-4" />
      {label}
    </div>
  )
}

/**
 * The provider's own mark on its button (`BrandIcon`, the app's vendor-mark
 * set), so the choice reads at a glance. A provider without a vendored mark
 * keeps the generic sign-in arrow rather than a letter tile.
 */
function ProviderMark({ provider, size = 18 }: { provider: string; size?: number }) {
  if (!hasBrandIcon(provider)) return <LogInIcon data-icon="inline-start" aria-hidden />
  return <BrandIcon id={provider} size={size} />
}

function LastUsedTag() {
  const t = useTranslations("account.cloud")
  return (
    <span
      className="ml-auto rounded border border-border/60 bg-background/70 px-1.5 py-0.5 text-[11px] font-normal text-muted-foreground"
      data-testid="cloud-sign-in-last-used"
    >
      {t("lastUsed")}
    </span>
  )
}

function ReauthBanner({ reason }: { reason: CloudSessionReauthReason }) {
  const t = useTranslations("account.cloud")
  return (
    <div
      className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300"
      data-testid={`cloud-sign-in-reauth-${reason}`}
    >
      <ShieldAlertIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden />
      <span>{t(`reauth.${reason}`)}</span>
    </div>
  )
}

function LegalLinks() {
  const t = useTranslations("account.cloud.legal")
  return (
    <p className="text-xs leading-relaxed text-muted-foreground" data-testid="cloud-sign-in-legal">
      {t("prefix")}{" "}
      <a
        href={TERMS_URL}
        target="_blank"
        rel="noreferrer"
        className="underline underline-offset-2 hover:text-foreground"
        onClick={(event) => {
          event.preventDefault()
          void openExternal(TERMS_URL)
        }}
        data-testid="cloud-sign-in-terms"
      >
        {t("terms")}
      </a>{" "}
      {t("and")}{" "}
      <a
        href={PRIVACY_URL}
        target="_blank"
        rel="noreferrer"
        className="underline underline-offset-2 hover:text-foreground"
        onClick={(event) => {
          event.preventDefault()
          void openExternal(PRIVACY_URL)
        }}
        data-testid="cloud-sign-in-privacy"
      >
        {t("privacy")}
      </a>
      {t("suffix")}
    </p>
  )
}

function SignInBody({
  view,
  busy,
  lastUsedProvider,
  onSocial,
  onLogto,
  onManual,
}: CloudSignInScreenProps & { view: Extract<CloudSignInView, { kind: "sign-in" }> }) {
  const t = useTranslations("account.cloud")
  const [advanced, setAdvanced] = useState(false)
  const deploymentName = view.deployment.config.oidc?.issuer
    ? safeHost(view.deployment.config.oidc.issuer)
    : null

  return (
    <div className="flex flex-col gap-4" data-testid="cloud-sign-in-methods">
      <div className="flex flex-col gap-1.5">
        <Heading icon={<CloudIcon className="size-4" aria-hidden />}>
          {deploymentName ? t("title", { deployment: deploymentName }) : t("titleGeneric")}
        </Heading>
        {view.reauth ? (
          <ReauthBanner reason={view.reauth} />
        ) : (
          <p className="text-sm text-muted-foreground">{t("description")}</p>
        )}
      </div>

      <div className="flex flex-col gap-2">
        {view.deployment.social.map((provider) => (
          <Button
            key={provider.provider}
            type="button"
            variant="outline"
            className="h-10 justify-start gap-2.5 px-3.5"
            disabled={busy}
            onClick={() => onSocial(provider)}
            data-testid={`cloud-sign-in-social-${provider.provider}`}
          >
            <ProviderMark provider={provider.provider} />
            <span className="truncate">
              {t("continueWith", {
                provider: KNOWN_SOCIAL_PROVIDERS.has(provider.provider)
                  ? t(`provider.${provider.provider}`)
                  : provider.provider,
              })}
            </span>
            {lastUsedProvider === provider.provider ? <LastUsedTag /> : null}
          </Button>
        ))}

        {view.deployment.social.length > 0 ? (
          <div className="relative my-0.5 flex items-center">
            <Separator className="flex-1" />
            <span className="px-2.5 text-[11px] text-muted-foreground">{t("dividerOr")}</span>
            <Separator className="flex-1" />
          </div>
        ) : null}

        <Button
          type="button"
          variant={view.deployment.social.length ? "outline" : "default"}
          className="h-10 justify-start gap-2.5 px-3.5"
          disabled={busy}
          onClick={onLogto}
          data-testid="cloud-sign-in-logto"
        >
          <LogInIcon data-icon="inline-start" aria-hidden />
          <span className="truncate">{t("continueWithLogto")}</span>
          {lastUsedProvider === "logto" ? <LastUsedTag /> : null}
        </Button>
      </div>

      <LegalLinks />

      <div className="flex flex-col gap-2 border-t border-border/60 pt-3">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-7 self-start px-2 text-xs text-muted-foreground hover:text-foreground"
          aria-expanded={advanced}
          onClick={() => setAdvanced((value) => !value)}
          data-testid="cloud-sign-in-advanced-toggle"
        >
          {advanced ? (
            <ChevronUpIcon className="size-3.5" aria-hidden />
          ) : (
            <ChevronDownIcon className="size-3.5" aria-hidden />
          )}
          {t("advanced.toggle")}
        </Button>
        {advanced ? <ManualForm busy={busy} onSubmit={onManual} /> : null}
      </div>
    </div>
  )
}

function OfficialBody({
  view,
  busy,
  lastUsedProvider,
  onOfficialProvider,
}: CloudSignInScreenProps & { view: Extract<CloudSignInView, { kind: "official" }> }) {
  const t = useTranslations("account.cloud")
  const providers = view.enabledProviders ?? view.deployment.social

  return (
    <div className="flex flex-col gap-4" data-testid="cloud-sign-in-official">
      <div className="flex flex-col gap-1.5">
        <Heading icon={<UserRoundIcon className="size-4" aria-hidden />}>
          {t("official.title")}
        </Heading>
        {view.reauth ? (
          <ReauthBanner reason={view.reauth} />
        ) : (
          <p className="text-sm text-muted-foreground">{t("official.description")}</p>
        )}
      </div>

      {providers.length > 0 ? (
        <div className="flex flex-col gap-2">
          {providers.map((provider) => (
            <Button
              key={provider}
              type="button"
              variant="outline"
              className="h-10 justify-start gap-2.5 px-3.5"
              disabled={busy}
              onClick={() => onOfficialProvider(provider)}
              data-testid={`cloud-sign-in-official-${provider}`}
            >
              <ProviderMark provider={provider} />
              <span className="truncate">
                {t("continueWith", { provider: t(`provider.${provider}`) })}
              </span>
              {lastUsedProvider === provider ? <LastUsedTag /> : null}
            </Button>
          ))}
        </div>
      ) : view.passkeyRecovery ? null : (
        <p className="text-sm text-muted-foreground" data-testid="cloud-sign-in-official-empty">
          {t("official.noProviders")}
        </p>
      )}

      {view.passkeyRecovery ? (
        <div className="flex flex-col gap-2.5">
          {providers.length > 0 ? (
            <div className="relative flex items-center">
              <Separator className="flex-1" />
              <span className="px-2.5 text-[11px] text-muted-foreground">{t("dividerOr")}</span>
              <Separator className="flex-1" />
            </div>
          ) : null}
          <Button
            type="button"
            variant="secondary"
            className="h-10 gap-2"
            disabled={busy}
            onClick={() => onOfficialProvider("passkey")}
            data-testid="cloud-sign-in-recover"
          >
            <KeyRoundIcon className="size-4" aria-hidden />
            {t("official.recover")}
          </Button>
        </div>
      ) : null}

      <div className="flex flex-col gap-1.5 border-t border-border/60 pt-3">
        <p className="text-xs leading-relaxed text-muted-foreground">{t("official.privacy")}</p>
        <LegalLinks />
      </div>
    </div>
  )
}

function HandoffBody({
  view,
  busy,
  transport,
  activeProvider,
  activeAuthUrl,
  onReopenBrowser,
  onSubmitCode,
  onCancel,
}: {
  view: Extract<CloudSignInView, { kind: "signing-in" | "awaiting-code" | "settling" }>
  busy: boolean
  transport: SignInTransportKind
  activeProvider: string | null
  activeAuthUrl: string | null
  onReopenBrowser?: () => void
  onSubmitCode: (pasted: string) => void
  onCancel?: () => void
}) {
  const t = useTranslations("account.cloud")
  const [pasteOpen, setPasteOpen] = useState(false)
  const [value, setValue] = useState("")
  const { copied, copy } = useCopy()

  const isSettling = view.kind === "settling"
  const isAwaitingCode = view.kind === "awaiting-code"
  const stepIndex = isSettling ? 2 : isAwaitingCode ? 1 : 1

  const title = isSettling
    ? t("handoff.titleSettling")
    : transport === "web"
      ? t("handoff.titleWeb")
      : transport === "mobile"
        ? t("handoff.titleMobile")
        : t("handoff.titleDesktop")

  const description = isSettling
    ? t("handoff.descriptionSettling")
    : transport === "web"
      ? t("handoff.descriptionWeb")
      : transport === "mobile"
        ? t("handoff.descriptionMobile")
        : t("handoff.descriptionDesktop")

  const trimmed = value.trim()
  const extracted = trimmed ? extractCallback(trimmed) : null
  const pasteKind: "empty" | "url" | "code" | "invalid" = !trimmed
    ? "empty"
    : extracted
      ? extracted.state || /^https?:\/\/|^[a-z][a-z0-9+.-]*:/i.test(trimmed)
        ? "url"
        : "code"
      : "invalid"

  const steps = [
    { key: "open", label: t("handoff.stepOpen") },
    { key: "verify", label: t("handoff.stepVerify") },
    { key: "finish", label: t("handoff.stepFinish") },
  ]

  return (
    <div className="flex flex-col gap-4" data-testid="cloud-sign-in-handoff">
      {/* App ⇄ Provider visual bridge */}
      <div className="flex items-center justify-center gap-3 py-1" aria-hidden="true">
        <div className="flex size-11 items-center justify-center rounded-xl border border-border/80 bg-muted/40 text-sm font-bold text-foreground shadow-2xs">
          C
        </div>
        <div className="flex items-center gap-1.5 text-muted-foreground">
          <span className="h-px w-6 bg-border" />
          <Spinner className="size-3.5 text-primary" />
          <span className="h-px w-6 bg-border" />
        </div>
        <div className="flex size-11 items-center justify-center rounded-xl border border-border/80 bg-muted/40 text-foreground shadow-2xs">
          {activeProvider === "passkey" ? (
            <KeyRoundIcon className="size-5 text-primary" />
          ) : activeProvider && hasBrandIcon(activeProvider) ? (
            <BrandIcon id={activeProvider} size={22} />
          ) : (
            <CloudIcon className="size-5 text-primary" />
          )}
        </div>
      </div>

      <div className="flex flex-col gap-1 text-center">
        <h1 className="text-base font-semibold tracking-tight">{title}</h1>
        <p className="text-sm text-muted-foreground" role="status">
          {description}
        </p>
      </div>

      {/* 3-step live progress stepper */}
      <ol className="flex flex-col gap-2 rounded-xl border border-border/70 bg-muted/25 p-3">
        {steps.map((step, index) => {
          const state = index < stepIndex ? "done" : index === stepIndex ? "active" : "pending"
          return (
            <li key={step.key} className="flex items-center gap-2.5 text-xs">
              <span
                className={cn(
                  "flex size-5 shrink-0 items-center justify-center rounded-full border",
                  state === "done"
                    ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
                    : state === "active"
                      ? "border-primary/40 bg-primary/10 text-primary"
                      : "border-border bg-background text-muted-foreground"
                )}
              >
                {state === "done" ? (
                  <CheckIcon className="size-3" aria-hidden />
                ) : state === "active" ? (
                  <Spinner className="size-3" />
                ) : (
                  <span className="size-1.5 rounded-full bg-muted-foreground/50" />
                )}
              </span>
              <span
                className={cn(
                  state === "pending" ? "text-muted-foreground" : "font-medium text-foreground"
                )}
              >
                {step.label}
              </span>
            </li>
          )
        })}
      </ol>

      {/* Reopen / Copy / Quiet Cancel */}
      {!isSettling ? (
        <div className="flex flex-wrap items-center justify-center gap-2">
          {activeAuthUrl && onReopenBrowser ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onReopenBrowser}
              data-testid="cloud-sign-in-reopen"
            >
              <ExternalLinkIcon className="size-3.5" aria-hidden />
              {t("handoff.reopen")}
            </Button>
          ) : null}
          {activeAuthUrl ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void copy(activeAuthUrl)}
              data-testid="cloud-sign-in-copy-link"
            >
              {copied ? (
                <CheckIcon className="size-3.5 text-emerald-600" aria-hidden />
              ) : (
                <CopyIcon className="size-3.5" aria-hidden />
              )}
              {copied ? t("handoff.copied") : t("handoff.copyLink")}
            </Button>
          ) : null}
          {onCancel ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={onCancel}
              data-testid="cloud-sign-in-cancel"
            >
              {t("cancel")}
            </Button>
          ) : null}
        </div>
      ) : null}

      {/* Zone 4: Progressive Fallback Callback Paste Drawer (desktop awaiting-code) */}
      {isAwaitingCode ? (
        <div className="flex flex-col gap-2 border-t border-border/60 pt-3">
          <button
            type="button"
            className="flex w-full items-center justify-between gap-2 text-left text-xs text-muted-foreground transition-colors hover:text-foreground"
            aria-expanded={pasteOpen}
            onClick={() => setPasteOpen((open) => !open)}
            data-testid="cloud-sign-in-paste-toggle"
          >
            <span>{t("handoff.pasteToggle")}</span>
            {pasteOpen ? (
              <ChevronUpIcon className="size-3.5 shrink-0" aria-hidden />
            ) : (
              <ChevronDownIcon className="size-3.5 shrink-0" aria-hidden />
            )}
          </button>

          <form
            hidden={!pasteOpen}
            className="flex flex-col gap-2.5 pt-1"
            onSubmit={(event) => {
              event.preventDefault()
              onSubmitCode(value)
            }}
            data-testid="cloud-sign-in-code"
          >
            <p className="text-xs text-muted-foreground">{t("awaitingCode")}</p>
            <Input
              value={value}
              placeholder={t("codePlaceholder")}
              onChange={(event) => setValue(event.target.value)}
              className="font-mono text-xs"
              data-testid="cloud-sign-in-code-input"
            />
            {pasteKind !== "empty" ? (
              <p
                className={cn(
                  "flex items-center gap-1.5 text-[11px]",
                  pasteKind === "invalid"
                    ? "text-amber-700 dark:text-amber-300"
                    : "text-emerald-700 dark:text-emerald-400"
                )}
                data-testid="cloud-sign-in-code-status"
              >
                {pasteKind === "url" ? (
                  <>
                    <CheckIcon className="size-3" aria-hidden />
                    {t("handoff.pasteDetectedUrl")}
                  </>
                ) : pasteKind === "code" ? (
                  <>
                    <CheckIcon className="size-3" aria-hidden />
                    {t("handoff.pasteDetectedCode")}
                  </>
                ) : (
                  t("handoff.pasteInvalid")
                )}
              </p>
            ) : null}
            <Button
              type="submit"
              size="sm"
              disabled={busy || !trimmed}
              data-testid="cloud-sign-in-code-submit"
            >
              {t("submitCode")}
            </Button>
          </form>
        </div>
      ) : null}
    </div>
  )
}

function ManualForm({
  busy,
  onSubmit,
}: {
  busy: boolean
  onSubmit: (config: LogtoClientConfig) => void
}) {
  const t = useTranslations("account.cloud.advanced")
  const id = useId()
  const [form, setForm] = useState({ issuer: "", clientId: "", resource: "", redirectUri: "" })
  const [missing, setMissing] = useState(false)
  const field =
    (key: keyof typeof form) =>
    (event: FormEvent<HTMLInputElement>): void => {
      // Read before the updater runs: the event is not live inside it.
      const next = event.currentTarget.value
      setForm((value) => ({ ...value, [key]: next }))
    }
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const trimmed = {
      issuer: form.issuer.trim(),
      clientId: form.clientId.trim(),
      resource: form.resource.trim(),
      redirectUri: form.redirectUri.trim(),
    }
    if (!trimmed.issuer || !trimmed.clientId || !trimmed.resource || !trimmed.redirectUri) {
      setMissing(true)
      return
    }
    setMissing(false)
    onSubmit(trimmed)
  }
  return (
    <form className="flex flex-col gap-2" onSubmit={submit} data-testid="cloud-sign-in-manual">
      {(["issuer", "clientId", "resource", "redirectUri"] as const).map((key) => (
        <div key={key} className="flex flex-col gap-1">
          <Label htmlFor={`${id}-${key}`} className="text-xs">
            {t(key)}
          </Label>
          <Input
            id={`${id}-${key}`}
            value={form[key]}
            onInput={field(key)}
            className="font-mono text-xs"
            data-testid={`cloud-sign-in-manual-${key}`}
          />
        </div>
      ))}
      {missing ? (
        <p role="alert" className="text-xs text-destructive">
          {t("missing")}
        </p>
      ) : null}
      <Button
        type="submit"
        variant="outline"
        size="sm"
        disabled={busy}
        data-testid="cloud-sign-in-manual-submit"
      >
        {t("submit")}
      </Button>
    </form>
  )
}

function ChooseBody({
  memberships,
  busy,
  onChoose,
}: {
  memberships: CollabAccountMembership[]
  busy: boolean
  onChoose: (membership: CollabAccountMembership) => void
}) {
  const t = useTranslations("account.cloud.choose")
  return (
    <div className="flex flex-col gap-3.5" data-testid="cloud-sign-in-choose">
      <div className="flex flex-col gap-1">
        <Heading icon={<UsersIcon className="size-4" aria-hidden />}>{t("title")}</Heading>
        <p className="text-sm text-muted-foreground">{t("description")}</p>
      </div>
      <ul className="flex flex-col gap-2">
        {memberships.map((membership) => (
          <li
            key={membership.orgId}
            className="flex items-center gap-3 rounded-xl border border-border/80 bg-muted/15 p-3 transition-colors hover:bg-muted/35"
            data-testid={`cloud-sign-in-org-${membership.orgId}`}
          >
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium">{membership.orgName}</p>
              <p className="text-xs text-muted-foreground">
                {t(`role.${membership.orgRole ?? "guest"}`)}
                {" · "}
                {t("workspaces", { count: membership.workspaceCount })}
              </p>
            </div>
            <Button
              type="button"
              size="sm"
              disabled={busy}
              onClick={() => onChoose(membership)}
              data-testid={`cloud-sign-in-choose-${membership.orgId}`}
            >
              {t("select")}
            </Button>
          </li>
        ))}
      </ul>
    </div>
  )
}

function UnaffiliatedBody({
  allowClaim,
  busy,
  onRedeem,
  onClaim,
}: {
  allowClaim: boolean
  busy: boolean
  onRedeem: (token: string) => void
  onClaim: (input: { credential: string; orgName: string }) => void
}) {
  const t = useTranslations("account.cloud")
  const id = useId()
  const [tab, setTab] = useState<"invite" | "claim">("invite")
  const [token, setToken] = useState("")
  const [tokenInvalid, setTokenInvalid] = useState(false)
  const [credential, setCredential] = useState("")
  const [orgName, setOrgName] = useState("")
  const [claimMissing, setClaimMissing] = useState(false)

  const activeTab = allowClaim ? tab : "invite"

  return (
    <div className="flex flex-col gap-4" data-testid="cloud-sign-in-unaffiliated">
      <div className="flex flex-col gap-1">
        <Heading icon={<CloudIcon className="size-4" aria-hidden />}>
          {t("unaffiliated.title")}
        </Heading>
        <p className="text-sm text-muted-foreground">{t("unaffiliated.description")}</p>
      </div>

      {allowClaim ? (
        <div
          role="tablist"
          className="grid grid-cols-2 gap-1 rounded-lg bg-muted p-1"
          data-testid="cloud-sign-in-unaffiliated-tabs"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "invite"}
            onClick={() => setTab("invite")}
            data-testid="cloud-sign-in-tab-invite"
            className={cn(
              "rounded-md px-3 py-1.5 text-xs font-medium transition-all",
              activeTab === "invite"
                ? "bg-background text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground"
            )}
          >
            {t("unaffiliated.tabInvite")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "claim"}
            onClick={() => setTab("claim")}
            data-testid="cloud-sign-in-tab-claim"
            className={cn(
              "rounded-md px-3 py-1.5 text-xs font-medium transition-all",
              activeTab === "claim"
                ? "bg-background text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground"
            )}
          >
            {t("unaffiliated.tabClaim")}
          </button>
        </div>
      ) : null}

      {activeTab === "invite" ? (
        <form
          className="flex flex-col gap-2.5"
          onSubmit={(event) => {
            event.preventDefault()
            if (!isInvitationTokenShaped(token)) {
              setTokenInvalid(true)
              return
            }
            setTokenInvalid(false)
            onRedeem(token.trim())
          }}
          data-testid="cloud-sign-in-redeem"
        >
          <Label htmlFor={`${id}-token`}>{t("invitation.tokenLabel")}</Label>
          <Input
            id={`${id}-token`}
            value={token}
            placeholder={t("invitation.tokenPlaceholder")}
            onChange={(event) => setToken(event.target.value)}
            className="font-mono text-xs"
            data-testid="cloud-sign-in-token"
          />
          {tokenInvalid ? (
            <p role="alert" className="text-xs text-destructive">
              {t("invitation.invalid")}
            </p>
          ) : null}
          <Button type="submit" disabled={busy} data-testid="cloud-sign-in-redeem-submit">
            {t("invitation.submit")}
          </Button>
        </form>
      ) : (
        <form
          className="flex flex-col gap-2.5"
          onSubmit={(event) => {
            event.preventDefault()
            if (!credential.trim() || !orgName.trim()) {
              setClaimMissing(true)
              return
            }
            setClaimMissing(false)
            onClaim({ credential: credential.trim(), orgName: orgName.trim() })
          }}
          data-testid="cloud-sign-in-claim"
        >
          <p className="text-xs text-muted-foreground">{t("claim.description")}</p>
          <div className="flex flex-col gap-1">
            <Label htmlFor={`${id}-credential`}>{t("claim.credentialLabel")}</Label>
            <Input
              id={`${id}-credential`}
              type="password"
              autoComplete="off"
              value={credential}
              placeholder={t("claim.credentialPlaceholder")}
              onChange={(event) => setCredential(event.target.value)}
              data-testid="cloud-sign-in-credential"
            />
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor={`${id}-org`}>{t("claim.orgNameLabel")}</Label>
            <Input
              id={`${id}-org`}
              value={orgName}
              placeholder={t("claim.orgNamePlaceholder")}
              onChange={(event) => setOrgName(event.target.value)}
              data-testid="cloud-sign-in-org-name"
            />
          </div>
          {claimMissing ? (
            <p role="alert" className="text-xs text-destructive">
              {t("claim.missing")}
            </p>
          ) : null}
          <Button type="submit" disabled={busy} data-testid="cloud-sign-in-claim-submit">
            {t("claim.submit")}
          </Button>
        </form>
      )}
    </div>
  )
}

function BoundToAnotherBody({
  ownerName,
  busy,
  onSignInAsOwner,
  onManageProfiles,
}: {
  ownerName: string | null
  busy: boolean
  onSignInAsOwner?: () => void
  onManageProfiles?: () => void
}) {
  const t = useTranslations("account.cloud")
  const resolvedOwner = ownerName ?? t("boundToAnother.unknownOwner")

  return (
    <div className="flex flex-col gap-4" data-testid="cloud-sign-in-bound-to-another">
      <div className="flex flex-col gap-1.5">
        <Heading icon={<UserRoundXIcon className="size-4" aria-hidden />}>
          {t("boundToAnother.title", { name: resolvedOwner })}
        </Heading>
        <p className="text-sm text-muted-foreground">
          {t("boundToAnother.description", { name: resolvedOwner })}
        </p>
      </div>

      <div className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/30 px-3 py-2 text-xs">
        <span className="text-muted-foreground">{t("boundToAnother.ownerLabel")}</span>
        <span className="truncate font-medium text-foreground">{resolvedOwner}</span>
      </div>

      <div className="flex flex-col gap-2">
        {onSignInAsOwner ? (
          <Button
            type="button"
            disabled={busy}
            onClick={onSignInAsOwner}
            data-testid="cloud-sign-in-bound-owner"
          >
            {t("boundToAnother.signInAsOwner", { name: resolvedOwner })}
          </Button>
        ) : null}
        {onManageProfiles ? (
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={onManageProfiles}
            data-testid="cloud-sign-in-bound-profiles"
          >
            {t("boundToAnother.manageProfiles")}
          </Button>
        ) : null}
      </div>

      <p className="text-xs text-muted-foreground">{t("boundToAnother.noOverwriteNote")}</p>
    </div>
  )
}

function InvitationFailedBody({
  view,
  busy,
  onRetryInvitation,
  onContinueCurrent,
  onSwitchServer,
}: {
  view: Extract<CloudSignInView, { kind: "invitation-failed" }>
  busy: boolean
  onRetryInvitation?: () => void
  onContinueCurrent?: () => void
  onSwitchServer?: () => void
}) {
  const t = useTranslations("account.cloud")
  return (
    <div className="flex flex-col gap-3.5" data-testid="cloud-sign-in-invitation-failed">
      <div className="flex flex-col gap-1.5">
        <Heading icon={<MailWarningIcon className="size-4" aria-hidden />}>
          {t(
            view.needsDeployment
              ? "invitation.needsDeploymentTitle"
              : view.waitingForNetwork
                ? "invitation.waitingTitle"
                : "invitation.failedTitle"
          )}
        </Heading>
        <p className="text-sm text-muted-foreground" role="status">
          {t(
            view.needsDeployment
              ? "invitation.needsDeploymentBody"
              : view.waitingForNetwork
                ? "invitation.waitingBody"
                : "invitation.failedBody"
          )}
        </p>
      </div>

      <div className="flex flex-col gap-2">
        {view.needsDeployment && onSwitchServer ? (
          <Button
            type="button"
            disabled={busy}
            onClick={onSwitchServer}
            data-testid="cloud-sign-in-invitation-switch-server"
          >
            <ArrowLeftRightIcon className="size-4" aria-hidden />
            {t("serverBar.switch")}
          </Button>
        ) : null}
        {!view.needsDeployment && onRetryInvitation ? (
          <Button
            type="button"
            variant="secondary"
            disabled={busy}
            onClick={onRetryInvitation}
            data-testid="cloud-sign-in-invitation-retry"
          >
            <RefreshCwIcon className="size-4" aria-hidden />
            {t("invitation.retry")}
          </Button>
        ) : null}
        {onContinueCurrent ? (
          <Button
            type="button"
            variant={view.needsDeployment && !onSwitchServer ? "default" : "ghost"}
            disabled={busy}
            onClick={onContinueCurrent}
            data-testid="cloud-sign-in-invitation-continue"
          >
            {t(
              view.needsDeployment || view.waitingForNetwork
                ? "invitation.dismiss"
                : "invitation.continueCurrent"
            )}
          </Button>
        ) : null}
      </div>
    </div>
  )
}

function UnavailableBody({
  view,
  onRetry,
  onSwitchServer,
}: {
  view: Extract<CloudSignInView, { kind: "unavailable" }>
  onRetry?: () => void
  onSwitchServer?: () => void
}) {
  const t = useTranslations("account.cloud")
  return (
    <div className="flex flex-col gap-3.5" data-testid="cloud-sign-in-unavailable">
      <div className="flex flex-col gap-1.5">
        <Heading icon={<WifiOffIcon className="size-4" aria-hidden />}>
          {t("unavailable.title")}
        </Heading>
        <p className="text-sm text-muted-foreground">
          {view.baseUrl
            ? t("unavailable.body", { baseUrl: view.baseUrl, message: view.message })
            : t("unavailable.discoveryFailed", { message: view.message })}
        </p>
      </div>

      <div className="flex flex-col gap-2">
        {onRetry ? (
          <Button
            type="button"
            variant="secondary"
            onClick={onRetry}
            data-testid="cloud-sign-in-retry"
          >
            <RefreshCwIcon className="size-4" aria-hidden />
            {t("retry")}
          </Button>
        ) : null}
        {onSwitchServer ? (
          <Button
            type="button"
            variant="outline"
            onClick={onSwitchServer}
            data-testid="cloud-sign-in-unavailable-switch"
          >
            <ArrowLeftRightIcon className="size-4" aria-hidden />
            {t("serverBar.switch")}
          </Button>
        ) : null}
      </div>
    </div>
  )
}

function CardFooter({
  activeLocalProfile,
  localProfiles,
  onSelectLocalProfile,
  onManageProfiles,
  showOffline,
  onContinueOffline,
}: {
  activeLocalProfile: LocalProfileSummary | null
  localProfiles: LocalProfileSummary[]
  onSelectLocalProfile?: (profileId: string) => void
  onManageProfiles?: () => void
  showOffline: boolean
  onContinueOffline: () => void
}) {
  const t = useTranslations("account.cloud")
  const [popoverOpen, setPopoverOpen] = useState(false)

  return (
    <div
      className={cn(
        "flex items-center gap-2 rounded-b-2xl border-t border-border/70 bg-muted/25 px-4 py-2.5",
        activeLocalProfile ? "justify-between" : "justify-end"
      )}
      data-testid="cloud-sign-in-footer"
    >
      {activeLocalProfile ? (
        <Popover open={popoverOpen} onOpenChange={setPopoverOpen}>
          <PopoverTrigger asChild>
            <button
              type="button"
              className="flex min-w-0 items-center gap-1.5 rounded-md px-1.5 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              aria-label={t("footer.switchProfileTitle")}
              data-testid="cloud-sign-in-profile-switcher"
            >
              <AvatarBadge
                subject={{
                  name: activeLocalProfile.displayName,
                  ...(activeLocalProfile.avatar
                    ? { avatarImageUrl: activeLocalProfile.avatar }
                    : {}),
                }}
                size={18}
                textClassName="text-[8px] leading-none whitespace-nowrap"
              />
              <span className="shrink-0 text-muted-foreground">{t("footer.profilePrefix")}</span>
              <span className="max-w-[130px] truncate font-medium text-foreground">
                {activeLocalProfile.displayName}
              </span>
              <ChevronUpIcon className="size-3 shrink-0 opacity-70" aria-hidden />
            </button>
          </PopoverTrigger>
          <PopoverContent
            side="top"
            align="start"
            sideOffset={8}
            className="w-60 p-1.5"
            data-testid="cloud-sign-in-profile-popover"
          >
            <div className="px-2 py-1 text-[11px] font-medium text-muted-foreground">
              {t("footer.profilesHeading")}
            </div>
            <div className="flex flex-col gap-0.5">
              {(localProfiles.length > 0 ? localProfiles : [activeLocalProfile]).map((profile) => {
                const isActive = profile.id === activeLocalProfile.id
                return (
                  <button
                    key={profile.id}
                    type="button"
                    onClick={() => {
                      setPopoverOpen(false)
                      if (!isActive) onSelectLocalProfile?.(profile.id)
                    }}
                    data-testid={`cloud-sign-in-profile-option-${profile.id}`}
                    className={cn(
                      "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors hover:bg-accent",
                      isActive && "bg-accent/60 font-medium"
                    )}
                  >
                    <AvatarBadge
                      subject={{
                        name: profile.displayName,
                        ...(profile.avatar ? { avatarImageUrl: profile.avatar } : {}),
                      }}
                      size={20}
                      textClassName="text-[9px] leading-none whitespace-nowrap"
                    />
                    <span className="min-w-0 flex-1 truncate">{profile.displayName}</span>
                    {isActive ? (
                      <CheckIcon className="size-3.5 shrink-0 text-primary" aria-hidden />
                    ) : profile.unlocksWithoutPrompt === false ? (
                      <LockIcon
                        className="size-3 shrink-0 text-muted-foreground"
                        aria-label={t("footer.lockedBadge")}
                      />
                    ) : null}
                  </button>
                )
              })}
            </div>
            {onManageProfiles ? (
              <>
                <Separator className="my-1.5" />
                <button
                  type="button"
                  onClick={() => {
                    setPopoverOpen(false)
                    onManageProfiles()
                  }}
                  data-testid="cloud-sign-in-manage-profiles"
                  className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                >
                  <UserRoundIcon className="size-3.5 shrink-0" aria-hidden />
                  {t("footer.manageProfiles")}
                </button>
              </>
            ) : null}
          </PopoverContent>
        </Popover>
      ) : null}

      {showOffline ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-7 shrink-0 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
          onClick={onContinueOffline}
          data-testid="cloud-sign-in-offline"
        >
          {t("continueOffline")}
          <ArrowRightIcon className="size-3" aria-hidden />
        </Button>
      ) : null}
    </div>
  )
}

export default CloudSignInScreen
