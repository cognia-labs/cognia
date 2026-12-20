"use client"

/**
 * Settings → Cloud deployment: which Cognia Cloud this profile signs in to.
 *
 * # What replaced the Logto form
 *
 * The card before this one asked for an issuer, a client id, an API resource
 * and a redirect URI, ran PKCE by hand and stopped there: no memberships, no
 * organization, no invitation, so a person who "signed in" through it was
 * never in a workspace. The sign-in gate (`components/account/
 * cloud-sign-in-gate.tsx`) owns all of that now, and needs exactly one thing
 * from Settings: which gateway to ask. That is the whole job of this card.
 *
 * Check before use: `GET /api/auth/config` is fetched with the typed address
 * and the answer is shown (sign-in methods, collaboration service, join
 * policy) before anything is stored, so a wrong address is a message here
 * rather than an "unavailable" screen at the next boot.
 *
 * # The official account is the default
 *
 * With nothing stored, a build that offers the official Cognia account
 * (ADR-0215 §2) signs in there, and the card says so above the form: naming a
 * gateway is how an organization's self-hosted deployment replaces it, and
 * forgetting the gateway returns to it. The check asks the typed gateway
 * only (`officialFallback: false`), so a single-user gateway reads as one
 * rather than as the official account.
 */

import { useCallback, useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react"
import { useTranslations } from "next-intl"
import { CloudIcon, LogInIcon, LogOutIcon, SearchCheckIcon, Trash2Icon } from "lucide-react"
import { toast } from "sonner"

import { useConfirmDialog } from "@/components/shared/confirm-dialog"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Spinner } from "@/components/ui/spinner"
import { SettingsBlock } from "@/components/settings/common/settings-block"
import { forgetOfflineChoice } from "@/components/account/cloud-sign-in-gate"
import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import {
  readCloudSessionState,
  sessionMatchesDeployment,
  type CloudSessionState,
} from "@/lib/identity/cloud-session"
import { clearHostDeployment } from "@/lib/identity/host-person"
import type { CloudSignOutOutcome } from "@/lib/identity/cloud-sign-out"
import {
  KNOWN_SOCIAL_PROVIDERS,
  discoverDeployment,
  type DeploymentDiscovery,
  type ReadyDeployment,
} from "@/lib/identity/deployment-discovery"
import {
  forgetDeploymentSource,
  loadDeploymentSource,
  normalizeDeploymentSource,
  saveDeploymentSource,
  subscribeDeploymentSource,
  type DeploymentSource,
  type DeploymentSourceDeps,
} from "@/lib/identity/deployment-source"
import { officialDeployment, type OfficialDeployment } from "@/lib/identity/official-deployment"
import { requestCloudSignIn } from "@/lib/identity/sign-in-request"
import { useCloudSignOut } from "@/hooks/account/use-cloud-sign-out"
import { useAccountStore } from "@/stores/account/account-store"

export interface CloudDeploymentCardDeps {
  /** Whose deployment. Defaults to the active local profile. */
  localAccountId?: string
  discover?: (source: DeploymentSource) => Promise<DeploymentDiscovery>
  readState?: (localAccountId: string) => Promise<CloudSessionState>
  /** Defaults to `signOutOfCloud`; the outcome is announced by `useCloudSignOut`. */
  signOut?: (localAccountId: string) => Promise<CloudSignOutOutcome>
  /** Opens the issuer's logout page. Defaults to the platform opener. */
  openUrl?: (url: string) => Promise<boolean>
  /** Ask the gate for its sign-in screen in-place. Defaults to the request bus. */
  requestSignIn?: (localAccountId: string) => void
  /** @deprecated Kept for legacy test seams; production uses `requestSignIn` in-place. */
  reload?: () => void
  /** Forget the desktop host's own trust anchor. Defaults to the Tauri command. */
  clearHost?: () => Promise<boolean>
  storage?: DeploymentSourceDeps
  /** The official account this build offers. Defaults to the build's own. */
  official?: () => OfficialDeployment | null
}

