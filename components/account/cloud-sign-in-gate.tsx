"use client"

/**
 * The cloud identity gate: after the local profile is unlocked, before the
 * shells paint. ADR-0149 sections 8 and 9.
 *
 * # What it decides
 *
 * Discovery (`lib/identity/deployment-discovery.ts`) says whether there is a
 * multi-tenant deployment to sign in to at all. Most installs have none, and
 * the gate renders its children at once. When there is one, the profile's
 * cloud session decides: active and bound to an organization passes, signed
 * out or lapsed shows the sign-in screen, active without an organization
 * looks the person's memberships up and either adopts the one org, offers
 * the several, or asks for an invitation or the bootstrap credential.
 *
 * # The official account
 *
 * With no self-hosted deployment, discovery offers the official Cognia
 * account instead (`status: "official"`, ADR-0215 §2). It is personal: an
 * active session passes with no organization, and signing in binds the
 * profile and links the person's sign-ins (`personal-sign-in.ts`). Its screen
 * is offered ONCE per profile (`official-sign-in-prompt.ts`): signing in or
 * continuing offline is remembered for good, and after that Settings →
 * Account asks for the screen through `sign-in-request.ts`. Answering that
 * request swaps the app for the screen until it is done, the same as a
 * deployment chosen in Settings re-runs the decision.
 *
 * # Offline is a choice, not a failure
 *
 * The local profile works without the cloud. "Continue offline" is always on
 * the screen and remembered for the tab, so a person on a train is not held
 * at a sign-in they cannot complete. The choice is per profile and per tab:
 * a new tab asks again, which is the cheapest honest reminder.
 *
 * # Paths that must never be gated
 *
 * The Logto callback page lives inside this layout and would otherwise be
 * gated by the very sign-in it completes. The invitation landing page, the
 * pairing flow and onboarding likewise run before a person could pass.
 */

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react"
import { usePathname } from "next/navigation"
import { toast } from "sonner"
import { useTranslations } from "next-intl"

import { extractCallback } from "@/lib/logto/extract-callback"
import { isDevLocalAccountEnabled } from "@/lib/accounts/dev-auto-unlock"
import { unlocksWithoutPrompt } from "@/lib/accounts/desktop-local-account"
import { getWindowRole, isSecondaryOverlayRole } from "@/lib/platform/window-role"
import { detectHostProfile, type HostProfile } from "@/lib/platform/capabilities"
import { isCapacitor as detectCapacitor } from "@/lib/platform/detect"
import { openUrl as openNativeUrl } from "@/lib/native/opener"
import { platformSignInDrivers } from "@/lib/logto/platform-drivers"
import { LogtoSignInCancelled } from "@/lib/logto/capacitor-drivers"
import { CollabError, type CollabAccountMembership } from "@/lib/collab/client"
import {
  readCloudSessionState,
  sessionMatchesDeployment,
  type CloudSessionState,
} from "@/lib/identity/cloud-session"
import { readLogtoIdentity } from "@/lib/identity/logto-claims"
import { UserBindingError } from "@/lib/identity/user-binding"
import { SignInIncompleteError } from "@/lib/identity/auth-operation"
import type { CloudSignOutOutcome } from "@/lib/identity/cloud-sign-out"
import type { IdentityReconcileOutcome } from "@/lib/identity/identity-reconcile"
import { clearHostDeployment, configureHostDeployment } from "@/lib/identity/host-person"
import { authConfigIssuerKind } from "@/lib/tauri/companion-auth"
import {
  discoverDeployment,
  type DeploymentDiscovery,
  type ReadyDeployment,
} from "@/lib/identity/deployment-discovery"
import {
  forgetDeploymentSource,
  saveDeploymentSource,
  subscribeDeploymentSource,
  type DeploymentSource,
} from "@/lib/identity/deployment-source"
import {
  recordOfficialPromptDecision,
  shouldOfferOfficialSignIn,
  shouldShowRecoveryNotice,
} from "@/lib/identity/official-sign-in-prompt"
import {
  linksNeedAttention,
  signInToOfficialAccount,
  type PersonalSignIn,
} from "@/lib/identity/personal-sign-in"
import { latestRecoveryNotice } from "@/lib/identity/official-account-access"
import { fetchOfficialAccountConfig } from "@/lib/identity/official-account-config"
import { isOfficialIssuer, officialDeployment } from "@/lib/identity/official-deployment"
import { subscribeCloudSignInRequest } from "@/lib/identity/sign-in-request"
import {
  CloudSignInError,
  adoptOrganization,
  claimDeployment,
  redeemInvitation,
  settleAfterSignIn,
  signInWithDeployment,
  type CloudSignInMethod,
} from "@/lib/identity/cloud-sign-in-flow"
import { clearPendingInvitation, readPendingInvitation } from "@/lib/identity/pending-invitation"
import { isShareImportRoute } from "@/lib/share/viewer-context"
import { useAccountStore } from "@/stores/account/account-store"
import { captureAccountScope } from "@/lib/accounts/active-account-id"
import { useCloudSignOut } from "@/hooks/account/use-cloud-sign-out"
import { useCloudIdentityReconcile } from "@/hooks/account/use-cloud-identity-reconcile"

import { type LogtoDrivers, type LogtoSession, type OidcIssuerKind } from "@/lib/logto/client"
import type { SocialProvider } from "@/lib/identity/deployment-discovery"
import type { OfficialDeployment, OfficialSocialProvider } from "@/lib/identity/official-deployment"

import { AccountManageDialog } from "./account-manage-dialog"
import {
  CloudSignInScreen,
  type CloudSignInView,
  type LocalProfileSummary,
  type SignInTransportKind,
} from "./cloud-sign-in-screen"

