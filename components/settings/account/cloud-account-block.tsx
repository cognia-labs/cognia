"use client"

/**
 * The account overview's Cognia cloud account block: which deployment this
 * profile signs in to, who it is signed in as there, and which organization it
 * works in. A summary with one way in and one way to the object's own page;
 * the account manager's Identity tab (`account-identity-tab.tsx`) owns every
 * change.
 *
 * # Why this is not the subscription credential
 *
 * The overview used to build its "Plan & session" block from the Anthropic
 * subscription credential, so a profile with no model subscription read as
 * "not signed in" whatever its cloud standing, and "Connect" routed to the
 * subscription page, which an unpaired browser cannot use. The cloud account
 * is read here from the cloud identity itself: `readCloudSessionState` and
 * `discoverDeployment`, through the same `loadOrgSwitchSnapshot` the Identity
 * tab and the sidebar's organization menu read, so the three agree.
 *
 * # States the block keeps apart
 *
 * Checking, signed in, signed out, signed in elsewhere (a session minted by a
 * deployment the profile no longer uses, `sessionMatchesDeployment`), needs
 * renewing, offline and a service error are each named. Offline keeps the last
 * known person from the profile's binding and says cloud actions are paused;
 * it never asks for a sign-in the refresh token can still answer. "No
 * organization chosen" is a signed-in state, never a stand-in for signed out.
 *
 * # Signing in
 *
 * The official account's screen belongs to the cloud sign-in gate, which this
 * asks for through `requestCloudSignIn` (the gate answers for the profile it
 * serves). A self-hosted deployment, or none at all, goes to the Identity tab,
 * where the deployment card names or changes the gateway.
 *
 * # Profile switches
 *
 * A reading is kept with the profile it was taken for and drawn only while
 * that profile is the one served, so a switch shows "checking" rather than
 * the previous profile's person or organization. A read that finishes after
 * a newer one started, or after the profile changed, is dropped.
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { CloudIcon, LogInIcon } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { SettingsBlock } from "@/components/settings/common/settings-block"
import { subscribeAccountScopeChanged } from "@/lib/accounts/active-account-id"
import { getOrg } from "@/lib/db/identity"
import { sessionMatchesDeployment, type CloudSessionState } from "@/lib/identity/cloud-session"
import type { DeploymentDiscovery } from "@/lib/identity/deployment-discovery"
import { subscribeDeploymentSource } from "@/lib/identity/deployment-source"
import { loadOrgSwitchSnapshot, type OrgSwitchSnapshot } from "@/lib/identity/org-switch"
import { requestCloudSignIn } from "@/lib/identity/sign-in-request"
import { UserBindingRegistry } from "@/lib/identity/user-binding"
import { cn } from "@/lib/utils"

import type { UserBindingRow } from "@/lib/accounts/account-db"

export interface CloudAccountBlockDeps {
  loadSnapshot?: (localAccountId: string) => Promise<OrgSwitchSnapshot>
  readLastKnown?: (
    localAccountId: string,
    state: CloudSessionState
  ) => Promise<UserBindingRow | null>
  readOrgName?: (orgId: string) => Promise<string | null>
  requestSignIn?: (localAccountId: string) => void
}

export interface CloudAccountBlockProps {
  /** The profile the runtime serves. The block reads and acts for it only. */
  localAccountId: string | null
  /** Open this profile's cloud identity page (the manager's Identity tab). */
  onOpenIdentity: () => void
  /** Optional seam for Storybook and tests. Production omits this. */
  deps?: CloudAccountBlockDeps
}

/** Where this profile stands with its cloud deployment, in one word. */
export type CloudStanding =
  "signed-in" | "signed-out" | "reauth" | "offline" | "error" | "other-deployment"

interface CloudReading {
  /** The profile this reading was taken for. */
  localAccountId: string
  snapshot: OrgSwitchSnapshot
  /** The profile's binding, read when the session itself cannot name the person. */
  lastKnown: UserBindingRow | null
  /** The organization's name, when one is bound and a name is known. */
  orgName: string | null
}

function normalizeIssuer(issuer: string): string {
  return issuer.trim().replace(/\/+$/, "")
}

