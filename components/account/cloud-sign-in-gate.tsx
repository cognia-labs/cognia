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
import { getWindowRole, isSecondaryOverlayRole } from "@/lib/platform/window-role"
import { detectHostProfile, type HostProfile } from "@/lib/platform/capabilities"
import { platformSignInDrivers } from "@/lib/logto/platform-drivers"
import { LogtoSignInCancelled } from "@/lib/logto/capacitor-drivers"
import {
  signOutFromLogto,
  signOutRevocationWarning,
  type LogtoSignOutRevocationWarning,
} from "@/lib/logto/app-session"
import { tryOpenUrl } from "@/lib/native/opener"
import { CollabError, type CollabAccountMembership } from "@/lib/collab/client"
import {
  readCloudSessionState,
  sessionMatchesDeployment,
  type CloudSessionState,
} from "@/lib/identity/cloud-session"
import { readLogtoIdentity } from "@/lib/identity/logto-claims"
import { completeSignOut } from "@/lib/identity/complete-sign-in"
import { UserBindingError } from "@/lib/identity/user-binding"
import { configureHostDeployment } from "@/lib/identity/host-person"
import { authConfigIssuerKind } from "@/lib/tauri/companion-auth"
import {
  discoverDeployment,
  type DeploymentDiscovery,
  type ReadyDeployment,
} from "@/lib/identity/deployment-discovery"
import { subscribeDeploymentSource } from "@/lib/identity/deployment-source"
import {
  recordOfficialPromptDecision,
  shouldOfferOfficialSignIn,
  shouldShowRecoveryNotice,
} from "@/lib/identity/official-sign-in-prompt"
import { signInToOfficialAccount } from "@/lib/identity/personal-sign-in"
import { latestRecoveryNotice } from "@/lib/identity/official-account-access"
import { fetchOfficialAccountConfig } from "@/lib/identity/official-account-config"
import { isOfficialIssuer } from "@/lib/identity/official-deployment"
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

import { type LogtoDrivers, type LogtoSession, type OidcIssuerKind } from "@/lib/logto/client"
import type { SocialProvider } from "@/lib/identity/deployment-discovery"
import type { OfficialDeployment, OfficialSocialProvider } from "@/lib/identity/official-deployment"

import { CloudSignInScreen, type CloudSignInView } from "./cloud-sign-in-screen"

export const CLOUD_OFFLINE_KEY_PREFIX = "cognia.cloud-sign-in.offline"
const UNGATED_PATHS = ["/logto/callback", "/invite", "/pair", "/onboarding"]

export interface CloudSignOutOutcome {
  endSessionUrl?: string | null
  endSessionOpened?: boolean
  revocationWarning?: LogtoSignOutRevocationWarning | null
}