export const CLOUD_OFFLINE_KEY_PREFIX = "cognia.cloud-sign-in.offline"
export const CLOUD_LAST_PROVIDER_KEY_PREFIX = "cognia.cloud-sign-in.last-provider"
const UNGATED_PATHS = ["/logto/callback", "/invite", "/pair", "/onboarding"]

export interface CloudSignInGateDeps {
  discover?: () => Promise<DeploymentDiscovery>
  /** Probe a candidate self-hosted gateway from the in-place server picker. */
  probeServer?: (source: DeploymentSource) => Promise<DeploymentDiscovery>
  readState?: (localAccountId: string) => Promise<CloudSessionState>
  signIn?: typeof signInWithDeployment
  /** Sign in to the official account. Defaults to the personal flow. */
  signInOfficial?: typeof signInToOfficialAccount
  /** Fetch live enabled providers for the official deployment. */
  readOfficialConfig?: typeof fetchOfficialAccountConfig
  readRecoveryNotice?: typeof latestRecoveryNotice
  settle?: typeof settleAfterSignIn
  adopt?: typeof adoptOrganization
  claim?: typeof claimDeployment
  redeem?: typeof redeemInvitation
  /** Sign the profile out. Defaults to `signOutOfCloud` (`lib/identity/cloud-sign-out.ts`). */
  signOut?: (localAccountId: string) => Promise<CloudSignOutOutcome>
  /** Open the issuer's logout or sign-in page. Defaults to the native opener. */
  openUrl?: (url: string) => Promise<boolean>
  /** Bring credentials and binding back in step. Defaults to the shared reconcile. */
  reconcile?: (localAccountId: string) => Promise<IdentityReconcileOutcome>
  /** Point the desktop host at the deployment. Defaults to the Tauri command. */
  configureHost?: typeof configureHostDeployment
  /** Forget the desktop host's own trust anchor when returning to Official Cloud. */
  clearHost?: () => Promise<boolean>
  profile?: HostProfile
  /** Whether this is the Capacitor shell. Defaults to the runtime detector. */
  isCapacitor?: () => boolean
  pathname?: string | null
}

export interface CloudSignInGateProps {
  children: ReactNode
  /** Test seam. Production passes nothing. */
  deps?: CloudSignInGateDeps
}

function offlineKey(localAccountId: string): string {
  return `${CLOUD_OFFLINE_KEY_PREFIX}.${localAccountId}`
}

export function hasChosenOffline(localAccountId: string): boolean {
  try {
    return sessionStorage.getItem(offlineKey(localAccountId)) === "1"
  } catch {
    return false
  }
}

function rememberOffline(localAccountId: string): void {
  try {
    sessionStorage.setItem(offlineKey(localAccountId), "1")
  } catch {
    // A tab that cannot remember asks again next time. Acceptable.
  }
}

/**
 * Withdraw the tab's "continue offline" choice, so the next decision asks
 * again. Settings call this before pointing the gate at a deployment.
 */
export function forgetOfflineChoice(localAccountId: string): void {
  try {
    sessionStorage.removeItem(offlineKey(localAccountId))
  } catch {
    // Nothing to forget.
  }
}

function lastProviderKey(localAccountId: string): string {
  return `${CLOUD_LAST_PROVIDER_KEY_PREFIX}.${localAccountId}`
}

function readLastUsedProvider(localAccountId: string | null): string | null {
  if (!localAccountId) return null
  try {
    return localStorage.getItem(lastProviderKey(localAccountId))
  } catch {
    return null
  }
}

function rememberLastUsedProvider(localAccountId: string, provider: string): void {
  try {
    localStorage.setItem(lastProviderKey(localAccountId), provider)
  } catch {
    // Best-effort hint only.
  }
}

/**
 * The person a refused sign-in named this profile's owner as, when the
 * refusal was "this profile belongs to someone else" (ADR-0149 §8). Null for
 * every other failure.
 */
function boundOwner(cause: unknown): { ownerName: string | null } | null {
  if (!(cause instanceof UserBindingError) || cause.code !== "already-bound-to-another-user") {
    return null
  }
  return { ownerName: cause.existing?.displayName ?? cause.existing?.email ?? null }
}

/** What the links of a completed official sign-in left the person to hear about. */
function linkNotices(
  links: PersonalSignIn["links"],
  t: (key: string, values?: Record<string, string | number>) => string
): string[] {
  const notices: string[] = []
  if (!linksNeedAttention(links)) return notices
  if (links.identities.conflicts > 0) {
    notices.push(t("signInOutcome.links.identityConflict", { count: links.identities.conflicts }))
  }
  if (links.identities.unavailable) notices.push(t("signInOutcome.links.identityUnavailable"))
  if (links.principals.conflicts > 0) {
    notices.push(t("signInOutcome.links.principalConflict", { count: links.principals.conflicts }))
  }
  if (links.principals.awaitingApproval > 0) {
    notices.push(
      t("signInOutcome.links.principalAwaiting", { count: links.principals.awaitingApproval })
    )
  }
  if (links.principals.unavailable) notices.push(t("signInOutcome.links.principalUnavailable"))
  if (links.host === "unavailable") notices.push(t("signInOutcome.links.hostUnavailable"))
  return notices
}

