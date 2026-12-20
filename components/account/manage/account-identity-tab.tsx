"use client"

/**
 * The Identity tab of the account manager: who this profile is on the shared
 * deployment, which organization it works in, and the organizations it could
 * switch to. ADR-0149 section 9.
 *
 * Reads the same cloud session state the settings card reads, and switches
 * organizations through the same `adoptOrganization` the sign-in gate uses,
 * so there is one way to change standing and it is tested once.
 *
 * # The official account
 *
 * When discovery offers the official Cognia account (ADR-0215 §2) the tab is
 * personal: the person, the sign-ins the issuer linked to them, the session,
 * and the account's deletion. There is no organization. "Sign in" asks the
 * gate for its screen (`sign-in-request.ts`) instead of reloading, and the
 * deployment card below names a self-hosted gateway that would replace it.
 */

import { useCallback, useEffect, useRef, useState, type MouseEvent } from "react"
import { useTranslations } from "next-intl"
import { CloudIcon, LogInIcon, LogOutIcon } from "lucide-react"
import { toast } from "sonner"

import { useConfirmDialog } from "@/components/shared/confirm-dialog"
import { Surface } from "@/components/surface/surface"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { type CollabAccountMembership } from "@/lib/collab/client"
import { sessionMatchesDeployment, type CloudSessionState } from "@/lib/identity/cloud-session"
import type { CloudSignOutOutcome } from "@/lib/identity/cloud-sign-out"
import { type DeploymentDiscovery } from "@/lib/identity/deployment-discovery"
import {
  HostLinkRetryRefused,
  readHostLink,
  retryHostLink,
  type HostLinkDeps,
  type HostLinkState,
} from "@/lib/identity/host-link"
import { subscribeDeploymentSource } from "@/lib/identity/deployment-source"
import type { OfficialLinkedIdentitiesState } from "@/lib/identity/official-linked-identities"
import { issuerIdentities } from "@/lib/identity/issuer-identities"
import { isOfficialIssuer } from "@/lib/identity/official-deployment"
import { externalProviderFor } from "@/lib/identity/link-signed-in-identities"
import {
  loadOrgSwitchSnapshot,
  switchOrganization,
  type OrgSwitchDeps,
  type OrgSwitchSnapshot,
} from "@/lib/identity/org-switch"
import { requestCloudSignIn } from "@/lib/identity/sign-in-request"
import { useCloudSignOut } from "@/hooks/account/use-cloud-sign-out"
import { forgetOfflineChoice } from "@/components/account/cloud-sign-in-gate"
import { CloudDeploymentCard } from "@/components/settings/companion/cloud-deployment-card"
import { OfficialAccountAccess } from "@/components/account/manage/official-account-access"
import { OfficialAccountDeletion } from "@/components/account/manage/official-account-deletion"
import { OfficialLinkedIdentities } from "@/components/account/manage/official-linked-identities"
import { AccountSyncSection } from "@/components/account/sync/account-sync-section"
import { useAccountStore } from "@/stores/account/account-store"

import type { LocalAccountRecord } from "@/lib/accounts/account-types"

export interface AccountIdentityTabDeps extends OrgSwitchDeps {
  /** Defaults to `signOutOfCloud`; the outcome is announced by `useCloudSignOut`. */
  signOut?: (localAccountId: string) => Promise<CloudSignOutOutcome>
  /** Opens the issuer's logout page. Defaults to the platform opener. */
  openUrl?: (url: string) => Promise<boolean>
  reload?: () => void
  /** Ask the gate for its sign-in screen. Defaults to the request bus. */
  requestSignIn?: (localAccountId: string) => void
  /** The desktop host's record of the signed-in person. */
  hostLink?: HostLinkDeps
}

export interface AccountIdentityTabProps {
  account: LocalAccountRecord
  deps?: AccountIdentityTabDeps
}