export interface CloudDeploymentCardProps {
  /** `block` wraps the card in settings chrome. `plain` renders the body only. */
  frame?: "block" | "plain"
  /** The embedding identity tab already owns session reads and actions. */
  manageConnectionOnly?: boolean
  /** Test seam. Production passes nothing. */
  deps?: CloudDeploymentCardDeps
}

export function CloudDeploymentCard({
  frame = "block",
  manageConnectionOnly = false,
  deps = {},
}: CloudDeploymentCardProps) {
  const t = useTranslations("account.cloud.deployment")
  const tCloud = useTranslations("account.cloud")
  const tIdentity = useTranslations("account.identity")
  const depsRef = useRef(deps)
  useEffect(() => {
    depsRef.current = deps
  })
  const runSignOut = useCloudSignOut({
    ...(deps.signOut ? { signOut: deps.signOut } : {}),
    ...(deps.openUrl ? { openUrl: deps.openUrl } : {}),
  })
  const { confirm, dialog: confirmDialog } = useConfirmDialog()
  const servedAccountId = useAccountStore(
    (store) => store.unlockedAccountId ?? store.activeAccountId
  )
  const [localAccountId] = useState(() => deps.localAccountId ?? getActiveAccountId())
  const isServedProfile = !servedAccountId || localAccountId === servedAccountId
  const [official] = useState(() => (deps.official ?? officialDeployment)())
  const [stored, setStored] = useState<DeploymentSource | null>(() =>
    loadDeploymentSource(localAccountId, deps.storage)
  )
  const [session, setSession] = useState<CloudSessionState | null>(null)
  const [storedDiscovery, setStoredDiscovery] = useState<ReadyDeployment | null>(null)
  const [sessionError, setSessionError] = useState<string | null>(null)
  const [editing, setEditing] = useState(false)
  const [url, setUrl] = useState("")
  const [fingerprint, setFingerprint] = useState("")
  const checkId = useRef(0)
  const [checking, setChecking] = useState(false)
  const [checked, setChecked] = useState<{
    source: DeploymentSource
    result: DeploymentDiscovery
  } | null>(null)
  const [formError, setFormError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const reloadSession = useCallback(async () => {
    const d = depsRef.current
    setSessionError(null)
    try {
      const currentStored = loadDeploymentSource(localAccountId, d.storage)
      const [next, discovered] = await Promise.all([
        (d.readState ?? ((id: string) => readCloudSessionState({ localAccountId: id })))(
          localAccountId
        ),
        currentStored && d.discover
          ? d.discover(currentStored).catch(() => null)
          : currentStored
            ? discoverDeployment({
                localAccountId,
                deploymentSource: () => currentStored,
                officialFallback: false,
              }).catch(() => null)
            : Promise.resolve(null),
      ])
      setSession(next)
      setStoredDiscovery(discovered?.status === "ready" ? discovered : null)
    } catch (cause) {
      setSessionError(cause instanceof Error ? cause.message : String(cause))
    }
  }, [localAccountId])

  useEffect(() => {
    if (!stored || manageConnectionOnly) return
    queueMicrotask(() => void reloadSession())
  }, [stored, reloadSession, manageConnectionOnly])

  useEffect(
    () =>
      subscribeDeploymentSource(() => {
        setStored(loadDeploymentSource(localAccountId, depsRef.current.storage))
      }),
    [localAccountId]
  )

  const invalidateCheck = () => {
    checkId.current++
    setChecking(false)
    setFormError(null)
    setChecked(null)
  }

  const check = async () => {
    invalidateCheck()
    const id = checkId.current
    const source = normalizeDeploymentSource({ baseUrl: url, fingerprint })
    if (!source) {
      setFormError(t("error.invalid"))
      return
    }
    setChecking(true)
    try {
      const result = await (
        depsRef.current.discover ??
        ((candidate: DeploymentSource) =>
          discoverDeployment({
            localAccountId,
            deploymentSource: () => candidate,
            officialFallback: false,
          }))
      )(source)
      if (id === checkId.current) setChecked({ source, result })
    } catch (cause) {
      if (id === checkId.current)
        setFormError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (id === checkId.current) setChecking(false)
    }
  }

  const use = () => {
    if (!checked || checked.result.status !== "ready") return
    try {
      saveDeploymentSource(localAccountId, checked.source, depsRef.current.storage)
    } catch (cause) {
      setFormError(cause instanceof Error ? cause.message : String(cause))
      return
    }
    // A test storage seam publishes no change event. Read it back either way.
    setStored(loadDeploymentSource(localAccountId, depsRef.current.storage))
    forgetOfflineChoice(localAccountId)
    setEditing(false)
    setChecked(null)
    setUrl("")
    setFingerprint("")
  }

  const forget = () => {
    forgetDeploymentSource(localAccountId, depsRef.current.storage)
    setStored(loadDeploymentSource(localAccountId, depsRef.current.storage))
    setSession(null)
    setStoredDiscovery(null)
    setSessionError(null)
    setEditing(false)
    // The desktop host keeps its own copy of the anchor (it fetched it itself).
    // Only clear it when forgetting the served profile's deployment so editing
    // an inactive profile never wipes the active profile's host anchor.
    if (isServedProfile) {
      void (depsRef.current.clearHost ?? (() => clearHostDeployment()))().catch(
        (cause: unknown) => {
          console.warn("[identity] the host kept its cloud deployment record", cause)
        }
      )
    }
  }

  const signIn = () => {
    if (!isServedProfile) {
      toast.error(t("signInOtherProfile"))
      return
    }
    forgetOfflineChoice(localAccountId)
    ;(depsRef.current.requestSignIn ?? requestCloudSignIn)(localAccountId)
  }

  const signOut = async (event: MouseEvent<HTMLButtonElement>) => {
    const trigger = event.currentTarget
    const confirmed = await confirm({
      title: tIdentity("signOutConfirm.title"),
      description: tIdentity("signOutConfirm.changes"),
      details: (
        <p className="text-muted-foreground" data-testid="cloud-deployment-sign-out-keeps">
          {tIdentity("signOutConfirm.keeps")}
        </p>
      ),
      confirmLabel: tIdentity("signOutConfirm.confirm"),
      destructive: true,
      restoreFocus: () => trigger,
      testid: "cloud-deployment-sign-out-dialog",
    })
    if (!confirmed) return
    setBusy(true)
    try {
      // The hook announces the outcome; the card shows what the profile now reads.
      await runSignOut(localAccountId)
    } finally {
      await reloadSession()
      setBusy(false)
    }
  }

  const providerLabel = (provider: string) =>
    KNOWN_SOCIAL_PROVIDERS.has(provider) ? tCloud(`provider.${provider}`) : provider

  const form = (
    <div className="flex flex-col gap-3" data-testid="cloud-deployment-form">
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="cloud-deployment-url">{t("field.url")}</Label>
        <Input
          id="cloud-deployment-url"
          value={url}
          onChange={(event) => {
            invalidateCheck()
            setUrl(event.target.value)
          }}
          placeholder={t("field.urlPlaceholder")}
          autoComplete="off"
          spellCheck={false}
          data-testid="cloud-deployment-url"
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="cloud-deployment-fingerprint">{t("field.fingerprint")}</Label>
        <Input
          id="cloud-deployment-fingerprint"
          value={fingerprint}
          onChange={(event) => {
            invalidateCheck()
            setFingerprint(event.target.value)
          }}
          placeholder={t("field.fingerprintPlaceholder")}
          autoComplete="off"
          spellCheck={false}
          className="font-mono text-xs"
          data-testid="cloud-deployment-fingerprint"
        />
        <p className="text-xs text-muted-foreground">{t("field.fingerprintHint")}</p>
      </div>
      {formError ? (
        <p role="alert" className="text-xs text-destructive" data-testid="cloud-deployment-error">
          {formError}
        </p>
      ) : null}
      {checked ? <CheckResult checked={checked} providerLabel={providerLabel} /> : null}
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          // Not disabled on an empty address: a greyed-out button gave no
          // reason on touch, so tapping it read as "nothing happens". `check`
          // validates and says what is missing.
          disabled={checking}
          onClick={() => void check()}
          data-testid="cloud-deployment-check"
        >
          {checking ? <Spinner className="size-4" /> : <SearchCheckIcon data-icon="inline-start" />}
          {checking ? t("checking") : t("check")}
        </Button>
        {checked?.result.status === "ready" ? (
          <Button type="button" size="sm" onClick={use} data-testid="cloud-deployment-use">
            <CloudIcon data-icon="inline-start" />
            {t("use")}
          </Button>
        ) : null}
        {stored ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => {
              setEditing(false)
              invalidateCheck()
            }}
            data-testid="cloud-deployment-cancel"
          >
            {t("cancel")}
          </Button>
        ) : null}
      </div>
    </div>
  )

  const sessionMatchesStored =
    session && storedDiscovery ? sessionMatchesDeployment(session, storedDiscovery) : true
  const foreignSession =
    session !== null &&
    (session.status === "active" || session.status === "offline") &&
    !sessionMatchesStored
  const canSignOut =
    session !== null &&
    (session.status === "active" || session.status === "offline" || session.status === "error")
  const canSignIn =
    session === null ||
    session.status === "signed-out" ||
    session.status === "reauth-required" ||
    session.status === "error" ||
    foreignSession

  const current = stored ? (
    <div className="flex flex-col gap-3" data-testid="cloud-deployment-current">
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
        <dt className="text-muted-foreground">{t("current.url")}</dt>
        <dd className="truncate font-mono text-xs" data-testid="cloud-deployment-current-url">
          {stored.baseUrl}
        </dd>
        {stored.fingerprint ? (
          <>
            <dt className="text-muted-foreground">{t("current.fingerprint")}</dt>
            <dd className="truncate font-mono text-xs">{stored.fingerprint}</dd>
          </>
        ) : null}
        {!manageConnectionOnly && (
          <>
            <dt className="text-muted-foreground">{t("current.session")}</dt>
            <dd className="text-xs" data-testid="cloud-deployment-session">
              {sessionError ? (
                <span className="text-destructive">
                  {t("session.readFailed", { message: sessionError })}
                </span>
              ) : session === null ? (
                <span className="inline-flex items-center gap-2 text-muted-foreground">
                  <Spinner className="size-3" />
                  {t("session.loading")}
                </span>
              ) : foreignSession ? (
                t("session.foreign")
              ) : session.status === "active" ? (
                <>
                  <Badge variant="secondary">{t("session.active")}</Badge>{" "}
                  {session.identity.displayName ??
                    session.identity.email ??
                    session.identity.userId}
                </>
              ) : (
                t(`session.${session.status}`)
              )}
            </dd>
          </>
        )}
      </dl>
      <div className="flex flex-wrap gap-2">
        {!manageConnectionOnly && (
          <>
            {sessionError ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void reloadSession()}
                data-testid="cloud-deployment-retry-session"
              >
                {t("retrySession")}
              </Button>
            ) : null}
            {canSignIn ? (
              <Button
                type="button"
                size="sm"
                disabled={!isServedProfile}
                title={!isServedProfile ? t("signInOtherProfile") : undefined}
                onClick={signIn}
                data-testid="cloud-deployment-sign-in"
              >
                <LogInIcon data-icon="inline-start" />
                {t("signIn")}
              </Button>
            ) : null}
            {canSignOut ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy || !isServedProfile}
                title={!isServedProfile ? t("signInOtherProfile") : undefined}
                onClick={(event) => void signOut(event)}
                data-testid="cloud-deployment-sign-out"
              >
                <LogOutIcon data-icon="inline-start" />
                {t("signOut")}
              </Button>
            ) : null}
          </>
        )}
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={() => {
            setUrl(stored.baseUrl)
            setFingerprint(stored.fingerprint ?? "")
            setEditing(true)
          }}
          data-testid="cloud-deployment-change"
        >
          {t("change")}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={forget}
          data-testid="cloud-deployment-forget"
        >
          <Trash2Icon data-icon="inline-start" />
          {official ? t("useOfficial") : t("forget")}
        </Button>
      </div>
    </div>
  ) : null

  const body = (
    <div className="flex flex-col gap-3" data-testid="cloud-deployment-card" data-frame={frame}>
      {frame === "plain" ? (
        <p className="text-xs text-muted-foreground">{t("description")}</p>
      ) : null}
      {official && !stored ? (
        <div
          className="flex flex-col gap-1 rounded-md border border-border/60 p-3"
          data-testid="cloud-deployment-official"
        >
          <p className="flex items-center gap-2 text-sm font-medium">
            {t("official.title")}
            <Badge variant="secondary">{t("official.default")}</Badge>
          </p>
          <p className="text-xs text-muted-foreground">
            {t("official.description", { issuer: safeHost(official.issuer) })}
          </p>
          <p className="pt-2 text-xs font-medium">{t("official.selfHosted")}</p>
        </div>
      ) : null}
      {stored && !editing ? current : form}
      {confirmDialog}
    </div>
  )

  if (frame === "plain") return body
  return (
    <SettingsBlock
      icon={<CloudIcon />}
      title={t("title")}
      description={t("description")}
      testid="cloud-deployment-block"
      settingId="companion-cloud-deployment"
    >
      {body}
    </SettingsBlock>
  )
}