export interface CloudSignInGateDeps {
  discover?: () => Promise<DeploymentDiscovery>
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
  signOut?: (localAccountId: string) => Promise<CloudSignOutOutcome | void>
  /** Point the desktop host at the deployment. Defaults to the Tauri command. */
  configureHost?: typeof configureHostDeployment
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

async function defaultSignOut(localAccountId: string): Promise<CloudSignOutOutcome> {
  const report = await signOutFromLogto({
    localAccountId,
    afterClear: (context) => completeSignOut({ localAccountId, ...context }),
  })
  const endSessionUrl = report.endSessionUrl ?? null
  const endSessionOpened = endSessionUrl ? await tryOpenUrl(endSessionUrl) : true
  return {
    endSessionUrl,
    endSessionOpened,
    revocationWarning: signOutRevocationWarning(report),
  }
}

export function CloudSignInGate({ children, deps = {} }: CloudSignInGateProps) {
  const t = useTranslations("account.cloud")
  const routerPathname = usePathname()
  const pathname = deps.pathname ?? routerPathname
  const loaded = useAccountStore((state) => state.loaded)
  const locked = useAccountStore((state) => state.locked)
  const unlockedAccountId = useAccountStore((state) => state.unlockedAccountId)
  const activeAccountId = useAccountStore((state) => state.activeAccountId)
  const localAccountId = unlockedAccountId ?? activeAccountId

  const [phase, setPhase] = useState<"checking" | "pass" | "screen">("checking")
  // Settings asked for the screen: shown even where the gate is skipped.
  const [requested, setRequested] = useState(false)
  const [view, setView] = useState<CloudSignInView>({ kind: "checking" })
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [personName, setPersonName] = useState<string | null>(null)
  // Bumped when the profile chooses or forgets a deployment in Settings, so
  // the decision runs again against the new host without a reload.
  const [discoveryEpoch, setDiscoveryEpoch] = useState(0)
  const deploymentRef = useRef<ReadyDeployment | null>(null)
  const officialRef = useRef<OfficialDeployment | null>(null)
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

  // The E2E build walks past the gate, except in the lane that exists to test
  // it: `NEXT_PUBLIC_E2E_CLOUD_GATE=1` keeps the gate live under E2E.
  const ungated =
    isDevLocalAccountEnabled() ||
    (process.env.NEXT_PUBLIC_E2E === "1" && process.env.NEXT_PUBLIC_E2E_CLOUD_GATE !== "1") ||
    // Feishu web entries handle Feishu SSO themselves before navigating into
    // paired host / team surfaces, so cloud sign-in must not intercept them (F02).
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
      if (cause instanceof UserBindingError && cause.code === "already-bound-to-another-user") {
        return t("error.profileBoundToAnother", {
          name: cause.existing?.displayName ?? cause.existing?.userId ?? "",
        })
      }
      if (cause instanceof LogtoSignInCancelled) return ""
      if (cause instanceof CloudSignInError) {
        if (cause.code === "cancelled") return ""
        if (cause.code === "reauth-required") return t("error.reauthRequired")
        if (cause.code === "no-collaboration-service") return t("error.noCollaborationService")
      }
      // F06: a targeted invitation names somebody else's verified email.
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
     * offered a retry (F18).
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
          const discovery = await (
            depsRef.current.discover ?? (() => discoverDeployment({ localAccountId }))
          )()
          if (cancelled) return
          const hasPendingInvite = Boolean(readPendingInvitation())
          if (discovery.status === "none") {
            deploymentRef.current = null
            officialRef.current = null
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
            document.addEventListener("visibilitychange", resume)
            // An organization invitation belongs to a self-hosted deployment,
            // never the personal official account: explain instead of silently
            // dropping the user back onto `/` with a stranded token (F18/F41).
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
            if (!shouldOfferOfficialSignIn(localAccountId)) {
              setPhase("pass")
              return
            }
            await offerOfficial({ kind: "official", deployment: discovery.deployment })
            return
          }
          officialRef.current = null
          if (discovery.status === "unavailable") {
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
      officialPromptRef.current = null
    }
  }, [loaded, locked, localAccountId, ungated, discoveryEpoch, offerOfficial])

  const driversFor = useCallback(
    (issuerKind: OidcIssuerKind) => {
      deepLinkWait.current?.abort()
      const controller = new AbortController()
      deepLinkWait.current = controller
      return platformSignInDrivers({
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
    },
    [deps.profile, deps.isCapacitor]
  )

  const endCodeWait = () => {
    codeResolver.current = null
    codeRejecter.current = null
    deepLinkWait.current?.abort()
    deepLinkWait.current = null
    activeDriversRef.current = null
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

  const runSignIn = async (method: CloudSignInMethod) => {
    const deployment = deploymentRef.current
    if (!deployment || !localAccountId) return
    setError(null)
    setBusy(true)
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
      assertCurrent()
      setBusy(false)
      await settle(session, assertCurrent)
    } catch (cause) {
      // The web popup was reserved inside the click; a sign-in that failed
      // before opening it must not leave a blank window behind.
      drivers.abandon?.()
      setBusy(false)
      // A cancel is the person's own choice, not a failure to report.
      const message = explain(cause)
      setError(message || null)
      setView({ kind: "sign-in", deployment, canContinueOffline: true })
    } finally {
      endCodeWait()
    }
  }

  const runOfficialSignIn = async (provider: OfficialSocialProvider | "passkey") => {
    const prompt = officialPromptRef.current
    if (!prompt || !localAccountId) return
    const { deployment } = prompt.view
    setError(null)
    setBusy(true)
    const { drivers, redirectUri, clientKind } = driversFor(deployment.issuerKind)
    activeDriversRef.current = drivers
    setView({ kind: "signing-in", canContinueOffline: true })
    try {
      const assertCurrent = captureAccountScope(localAccountId)
      await (deps.signInOfficial ?? signInToOfficialAccount)(
        deployment,
        drivers,
        { redirectUri, clientKind, socialProvider: provider },
        { localAccountId, assertCurrent }
      )
      if (activeDriversRef.current !== drivers) return
      assertCurrent()
      recordOfficialPromptDecision(localAccountId, "signed-in")
      if (provider === "passkey") toast.success(t("official.recovered"))
      setBusy(false)
      setPhase("pass")
    } catch (cause) {
      if (activeDriversRef.current !== drivers) return
      drivers.abandon?.()
      setBusy(false)
      const message = explain(cause)
      setError(message || null)
      setView(prompt.view)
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

  return (
    <CloudSignInScreen
      view={view}
      error={error}
      busy={busy}
      personName={personName}
      onSocial={(provider: SocialProvider) =>
        void runSignIn({ kind: "social", directSignIn: provider.directSignIn })
      }
      onOfficialProvider={(provider) => void runOfficialSignIn(provider)}
      onLogto={() => void runSignIn({ kind: "logto" })}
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
        const session = sessionRef.current
        if (!session) return
        setError(null)
        void settle(session, undefined, "keep-current")
      }}
      onContinueCurrent={() => {
        // Abandoning the failed invitation drops its stored token so later
        // navigation through an ungated route never unexpectedly replays it.
        clearPendingInvitation()
        setError(null)
        setPhase("pass")
      }}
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
        void act(async () => {
          const outcome = await (deps.signOut ?? defaultSignOut)(localAccountId)
          sessionRef.current = null
          setPersonName(null)
          const deployment = deploymentRef.current
          if (deployment) setView({ kind: "sign-in", deployment, canContinueOffline: true })
          if (outcome?.revocationWarning === "failed") {
            setError(t("signOutWarning.revocationFailed"))
          } else if (outcome?.revocationWarning === "unsupported") {
            setError(t("signOutWarning.revocationUnsupported"))
          } else if (outcome?.endSessionUrl && outcome.endSessionOpened === false) {
            setError(t("signOutWarning.endSessionBlocked"))
          }
        })
      }
    />
  )
}

export default CloudSignInGate
