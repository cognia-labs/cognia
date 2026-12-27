"use client"

/**
 * Integrations management hub for connecting external service accounts,
 * configuring webhook subscriptions and GitHub App installations, reviewing
 * queued action jobs, and inspecting ingress dead-letter events.
 */

import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { NativeSelect } from "@/components/ui/native-select"
import { FormEvent, useEffect, useMemo, useState, useSyncExternalStore } from "react"
import Link from "next/link"
import { useTranslations } from "next-intl"
import { ActivityIcon, PlugZapIcon, RefreshCwIcon, ShieldCheckIcon } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { FeaturePageHeader } from "@/components/feature-shell/feature-page-header"
import { SettingsBlock, SettingsStack } from "@/components/settings/common/settings-block"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { createIntegrationAccount } from "@/lib/db/integrations"
import { joinGithubAppEndpoint } from "@/lib/integrations/github-app-endpoint"
import { checkIntegrationAccountHealth } from "@/lib/integrations/providers"
import {
  getIntegrationRegistryRevision,
  listRegisteredIntegrationEntries,
  subscribeIntegrationRegistry,
} from "@/lib/integrations/registry"
import { getIntegrationIngressPublicUrl } from "@/lib/integrations/ingress-client"
import { getHostAuthSession as getAuthSession } from "@/lib/plugin/api/auth-api"
import { createAuthConnectionsAPI } from "@/lib/plugin/auth/connections-api"
import { createIntegrationsAPI } from "@/lib/plugin/api/integrations-api"
import { getPermissionGuard } from "@/lib/plugin/security/permission-guard"
import type { PluginPermission } from "@cognia/plugin-contract/types/plugin/index"
import {
  discoverGithubAppInstallations,
  type GithubAppInstallationOption,
} from "@/lib/integrations/github-auth"
import { detectPlatform } from "@/lib/platform/detect"
import { toPublicWebhookUrl } from "@/lib/integrations/webhook-url"
import { isGithubIntegration } from "@/lib/policy/action-review/github-targets"
import { IntegrationAccountControls } from "./account-controls"
import { IntegrationAccountOutboundRecipients } from "./account-outbound-recipients"
import { IntegrationActionJobList } from "./action-job-list"
import { EventRecipientsPreview } from "./event-recipients-preview"
import { FailedEventDeliveries } from "./failed-event-deliveries"
import { IngressDeadLetters } from "./ingress-dead-letters"
import { GithubDeliveryStatus } from "./github-delivery-status"
import { IntegrationSubscriptionForm } from "./subscription-form"
import { IntegrationSubscriptionList } from "./subscription-list"
import { useIntegrationsData } from "./use-integrations-data"

const CONFIG_FIELD_TRANSLATIONS = {
  accountLabel: "accounts.configFields.accountLabel",
  appId: "accounts.configFields.appId",
  hostUrl: "accounts.configFields.hostUrl",
  privateKey: "accounts.configFields.privateKey",
  token: "accounts.configFields.token",
} as const

/**
 * Fields whose label is not enough on its own (ADR-0176).
 *
 * The enterprise URL is the one field here where leaving it blank is the
 * common, correct answer, and a bare label cannot say so. Kept as a parallel
 * map rather than rendering the schema's own `description`, because a plugin's
 * schema text is authored in one language and this panel is not.
 */
const CONFIG_FIELD_HINTS = {
  hostUrl: "accounts.configFields.hostUrlHint",
} as const

const GITHUB_STATUS_TRANSLATIONS = {
  installation_revoked: "accounts.statusMessages.installationRevoked",
  installation_suspended: "accounts.statusMessages.installationSuspended",
  permissions_missing: "accounts.statusMessages.permissionsMissing",
} as const
const CONNECTION_STATUS_TRANSLATIONS = {
  "consumer-grant-required": "accounts.connectionReasons.grantRequired",
  "connection-revision-changed": "accounts.connectionReasons.revisionChanged",
  "connection-unavailable": "accounts.connectionReasons.unavailable",
} as const