export function CloudSignInGate({ children, deps = {} }: CloudSignInGateProps) {
  const t = useTranslations("account.cloud")
  const routerPathname = usePathname()
  const pathname = deps.pathname ?? routerPathname
  const loaded = useAccountStore((state) => state.loaded)
  const locked = useAccountStore((state) => state.locked)
  const unlockedAccountId = useAccountStore((state) => state.unlockedAccountId)
  const activeAccountId = useAccountStore((state) => state.activeAccountId)
  const accounts = useAccountStore((state) => state.accounts) ?? []
  const switchAccount = useAccountStore((state) => state.switchAccount)
  const localAccountId = unlockedAccountId ?? activeAccountId

  const [phase, setPhase] = useState<"checking" | "pass" | "screen">("checking")
  // Settings asked for the screen: shown even where the gate is skipped.
  const [requested, setRequested] = useState(false)
  const [view, setView] = useState<CloudSignInView>({ kind: "checking" })
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [personName, setPersonName] = useState<string | null>(null)
  const [activeProvider, setActiveProvider] = useState<string | null>(null)
  const [activeAuthUrl, setActiveAuthUrl] = useState<string | null>(null)
  const [hasPendingInvitation, setHasPendingInvitation] = useState(false)
  const [currentServerHost, setCurrentServerHost] = useState<string | null>(null)
  const [lastUsedByAccount, setLastUsedByAccount] = useState<Record<string, string>>({})
  // Bumped when the profile chooses or forgets a deployment in Settings or the
  // in-place server picker, so the decision runs again without a reload.
  const [discoveryEpoch, setDiscoveryEpoch] = useState(0)
  const deploymentRef = useRef<ReadyDeployment | null>(null)
  const officialRef = useRef<OfficialDeployment | null>(null)
  const lastAuthUrlRef = useRef<string | null>(null)
  const explicitServerSwitchRef = useRef(false)
  const officialPromptRef = useRef<{
    view: Extract<CloudSignInView, { kind: "official" }>
    firstRun: boolean
  } | null>(null)
  const sessionRef = useRef<LogtoSession | null>(null)
  // The decision effect reads its collaborators through refs: the deps
  // object, the translator and the settle step all take new identities on
  // renders, and an effect that followed them would re-run discovery on
  // every render, overriding the very state a sign-in just produced.
  const depsRef = useRef(deps)
  const tRef = useRef(t)
  useEffect(() => {
    depsRef.current = deps
    tRef.current = t
  })
  const codeResolver = useRef<((value: { code: string; state: string }) => void) | null>(null)
  const codeRejecter = useRef<((error: Error) => void) | null>(null)
  const pendingState = useRef("")
  const deepLinkWait = useRef<AbortController | null>(null)
  const activeDriversRef = useRef<LogtoDrivers | null>(null)
  // A pending invitation is waiting for the identity service to answer again.
  const invitationWaitRef = useRef(false)
  const [profilesOpen, setProfilesOpen] = useState(false)
  const runSignOut = useCloudSignOut({
    ...(deps.signOut ? { signOut: deps.signOut } : {}),
    ...(deps.openUrl ? { openUrl: deps.openUrl } : {}),
  })
  // Finish an interrupted sign-out and refill a profile cache a sign-in could
  // not write, whenever the profile opens, the app returns or the network does.
  useCloudIdentityReconcile(
    localAccountId ?? null,
    loaded && !locked,
    deps.reconcile ? { reconcile: deps.reconcile } : {}
  )

  // The E2E build walks past the gate, except in the lane that exists to test
  // it: `NEXT_PUBLIC_E2E_CLOUD_GATE=1` keeps the gate live under E2E.
  const ungated =
    isDevLocalAccountEnabled() ||
    (process.env.NEXT_PUBLIC_E2E === "1" && process.env.NEXT_PUBLIC_E2E_CLOUD_GATE !== "1") ||
    // Feishu web entries handle Feishu SSO themselves before navigating into
    // paired host / team surfaces, so cloud sign-in must not intercept them.
    /^\/lark\/(?:workbench|entry|shortcut)(?:\/|\.html)?$/.test(pathname ?? "") ||
    // The app's copy of a share link (`/share/import`) carries the link's
    // `#k=` key, and a web sign-in round-trips through the identity provider,
    // which comes back without it. A reader importing it signs in later, from
    // the app. (`/share/view` is a public document that never mounts this
    // gate, ADR-0037.)
    isShareImportRoute(pathname) ||
    (pathname ? UNGATED_PATHS.some((prefix) => pathname.startsWith(prefix)) : false) ||
    isSecondaryOverlayRole(getWindowRole())

  const explain = useCallback(
    (cause: unknown): string => {
      if (cause instanceof LogtoSignInCancelled) return ""
      // A popup or deep-link wait aborted by the person's cancel.
      if (cause instanceof Error && cause.name === "AbortError") return ""
      if (cause instanceof CloudSignInError) {
        if (cause.code === "cancelled") return ""
        if (cause.code === "reauth-required") return t("error.reauthRequired")
        if (cause.code === "no-collaboration-service") return t("error.noCollaborationService")
      }
      // A targeted invitation names somebody else's verified email.
      if (cause instanceof CollabError && cause.reason === "recipient_mismatch") {
        return t("error.invitationRecipient")
      }
      if (cause instanceof CollabError && (cause.status === 403 || cause.status === 404)) {
        return t("error.notInvited")
      }
      return t("error.generic", { message: cause instanceof Error ? cause.message : String(cause) })
    },
    [t]
  )

  const settle = useCallback(
    /**
     * `onFailure` says where a failed settle leaves the person: a fresh
     * sign-in goes back to the sign-in screen; someone already in an
     * organization who opened an invitation keeps that organization and is
     * offered a retry.
     */
    async (
      session: LogtoSession,
      capturedScope?: () => void,
      onFailure: "sign-in" | "keep-current" = "sign-in"
    ) => {
      const deployment = deploymentRef.current
      if (!deployment) return
      sessionRef.current = session
      // Name the person on the screens that follow. Before this only a
      // session found at boot had a name, and a fresh sign-in asked "redeem an
      // invitation" without saying who was asking.
      const identity = readLogtoIdentity(session)
      if (identity) {
        setPersonName(
          identity.profile.name ?? identity.profile.email ?? identity.access.subject ?? null
        )
      }
      setView({ kind: "settling" })
      setPhase("screen")
      try {
        const assertCurrent = capturedScope ?? captureAccountScope(localAccountId ?? undefined)
        assertCurrent()
        const result = await (depsRef.current.settle ?? settleAfterSignIn)(deployment, session, {
          localAccountId: localAccountId ?? undefined,
          assertCurrent,
        })
        assertCurrent()
        if (result.outcome === "adopted") {
          setPhase("pass")
        } else if (result.outcome === "choose") {
          setView({
            kind: "choose",
            memberships: result.memberships,
            identities: result.identities,
          })
        } else {
          setView({
            kind: "unaffiliated",
            deployment,
            allowClaim:
              deployment.registrationPolicy === null ||
              deployment.registrationPolicy === "bootstrap-then-invite",
          })
        }
      } catch (cause) {
        const owner = boundOwner(cause)
        if (owner) {
          setError(null)
          setView({ kind: "bound-to-another", ...owner })
          return
        }
        setError(explain(cause))
        setView(
          onFailure === "keep-current"
            ? { kind: "invitation-failed" }
            : { kind: "sign-in", deployment, canContinueOffline: true }
        )
      }
    },
    [explain, localAccountId]
  )
  const settleRef = useRef(settle)
  useEffect(() => {
    settleRef.current = settle
  })

  useEffect(() => subscribeDeploymentSource(() => setDiscoveryEpoch((epoch) => epoch + 1)), [])

  // The prompt outlives its provider and paste screens. Remember the intent
  // until it is answered, including while optional discovery is in flight.
  const offerOfficial = useCallback(
    async (view: Extract<CloudSignInView, { kind: "official" }>, fromSettings = false) => {
      const prompt = { view, firstRun: !fromSettings && !view.reauth }
      officialPromptRef.current = prompt
      setError(null)
      setView({ kind: "checking", canContinueOffline: true })
      setPhase("screen")
      const config = await (depsRef.current.readOfficialConfig ?? fetchOfficialAccountConfig)(
        view.deployment,
        { forceRefresh: fromSettings }
      )
      if (officialPromptRef.current !== prompt) return
      if (config)
        prompt.view = {
          ...view,
          enabledProviders: config.providers,
          passkeyRecovery: config.passkeyRecovery,
        }
      setView(prompt.view)
    },
    []
  )

  // Settings → Account asks for the screen; the gate shows it for the
  // deployment it already discovered, without a reload.
  // A gate that never decided (skipped in development, or still checking)
  // discovers on demand, so the request is never silently dropped.
  useEffect(
    () =>
      subscribeCloudSignInRequest((request) => {
        if (!localAccountId || request.localAccountId !== localAccountId) return
        forgetOfflineChoice(localAccountId)
        void (async () => {
          try {
            if (!officialRef.current && !deploymentRef.current) {
              const discovery = await (
                depsRef.current.discover ?? (() => discoverDeployment({ localAccountId }))
              )()
              if (discovery.status === "official") officialRef.current = discovery.deployment
              else if (discovery.status === "ready") deploymentRef.current = discovery
            }
            const official = officialRef.current
            const deployment = deploymentRef.current
            if (!official && !deployment) return
            setRequested(true)
            if (official) {
              await offerOfficial({ kind: "official", deployment: official }, true)
            } else if (deployment) {
              setError(null)
              setView({ kind: "sign-in", deployment, canContinueOffline: true })
              setPhase("screen")
            }
          } catch (cause) {
            setError(null)
            setView({
              kind: "unavailable",
              baseUrl: null,
              message: cause instanceof Error ? cause.message : String(cause),
              canContinueOffline: true,
            })
            setRequested(true)
            setPhase("screen")
          }
        })()
      }),
    [localAccountId, offerOfficial]
  )

  // The decision, once per profile, path and chosen deployment. Deferred out
  // of the effect body so no state is set synchronously inside it.
  useEffect(() => {
    if (!loaded || locked || !localAccountId) return
    if (ungated) {
      queueMicrotask(() => setPhase("pass"))
      return
    }
    let cancelled = false
    const notices = new AbortController()
    let nextCheck = 0
    const checkNotice = async (initial?: LogtoSession) => {
      const official = officialRef.current
      if (!official || cancelled || Date.now() < nextCheck || document.visibilityState === "hidden")
        return
      nextCheck = Date.now() + 60000
      try {
        const active = initial
          ? { status: "active" as const, session: initial }
          : await (
              depsRef.current.readState ??
              ((id: string) => readCloudSessionState({ localAccountId: id }))
            )(localAccountId)
        if (
          cancelled ||
          active.status !== "active" ||
          !isOfficialIssuer(active.session.issuer, official)
        )
          return
        const event = await (depsRef.current.readRecoveryNotice ?? latestRecoveryNotice)(
          active.session,
          { signal: notices.signal }
        )
        if (
          event &&
          !cancelled &&
          shouldShowRecoveryNotice(localAccountId, event.id + "-" + event.at)
        )
          toast.info(tRef.current(`official.notice.${event.kind}`))
      } catch {
        // A missed foreground notice stays in the issuer’s activity view.
      }
    }
    const resume = () => void checkNotice()
    // A pending invitation held while the identity service is unreachable
    // continues once, when the network or the app comes back. Several events
    // arriving together run the decision once; the redemption reuses the
    // operation id stored with the invitation (`pending-invitation.ts`).
    let resumed = false
    const resumeInvitation = () => {
      if (cancelled || resumed || !invitationWaitRef.current) return
      if (document.visibilityState === "hidden" || navigator.onLine === false) return
      resumed = true
      invitationWaitRef.current = false
      setDiscoveryEpoch((epoch) => epoch + 1)
    }
    queueMicrotask(() => {
      void (async () => {
        try {
          if (discoveryEpoch > 0) {
            // A deployment chosen after boot: the gate is probably passed, and
            // must not stay passed against a host it has never asked.
            setPhase("checking")
            setView({ kind: "checking" })
            setError(null)
          }
          const explicitServerSwitch = explicitServerSwitchRef.current
          explicitServerSwitchRef.current = false
          const discovery = await (
            depsRef.current.discover ?? (() => discoverDeployment({ localAccountId }))
          )()
          if (cancelled) return
          const hasPendingInvite = Boolean(readPendingInvitation())
          setHasPendingInvitation(hasPendingInvite)
          if (discovery.status === "none") {
            deploymentRef.current = null
            officialRef.current = null
            setCurrentServerHost(null)
            if (hasPendingInvite) {
              setView({ kind: "invitation-failed", needsDeployment: true })
              setPhase("screen")
              return
            }
            setPhase("pass")
            return
          }
          if (discovery.status === "official") {
            deploymentRef.current = null
            officialRef.current = discovery.deployment
            try {
              setCurrentServerHost(new URL(discovery.deployment.issuer).host)
            } catch {
              setCurrentServerHost(discovery.deployment.issuer)
            }
            document.addEventListener("visibilitychange", resume)
            // An organization invitation belongs to a self-hosted deployment,
            // never the personal official account: explain instead of silently
            // dropping the user back onto `/` with a stranded token.
            if (hasPendingInvite) {
              setView({ kind: "invitation-failed", needsDeployment: true })
              setPhase("screen")
              return
            }
            const state = await (
              depsRef.current.readState ??
              ((id: string) => readCloudSessionState({ localAccountId: id }))
            )(localAccountId)
            if (cancelled) return
            // An official session (or one kept while the issuer is unreachable)
            // is enough: the official account has no organization to settle. A
            // session some other issuer minted (a deployment since forgotten) is
            // not this account. A lapsed official session still asks for reauth
            // unless the person chose to stay offline for this tab; without any
            // official session, the screen is offered once per profile.
            const issuer =
              state.status === "active"
                ? state.session.issuer
                : state.status === "offline" || state.status === "reauth-required"
                  ? (state.sessionMetadata?.issuer ?? null)
                  : null
            const ours = issuer !== null && isOfficialIssuer(issuer, discovery.deployment)
            if (ours && (state.status === "active" || state.status === "offline")) {
              if (state.status === "active") void checkNotice(state.session)
              setPhase("pass")
              return
            }
            if (ours && state.status === "reauth-required") {
              if (hasChosenOffline(localAccountId)) {
                setPhase("pass")
                return
              }
              await offerOfficial({
                kind: "official",
                deployment: discovery.deployment,
                reauth: state.reason,
              })
              return
            }
            if (!explicitServerSwitch && !shouldOfferOfficialSignIn(localAccountId)) {
              setPhase("pass")
              return
            }
            await offerOfficial(
              { kind: "official", deployment: discovery.deployment },
              explicitServerSwitch
            )
            return
          }
          officialRef.current = null
          if (discovery.status === "unavailable") {
            setCurrentServerHost(
              discovery.baseUrl
                ? (() => {
                    try {
                      return new URL(discovery.baseUrl).host
                    } catch {
                      return discovery.baseUrl
                    }
                  })()
                : null
            )
            if (!hasPendingInvite && hasChosenOffline(localAccountId)) {
              setPhase("pass")
              return
            }
            setView({
              kind: "unavailable",
              baseUrl: discovery.baseUrl,
              message: discovery.message,
              canContinueOffline: true,
            })
            setPhase("screen")
            return
          }
          deploymentRef.current = discovery
          try {
            setCurrentServerHost(new URL(discovery.baseUrl).host)
          } catch {
            setCurrentServerHost(discovery.baseUrl)
          }
          if ((depsRef.current.profile ?? detectHostProfile()) === "desktop") {
            // The host verifies every sign-in against a trust anchor of its own.
            // A desktop has no environment to read one from, so it is pointed at
            // the same gateway the renderer just discovered, and fetches the
            // issuer from there itself. Best-effort: a host that refuses (locked,
            // or a companion server that never ran) leaves sign-in usable and
            // only the device attribution undone.
            void (depsRef.current.configureHost ?? configureHostDeployment)({
              gatewayUrl: discovery.baseUrl,
              ...(discovery.fingerprint ? { fingerprint: discovery.fingerprint } : {}),
              replace: true,
            }).catch((cause: unknown) => {
              console.warn("[identity] the host could not be pointed at the deployment", cause)
            })
          }
          const state = await (
            depsRef.current.readState ??
            ((id: string) => readCloudSessionState({ localAccountId: id }))
          )(localAccountId)
          if (cancelled) return
          const ours = sessionMatchesDeployment(state, discovery)
          if (ours && state.status === "active") {
            setPersonName(
              state.identity.displayName ?? state.identity.email ?? state.identity.userId
            )
            if (state.identity.orgId) {
              // Already in an organization. An invitation opened in this tab
              // (`/invite`) is what the person came to do, so it is redeemed
              // rather than skipped; without one there is nothing to settle.
              if (!readPendingInvitation()) {
                setPhase("pass")
                return
              }
              await settleRef.current(state.session, undefined, "keep-current")
              return
            }
            await settleRef.current(state.session)
            return
          }
          if (ours && state.status === "offline") {
            if (readPendingInvitation()) {
              // The person opened an invitation, but the session cannot be
              // refreshed to redeem it. Keep it, say so, and continue when the
              // connection is back instead of passing it by silently.
              invitationWaitRef.current = true
              setError(null)
              setView({ kind: "invitation-failed", waitingForNetwork: true })
              setPhase("screen")
              window.addEventListener("online", resumeInvitation)
              document.addEventListener("visibilitychange", resumeInvitation)
              return
            }
            // A kept session on an unreachable issuer: the plane refreshes on
            // its own once the issuer answers. Nothing to ask the person.
            setPhase("pass")
            return
          }
          if (!hasPendingInvite && hasChosenOffline(localAccountId)) {
            setPhase("pass")
            return
          }
          const reauth =
            ours && state.status === "reauth-required"
              ? state.reason
              : ours && state.status === "error"
                ? ("expired" as const)
                : undefined
          if (ours && state.status === "error") {
            setError(tRef.current("error.generic", { message: state.reason }))
          }
          setView({
            kind: "sign-in",
            deployment: discovery,
            ...(reauth ? { reauth } : {}),
            canContinueOffline: true,
          })
          setPhase("screen")
        } catch (cause) {
          if (cancelled) return
          if (!readPendingInvitation() && hasChosenOffline(localAccountId)) {
            setPhase("pass")
            return
          }
          setView({
            kind: "unavailable",
            baseUrl: null,
            message: cause instanceof Error ? cause.message : String(cause),
            canContinueOffline: true,
          })
          setPhase("screen")
        }
      })()
    })
    return () => {
      cancelled = true
      notices.abort()
      document.removeEventListener("visibilitychange", resume)
      window.removeEventListener("online", resumeInvitation)
      document.removeEventListener("visibilitychange", resumeInvitation)
      officialPromptRef.current = null
    }
  }, [loaded, locked, localAccountId, ungated, discoveryEpoch, offerOfficial])

  const driversFor = useCallback(
    (issuerKind: OidcIssuerKind) => {
      deepLinkWait.current?.abort()
      const controller = new AbortController()
      deepLinkWait.current = controller
      const platform = platformSignInDrivers({
        issuerKind,
        ...(deps.profile ? { profile: deps.profile } : {}),
        ...(deps.isCapacitor ? { isCapacitor: deps.isCapacitor } : {}),
        signal: controller.signal,
        // The desktop also accepts a pasted callback address, for a browser
        // that never hands the deep link back.
        pasted: (state) => {
          pendingState.current = state
          // The sign-in is waiting on the person now: the paste box must take
          // input, which a still-busy screen would refuse.
          setBusy(false)
          setView({ kind: "awaiting-code" })
          return new Promise<{ code: string; state: string }>((resolve, reject) => {
            codeResolver.current = resolve
            codeRejecter.current = reject
          })
        },
      })
      if (typeof platform.drivers.openUrl === "function") {
        const innerOpenUrl = platform.drivers.openUrl
        return {
          ...platform,
          drivers: {
            ...platform.drivers,
            openUrl: (url: string) => {
              lastAuthUrlRef.current = url
              setActiveAuthUrl(url)
              return innerOpenUrl(url)
            },
          },
        }
      }
      return platform
    },
    [deps.profile, deps.isCapacitor]
  )

  const endCodeWait = () => {
    codeResolver.current = null
    codeRejecter.current = null
    deepLinkWait.current?.abort()
    deepLinkWait.current = null
    activeDriversRef.current = null
    lastAuthUrlRef.current = null
    setActiveAuthUrl(null)
    setActiveProvider(null)
  }

  const cancelSignIn = () => {
    const drivers = activeDriversRef.current
    codeRejecter.current?.(new CloudSignInError("cancelled", "cancelled"))
    endCodeWait()
    drivers?.abandon?.()
    setBusy(false)
    setError(null)
    const prompt = officialPromptRef.current
    const deployment = deploymentRef.current
    if (prompt) {
      setView(prompt.view)
    } else if (deployment) {
      setView({ kind: "sign-in", deployment, canContinueOffline: true })
    }
  }

  /** Where a failed sign-in leaves the screen. A cancel reports nothing. */
  const showSignInFailure = (cause: unknown, fallback: CloudSignInView) => {
    const owner = boundOwner(cause)
    if (owner) {
      setError(null)
      setView({ kind: "bound-to-another", ...owner })
      return
    }
    if (cause instanceof SignInIncompleteError) {
      setError(t("signInOutcome.incomplete"))
      setView(fallback)
      return
    }
    const message = explain(cause)
    setError(message || null)
    setView(fallback)
  }

  const runSignIn = async (method: CloudSignInMethod, providerKey?: string) => {
    const deployment = deploymentRef.current
    if (!deployment || !localAccountId) return
    setError(null)
    setBusy(true)
    const label = providerKey ?? (method.kind === "logto" ? "logto" : null)
    setActiveProvider(label)
    if (label) {
      rememberLastUsedProvider(localAccountId, label)
      setLastUsedByAccount((prev) => ({ ...prev, [localAccountId]: label }))
    }
    const { drivers, redirectUri, clientKind } = driversFor(authConfigIssuerKind(deployment.config))
    activeDriversRef.current = drivers
    setView({ kind: "signing-in", canContinueOffline: true })
    try {
      const assertCurrent = captureAccountScope(localAccountId)
      const session = await (deps.signIn ?? signInWithDeployment)(
        deployment,
        method,
        drivers,
        { redirectUri, clientKind },
        { localAccountId, assertCurrent }
      )
      // Cancelled or replaced while it ran: the screen belongs to the newer
      // attempt (or the person's cancel) now.
      if (activeDriversRef.current !== drivers) return
      assertCurrent()
      setBusy(false)
      await settle(session, assertCurrent)
    } catch (cause) {
      // A late rejection of an abandoned attempt (the popup closing after the
      // person cancelled) is not this screen's failure.
      if (activeDriversRef.current !== drivers) return
      // The web popup was reserved inside the click; a sign-in that failed
      // before opening it must not leave a blank window behind.
      drivers.abandon?.()
      setBusy(false)
      if (cause instanceof SignInIncompleteError && cause.state === "active") {
        // Signed in; a later step did not land. Read the profile again, which
        // settles the organization from the session it now holds.
        toast.warning(t("signInOutcome.incompleteActive"))
        endCodeWait()
        setDiscoveryEpoch((epoch) => epoch + 1)
        return
      }
      showSignInFailure(cause, { kind: "sign-in", deployment, canContinueOffline: true })
    } finally {
      if (activeDriversRef.current === drivers) endCodeWait()
    }
  }

  const runOfficialSignIn = async (provider: OfficialSocialProvider | "passkey") => {
    const prompt = officialPromptRef.current
    if (!prompt || !localAccountId) return
    const { deployment } = prompt.view
    setError(null)
    setBusy(true)
    setActiveProvider(provider)
    if (provider !== "passkey") {
      rememberLastUsedProvider(localAccountId, provider)
      setLastUsedByAccount((prev) => ({ ...prev, [localAccountId]: provider }))
    }
    const { drivers, redirectUri, clientKind } = driversFor(deployment.issuerKind)
    activeDriversRef.current = drivers
    setView({ kind: "signing-in", canContinueOffline: true })
    try {
      const assertCurrent = captureAccountScope(localAccountId)
      const result = await (deps.signInOfficial ?? signInToOfficialAccount)(
        deployment,
        drivers,
        { redirectUri, clientKind, socialProvider: provider },
        { localAccountId, assertCurrent }
      )
      if (activeDriversRef.current !== drivers) return
      assertCurrent()
      recordOfficialPromptDecision(localAccountId, "signed-in")
      if (provider === "passkey") toast.success(t("official.recovered"))
      if (result.identity.projectionPending) toast.info(t("signInOutcome.profilePending"))
      const notices = linkNotices(result.links, t)
      if (notices.length > 0) {
        toast.warning(
          notices[0],
          notices.length > 1 ? { description: notices.slice(1).join(" ") } : {}
        )
      }
      setBusy(false)
      setPhase("pass")
    } catch (cause) {
      if (activeDriversRef.current !== drivers) return
      drivers.abandon?.()
      setBusy(false)
      if (cause instanceof SignInIncompleteError && cause.state === "active") {
        // Signed in; a later step did not land and is completed by reconcile.
        recordOfficialPromptDecision(localAccountId, "signed-in")
        toast.warning(t("signInOutcome.incompleteActive"))
        setPhase("pass")
        return
      }
      showSignInFailure(cause, prompt.view)
    } finally {
      if (activeDriversRef.current === drivers) endCodeWait()
    }
  }

  const act = async (work: () => Promise<void>) => {
    setError(null)
    setBusy(true)
    try {
      await work()
    } catch (cause) {
      const owner = boundOwner(cause)
      if (owner) {
        setView({ kind: "bound-to-another", ...owner })
        return
      }
      setError(explain(cause))
    } finally {
      setBusy(false)
    }
  }

  const withSession = (
    work: (
      deployment: ReadyDeployment,
      session: LogtoSession,
      scope: { localAccountId: string; assertCurrent: () => void }
    ) => Promise<unknown>
  ) =>
    act(async () => {
      const deployment = deploymentRef.current
      const session = sessionRef.current
      if (!deployment || !session || !localAccountId) {
        throw new CloudSignInError("reauth-required", "no session")
      }
      const assertCurrent = captureAccountScope(localAccountId)
      await work(deployment, session, { localAccountId, assertCurrent })
      assertCurrent()
      setPhase("pass")
    })

  if (!loaded || locked || !localAccountId) return <>{children}</>
  if (ungated && !requested) return <>{children}</>
  if (phase === "pass") return <>{children}</>

  const transport: SignInTransportKind = (deps.isCapacitor ?? detectCapacitor)()
    ? "mobile"
    : (deps.profile ?? detectHostProfile()) === "desktop"
      ? "desktop"
      : "web"

  const localProfiles: LocalProfileSummary[] = accounts.map((account) => ({
    id: account.id,
    displayName: account.displayName,
    ...(account.avatarDataUrl ? { avatar: account.avatarDataUrl } : {}),
    unlocksWithoutPrompt: unlocksWithoutPrompt(account),
  }))
  const activeLocalProfile = localProfiles.find((profile) => profile.id === localAccountId) ?? null
  const lastUsedProvider = lastUsedByAccount[localAccountId] ?? readLastUsedProvider(localAccountId)

  return (
    <>
      <CloudSignInScreen
        view={view}
        error={error}
        busy={busy}
        personName={personName}
        transport={transport}
        activeProvider={activeProvider}
        activeAuthUrl={activeAuthUrl}
        onReopenBrowser={() => {
          const url = lastAuthUrlRef.current
          if (!url) return
          void (depsRef.current.openUrl ?? openNativeUrl)(url)
        }}
        lastUsedProvider={lastUsedProvider}
        hasPendingInvitation={hasPendingInvitation}
        officialAvailable={Boolean(officialDeployment())}
        currentServerHost={currentServerHost}
        onProbeServer={(source) =>
          (
            depsRef.current.probeServer ??
            ((candidate: DeploymentSource) =>
              discoverDeployment({
                localAccountId,
                deploymentSource: () => candidate,
                officialFallback: false,
              }))
          )(source)
        }
        onSelectServer={(source) => {
          explicitServerSwitchRef.current = true
          saveDeploymentSource(localAccountId, source)
          forgetOfflineChoice(localAccountId)
          setRequested(true)
          setDiscoveryEpoch((epoch) => epoch + 1)
        }}
        onUseOfficialServer={() => {
          explicitServerSwitchRef.current = true
          forgetDeploymentSource(localAccountId)
          forgetOfflineChoice(localAccountId)
          if ((depsRef.current.profile ?? detectHostProfile()) === "desktop") {
            void (depsRef.current.clearHost ?? clearHostDeployment)().catch((cause: unknown) => {
              console.warn("[identity] the host kept its cloud deployment record", cause)
            })
          }
          setRequested(true)
          setDiscoveryEpoch((epoch) => epoch + 1)
        }}
        activeLocalProfile={activeLocalProfile}
        localProfiles={localProfiles}
        onSelectLocalProfile={(profileId) => {
          const target = accounts.find((account) => account.id === profileId)
          if (target && unlocksWithoutPrompt(target) && typeof switchAccount === "function") {
            void switchAccount(profileId)
          } else {
            setProfilesOpen(true)
          }
        }}
        onSocial={(provider: SocialProvider) =>
          void runSignIn({ kind: "social", directSignIn: provider.directSignIn }, provider.provider)
        }
        onOfficialProvider={(provider) => void runOfficialSignIn(provider)}
        onLogto={() => void runSignIn({ kind: "logto" }, "logto")}
        onManual={(config) => void runSignIn({ kind: "manual", config })}
        onSubmitCode={(pasted) => {
          const extracted = extractCallback(pasted)
          if (!extracted) {
            setError(t("error.callbackMalformed"))
            return
          }
          if (extracted.state && extracted.state !== pendingState.current) {
            setError(t("error.stateMismatch"))
            return
          }
          setError(null)
          setView({ kind: "signing-in", canContinueOffline: true })
          codeResolver.current?.({ code: extracted.code, state: pendingState.current })
        }}
        onCancelCode={() => cancelSignIn()}
        onCancelSignIn={() => cancelSignIn()}
        onRetry={() => setDiscoveryEpoch((epoch) => epoch + 1)}
        onContinueOffline={() => {
          if (view.kind === "signing-in" || view.kind === "awaiting-code") {
            const drivers = activeDriversRef.current
            codeRejecter.current?.(new CloudSignInError("cancelled", "cancelled"))
            endCodeWait()
            drivers?.abandon?.()
            setBusy(false)
          }
          if (officialPromptRef.current?.firstRun) {
            recordOfficialPromptDecision(localAccountId, "offline")
          } else {
            rememberOffline(localAccountId)
          }
          officialPromptRef.current = null
          setPhase("pass")
        }}
        onChoose={(membership: CollabAccountMembership) =>
          void withSession((deployment, session, scope) =>
            (deps.adopt ?? adoptOrganization)(
              deployment,
              session,
              {
                orgId: membership.orgId,
                logtoOrganizationId: membership.logtoOrganizationId ?? "",
                userId: membership.userId,
                ...(view.kind === "choose" && view.identities && view.identities.length > 0
                  ? { identities: view.identities }
                  : {}),
              },
              scope
            )
          )
        }
        onRetryInvitation={() => {
          setError(null)
          if (view.kind === "invitation-failed" && view.waitingForNetwork) {
            // No session to settle yet: read the profile again.
            invitationWaitRef.current = false
            setDiscoveryEpoch((epoch) => epoch + 1)
            return
          }
          const session = sessionRef.current
          if (!session) return
          void settle(session, undefined, "keep-current")
        }}
        onContinueCurrent={() => {
          // Abandoning the failed invitation drops its stored token so later
          // navigation through an ungated route never unexpectedly replays it.
          invitationWaitRef.current = false
          clearPendingInvitation()
          setHasPendingInvitation(false)
          setError(null)
          setPhase("pass")
        }}
        onSignInAsOwner={() => {
          setError(null)
          const prompt = officialPromptRef.current
          const deployment = deploymentRef.current
          if (prompt) setView(prompt.view)
          else if (deployment) setView({ kind: "sign-in", deployment, canContinueOffline: true })
        }}
        onManageProfiles={() => setProfilesOpen(true)}
        onRedeem={(token) =>
          void withSession((deployment, session, scope) =>
            (deps.redeem ?? redeemInvitation)(deployment, session, token, scope)
          )
        }
        onClaim={(input) =>
          void withSession((deployment, session, scope) =>
            (deps.claim ?? claimDeployment)(deployment, session, input, scope)
          )
        }
        onSignOut={() =>
          void (async () => {
            setError(null)
            setBusy(true)
            try {
              // Announces its own outcome, step by step (`use-cloud-sign-out.ts`).
              await runSignOut(localAccountId)
            } finally {
              sessionRef.current = null
              setPersonName(null)
              setBusy(false)
              // Show what the profile now is rather than what the sign-out
              // hoped: signed out asks for a sign-in, a sign-out that changed
              // nothing settles the kept session again.
              setDiscoveryEpoch((epoch) => epoch + 1)
            }
          })()
        }
      />
      <AccountManageDialog open={profilesOpen} onOpenChange={setProfilesOpen} />
    </>
  )
}

export default CloudSignInGate