export function AccountIdentityTab({ account, deps = {} }: AccountIdentityTabProps) {
  const t = useTranslations("account.identity")
  const tProvider = useTranslations("account.cloud.provider")
  // The gate serves one profile; it answers sign-in requests for that one only.
  const servedAccountId = useAccountStore(
    (store) => store.unlockedAccountId ?? store.activeAccountId
  )
  const [state, setState] = useState<CloudSessionState | null>(null)
  const [methodRevision, setMethodRevision] = useState(0)
  const onMethodsChanged = useCallback(() => setMethodRevision((value) => value + 1), [])
  const [linkedState, setLinkedState] = useState<OfficialLinkedIdentitiesState | null>(null)
  const pendingLoad = useRef<Promise<OrgSwitchSnapshot> | null>(null)
  const [discovery, setDiscovery] = useState<DeploymentDiscovery | null>(null)
  const [memberships, setMemberships] = useState<CollabAccountMembership[] | null>(null)
  const [membershipsError, setMembershipsError] = useState<string | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const isServedProfile = !servedAccountId || account.id === servedAccountId
  const depsRef = useRef(deps)
  const snapshotRef = useRef<OrgSwitchSnapshot | null>(null)
  useEffect(() => {
    depsRef.current = deps
  })
  const runSignOut = useCloudSignOut({
    ...(deps.signOut ? { signOut: deps.signOut } : {}),
    ...(deps.openUrl ? { openUrl: deps.openUrl } : {}),
  })
  const { confirm, dialog: confirmDialog } = useConfirmDialog()
  const [hostLink, setHostLink] = useState<{ userId: string; state: HostLinkState } | null>(null)
  const [hostLinkBusy, setHostLinkBusy] = useState(false)
  const activeUserId = state?.status === "active" && isServedProfile ? state.identity.userId : null

  // The desktop host's record follows the signed-in person. Read per person,
  // and a stale answer for a previous person is dropped.
  useEffect(() => {
    if (!activeUserId) return
    let cancelled = false
    void readHostLink(account.id, activeUserId, depsRef.current.hostLink).then((next) => {
      if (!cancelled) setHostLink({ userId: activeUserId, state: next })
    })
    return () => {
      cancelled = true
    }
  }, [account.id, activeUserId])

  const load = useCallback(async () => {
    const request = loadOrgSwitchSnapshot(account.id, depsRef.current)
    pendingLoad.current = request
    setLoadError(null)
    try {
      const snapshot = await request
      if (request !== pendingLoad.current) return
      const previous = snapshotRef.current?.state
      if (
        previous?.status !== "active" ||
        snapshot.state.status !== "active" ||
        previous.session !== snapshot.state.session
      )
        setLinkedState(null)
      snapshotRef.current = snapshot
      setState(snapshot.state)
      setDiscovery(snapshot.discovery)
      setMemberships(snapshot.memberships)
      setMembershipsError(snapshot.membershipsError)
    } catch (cause) {
      if (request !== pendingLoad.current) return
      setLoadError(cause instanceof Error ? cause.message : String(cause))
    }
  }, [account.id])

  useEffect(() => {
    queueMicrotask(() => void load())
    const unsubscribe = subscribeDeploymentSource(() => void load())
    return () => {
      unsubscribe()
      pendingLoad.current = null
    }
  }, [load])

  const retryHost = async () => {
    if (!activeUserId) return
    setHostLinkBusy(true)
    try {
      const next = await retryHostLink(account.id, activeUserId, depsRef.current.hostLink)
      setHostLink({ userId: activeUserId, state: next })
    } catch (cause) {
      toast.error(
        cause instanceof HostLinkRetryRefused
          ? t("hostLink.retryRefused")
          : t("hostLink.retryFailed", {
              message: cause instanceof Error ? cause.message : String(cause),
            })
      )
      await load()
    } finally {
      setHostLinkBusy(false)
    }
  }

  const switchTo = async (membership: CollabAccountMembership) => {
    if (!isServedProfile) {
      toast.error(t("signInOtherProfile"))
      return
    }
    const snapshot = snapshotRef.current
    if (snapshot?.state.status !== "active" || snapshot.discovery.status !== "ready") return
    setBusy(true)
    try {
      await switchOrganization(snapshot, membership, account.id, {
        ...depsRef.current,
        servedAccountId: () => servedAccountId ?? account.id,
      })
      toast.success(t("switched", { org: membership.orgName }))
      await load()
    } catch (cause) {
      toast.error(
        t("switchFailed", { message: cause instanceof Error ? cause.message : String(cause) })
      )
    } finally {
      setBusy(false)
    }
  }

  const signOut = async (event: MouseEvent<HTMLButtonElement>) => {
    if (!isServedProfile) {
      toast.error(t("signInOtherProfile"))
      return
    }
    const trigger = event.currentTarget
    const confirmed = await confirm({
      title: t("signOutConfirm.title"),
      description: t("signOutConfirm.changes"),
      details: (
        <p className="text-muted-foreground" data-testid="account-identity-sign-out-keeps">
          {t("signOutConfirm.keeps")}
        </p>
      ),
      confirmLabel: t("signOutConfirm.confirm"),
      destructive: true,
      restoreFocus: () => trigger,
      testid: "account-identity-sign-out-dialog",
    })
    if (!confirmed) return
    setBusy(true)
    try {
      // The outcome (complete, partial, failed, superseded) is announced by the
      // hook. Whatever it was, the tab shows what the profile now reads.
      await runSignOut(account.id)
    } finally {
      await load()
      setBusy(false)
    }
  }

  const signIn = () => {
    if (!isServedProfile) {
      toast.error(t("signInOtherProfile"))
      return
    }
    forgetOfflineChoice(account.id)
    ;(depsRef.current.requestSignIn ?? requestCloudSignIn)(account.id)
  }

  if (loadError) {
    return (
      <div className="flex flex-col gap-2" role="alert" data-testid="account-identity-load-error">
        <p className="text-xs text-destructive">{t("loadFailed", { message: loadError })}</p>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="self-start"
          onClick={() => void load()}
          data-testid="account-identity-retry"
        >
          {t("retry")}
        </Button>
      </div>
    )
  }

  if (!state || !discovery) {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
        <Spinner className="size-4" />
        {t("loading")}
      </div>
    )
  }

  const currentOrgId = state.status === "active" ? state.identity.orgId : undefined
  const official = discovery.status === "official" ? discovery.deployment : null
  const readyMatchesSession =
    discovery.status === "ready" ? sessionMatchesDeployment(state, discovery) : true
  // A session another issuer minted (a deployment since forgotten) is not the
  // official account: no linked sign-ins, and no deletion sent its token.
  const officialSession =
    official && state.status === "active" && isOfficialIssuer(state.session.issuer, official)
      ? state.session
      : null
  const foreignActiveSession =
    state.status === "active" &&
    ((official !== null && officialSession === null) ||
      (discovery.status === "ready" && !readyMatchesSession))
  const canSignOut =
    state.status === "active" || state.status === "offline" || state.status === "error"
  const canSignIn =
    (discovery.status === "ready" || official !== null) &&
    (state.status === "signed-out" ||
      state.status === "reauth-required" ||
      state.status === "error" ||
      foreignActiveSession)
  const linked = linkedState
    ? linkedState.identities.map(({ providerId }) => providerId)
    : officialSession
      ? issuerIdentities(officialSession).map((identity) => {
          const provider = externalProviderFor(identity.provider) ?? identity.provider
          return provider === "lark" ? "feishu" : provider
        })
      : []

  return (
    <div
      className="flex flex-col gap-4"
      data-testid="account-identity-tab"
      data-status={state.status}
    >
      <div>
        <h3 className="flex items-center gap-2 text-sm font-medium">
          <CloudIcon className="size-4" aria-hidden />
          {official ? t("officialTitle") : t("title")}
        </h3>
        <p className="text-xs text-muted-foreground">
          {official ? t("officialDescription") : t("description")}
        </p>
      </div>

      {official ? (
        <Surface
          className="flex flex-col gap-1 rounded-md border border-dashed bg-muted/30 px-3 py-2 text-[11px] text-muted-foreground"
          data-testid="account-identity-layer-guide"
        >
          <p>{t("layerGuide.local")}</p>
          <p>{t("layerGuide.cloud")}</p>
          <p>{t("layerGuide.sync")}</p>
          {officialSession && <p>{t("layerGuide.session")}</p>}
        </Surface>
      ) : null}

      {state.status === "active" ? (
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
          <dt className="text-muted-foreground">{t("person")}</dt>
          <dd className="truncate" data-testid="account-identity-person">
            {state.identity.displayName ?? state.identity.email ?? state.identity.userId}
          </dd>
          {officialSession ? (
            <>
              <dt className="text-muted-foreground">{t("linked")}</dt>
              <dd className="text-xs" data-testid="account-identity-linked">
                {linked.length > 0
                  ? linked
                      .map((label) => (tProvider.has(label) ? tProvider(label) : label))
                      .join(", ")
                  : t("linkedNone")}
              </dd>
            </>
          ) : official ? null : (
            <>
              <dt className="text-muted-foreground">{t("organization")}</dt>
              <dd className="truncate font-mono text-xs" data-testid="account-identity-org">
                {memberships?.find((row) => row.orgId === currentOrgId)?.orgName ??
                  currentOrgId ??
                  t("membershipsEmpty")}
              </dd>
            </>
          )}
          {state.identity.orgRole ? (
            <>
              <dt className="text-muted-foreground">{t("role")}</dt>
              <dd className="text-xs">{t(`roleName.${state.identity.orgRole}`)}</dd>
            </>
          ) : null}
          <dt className="text-muted-foreground">{t("session")}</dt>
          <dd className="text-xs">
            <Badge variant="secondary">{t("state.active")}</Badge>{" "}
            {state.session.expiresAt
              ? t("sessionExpires", { date: new Date(state.session.expiresAt).toLocaleString() })
              : t("sessionUnknownExpiry")}
          </dd>
          {hostLink &&
          hostLink.userId === state.identity.userId &&
          hostLink.state !== "not-applicable" ? (
            <>
              <dt className="text-muted-foreground">{t("hostLink.label")}</dt>
              <dd
                className="flex flex-wrap items-center gap-2 text-xs"
                data-testid="account-identity-host-link"
                data-state={hostLink.state}
              >
                <span role="status">{t(`hostLink.${hostLink.state}`)}</span>
                {hostLink.state !== "connected" ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-6 px-2 text-xs"
                    disabled={hostLinkBusy || busy}
                    onClick={() => void retryHost()}
                    data-testid="account-identity-host-link-retry"
                  >
                    {hostLinkBusy ? t("hostLink.retrying") : t("hostLink.retry")}
                  </Button>
                ) : null}
              </dd>
            </>
          ) : null}
        </dl>
      ) : (
        <p className="text-sm text-muted-foreground" data-testid="account-identity-signed-out">
          {state.status === "signed-out" ? t("signedOut") : t(`state.${state.status}`)}
        </p>
      )}

      {!isServedProfile ? (
        <p className="text-xs text-muted-foreground" data-testid="account-identity-inactive-notice">
          {t("signInOtherProfile")}
        </p>
      ) : null}

      {foreignActiveSession ? (
        <p className="text-xs text-muted-foreground" data-testid="account-identity-foreign-session">
          {t("foreignSession")}
        </p>
      ) : null}

      {state.status === "active" && !official && readyMatchesSession ? (
        <section className="flex flex-col gap-2">
          <h4 className="text-xs font-medium text-muted-foreground">{t("memberships")}</h4>
          {membershipsError ? (
            <p role="alert" className="text-xs text-destructive">
              {t("membershipsFailed", { message: membershipsError })}
            </p>
          ) : memberships === null ? (
            discovery.status === "ready" && discovery.collaborationServiceUrl ? (
              <p className="text-xs text-muted-foreground">{t("membershipsLoading")}</p>
            ) : (
              <p className="text-xs text-muted-foreground">{t("noDeployment")}</p>
            )
          ) : memberships.length === 0 ? (
            <p className="text-xs text-muted-foreground">{t("membershipsEmpty")}</p>
          ) : (
            <ul className="flex flex-col gap-1">
              {memberships.map((membership) => {
                const current = membership.orgId === currentOrgId
                return (
                  <li
                    key={membership.orgId}
                    className="flex items-center gap-2 text-sm"
                    data-testid={`account-identity-membership-${membership.orgId}`}
                  >
                    <span className="min-w-0 flex-1 truncate">{membership.orgName}</span>
                    {current ? (
                      <Badge variant="secondary">{t("current")}</Badge>
                    ) : (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={busy || !isServedProfile}
                        title={!isServedProfile ? t("signInOtherProfile") : undefined}
                        onClick={() => void switchTo(membership)}
                        data-testid={`account-identity-switch-${membership.orgId}`}
                      >
                        {busy ? t("switching") : t("switch")}
                      </Button>
                    )}
                  </li>
                )
              })}
            </ul>
          )}
        </section>
      ) : null}

      <div className="flex flex-wrap gap-2">
        {canSignIn ? (
          <Button
            type="button"
            size="sm"
            onClick={signIn}
            disabled={busy || !isServedProfile}
            title={!isServedProfile ? t("signInOtherProfile") : undefined}
            data-testid="account-identity-sign-in"
          >
            <LogInIcon data-icon="inline-start" />
            {t("signIn")}
          </Button>
        ) : null}
        {canSignOut ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy || !isServedProfile}
            title={!isServedProfile ? t("signInOtherProfile") : undefined}
            onClick={(event) => void signOut(event)}
            data-testid="account-identity-sign-out"
          >
            <LogOutIcon data-icon="inline-start" />
            {t("signOut")}
          </Button>
        ) : null}
      </div>

      {isServedProfile && official && officialSession ? (
        <>
          <OfficialAccountAccess
            key={[
              account.id,
              official.issuer,
              state.status === "active" ? state.identity.userId : "",
            ].join("|")}
            deployment={official}
            session={officialSession}
            localAccountId={account.id}
            onMethodsChanged={onMethodsChanged}
          />
          <OfficialLinkedIdentities
            key={methodRevision}
            deployment={official}
            session={officialSession}
            localAccountId={account.id}
            onLoaded={setLinkedState}
            onChanged={setLinkedState}
          />
        </>
      ) : null}

      {isServedProfile && official && officialSession && state.status === "active" ? (
        <AccountSyncSection
          account={state.identity.email ?? state.identity.displayName ?? state.identity.userId}
        />
      ) : null}

      {isServedProfile && official && officialSession ? (
        <OfficialAccountDeletion
          deployment={official}
          session={officialSession}
          localAccountId={account.id}
        />
      ) : null}

      {isServedProfile ? (
        // Naming, changing, or forgetting a self-hosted gateway lives right
        // here for all discovery states so mobile (/me/cloud-account), web, and
        // desktop users can switch between Official and Self-Hosted without
        // hunting another settings page.
        <section className="flex flex-col gap-2" data-testid="account-identity-deployment">
          <h4 className="text-xs font-medium text-muted-foreground">
            {official
              ? t("selfHosted")
              : discovery.status === "ready"
                ? t("deploymentSection")
                : t("noDeployment")}
          </h4>
          <CloudDeploymentCard
            key={account.id}
            frame="plain"
            manageConnectionOnly
            deps={{ localAccountId: account.id }}
          />
        </section>
      ) : null}
      {confirmDialog}
    </div>
  )
}

export default AccountIdentityTab