const GITHUB_EVENT_TRANSLATIONS = {
  "check_run.completed": "subscriptions.eventLabels.checkRunCompleted",
  "github_app_authorization.revoked": "subscriptions.eventLabels.githubAppAuthorizationRevoked",
  "installation.created": "subscriptions.eventLabels.installationCreated",
  "installation.deleted": "subscriptions.eventLabels.installationDeleted",
  "installation.new_permissions_accepted":
    "subscriptions.eventLabels.installationPermissionsAccepted",
  "installation.suspend": "subscriptions.eventLabels.installationSuspended",
  "installation.unsuspend": "subscriptions.eventLabels.installationUnsuspended",
  "installation_repositories.added": "subscriptions.eventLabels.repositoriesAdded",
  "installation_repositories.removed": "subscriptions.eventLabels.repositoriesRemoved",
  "issue_comment.created": "subscriptions.eventLabels.issueCommentCreated",
  "issue_comment.edited": "subscriptions.eventLabels.issueCommentEdited",
  "issue_comment.deleted": "subscriptions.eventLabels.issueCommentDeleted",
  "issues.unassigned": "subscriptions.eventLabels.issueUnassigned",
  "issues.milestoned": "subscriptions.eventLabels.issueMilestoned",
  "issues.demilestoned": "subscriptions.eventLabels.issueDemilestoned",
  "issues.transferred": "subscriptions.eventLabels.issueTransferred",
  "issues.deleted": "subscriptions.eventLabels.issueDeleted",
  "pull_request.assigned": "subscriptions.eventLabels.pullRequestAssigned",
  "pull_request.unassigned": "subscriptions.eventLabels.pullRequestUnassigned",
  "pull_request.review_request_removed":
    "subscriptions.eventLabels.pullRequestReviewRequestRemoved",
  "pull_request_review_comment.created": "subscriptions.eventLabels.reviewCommentCreated",
  "pull_request_review_comment.edited": "subscriptions.eventLabels.reviewCommentEdited",
  "pull_request_review_comment.deleted": "subscriptions.eventLabels.reviewCommentDeleted",
  "status.received": "subscriptions.eventLabels.statusReceived",
  "create.received": "subscriptions.eventLabels.refCreated",
  "delete.received": "subscriptions.eventLabels.refDeleted",
  "release.created": "subscriptions.eventLabels.releaseCreated",
  "issues.assigned": "subscriptions.eventLabels.issueAssigned",
  "issues.closed": "subscriptions.eventLabels.issueClosed",
  "issues.labeled": "subscriptions.eventLabels.issueLabeled",
  "issues.opened": "subscriptions.eventLabels.issueOpened",
  "pull_request.closed": "subscriptions.eventLabels.pullRequestClosed",
  "pull_request.opened": "subscriptions.eventLabels.pullRequestOpened",
  "pull_request.review_requested": "subscriptions.eventLabels.pullRequestReviewRequested",
  "pull_request.synchronize": "subscriptions.eventLabels.pullRequestSynchronized",
  "pull_request_review.submitted": "subscriptions.eventLabels.pullRequestReviewSubmitted",
  "push.received": "subscriptions.eventLabels.pushReceived",
  "release.published": "subscriptions.eventLabels.releasePublished",
} as const

const GITHUB_PROJECTION_TRANSLATIONS = {
  "issue-comment-thread": "subscriptions.projectionLabels.issueCommentThread",
  "issue-thread": "subscriptions.projectionLabels.issueThread",
  "pull-request-thread": "subscriptions.projectionLabels.pullRequestThread",
} as const

function configuredValue(value: string, schema: Record<string, unknown>): unknown {
  return schema.type === "integer" ? Number(value) : value
}