/** Does the session belong to the deployment this profile uses now? */
function matchesDiscovery(state: CloudSessionState, discovery: DeploymentDiscovery): boolean {
  if (discovery.status === "ready") return sessionMatchesDeployment(state, discovery)
  if (discovery.status === "official") {
    return sessionMatchesDeployment(state, {
      config: { oidc: { issuer: discovery.deployment.issuer } },
    })
  }
  // No deployment to compare against: the Identity tab shows such a session
  // as it is, and so does this.
  return true
}

export function cloudStandingOf(snapshot: OrgSwitchSnapshot): CloudStanding {
  const { state, discovery } = snapshot
  if (state.status !== "signed-out" && !matchesDiscovery(state, discovery)) {
    return "other-deployment"
  }
  switch (state.status) {
    case "active":
      return "signed-in"
    case "signed-out":
      return "signed-out"
    case "reauth-required":
      return "reauth"
    case "offline":
      return "offline"
    case "error":
      return "error"
  }
}

/** The binding names the same issuer the lapsed or unreachable session did. */
function bindingMatchesSession(
  binding: UserBindingRow | null,
  state: CloudSessionState
): UserBindingRow | null {
  if (!binding || state.status === "active" || state.status === "signed-out") return null
  const issuer = state.sessionMetadata?.issuer
  if (!issuer) return null
  return normalizeIssuer(binding.logtoIssuer) === normalizeIssuer(issuer) ? binding : null
}

async function readLastKnown(
  localAccountId: string,
  state: CloudSessionState
): Promise<UserBindingRow | null> {
  if (state.status === "active" || state.status === "signed-out") return null
  try {
    return bindingMatchesSession(await new UserBindingRegistry().get(localAccountId), state)
  } catch {
    // The person is decoration on a state that is already known; a registry
    // that cannot be read leaves the state standing without a name.
    return null
  }
}

async function resolveOrgName(
  snapshot: OrgSwitchSnapshot,
  orgId: string | undefined
): Promise<string | null> {
  if (!orgId) return null
  const membership = snapshot.memberships?.find((row) => row.orgId === orgId)
  if (membership) return membership.orgName
  try {
    // The local projection still names the org offline (ADR-0149 §6).
    return (await getOrg(orgId))?.displayName ?? null
  } catch {
    return null
  }
}

function hostOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).host
  } catch {
    return baseUrl
  }
}

