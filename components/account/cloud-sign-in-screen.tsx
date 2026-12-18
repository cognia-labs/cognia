"use client"

/**
 * The sign-in screen the cloud gate shows. Presentation only: every decision
 * is the gate's, every server call is the flow's, and this file renders the
 * view it is handed and reports what the person pressed.
 */

import { useId, useState, type FormEvent, type ReactNode } from "react"
import { useTranslations } from "next-intl"
import {
  CloudIcon,
  LogInIcon,
  LogOutIcon,
  MailWarningIcon,
  UserRoundIcon,
  UserRoundXIcon,
  WifiOffIcon,
} from "lucide-react"

import { BrandIcon, hasBrandIcon } from "@/components/icons/brand-icon"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Spinner } from "@/components/ui/spinner"
import { Surface } from "@/components/surface/surface"
import { PRIVACY_URL, TERMS_URL } from "@/lib/constants/external-urls"
import { isInvitationTokenShaped } from "@/lib/identity/pending-invitation"
import { openExternal } from "@/lib/tauri/opener"

import type { CollabAccountMembership, CollabExternalIdentity } from "@/lib/collab/client"
import {
  KNOWN_SOCIAL_PROVIDERS,
  type ReadyDeployment,
  type SocialProvider,
} from "@/lib/identity/deployment-discovery"
import type { CloudSessionReauthReason } from "@/lib/identity/cloud-session"
import type { OfficialDeployment, OfficialSocialProvider } from "@/lib/identity/official-deployment"
import type { LogtoClientConfig } from "@/lib/logto/client"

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
  /** `bound-to-another`: open the profiles, to switch to another or create one. */
  onManageProfiles?: () => void
}

