"use client"

import { FormEvent, useState } from "react"
import { useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { NativeSelect } from "@/components/ui/native-select"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import type { GithubRepoWebhookError } from "@/lib/integrations/github-repo-webhook"
import { listIntegrationResources } from "@/lib/integrations/providers"
import type { listRegisteredIntegrationEntries } from "@/lib/integrations/registry"
import {
  addIntegrationSubscription,
  IngressSecretRequired,
  offeredEventTypes,
  type SubscriptionRemote,
} from "@/lib/integrations/subscription-setup"
import { normalizePublicBaseUrl } from "@/lib/integrations/webhook-url"
import type { IntegrationResourceRef } from "@cognia/plugin-contract/types/plugin/plugin-integration"

const REPO_WEBHOOK_ERRORS: Record<GithubRepoWebhookError["code"], string> = {
  "not-pat": "subscriptions.repoWebhookErrors.failed",
  "not-public": "subscriptions.remote.needsPublicUrl",
  "no-endpoint": "subscriptions.repoWebhookErrors.failed",
  "no-secret": "subscriptions.repoWebhookErrors.noSecret",
  forbidden: "subscriptions.repoWebhookErrors.forbidden",
  failed: "subscriptions.repoWebhookErrors.failed",
}

/** The remote side still needs the person: the form stays open on the same subscription. */
const unfinished = ({ state }: SubscriptionRemote) =>
  state === "failed" || state === "needsPublicUrl"

type Entry = ReturnType<typeof listRegisteredIntegrationEntries>[number]

export interface IntegrationSubscriptionFormProps {
  accounts: IntegrationAccountRow[]
  account: IntegrationAccountRow | undefined
  onAccountChange: (accountId: string) => void
  /** The integration of the chosen account. */
  entry: Entry | undefined
  /** Whether this device can subscribe at all. */
  runsHere: boolean
  eventLabel: (entry: Entry | undefined, eventType: string) => string
  inboxViewLabel: (entry: Entry | undefined, viewId: string) => string
}

export function IntegrationSubscriptionForm({
  accounts,
  account,
  onAccountChange,
  entry,
  runsHere,
  eventLabel,
  inboxViewLabel,
}: IntegrationSubscriptionFormProps) {
  const t = useTranslations("integrations")
  const [resourceSearch, setResourceSearch] = useState("")
  const [resources, setResources] = useState<IntegrationResourceRef[]>([])
  const [resourceCursor, setResourceCursor] = useState<string>()
  const [resourceId, setResourceId] = useState("")
  const [selectedEvents, setSelectedEvents] = useState<string[]>([])
  const [inboxEnabled, setInboxEnabled] = useState(false)
  const [viewId, setViewId] = useState("")
  const [ingressSecret, setIngressSecret] = useState("")
  const [publicBaseUrl, setPublicBaseUrl] = useState("")
  const [stored, setStored] = useState<{ id: string; remote: SubscriptionRemote }>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()

  const definition = entry?.definition
  const resourceKind = definition?.resourceProvider?.kinds[0]
  const views = definition?.inboxProjections ?? []
  const view = inboxEnabled ? viewId : ""
  const offered =
    account && definition
      ? offeredEventTypes(definition, account, {
          resourceKind: resourceId ? resourceKind : undefined,
          inboxViewId: view || undefined,
        }).map(({ id }) => id)
      : []
  const events = selectedEvents.filter((id) => offered.includes(id))
  const leftOut = selectedEvents.filter((id) => !offered.includes(id))
  const continues = stored && unfinished(stored.remote) ? stored.id : undefined

  function clear() {
    setResourceId("")
    setSelectedEvents([])
    setInboxEnabled(false)
    setViewId("")
    setIngressSecret("")
    setPublicBaseUrl("")
    setError(undefined)
  }

  async function loadResources(cursor?: string) {
    if (!account || !resourceKind) return
    setBusy(true)
    setError(undefined)
    try {
      const page = await listIntegrationResources(
        account.pluginId,
        {
          accountId: account.id,
          kind: resourceKind,
          query: resourceSearch || undefined,
          cursor,
          limit: 50,
        },
        { localAuthorization: LOCAL_PERSON_RUN }
      )
      setResources(cursor ? [...resources, ...page.items] : page.items)
      setResourceCursor(page.nextCursor)
    } catch {
      setError(t("errors.resourceDiscovery"))
    } finally {
      setBusy(false)
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!account || !definition || events.length === 0) return
    if (inboxEnabled && !viewId) {
      setError(t("errors.projectionRequired"))
      return
    }
    const typedBase = publicBaseUrl.trim()
    const base = typedBase ? normalizePublicBaseUrl(typedBase) : undefined
    if (typedBase && !base) {
      setError(t("errors.publicUrlInvalid"))
      return
    }
    setBusy(true)
    setError(undefined)
    try {
      const { subscriptionId, remote } = await addIntegrationSubscription({
        definition,
        account,
        resourceKind,
        resourceId: resourceId || undefined,
        eventTypes: events,
        inboxProjectionId: view || undefined,
        ingressSecret: ingressSecret || undefined,
        publicBaseUrl: base,
        continueId: continues,
        credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
      })
      setStored({ id: subscriptionId, remote })
      if (!unfinished(remote)) clear()
    } catch (cause) {
      setError(
        cause instanceof IngressSecretRequired
          ? t("errors.ingressSecretRequired")
          : t("errors.subscriptionSetup")
      )
    } finally {
      setBusy(false)
    }
  }

  function remoteText(remote: SubscriptionRemote): string | undefined {
    switch (remote.state) {
      case "none":
        return undefined
      case "ready":
        return remote.repository
          ? t("subscriptions.remote.readyRepository", { repository: remote.repository })
          : t("subscriptions.remote.ready")
      case "manual":
      case "needsRepository":
        return t(`subscriptions.remote.${remote.state}`, { url: remote.url })
      case "failed":
        return remote.repository
          ? t(REPO_WEBHOOK_ERRORS[remote.code ?? "failed"], { repository: remote.repository })
          : t("subscriptions.remote.failed")
      default:
        return t(`subscriptions.remote.${remote.state}`)
    }
  }

  const remote = stored && remoteText(stored.remote)
  return (
    <form className="grid gap-3" onSubmit={(event) => void submit(event)}>
      <fieldset disabled={!runsHere} className="contents">
        <NativeSelect
          aria-label={t("subscriptions.account")}
          className="h-9 rounded-md border bg-background px-3 text-sm"
          value={account?.id ?? ""}
          onChange={(event) => {
            onAccountChange(event.target.value)
            setResources([])
            setResourceCursor(undefined)
            setStored(undefined)
            clear()
          }}
        >
          <option value="">{t("subscriptions.selectAccount")}</option>
          {accounts.map((option) => (
            <option key={option.id} value={option.id}>
              {option.label}
            </option>
          ))}
        </NativeSelect>
        {resourceKind && (
          <>
            <div className="flex gap-2">
              <Input
                aria-label={t("subscriptions.searchResources")}
                placeholder={t("subscriptions.searchResources")}
                value={resourceSearch}
                onChange={(event) => setResourceSearch(event.target.value)}
              />
              <Button type="button" variant="outline" onClick={() => void loadResources()}>
                {t("subscriptions.discover")}
              </Button>
            </div>
            <NativeSelect
              aria-label={t("subscriptions.repository")}
              className="h-9 rounded-md border bg-background px-3 text-sm"
              value={resourceId}
              onChange={(event) => setResourceId(event.target.value)}
            >
              <option value="">{t("subscriptions.allResources")}</option>
              {resources.map((resource) => (
                <option key={resource.id} value={resource.id}>
                  {resource.name}
                </option>
              ))}
            </NativeSelect>
            {resourceCursor && (
              <Button
                type="button"
                variant="ghost"
                onClick={() => void loadResources(resourceCursor)}
              >
                {t("subscriptions.loadMore")}
              </Button>
            )}
          </>
        )}
        {views.length > 0 && (
          <>
            <Label className="flex items-center gap-2 font-normal">
              <Checkbox
                checked={inboxEnabled}
                onCheckedChange={(checked) => setInboxEnabled(checked === true)}
              />
              <span>{t("subscriptions.deliverToInbox")}</span>
            </Label>
            {inboxEnabled && (
              <NativeSelect
                aria-label={t("subscriptions.projection")}
                className="h-9 rounded-md border bg-background px-3 text-sm"
                value={viewId}
                onChange={(event) => setViewId(event.target.value)}
              >
                <option value="">{t("subscriptions.selectProjection")}</option>
                {views.map(({ id }) => (
                  <option key={id} value={id}>
                    {inboxViewLabel(entry, id)}
                  </option>
                ))}
              </NativeSelect>
            )}
          </>
        )}
        {definition ? (
          <fieldset className="grid gap-2">
            <legend className="text-sm font-medium">{t("subscriptions.events")}</legend>
            {offered.map((id) => (
              <Label key={id} className="flex items-center gap-2 font-normal">
                <Checkbox
                  checked={events.includes(id)}
                  onCheckedChange={(checked) =>
                    setSelectedEvents((current) =>
                      checked === true
                        ? [...new Set([...current, id])]
                        : current.filter((other) => other !== id)
                    )
                  }
                />
                <span>{eventLabel(entry, id)}</span>
              </Label>
            ))}
            {leftOut.length > 0 && (
              <p role="status" className="text-xs text-muted-foreground">
                {t("subscriptions.eventsLeftOut", {
                  events: leftOut.map((id) => eventLabel(entry, id)).join(t("access.separator")),
                })}
              </p>
            )}
            {(viewId || !inboxEnabled) && (
              <p className="text-xs text-muted-foreground">
                {offered.length === 0
                  ? t("subscriptions.noEvents")
                  : view
                    ? t("subscriptions.goesToInbox", { view: inboxViewLabel(entry, view) })
                    : t("subscriptions.goesToListeners")}
              </p>
            )}
          </fieldset>
        ) : null}
        {definition?.ingress && account?.ingressEndpoint && (
          <p className="text-xs text-muted-foreground">{t("subscriptions.endpointReused")}</p>
        )}
        {definition?.ingress && !account?.ingressEndpoint && (
          <Input
            type="password"
            autoComplete="new-password"
            aria-label={t("subscriptions.ingressSecret")}
            placeholder={t("subscriptions.ingressSecret")}
            value={ingressSecret}
            onChange={(event) => setIngressSecret(event.target.value)}
          />
        )}
        {definition?.ingress && !account?.ingressEndpoint?.publicBaseUrl && (
          <div className="grid gap-1">
            <Input
              aria-label={t("subscriptions.publicBaseUrl")}
              placeholder={t("subscriptions.publicBaseUrlPlaceholder")}
              value={publicBaseUrl}
              onChange={(event) => setPublicBaseUrl(event.target.value)}
            />
            <p className="text-xs text-muted-foreground">
              {account?.providerId === "github-pat"
                ? t("subscriptions.publicBaseUrlHintPat")
                : t("subscriptions.publicBaseUrlHint")}
            </p>
          </div>
        )}
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        {stored && (
          <div role="status" className="space-y-1 text-sm">
            <p>{t("subscriptions.remote.saved")}</p>
            {remote && (
              <p className={unfinished(stored.remote) ? "text-destructive" : undefined}>{remote}</p>
            )}
          </div>
        )}
        <div className="flex flex-wrap gap-2">
          <Button type="submit" disabled={busy || !runsHere || events.length === 0}>
            {continues ? t("subscriptions.finish") : t("subscriptions.add")}
          </Button>
          {continues && (
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => {
                setStored(undefined)
                clear()
              }}
            >
              {t("subscriptions.leaveUnfinished")}
            </Button>
          )}
        </div>
      </fieldset>
    </form>
  )
}