export function CloudAccountBlock({
  localAccountId,
  onOpenIdentity,
  deps = {},
}: CloudAccountBlockProps) {
  const t = useTranslations("settings.account.cloud")
  const [reading, setReading] = useState<CloudReading | null>(null)
  const [failure, setFailure] = useState<{ localAccountId: string; message: string } | null>(null)
  const requestRef = useRef(0)
  const servedRef = useRef(localAccountId)
  const depsRef = useRef(deps)
  useEffect(() => {
    servedRef.current = localAccountId
    depsRef.current = deps
  })

  const load = useCallback(async () => {
    if (!localAccountId) return
    const requestedFor = localAccountId
    const request = ++requestRef.current
    // An answer is kept only when it is still the newest request and the
    // profile it was taken for is still the one served.
    const current = () => request === requestRef.current && servedRef.current === requestedFor
    try {
      const snapshot = await (depsRef.current.loadSnapshot ?? loadOrgSwitchSnapshot)(requestedFor)
      const lastKnown = await (depsRef.current.readLastKnown ?? readLastKnown)(
        requestedFor,
        snapshot.state
      )
      const orgId =
        snapshot.state.status === "active" ? snapshot.state.identity.orgId : lastKnown?.orgId
      const orgName =
        orgId && depsRef.current.readOrgName
          ? (snapshot.memberships?.find((row) => row.orgId === orgId)?.orgName ??
              (await depsRef.current.readOrgName(orgId))) ||
            null
          : await resolveOrgName(snapshot, orgId)
      if (!current()) return
      setReading({ localAccountId: requestedFor, snapshot, lastKnown, orgName })
      setFailure(null)
    } catch (cause) {
      if (!current()) return
      setFailure({
        localAccountId: requestedFor,
        message: cause instanceof Error ? cause.message : String(cause),
      })
    }
  }, [localAccountId])

  useEffect(() => {
    queueMicrotask(() => void load())
    const reload = () => void load()
    const offDeployment = subscribeDeploymentSource(reload)
    // Sign-in, sign-out, an organization switch and a profile switch all
    // publish on this channel.
    const offScope = subscribeAccountScopeChanged(reload)
    window.addEventListener("online", reload)
    return () => {
      offDeployment()
      offScope()
      window.removeEventListener("online", reload)
      // Whatever is still in flight belongs to a profile or a mount that is gone.
      requestRef.current += 1
    }
  }, [load])

  // Never draw another profile's reading, even for the one render before the
  // new read starts.
  const shown = reading && reading.localAccountId === localAccountId ? reading : null
  const failed = failure && failure.localAccountId === localAccountId ? failure : null

  const manage = (
    <Button
      type="button"
      variant="outline"
      size="sm"
      onClick={onOpenIdentity}
      disabled={!localAccountId}
      data-testid="account-cloud-manage"
    >
      {t("manage")}
    </Button>
  )

  if (failed && !shown) {
    return (
      <SettingsBlock
        icon={<CloudIcon />}
        title={t("title")}
        description={t("description")}
        headingLevel={3}
        testid="account-cloud-block"
        action={manage}
        attributes={{ "data-standing": "failed" }}
      >
        <div className="flex flex-wrap items-center gap-2" role="alert">
          <p className="text-xs text-destructive">{t("loadFailed")}</p>
          <Button
            type="button"
            variant="link"
            size="sm"
            className="h-auto p-0 text-xs"
            onClick={() => void load()}
            data-testid="account-cloud-retry"
          >
            {t("retry")}
          </Button>
        </div>
      </SettingsBlock>
    )
  }

  if (!shown) {
    return (
      <SettingsBlock
        icon={<CloudIcon />}
        title={t("title")}
        description={t("description")}
        headingLevel={3}
        testid="account-cloud-block"
        action={manage}
        attributes={{ "data-standing": "checking" }}
      >
        <p
          className="flex items-center gap-2 text-xs text-muted-foreground"
          role="status"
          data-testid="account-cloud-status"
        >
          <Spinner className="size-3.5" />
          {t("status.checking")}
        </p>
      </SettingsBlock>
    )
  }

  const { snapshot, lastKnown, orgName } = shown
  const { state, discovery } = snapshot
  const standing = cloudStandingOf(snapshot)
  const official = discovery.status === "official"

  const deployment =
    discovery.status === "official"
      ? t("deployment.official")
      : discovery.status === "ready"
        ? t("deployment.selfHosted", { host: hostOf(discovery.baseUrl) })
        : discovery.status === "unavailable"
          ? discovery.baseUrl
            ? t("deployment.unreachable", { host: hostOf(discovery.baseUrl) })
            : t("deployment.unreachableUnknown")
          : t("deployment.none")

  const person =
    standing === "signed-in" && state.status === "active"
      ? {
          name: state.identity.displayName ?? state.identity.email ?? state.identity.userId,
          email: state.identity.displayName ? (state.identity.email ?? null) : null,
          orgId: state.identity.orgId,
          lastKnown: false,
        }
      : lastKnown && standing !== "other-deployment"
        ? {
            name: lastKnown.displayName ?? lastKnown.email ?? lastKnown.userId,
            email: lastKnown.displayName ? (lastKnown.email ?? null) : null,
            orgId: lastKnown.orgId,
            lastKnown: true,
          }
        : null

  const organization = !person
    ? null
    : official
      ? t("organizationPersonal")
      : person.orgId
        ? (orgName ?? person.orgId)
        : t("organizationNone")

  const canSignIn =
    standing === "signed-out" ||
    standing === "reauth" ||
    standing === "error" ||
    standing === "other-deployment"
  const signInLabel =
    standing === "reauth" || standing === "error"
      ? t("signInAgain")
      : discovery.status === "official" || discovery.status === "ready"
        ? t("signIn")
        : t("chooseDeployment")

  const signIn = () => {
    if (!localAccountId) return
    if (discovery.status === "official" || discovery.status === "ready") {
      ;(depsRef.current.requestSignIn ?? requestCloudSignIn)(localAccountId)
      return
    }
    onOpenIdentity()
  }

  const statusText = {
    "signed-in": t("status.signedIn"),
    "signed-out": t("status.signedOut"),
    reauth: t("status.reauth"),
    offline: t("status.offline"),
    error: t("status.error"),
    "other-deployment": t("status.otherDeployment"),
  }[standing]

  const statusDotClass = {
    "signed-in": "bg-emerald-500",
    "signed-out": "bg-muted-foreground/50",
    reauth: "bg-amber-500",
    offline: "bg-sky-500",
    error: "bg-destructive",
    "other-deployment": "bg-amber-500",
  }[standing]

  const statusPillClass = {
    "signed-in": "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
    "signed-out": "border-border/80 bg-muted/40 text-muted-foreground",
    reauth: "border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-300",
    offline: "border-sky-500/30 bg-sky-500/10 text-sky-800 dark:text-sky-300",
    error: "border-destructive/30 bg-destructive/10 text-destructive",
    "other-deployment": "border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-300",
  }[standing]

  const deploymentDotClass =
    discovery.status === "official"
      ? "bg-emerald-500"
      : discovery.status === "ready"
        ? "bg-primary"
        : discovery.status === "unavailable"
          ? "bg-destructive"
          : "bg-muted-foreground/40"

  return (
    <SettingsBlock
      icon={<CloudIcon />}
      title={t("title")}
      description={t("description")}
      headingLevel={3}
      testid="account-cloud-block"
      attributes={{ "data-standing": standing, "data-deployment": discovery.status }}
      action={
        <div className="flex flex-wrap items-center gap-2">
          {canSignIn ? (
            <Button
              type="button"
              size="sm"
              className="gap-1.5"
              onClick={signIn}
              disabled={!localAccountId}
              data-testid="account-cloud-sign-in"
            >
              <LogInIcon className="size-3.5" />
              {signInLabel}
            </Button>
          ) : null}
          {manage}
        </div>
      }
    >
      <dl className="grid grid-cols-[auto_1fr] items-baseline gap-x-4 gap-y-2 text-xs">
        <dt className="text-muted-foreground">{t("deploymentLabel")}</dt>
        <dd className="flex min-w-0 items-center gap-1.5" data-testid="account-cloud-deployment">
          <span
            className={cn("size-1.5 shrink-0 rounded-full", deploymentDotClass)}
            aria-hidden="true"
          />
          <span className="truncate font-medium">{deployment}</span>
        </dd>
        <dt className="text-muted-foreground">{t("statusLabel")}</dt>
        <dd>
          {/* Announced as text, so a change of standing never rests on colour. */}
          <span
            role="status"
            data-testid="account-cloud-status"
            className={cn(
              "inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11px] font-medium",
              statusPillClass
            )}
          >
            <span
              className={cn("size-1.5 shrink-0 rounded-full", statusDotClass)}
              aria-hidden="true"
            />
            {statusText}
          </span>
        </dd>
        {person ? (
          <>
            <dt className="text-muted-foreground">{t("personLabel")}</dt>
            <dd className="min-w-0" data-testid="account-cloud-person">
              <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                <span className="truncate font-medium">{person.name}</span>
                {person.email ? (
                  <span className="truncate text-muted-foreground">{person.email}</span>
                ) : null}
                {person.lastKnown ? (
                  <Badge variant="outline" className="text-[10px]">
                    {t("lastKnown")}
                  </Badge>
                ) : null}
              </span>
              <span className="mt-0.5 block text-[11px] text-muted-foreground">
                {t("personHint")}
              </span>
            </dd>
            <dt className="text-muted-foreground">{t("organizationLabel")}</dt>
            <dd className="min-w-0 truncate" data-testid="account-cloud-organization">
              {organization}
            </dd>
          </>
        ) : null}
      </dl>
    </SettingsBlock>
  )
}