export function CloudSignInScreen(props: CloudSignInScreenProps) {
  const t = useTranslations("account.cloud")
  const { view, error, busy } = props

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
      <section className="flex w-full max-w-md flex-col gap-4 px-4 py-6">
        {view.kind === "checking" || view.kind === "signing-in" || view.kind === "settling" ? (
          <div className="flex flex-col gap-3">
            <Pending
              label={t(
                view.kind === "checking"
                  ? "checking"
                  : view.kind === "signing-in"
                    ? "signingIn"
                    : "settling"
              )}
            />
            {view.kind === "checking" && view.canContinueOffline ? (
              <OfflineButton onClick={props.onContinueOffline} />
            ) : null}
            {view.kind === "signing-in" && (props.onCancelSignIn || view.canContinueOffline) ? (
              <div className="flex flex-col gap-2">
                {props.onCancelSignIn ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="self-start"
                    onClick={props.onCancelSignIn}
                    data-testid="cloud-sign-in-cancel"
                  >
                    {t("cancel")}
                  </Button>
                ) : null}
                {view.canContinueOffline ? (
                  <OfflineButton onClick={props.onContinueOffline} />
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}

        {view.kind === "sign-in" ? <SignInBody {...props} view={view} /> : null}

        {view.kind === "official" ? <OfficialBody {...props} view={view} /> : null}

        {view.kind === "awaiting-code" ? (
          <>
            <CodeForm busy={busy} onSubmit={props.onSubmitCode} onCancel={props.onCancelCode} />
            <OfflineButton onClick={props.onContinueOffline} />
          </>
        ) : null}

        {view.kind === "choose" ? (
          <ChooseBody memberships={view.memberships} busy={busy} onChoose={props.onChoose} />
        ) : null}

        {view.kind === "unaffiliated" ? (
          <UnaffiliatedBody
            allowClaim={view.allowClaim}
            busy={busy}
            onRedeem={props.onRedeem}
            onClaim={props.onClaim}
          />
        ) : null}

        {view.kind === "bound-to-another" ? (
          <div className="flex flex-col gap-3" data-testid="cloud-sign-in-bound-to-another">
            <Heading icon={<UserRoundXIcon className="size-5" aria-hidden />}>
              {t("boundToAnother.title", {
                name: view.ownerName ?? t("boundToAnother.unknownOwner"),
              })}
            </Heading>
            <p className="text-sm text-muted-foreground">
              {t("boundToAnother.description", {
                name: view.ownerName ?? t("boundToAnother.unknownOwner"),
              })}
            </p>
            {props.onSignInAsOwner ? (
              <Button
                type="button"
                disabled={busy}
                onClick={props.onSignInAsOwner}
                data-testid="cloud-sign-in-bound-owner"
              >
                {t("boundToAnother.signInAsOwner", {
                  name: view.ownerName ?? t("boundToAnother.unknownOwner"),
                })}
              </Button>
            ) : null}
            {props.onManageProfiles ? (
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={props.onManageProfiles}
                data-testid="cloud-sign-in-bound-profiles"
              >
                {t("boundToAnother.manageProfiles")}
              </Button>
            ) : null}
            <OfflineButton onClick={props.onContinueOffline} />
          </div>
        ) : null}

        {view.kind === "invitation-failed" ? (
          <div className="flex flex-col gap-3" data-testid="cloud-sign-in-invitation-failed">
            <Heading icon={<MailWarningIcon className="size-5" aria-hidden />}>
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
            {!view.needsDeployment && props.onRetryInvitation ? (
              <Button
                type="button"
                variant="secondary"
                disabled={busy}
                onClick={props.onRetryInvitation}
                data-testid="cloud-sign-in-invitation-retry"
              >
                {t("invitation.retry")}
              </Button>
            ) : null}
            {props.onContinueCurrent ? (
              <Button
                type="button"
                variant={view.needsDeployment ? "default" : "ghost"}
                disabled={busy}
                onClick={props.onContinueCurrent}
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
        ) : null}

        {view.kind === "unavailable" ? (
          <div className="flex flex-col gap-3" data-testid="cloud-sign-in-unavailable">
            <Heading icon={<WifiOffIcon className="size-5" aria-hidden />}>
              {t("unavailable.title")}
            </Heading>
            <p className="text-sm text-muted-foreground">
              {view.baseUrl
                ? t("unavailable.body", { baseUrl: view.baseUrl, message: view.message })
                : t("unavailable.discoveryFailed", { message: view.message })}
            </p>
            {props.onRetry ? (
              <Button
                type="button"
                variant="secondary"
                onClick={props.onRetry}
                data-testid="cloud-sign-in-retry"
              >
                {t("retry")}
              </Button>
            ) : null}
            {view.canContinueOffline ? <OfflineButton onClick={props.onContinueOffline} /> : null}
          </div>
        ) : null}

        {error ? (
          <Surface asChild layer="raised" radius="control">
            <p
              role="alert"
              className="border border-destructive/30 bg-destructive/10 p-2 text-sm text-destructive"
              data-testid="cloud-sign-in-error"
            >
              {error}
            </p>
          </Surface>
        ) : null}

        {view.kind === "choose" ||
        view.kind === "unaffiliated" ||
        (view.kind === "invitation-failed" && !view.needsDeployment) ? (
          <div className="flex flex-col gap-3">
            {view.kind === "invitation-failed" ? null : (
              <OfflineButton onClick={props.onContinueOffline} />
            )}
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span data-testid="cloud-sign-in-person">
                {props.personName
                  ? t("signedInAs", { name: props.personName })
                  : t("signedInNoName")}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={props.onSignOut}
                data-testid="cloud-sign-in-sign-out"
              >
                <LogOutIcon data-icon="inline-start" />
                {t("signOut")}
              </Button>
            </div>
          </div>
        ) : null}
      </section>
    </main>
  )
}

function Heading({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <div className="flex items-center gap-3">
      <div className="flex size-10 items-center justify-center rounded-lg bg-primary/10 text-primary">
        {icon}
      </div>
      <h1 className="text-lg font-semibold">{children}</h1>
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
function ProviderMark({ provider }: { provider: string }) {
  if (!hasBrandIcon(provider)) return <LogInIcon data-icon="inline-start" />
  return <BrandIcon id={provider} size={18} />
}

function OfflineButton({ onClick, hint }: { onClick: () => void; hint?: string }) {
  const t = useTranslations("account.cloud")
  return (
    <div className="flex flex-col gap-1">
      <Button type="button" variant="outline" onClick={onClick} data-testid="cloud-sign-in-offline">
        <WifiOffIcon data-icon="inline-start" />
        {t("continueOffline")}
      </Button>
      <p className="text-xs text-muted-foreground">{hint ?? t("continueOfflineHint")}</p>
    </div>
  )
}

function LegalLinks() {
  const t = useTranslations("account.cloud.legal")
  return (
    <p className="text-xs text-muted-foreground" data-testid="cloud-sign-in-legal">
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
  onSocial,
  onLogto,
  onManual,
  onContinueOffline,
}: CloudSignInScreenProps & { view: Extract<CloudSignInView, { kind: "sign-in" }> }) {
  const t = useTranslations("account.cloud")
  const [advanced, setAdvanced] = useState(false)
  const deploymentName = view.deployment.config.oidc?.issuer
    ? safeHost(view.deployment.config.oidc.issuer)
    : null

  return (
    <div className="flex flex-col gap-4" data-testid="cloud-sign-in-methods">
      <Heading icon={<CloudIcon className="size-5" aria-hidden />}>
        {deploymentName ? t("title", { deployment: deploymentName }) : t("titleGeneric")}
      </Heading>
      {view.reauth ? (
        <p className="text-sm" data-testid={`cloud-sign-in-reauth-${view.reauth}`}>
          {t(`reauth.${view.reauth}`)}
        </p>
      ) : (
        <p className="text-sm text-muted-foreground">{t("description")}</p>
      )}

      <div className="flex flex-col gap-2">
        {view.deployment.social.map((provider) => (
          <Button
            key={provider.provider}
            type="button"
            disabled={busy}
            onClick={() => onSocial(provider)}
            data-testid={`cloud-sign-in-social-${provider.provider}`}
          >
            <ProviderMark provider={provider.provider} />
            {t("continueWith", {
              provider: KNOWN_SOCIAL_PROVIDERS.has(provider.provider)
                ? t(`provider.${provider.provider}`)
                : provider.provider,
            })}
          </Button>
        ))}
        <Button
          type="button"
          variant={view.deployment.social.length ? "outline" : "default"}
          disabled={busy}
          onClick={onLogto}
          data-testid="cloud-sign-in-logto"
        >
          <LogInIcon data-icon="inline-start" />
          {t("continueWithLogto")}
        </Button>
      </div>

      {view.canContinueOffline ? <OfflineButton onClick={onContinueOffline} /> : null}

      <LegalLinks />

      <div className="flex flex-col gap-2">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="self-start"
          aria-expanded={advanced}
          onClick={() => setAdvanced((value) => !value)}
          data-testid="cloud-sign-in-advanced-toggle"
        >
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
  onOfficialProvider,
  onContinueOffline,
}: CloudSignInScreenProps & { view: Extract<CloudSignInView, { kind: "official" }> }) {
  const t = useTranslations("account.cloud")
  const providers = view.enabledProviders ?? view.deployment.social
  return (
    <div className="flex flex-col gap-4" data-testid="cloud-sign-in-official">
      <Heading icon={<UserRoundIcon className="size-5" aria-hidden />}>
        {t("official.title")}
      </Heading>
      {view.reauth ? (
        <p className="text-sm" data-testid={`cloud-sign-in-reauth-${view.reauth}`}>
          {t(`reauth.${view.reauth}`)}
        </p>
      ) : (
        <p className="text-sm text-muted-foreground">{t("official.description")}</p>
      )}
      {providers.length > 0 ? (
        <div className="flex flex-col gap-2">
          {providers.map((provider) => (
            <Button
              key={provider}
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => onOfficialProvider(provider)}
              data-testid={`cloud-sign-in-official-${provider}`}
            >
              <ProviderMark provider={provider} />
              {t("continueWith", { provider: t(`provider.${provider}`) })}
            </Button>
          ))}
        </div>
      ) : view.passkeyRecovery ? null : (
        <p className="text-sm text-muted-foreground" data-testid="cloud-sign-in-official-empty">
          {t("official.noProviders")}
        </p>
      )}
      {view.passkeyRecovery ? (
        <Button
          type="button"
          variant="secondary"
          disabled={busy}
          onClick={() => onOfficialProvider("passkey")}
          data-testid="cloud-sign-in-recover"
        >
          {t("official.recover")}
        </Button>
      ) : null}
      <OfflineButton onClick={onContinueOffline} hint={t("official.offlineHint")} />
      <p className="text-xs text-muted-foreground">{t("official.privacy")}</p>
      <LegalLinks />
    </div>
  )
}

function safeHost(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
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
          <Label htmlFor={`${id}-${key}`}>{t(key)}</Label>
          <Input
            id={`${id}-${key}`}
            value={form[key]}
            onInput={field(key)}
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
        disabled={busy}
        data-testid="cloud-sign-in-manual-submit"
      >
        {t("submit")}
      </Button>
    </form>
  )
}

function CodeForm({
  busy,
  onSubmit,
  onCancel,
}: {
  busy: boolean
  onSubmit: (pasted: string) => void
  onCancel: () => void
}) {
  const t = useTranslations("account.cloud")
  const [value, setValue] = useState("")
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault()
        onSubmit(value)
      }}
      data-testid="cloud-sign-in-code"
    >
      <Heading icon={<LogInIcon className="size-5" aria-hidden />}>{t("signingIn")}</Heading>
      <p className="text-sm text-muted-foreground">{t("awaitingCode")}</p>
      <Input
        value={value}
        placeholder={t("codePlaceholder")}
        onChange={(event) => setValue(event.target.value)}
        data-testid="cloud-sign-in-code-input"
      />
      <div className="flex gap-2">
        <Button
          type="submit"
          disabled={busy || !value.trim()}
          data-testid="cloud-sign-in-code-submit"
        >
          {t("submitCode")}
        </Button>
        <Button type="button" variant="ghost" onClick={onCancel}>
          {t("cancel")}
        </Button>
      </div>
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
    <div className="flex flex-col gap-3" data-testid="cloud-sign-in-choose">
      <Heading icon={<CloudIcon className="size-5" aria-hidden />}>{t("title")}</Heading>
      <p className="text-sm text-muted-foreground">{t("description")}</p>
      <ul className="flex flex-col gap-2">
        {memberships.map((membership) => (
          <li
            key={membership.orgId}
            className="flex items-center gap-3 rounded-md border p-3"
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
  const [token, setToken] = useState("")
  const [tokenInvalid, setTokenInvalid] = useState(false)
  const [credential, setCredential] = useState("")
  const [orgName, setOrgName] = useState("")
  const [claimMissing, setClaimMissing] = useState(false)

  return (
    <div className="flex flex-col gap-5" data-testid="cloud-sign-in-unaffiliated">
      <div className="flex flex-col gap-1">
        <Heading icon={<CloudIcon className="size-5" aria-hidden />}>
          {t("unaffiliated.title")}
        </Heading>
        <p className="text-sm text-muted-foreground">{t("unaffiliated.description")}</p>
      </div>

      <form
        className="flex flex-col gap-2"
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
        <h2 className="text-sm font-medium">{t("invitation.title")}</h2>
        <Label htmlFor={`${id}-token`}>{t("invitation.tokenLabel")}</Label>
        <Input
          id={`${id}-token`}
          value={token}
          placeholder={t("invitation.tokenPlaceholder")}
          onChange={(event) => setToken(event.target.value)}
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

      {allowClaim ? (
        <form
          className="flex flex-col gap-2 border-t pt-4"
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
          <h2 className="text-sm font-medium">{t("claim.title")}</h2>
          <p className="text-xs text-muted-foreground">{t("claim.description")}</p>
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
          <Label htmlFor={`${id}-org`}>{t("claim.orgNameLabel")}</Label>
          <Input
            id={`${id}-org`}
            value={orgName}
            placeholder={t("claim.orgNamePlaceholder")}
            onChange={(event) => setOrgName(event.target.value)}
            data-testid="cloud-sign-in-org-name"
          />
          {claimMissing ? (
            <p role="alert" className="text-xs text-destructive">
              {t("claim.missing")}
            </p>
          ) : null}
          <Button
            type="submit"
            variant="outline"
            disabled={busy}
            data-testid="cloud-sign-in-claim-submit"
          >
            {t("claim.submit")}
          </Button>
        </form>
      ) : null}
    </div>
  )
}

export default CloudSignInScreen