export function IntegrationsHub() {
  const t = useTranslations("integrations")
  const registryRevision = useSyncExternalStore(
    subscribeIntegrationRegistry,
    getIntegrationRegistryRevision,
    () => 0
  )
  const entries = useMemo(() => {
    void registryRevision
    return listRegisteredIntegrationEntries()
  }, [registryRevision])
  const {
    accounts,
    subscriptions,
    openJobs,
    finishedJobs,
    showMoreFinishedJobs,
    audit,
    nothingRecorded,
  } = useIntegrationsData()
  const jobs = [...openJobs, ...finishedJobs]
  const [selectedKey, setSelectedKey] = useState("")
  const [label, setLabel] = useState("")
  const [authStrategyId, setAuthStrategyId] = useState("")
  const [authConfiguration, setAuthConfiguration] = useState<Record<string, string>>({})
  const [dedicatedAppConfirmed, setDedicatedAppConfirmed] = useState(false)
  const [installationOptions, setInstallationOptions] = useState<GithubAppInstallationOption[]>([])
  const [subscriptionAccountId, setSubscriptionAccountId] = useState("")
  const [ingressUrls, setIngressUrls] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()

  const selected = useMemo(
    () => entries.find((entry) => `${entry.pluginId}:${entry.definition.id}` === selectedKey),
    [entries, selectedKey]
  )
  const selectedStrategy = selected?.definition.authStrategies.find(
    (candidate) => candidate.id === authStrategyId
  )
  const subscriptionAccount = accounts.find((candidate) => candidate.id === subscriptionAccountId)
  const platformSupported = ["tauri", "headless"].includes(detectPlatform())

  useEffect(() => {
    if (accounts.length === 0) return
    let cancelled = false
    void Promise.all(
      accounts.flatMap((account) =>
        account.ingressEndpoint
          ? [
              getIntegrationIngressPublicUrl(account.ingressEndpoint.routeId).then(
                (url) => [account.id, url] as const
              ),
            ]
          : []
      )
    ).then((pairs) => {
      if (!cancelled) {
        setIngressUrls(
          Object.fromEntries(pairs.filter((pair): pair is readonly [string, string] => !!pair[1]))
        )
      }
    })
    return () => {
      cancelled = true
    }
  }, [accounts])

  async function addAccount(event: FormEvent) {
    event.preventDefault()
    if (!selected || !selectedStrategy) return
    if (selectedStrategy.type === "app" && !dedicatedAppConfirmed) {
      setError(t("errors.confirmDedicatedApp"))
      return
    }
    setBusy(true)
    setError(undefined)
    try {
      if (selectedStrategy.type === "connection") {
        await authorizeConnection(selected.pluginId, selected.definition.id, false)
        setLabel("")
        return
      }
      if (!selectedStrategy.providerId) throw new Error("provider")
      const properties = (selectedStrategy.configSchema?.properties ?? {}) as Record<
        string,
        Record<string, unknown>
      >
      const configuration = Object.fromEntries(
        Object.entries(authConfiguration).map(([key, value]) => [
          key,
          configuredValue(value, properties[key] ?? {}),
        ])
      )
      const session = await getAuthSession(
        selectedStrategy.providerId,
        selectedStrategy.scopes ?? [],
        { createIfNone: true, forceNewSession: true, configuration },
        { localAuthorization: LOCAL_PERSON_RUN }
      )
      if (!session) throw new Error("session")
      const account = await createIntegrationAccount(selected.pluginId, {
        integrationId: selected.definition.id,
        providerId: selectedStrategy.providerId,
        authSessionId: session.id,
        remoteAccountId: session.account.id,
        label: label || session.account.label,
        dedicatedAppConfirmed: selectedStrategy.type === "app" ? dedicatedAppConfirmed : undefined,
      })
      await joinGithubAppEndpoint(account)
      await checkIntegrationAccountHealth(selected.pluginId, account.id, {
        localAuthorization: LOCAL_PERSON_RUN,
      })
      setLabel("")
      setAuthConfiguration({})
      setDedicatedAppConfirmed(false)
    } catch {
      setError(t("errors.accountSetup"))
    } finally {
      setBusy(false)
    }
  }

  async function authorizeConnection(
    pluginId: string,
    integrationId: string,
    write: boolean,
    expectedRef?: string
  ) {
    const definition = entries.find(
      (entry) => entry.pluginId === pluginId && entry.definition.id === integrationId
    )?.definition
    const strategy = definition?.authStrategies.find((item) => item.type === "connection")
    if (!strategy?.service || !strategy.consumerOperations) throw new Error("connection strategy")
    const allowed = (permission: string) =>
      getPermissionGuard().check(pluginId, permission as PluginPermission)
    const auth = createAuthConnectionsAPI(pluginId, allowed)
    const connection = await auth.get({
      service: strategy.service,
      scopes: strategy.scopes,
      interactive: true,
    })
    if (!connection || (expectedRef && connection.ref !== expectedRef))
      throw new Error("connection")
    const grant = await auth.requestGrant(connection.ref, {
      operations: write ? strategy.consumerOperations.write : strategy.consumerOperations.read,
      scopes: write ? strategy.writeScopes : strategy.scopes,
    })
    if (!grant.granted) throw new Error(grant.reason)
    const api = createIntegrationsAPI(pluginId, allowed)
    const account = (await api.listAccounts(integrationId)).find(
      (row) => row.connectionId === connection.ref
    )
    if (!account) throw new Error("account")
    if (label && !expectedRef) await api.updateAccount(account.id, { label })
    await api.checkAccountHealth(account.id)
  }

  async function reviewConnectionAccess(
    pluginId: string,
    integrationId: string,
    write: boolean,
    ref?: string
  ) {
    setBusy(true)
    setError(undefined)
    try {
      await authorizeConnection(pluginId, integrationId, write, ref)
    } catch {
      setError(t("errors.accountSetup"))
    } finally {
      setBusy(false)
    }
  }

  async function discoverInstallations() {
    setBusy(true)
    setError(undefined)
    try {
      setInstallationOptions(await discoverGithubAppInstallations(authConfiguration))
    } catch {
      setError(t("errors.installationDiscovery"))
    } finally {
      setBusy(false)
    }
  }

  type RegisteredEntry = (typeof entries)[number]

  function eventLabel(entry: RegisteredEntry | undefined, eventType: string): string {
    const translation =
      entry?.pluginId === "github-delivery"
        ? GITHUB_EVENT_TRANSLATIONS[eventType as keyof typeof GITHUB_EVENT_TRANSLATIONS]
        : undefined
    if (translation) return t(translation)
    return entry?.definition.eventTypes.find((type) => type.id === eventType)?.label ?? eventType
  }

  function inboxViewLabel(entry: RegisteredEntry | undefined, viewId: string): string {
    const translation =
      entry?.pluginId === "github-delivery"
        ? GITHUB_PROJECTION_TRANSLATIONS[viewId as keyof typeof GITHUB_PROJECTION_TRANSLATIONS]
        : undefined
    if (translation) return t(translation)
    return entry?.definition.inboxProjections?.find((view) => view.id === viewId)?.label ?? viewId
  }

  function entryOf(row: { pluginId: string; integrationId: string }): RegisteredEntry | undefined {
    return entries.find(
      (entry) => entry.pluginId === row.pluginId && entry.definition.id === row.integrationId
    )
  }

  const configProperties = (selectedStrategy?.configSchema?.properties ?? {}) as Record<
    string,
    Record<string, unknown>
  >
  const requiredConfigFields = Array.isArray(selectedStrategy?.configSchema?.required)
    ? selectedStrategy.configSchema.required.filter(
        (field): field is string => typeof field === "string"
      )
    : []

  // Where integrations cannot run (a browser, a phone) and nothing has been
  // recorded here, the console is four empty sections under an "install a
  // plugin to begin" card whose plugins cannot be installed here either. The
  // page says where integrations live instead. Anything already recorded
  // still renders below the notice, so no row becomes unreachable.
  if (!platformSupported && nothingRecorded) {
    return (
      <div
        className="flex h-full min-h-0 w-full flex-1 flex-col overflow-hidden"
        data-bg-target="chat"
      >
        <FeaturePageHeader
          icon={<PlugZapIcon />}
          title={t("title")}
          description={t("description")}
        />
        <main className="mx-auto flex w-full max-w-6xl flex-1 flex-col p-3 sm:p-6">
          <Empty className="border" data-testid="integrations-unsupported">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <PlugZapIcon aria-hidden />
              </EmptyMedia>
              <EmptyTitle>{t("unsupportedWeb")}</EmptyTitle>
              <EmptyDescription>{t("unsupportedWebDescription")}</EmptyDescription>
            </EmptyHeader>
          </Empty>
        </main>
      </div>
    )
  }

  return (
    // The page identity is the shared header band every other feature route
    // wears, not a hand-rolled `<h1>` in the scroll body. Two of the three
    // notices under it used to be bare paragraphs sized to their own text,
    // which put a dashed box the width of one sentence next to a full-width
    // heading.
    <div
      className="flex h-full min-h-0 w-full flex-1 flex-col overflow-hidden"
      data-bg-target="chat"
    >
      <FeaturePageHeader icon={<PlugZapIcon />} title={t("title")} description={t("description")} />

      <div className="min-h-0 flex-1 overflow-y-auto">
        {/* Responsive padding and gap rather than a fixed `p-6 gap-6`. The grids
            below already collapse to one column under `md`, so this page did not
            need a phone body, only room: 24px of padding on each side of a 375px
            screen is 13% of the viewport spent on margin. */}
        <main className="mx-auto flex w-full max-w-6xl flex-col gap-4 p-3 sm:gap-6 sm:p-6">
          {!platformSupported && (
            <Alert>
              <AlertDescription>{t("unsupportedWeb")}</AlertDescription>
            </Alert>
          )}
          {error && (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}

          <section className="grid gap-3 md:grid-cols-3" aria-label={t("installed")}>
            {entries.map(({ pluginId, definition }) => (
              <Card key={`${pluginId}:${definition.id}`}>
                <CardHeader className="pb-2">
                  <CardTitle className="text-base" role="heading" aria-level={3}>
                    {definition.label}
                  </CardTitle>
                </CardHeader>
                <CardContent className="space-y-3 text-xs text-muted-foreground">
                  <p>{definition.description}</p>
                  {definition.limitations?.map((limitation) => (
                    <p key={limitation} role="note">
                      {t(`limitations.${limitation}`)}
                    </p>
                  ))}
                  <div className="flex flex-wrap gap-1">
                    {definition.authStrategies.map((strategy, index) => (
                      <Badge key={strategy.id} variant={index === 0 ? "default" : "outline"}>
                        {strategy.label}
                      </Badge>
                    ))}
                    {definition.actions.map((action) => (
                      <Badge
                        key={action.id}
                        variant={action.risk === "read" ? "outline" : "secondary"}
                      >
                        {action.id} · {t(`risk.${action.risk}`)}
                      </Badge>
                    ))}
                  </div>
                </CardContent>
              </Card>
            ))}
            {/* Not where plugins cannot be installed: the button led to a
                Discover page whose installs are desktop-only too. */}
            {entries.length === 0 && platformSupported && (
              // Spans the grid. As a plain grid child it was a box one third of
              // the page wide holding a single sentence, which read as a card that
              // had failed to load rather than as "nothing installed".
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-panel border border-dashed p-4 text-sm text-muted-foreground md:col-span-3">
                <p>{t("emptyPlugins")}</p>
                <Button asChild size="sm" variant="outline">
                  <Link href="/plugins?section=discover">{t("browsePlugins")}</Link>
                </Button>
              </div>
            )}
          </section>

          {/* Four sibling `<Card>`s stacked down a page is four frames arguing for
          the same attention. The blocks below say the same thing with type and
          one hairline, and the two forms that used to sit side by side now get
          the full column: the right-hand one was a select and a button in a
          half-page box. */}
          <SettingsStack>
            <SettingsBlock title={t("accounts.title")} headingLevel={2}>
              <div className="space-y-4">
                {/* With nothing installed the select below had no options, so the
                    form was a dead end: pick nothing, then a disabled button. */}
                {entries.length === 0 ? (
                  <p className="text-sm text-muted-foreground">{t("accounts.needsIntegration")}</p>
                ) : (
                  <form className="grid gap-3" onSubmit={addAccount}>
                    {/* On web every field used to stay live above a disabled
                      submit: a user could fill the whole form, then find out.
                      A disabled fieldset makes the notice at the top true of
                      every control at once. */}
                    <fieldset disabled={!platformSupported} className="contents">
                      <Label htmlFor="integration-definition">{t("accounts.integration")}</Label>
                      <NativeSelect
                        id="integration-definition"
                        className="h-9 rounded-md border bg-background px-3 text-sm"
                        value={selectedKey}
                        onChange={(event) => {
                          setSelectedKey(event.target.value)
                          setAuthStrategyId("")
                          setAuthConfiguration({})
                        }}
                      >
                        <option value="">{t("accounts.selectIntegration")}</option>
                        {entries.map(({ pluginId, definition }) => (
                          <option
                            key={`${pluginId}:${definition.id}`}
                            value={`${pluginId}:${definition.id}`}
                          >
                            {definition.label}
                          </option>
                        ))}
                      </NativeSelect>
                      <Input
                        aria-label={t("accounts.label")}
                        placeholder={t("accounts.label")}
                        value={label}
                        onChange={(event) => setLabel(event.target.value)}
                      />
                      {selected ? <Label>{t("accounts.authStrategy")}</Label> : null}
                      <div className="grid gap-2">
                        {(selected?.definition.authStrategies ?? []).map((strategy, index) => (
                          <Button
                            key={strategy.id}
                            type="button"
                            variant={authStrategyId === strategy.id ? "default" : "outline"}
                            className="justify-between"
                            onClick={() => {
                              setAuthStrategyId(strategy.id)
                              setAuthConfiguration({})
                            }}
                          >
                            <span>{strategy.label}</span>
                            <span className="text-xs">
                              {index === 0 ? t("accounts.recommended") : t("accounts.advanced")}
                            </span>
                          </Button>
                        ))}
                      </div>
                      {Object.entries(configProperties)
                        .filter(
                          ([key]) =>
                            !(
                              selectedStrategy?.providerId === "github-app" &&
                              key === "installationId"
                            )
                        )
                        .map(([key, schema]) => {
                          const translation =
                            CONFIG_FIELD_TRANSLATIONS[key as keyof typeof CONFIG_FIELD_TRANSLATIONS]
                          const fieldLabel = translation
                            ? t(translation)
                            : typeof schema.title === "string"
                              ? schema.title
                              : key
                          const hint = CONFIG_FIELD_HINTS[key as keyof typeof CONFIG_FIELD_HINTS]
                          return (
                            <div key={key} className="grid gap-1">
                              <Label htmlFor={`auth-${key}`}>{fieldLabel}</Label>
                              <Input
                                id={`auth-${key}`}
                                type={
                                  schema.format === "secret"
                                    ? "password"
                                    : schema.type === "integer"
                                      ? "number"
                                      : "text"
                                }
                                required={requiredConfigFields.includes(key)}
                                value={authConfiguration[key] ?? ""}
                                onChange={(event) =>
                                  setAuthConfiguration((current) => ({
                                    ...current,
                                    [key]: event.target.value,
                                  }))
                                }
                              />
                              {hint ? (
                                <p className="text-xs text-muted-foreground">{t(hint)}</p>
                              ) : null}
                            </div>
                          )
                        })}
                      {selectedStrategy?.providerId === "github-app" && (
                        <>
                          <Button
                            type="button"
                            variant="outline"
                            disabled={
                              busy || !authConfiguration.appId || !authConfiguration.privateKey
                            }
                            onClick={discoverInstallations}
                          >
                            {t("accounts.discoverInstallations")}
                          </Button>
                          <NativeSelect
                            aria-label={t("accounts.installation")}
                            className="h-9 rounded-md border bg-background px-3 text-sm"
                            value={authConfiguration.installationId ?? ""}
                            onChange={(event) => {
                              const installation = installationOptions.find(
                                (candidate) => candidate.id === event.target.value
                              )
                              setAuthConfiguration((current) => ({
                                ...current,
                                installationId: event.target.value,
                                accountLabel: installation?.label ?? current.accountLabel,
                              }))
                            }}
                          >
                            <option value="">{t("accounts.selectInstallation")}</option>
                            {installationOptions.map((installation) => (
                              <option key={installation.id} value={installation.id}>
                                {installation.label}
                              </option>
                            ))}
                          </NativeSelect>
                        </>
                      )}
                      {selectedStrategy?.type === "app" && (
                        <Label className="flex items-start gap-2 font-normal">
                          <Checkbox
                            checked={dedicatedAppConfirmed}
                            onCheckedChange={(checked) =>
                              setDedicatedAppConfirmed(checked === true)
                            }
                          />
                          <span>{t("accounts.dedicatedAppConfirmation")}</span>
                        </Label>
                      )}
                      {/* A grid child stretches. At full column width a disabled
                      submit is a 1100px slab of muted fill, which outweighs
                      every field above it. */}
                      <Button
                        type="submit"
                        className="justify-self-start"
                        disabled={busy || !platformSupported}
                      >
                        {t("accounts.validateAndAdd")}
                      </Button>
                    </fieldset>
                  </form>
                )}

                <div className="space-y-2">
                  {accounts.map((account) => {
                    const missing = (account.status?.requiredPermissions ?? []).filter(
                      (permission) =>
                        !(account.status?.grantedPermissions ?? []).includes(permission)
                    )
                    const accountDefinition = entries.find(
                      (entry) =>
                        entry.pluginId === account.pluginId &&
                        entry.definition.id === account.integrationId
                    )?.definition
                    const githubStatusTranslation =
                      account.pluginId === "github-delivery" && account.status?.code
                        ? GITHUB_STATUS_TRANSLATIONS[
                            account.status.code as keyof typeof GITHUB_STATUS_TRANSLATIONS
                          ]
                        : undefined
                    const connectionStatusTranslation = account.status?.code
                      ? CONNECTION_STATUS_TRANSLATIONS[
                          account.status.code as keyof typeof CONNECTION_STATUS_TRANSLATIONS
                        ]
                      : undefined
                    return (
                      <div key={account.id} className="space-y-2 rounded border p-3">
                        <div className="flex items-center justify-between gap-3">
                          <div>
                            <p className="text-sm font-medium">{account.label}</p>
                            <p className="text-xs text-muted-foreground">
                              {account.integrationId} · {t(`health.${account.health}`)}
                            </p>
                          </div>
                          <div className="flex gap-2">
                            {accountDefinition?.authStrategies.some(
                              (strategy) => strategy.type === "connection"
                            ) && (
                              <>
                                <Button
                                  size="sm"
                                  variant="outline"
                                  disabled={busy || !account.connectionId}
                                  onClick={() =>
                                    reviewConnectionAccess(
                                      account.pluginId,
                                      account.integrationId,
                                      false,
                                      account.connectionId
                                    )
                                  }
                                >
                                  {t("accounts.reviewReadAccess")}
                                </Button>
                                <Button
                                  size="sm"
                                  variant="outline"
                                  disabled={busy || !account.connectionId}
                                  onClick={() =>
                                    reviewConnectionAccess(
                                      account.pluginId,
                                      account.integrationId,
                                      true,
                                      account.connectionId
                                    )
                                  }
                                >
                                  {t("accounts.reviewWriteAccess")}
                                </Button>
                              </>
                            )}
                            <Button
                              size="sm"
                              variant="outline"
                              aria-label={t("accounts.checkHealth")}
                              onClick={() =>
                                checkIntegrationAccountHealth(account.pluginId, account.id, {
                                  localAuthorization: LOCAL_PERSON_RUN,
                                })
                              }
                            >
                              <RefreshCwIcon className="size-3" />
                            </Button>
                          </div>
                        </div>
                        <div className="grid gap-1 text-xs text-muted-foreground">
                          {ingressUrls[account.id] &&
                            (() => {
                              const publicUrl = toPublicWebhookUrl(
                                ingressUrls[account.id],
                                account.ingressEndpoint?.publicBaseUrl
                              )
                              return publicUrl ? (
                                <>
                                  <p>
                                    {t("accounts.webhookUrl")}: {publicUrl}
                                  </p>
                                  <p>
                                    {t("accounts.localListener")}: {ingressUrls[account.id]}
                                  </p>
                                </>
                              ) : (
                                <>
                                  <p>
                                    {t("accounts.localListener")}: {ingressUrls[account.id]}
                                  </p>
                                  <p>{t("accounts.webhookLocalOnly")}</p>
                                </>
                              )
                            })()}
                          <p>
                            {t("accounts.webhookVerification")}:{" "}
                            {account.ingressEndpoint
                              ? t("accounts.configured")
                              : t("accounts.notConfigured")}
                          </p>
                          {account.status?.lastSyncAt && (
                            <p>
                              {t("accounts.lastSync")}:{" "}
                              {new Date(account.status.lastSyncAt).toLocaleString()}
                            </p>
                          )}
                          {account.status?.rateLimit?.resetAt && (
                            <p>
                              {t("accounts.rateLimitReset")}:{" "}
                              {new Date(account.status.rateLimit.resetAt).toLocaleString()}
                            </p>
                          )}
                          {missing.length > 0 && (
                            <p className="text-destructive">
                              {t("accounts.missingPermissions")}: {missing.join(", ")}
                            </p>
                          )}
                          {connectionStatusTranslation ? (
                            <p role="status">{t(connectionStatusTranslation)}</p>
                          ) : githubStatusTranslation ? (
                            <p>{t(githubStatusTranslation)}</p>
                          ) : account.pluginId !== "github-delivery" && account.status?.message ? (
                            <p>{account.status.message}</p>
                          ) : null}
                        </div>
                        <GithubDeliveryStatus account={account} />
                        {accountDefinition && isGithubIntegration(accountDefinition) ? (
                          <IntegrationAccountOutboundRecipients account={account} />
                        ) : null}
                        <IntegrationAccountControls
                          account={account}
                          runsHere={platformSupported}
                        />
                      </div>
                    )
                  })}
                </div>
              </div>
            </SettingsBlock>

            <SettingsBlock title={t("subscriptions.title")} headingLevel={2}>
              <div className="space-y-4">
                {accounts.length === 0 ? (
                  <p className="text-sm text-muted-foreground">{t("subscriptions.needsAccount")}</p>
                ) : (
                  <IntegrationSubscriptionForm
                    accounts={accounts}
                    account={subscriptionAccount}
                    onAccountChange={setSubscriptionAccountId}
                    entry={subscriptionAccount && entryOf(subscriptionAccount)}
                    runsHere={platformSupported}
                    eventLabel={eventLabel}
                    inboxViewLabel={inboxViewLabel}
                  />
                )}
                <IntegrationSubscriptionList
                  subscriptions={subscriptions.filter(
                    (subscription) =>
                      !subscriptionAccount || subscription.accountId === subscriptionAccount.id
                  )}
                  accounts={accounts}
                  eventLabel={(row, eventType) => eventLabel(entryOf(row), eventType)}
                />
                <IngressDeadLetters account={subscriptionAccount} />
              </div>
            </SettingsBlock>

            <FailedEventDeliveries
              accounts={accounts}
              canRetry={platformSupported}
              eventLabel={(event) => eventLabel(entryOf(event), event.eventType)}
              inboxViewLabel={(event, viewId) => inboxViewLabel(entryOf(event), viewId)}
            />

            <EventRecipientsPreview
              accounts={accounts}
              eventLabel={(event) => eventLabel(entryOf(event), event.eventType)}
              inboxViewLabel={(event, viewId) => inboxViewLabel(entryOf(event), viewId)}
            />

            <SettingsBlock
              icon={<ShieldCheckIcon />}
              title={t("approvals.title")}
              headingLevel={2}
              contentClassName="space-y-2"
            >
              <IntegrationActionJobList jobs={jobs} accounts={accounts} entries={entries} />
              {showMoreFinishedJobs && (
                <Button size="sm" variant="ghost" onClick={showMoreFinishedJobs}>
                  {t("showMore")}
                </Button>
              )}
            </SettingsBlock>

            <SettingsBlock
              icon={<ActivityIcon />}
              title={t("audit.title")}
              headingLevel={2}
              contentClassName="space-y-2"
            >
              {audit.map((entry) => (
                <div
                  key={entry.id}
                  className="grid grid-cols-[1fr_auto] gap-3 border-b py-2 text-xs"
                >
                  <span>{entry.kind}</span>
                  <span className="text-muted-foreground">
                    {t(`audit.outcome.${entry.outcome}`)} ·{" "}
                    {new Date(entry.createdAt).toLocaleString()}
                  </span>
                </div>
              ))}
              {audit.length === 0 && (
                <p className="text-sm text-muted-foreground">{t("audit.empty")}</p>
              )}
            </SettingsBlock>
          </SettingsStack>
        </main>
      </div>
    </div>
  )
}