function safeHost(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

function CheckResult({
  checked,
  providerLabel,
}: {
  checked: { source: DeploymentSource; result: DeploymentDiscovery }
  providerLabel: (provider: string) => string
}) {
  const t = useTranslations("account.cloud.deployment")
  const { result } = checked
  // A check never falls back to the official account; should a caller's
  // discovery do so anyway, it still is not this gateway accepting sign-in.
  const status = result.status === "official" ? "none" : result.status
  let content: ReactNode
  if (result.status === "ready") {
    content = (
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
        <dt className="text-muted-foreground">{t("result.providers")}</dt>
        <dd data-testid="cloud-deployment-result-providers">
          {result.social.length > 0
            ? result.social.map((provider) => providerLabel(provider.provider)).join(", ")
            : t("result.providersNone")}
        </dd>
        <dt className="text-muted-foreground">{t("result.collaboration")}</dt>
        <dd className="truncate font-mono">
          {result.collaborationServiceUrl ?? t("result.collaborationMissing")}
        </dd>
        {result.registrationPolicy ? (
          <>
            <dt className="text-muted-foreground">{t("result.policy")}</dt>
            <dd className="font-mono">{result.registrationPolicy}</dd>
          </>
        ) : null}
      </dl>
    )
  } else if (result.status === "none" || result.status === "official") {
    content = <p className="text-xs text-muted-foreground">{t("result.singleUser")}</p>
  } else {
    content = (
      <p className="text-xs text-destructive">
        {t("result.unavailableMessage", { message: result.message })}
      </p>
    )
  }
  return (
    <div
      className="rounded-md border border-border/60 p-3"
      data-testid="cloud-deployment-result"
      data-status={status}
    >
      <p className="mb-2 text-xs font-medium">{t(`result.status.${status}`)}</p>
      {content}
    </div>
  )
}

export default CloudDeploymentCard
