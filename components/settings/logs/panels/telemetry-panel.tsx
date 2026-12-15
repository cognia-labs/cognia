"use client"

/**
 * Logs → Telemetry & analytics.
 *
 * Behaviour telemetry and PostHog were two different tabs, which hid the one
 * thing a user needs to know about them: PostHog product analytics only emits
 * while behaviour telemetry is on, so a user could enable a destination, save,
 * and see nothing. They are one consent story and now read as one — the master
 * opt-in first, the destinations it feeds underneath it, disabled and labelled
 * when the gate above is closed.
 */

import { useCallback, useEffect, useState } from "react"
import { useTranslations } from "next-intl"
import { ActivitySquareIcon, RefreshCwIcon, ShieldIcon } from "lucide-react"

import { Surface } from "@/components/surface/surface"
import {
  SettingsBlock,
  SettingsField,
  SettingsStack,
} from "@/components/settings/common/settings-block"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { ClampedNumberInput } from "@/components/settings/common/clamped-number-input"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import {
  clearBehaviorEvents,
  exportBehaviorEvents,
  listBehaviorEvents,
} from "@/lib/db/behavior-events"
import type { BehaviorEventRow } from "@/lib/db/behavior-event-types"
import {
  getLoggingBootstrapState,
  resolvePostHogDestinations,
  subscribeLoggingBootstrapState,
} from "@/lib/logging"
import {
  BEHAVIOR_TELEMETRY_CATEGORIES,
  getBehaviorTelemetrySettings,
  subscribeBehaviorTelemetrySettings,
} from "@/lib/telemetry/events/settings"
import { TELEMETRY_EVENT_CATALOG, type TelemetryEventName } from "@/lib/telemetry/events/catalog"
import {
  trackEventDelivery,
  type BehaviorEventSkippedReason,
} from "@/lib/telemetry/events/track-event"
import { isValidPostHogProject } from "@/lib/telemetry/posthog-product"

import { SliderField } from "../components/slider-field"
import type { UseLogSettingsDraftResult } from "@/hooks/logging/use-log-settings-draft"

export interface LogsTelemetryPanelProps {
  draft: UseLogSettingsDraftResult
}

interface ScopeControlsProps {
  title: string
  description: string
  disabled: boolean
  disabledReason?: string
  productChecked: boolean
  aiChecked: boolean
  productTestId: string
  aiTestId: string
  onProductChange: (checked: boolean) => void
  onAiChange: (checked: boolean) => void
}

function PostHogScopeControls({
  title,
  description,
  disabled,
  disabledReason,
  productChecked,
  aiChecked,
  productTestId,
  aiTestId,
  onProductChange,
  onAiChange,
}: ScopeControlsProps) {
  const t = useTranslations("logging.settings.posthog")

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-baseline gap-2">
        <h4 className="text-sm font-medium">{title}</h4>
        {disabled && disabledReason ? (
          <Badge variant="outline" className="text-[10px]">
            {disabledReason}
          </Badge>
        ) : null}
      </div>
      <p className="text-xs text-muted-foreground">{description}</p>
      <div className="grid gap-3 @md/settings-stack:grid-cols-2">
        <Surface className="flex items-start justify-between gap-3 rounded-lg border border-transparent bg-muted/50 p-3">
          <div className="min-w-0 space-y-0.5">
            <Label htmlFor={productTestId} className="text-sm font-medium">
              {t("productAnalytics")}
            </Label>
            <p className="text-xs text-muted-foreground">{t("productAnalyticsDesc")}</p>
          </div>
          <Switch
            id={productTestId}
            data-testid={productTestId}
            checked={productChecked}
            disabled={disabled}
            onCheckedChange={onProductChange}
          />
        </Surface>
        <Surface className="flex items-start justify-between gap-3 rounded-lg border border-transparent bg-muted/50 p-3">
          <div className="min-w-0 space-y-0.5">
            <Label htmlFor={aiTestId} className="text-sm font-medium">
              {t("aiObservability")}
            </Label>
            <p className="text-xs text-muted-foreground">{t("aiObservabilityDesc")}</p>
          </div>
          <Switch
            id={aiTestId}
            data-testid={aiTestId}
            checked={aiChecked}
            disabled={disabled}
            onCheckedChange={onAiChange}
          />
        </Surface>
      </div>
    </div>
  )
}

type TestProbeState =
  | { kind: "idle" }
  | { kind: "running" }
  | { kind: "unsaved" }
  | { kind: "noProductDestination" }
  | {
      kind: "completed"
      skippedReason?: BehaviorEventSkippedReason
      delivered: string[]
      failed: string[]
      expectedPostHogIds: string[]
    }

const KNOWN_DESTINATION_IDS = new Set(["local", "otlp", "posthog-managed", "posthog-byo"])

function probeSummaryKey(state: TestProbeState): string | null {
  if (state.kind === "idle") return null
  if (state.kind === "running") return "running"
  if (state.kind === "unsaved") return "unsaved"
  if (state.kind === "noProductDestination") return "noProductDestination"
  if (state.skippedReason === "disabled") return "disabled"
  if (state.skippedReason === "category-disabled") return "categoryDisabled"
  if (state.skippedReason === "no-destinations") return "noDestinations"
  if (state.skippedReason === "pii-blocked") return "piiBlocked"
  if (state.skippedReason) return "blocked"
  const everyPostHogAccepted =
    state.expectedPostHogIds.length > 0 &&
    state.expectedPostHogIds.every((id) => state.delivered.includes(id))
  if (everyPostHogAccepted) return "sent"
  if (state.delivered.length > 0) return "partial"
  return "failed"
}

export function LogsTelemetryPanel({ draft }: LogsTelemetryPanelProps) {
  const t = useTranslations("logging")
  const [testState, setTestState] = useState<TestProbeState>({ kind: "idle" })
  const [recentEvents, setRecentEvents] = useState<BehaviorEventRow[]>([])
  const [loadingPreview, setLoadingPreview] = useState(false)
  const [savedBehavior, setSavedBehavior] = useState(() => getBehaviorTelemetrySettings())
  const [savedTransports, setSavedTransports] = useState(
    () => getLoggingBootstrapState().transports
  )

  // Clear stale probe feedback when save/discard/reset changes draft status or
  // changedCount (React 19 state-from-props transition without an effect).
  const draftTransitionKey = `${draft.status}:${draft.changedCount}`
  const [prevDraftTransitionKey, setPrevDraftTransitionKey] = useState(draftTransitionKey)
  if (prevDraftTransitionKey !== draftTransitionKey) {
    setPrevDraftTransitionKey(draftTransitionKey)
    if (testState.kind !== "idle") setTestState({ kind: "idle" })
  }

  useEffect(() => {
    const unsubBehavior = subscribeBehaviorTelemetrySettings((_prev, next) => {
      setSavedBehavior(next)
    })
    const unsubLogging = subscribeLoggingBootstrapState((state) => {
      setSavedTransports(state.transports)
    })
    return () => {
      unsubBehavior()
      unsubLogging()
    }
  }, [])

  const behavior = draft.behaviorTelemetry
  const posthog = draft.transports.posthogConfig

  const managedAvailable = isValidPostHogProject(
    process.env.NEXT_PUBLIC_POSTHOG_HOST ?? "",
    process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN ?? ""
  )
  const byoAvailable = isValidPostHogProject(posthog.byo.host, posthog.byo.projectToken)
  // Resolve through the exact same deduplication helper `bootstrap.ts` uses
  // so Managed + BYO pointing at the same physical project expect the single
  // merged `posthog-managed` destination instead of falsely failing (audit A05a).
  const productDestinationIds = resolvePostHogDestinations(posthog)
    .filter((destination) => destination.productAnalytics)
    .map((destination) => `posthog-${destination.id}`)
  const hasProductDestination = productDestinationIds.length > 0

  // Saved/runtime destinations MUST come from persisted bootstrap state, never
  // unsaved draft toggles, and only include OTLP when an OTLP endpoint is
  // actually configured (audit A05/F05).
  const savedPostHogProductIds = resolvePostHogDestinations(savedTransports.posthogConfig)
    .filter((destination) => destination.productAnalytics)
    .map((destination) => `posthog-${destination.id}`)
  const hasSavedOtlpEndpoint =
    savedTransports.agentTraceOtlpConfig.preset === "grafana-cloud"
      ? savedTransports.agentTraceOtlpConfig.grafanaCloud.instanceId.trim().length > 0
      : savedTransports.agentTraceOtlpConfig.preset !== "off" &&
        savedTransports.agentTraceOtlpConfig.endpoint.trim().length > 0

  const refreshPreview = useCallback(async () => {
    setLoadingPreview(true)
    try {
      const rows = await listBehaviorEvents(20)
      setRecentEvents(rows)
    } catch {
      setRecentEvents([])
    } finally {
      setLoadingPreview(false)
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    void listBehaviorEvents(20)
      .then((rows) => {
        if (!cancelled) setRecentEvents(rows)
      })
      .catch(() => {
        if (!cancelled) setRecentEvents([])
      })
    return () => {
      cancelled = true
    }
  }, [draft.status])

  const exportEvents = async (format: "json" | "csv") => {
    const contents = await exportBehaviorEvents(format)
    const url = URL.createObjectURL(
      new Blob([contents], { type: format === "json" ? "application/json" : "text/csv" })
    )
    const anchor = document.createElement("a")
    anchor.href = url
    anchor.download = `cognia-behavior-events-${new Date().toISOString()}.${format}`
    anchor.click()
    URL.revokeObjectURL(url)
    void refreshPreview()
  }

  const destinationLabel = (id: string): string =>
    KNOWN_DESTINATION_IDS.has(id) ? t(`settings.posthog.testDestinationStatus.labels.${id}`) : id

  const savedDestinations: string[] = []
  if (savedBehavior.enabled && savedBehavior.destinations.local) savedDestinations.push("local")
  if (savedBehavior.enabled && savedBehavior.destinations.remote && hasSavedOtlpEndpoint) {
    savedDestinations.push("otlp")
  }
  if (savedBehavior.enabled) {
    for (const id of savedPostHogProductIds) {
      if (!savedDestinations.includes(id)) savedDestinations.push(id)
    }
  }

  const summaryKey = probeSummaryKey(testState)
  const probeDestinationIds =
    testState.kind === "completed"
      ? Array.from(
          new Set([...testState.expectedPostHogIds, ...testState.delivered, ...testState.failed])
        )
      : []

  return (
    <SettingsStack>
      <Alert data-testid="logs-telemetry-privacy">
        <ShieldIcon className="size-4" />
        <AlertTitle>{t("settings.posthog.privacyTitle")}</AlertTitle>
        <AlertDescription>{t("settings.posthog.privacyDescription")}</AlertDescription>
      </Alert>

      <SettingsBlock
        icon={<ActivitySquareIcon />}
        title={t("settings.behaviorTelemetry.title")}
        description={t("settings.behaviorTelemetry.disclosure")}
        testid="logs-telemetry-behavior"
        badge={
          <Badge variant={behavior.enabled ? "secondary" : "outline"} className="text-[10px]">
            {t(
              behavior.enabled ? "settings.behaviorTelemetry.on" : "settings.behaviorTelemetry.off"
            )}
          </Badge>
        }
      >
        <SettingsField
          htmlFor="behavior-telemetry-switch"
          label={t("settings.behaviorTelemetry.optIn")}
          description={t("settings.behaviorTelemetry.optInDesc")}
        >
          <Switch
            id="behavior-telemetry-switch"
            data-testid="behavior-telemetry-switch"
            checked={behavior.enabled}
            onCheckedChange={(enabled) => {
              draft.setBehaviorTelemetry((previous) => ({ ...previous, enabled }))
              setTestState({ kind: "idle" })
            }}
          />
        </SettingsField>

        <div className="space-y-3">
          <div>
            <p className="text-sm font-medium">
              {t("settings.behaviorTelemetry.destinations.title")}
            </p>
            <p className="text-xs text-muted-foreground">
              {t("settings.behaviorTelemetry.destinations.description")}
            </p>
          </div>
          {(["local", "remote"] as const).map((destination) => (
            <SettingsField
              key={destination}
              htmlFor={`behavior-telemetry-${destination}-switch`}
              label={t(`settings.behaviorTelemetry.destinations.${destination}.label`)}
              description={t(`settings.behaviorTelemetry.destinations.${destination}.description`)}
              disabled={!behavior.enabled}
            >
              <Switch
                id={`behavior-telemetry-${destination}-switch`}
                data-testid={`behavior-telemetry-${destination}-switch`}
                checked={behavior.destinations[destination]}
                disabled={!behavior.enabled}
                onCheckedChange={(checked) => {
                  draft.setBehaviorTelemetry((previous) => ({
                    ...previous,
                    destinations: { ...previous.destinations, [destination]: checked },
                  }))
                  setTestState({ kind: "idle" })
                }}
              />
            </SettingsField>
          ))}
        </div>

        <div className="space-y-3">
          <div>
            <p className="text-sm font-medium">
              {t("settings.behaviorTelemetry.categories.title")}
            </p>
            <p className="text-xs text-muted-foreground">
              {t("settings.behaviorTelemetry.categories.description")}
            </p>
          </div>
          <div className="grid gap-2 @md/settings-stack:grid-cols-2">
            {BEHAVIOR_TELEMETRY_CATEGORIES.map((category) => (
              <Surface
                key={category}
                className="flex items-center justify-between gap-3 rounded-lg border border-transparent bg-muted/50 p-2.5"
              >
                <Label
                  htmlFor={`behavior-telemetry-category-${category}`}
                  className="min-w-0 text-sm"
                >
                  {t(`settings.behaviorTelemetry.categories.${category}`)}
                </Label>
                <Switch
                  id={`behavior-telemetry-category-${category}`}
                  data-testid={`behavior-telemetry-category-${category}`}
                  checked={behavior.categories[category]}
                  disabled={!behavior.enabled}
                  onCheckedChange={(checked) => {
                    draft.setBehaviorTelemetry((previous) => ({
                      ...previous,
                      categories: { ...previous.categories, [category]: checked },
                    }))
                    setTestState({ kind: "idle" })
                  }}
                />
              </Surface>
            ))}
          </div>
        </div>

        <div className="grid gap-4 @md/settings-stack:grid-cols-2">
          <SliderField
            id="behavior-telemetry-sample-rate"
            label={t("settings.behaviorTelemetry.sampleRate")}
            valueLabel={`${Math.round(behavior.sampleRate * 100)}%`}
            value={Math.round(behavior.sampleRate * 100)}
            min={0}
            max={100}
            step={5}
            disabled={!behavior.enabled}
            onValueChange={(value) =>
              draft.setBehaviorTelemetry((previous) => ({ ...previous, sampleRate: value / 100 }))
            }
            testid="behavior-telemetry-sample-rate"
            className="border-b-0 pb-0"
          />
          <SliderField
            id="behavior-telemetry-retention-days"
            label={t("settings.behaviorTelemetry.retentionDays")}
            valueLabel={String(behavior.retentionDays)}
            value={behavior.retentionDays}
            min={1}
            max={365}
            disabled={!behavior.enabled || !behavior.destinations.local}
            onValueChange={(value) =>
              draft.setBehaviorTelemetry((previous) => ({ ...previous, retentionDays: value }))
            }
            testid="behavior-telemetry-retention-days"
            className="border-b-0 pb-0"
          />
          <div className="space-y-1.5">
            <Label htmlFor="behavior-telemetry-max-events" className="text-sm font-medium">
              {t("settings.behaviorTelemetry.maxStoredEvents")}
            </Label>
            {/* Clamping on every keystroke made this field unusable: the
                floor is three digits, so typing "5000" clamped "5" up to 100
                and the remaining digits appended to that. `ClampedNumberInput`
                keeps a local draft and clamps on commit. */}
            <ClampedNumberInput
              id="behavior-telemetry-max-events"
              value={behavior.maxStoredEvents}
              min={100}
              max={100000}
              integer
              disabled={!behavior.enabled || !behavior.destinations.local}
              onCommit={(maxStoredEvents) =>
                draft.setBehaviorTelemetry((previous) => ({ ...previous, maxStoredEvents }))
              }
            />
          </div>
        </div>

        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void exportEvents("json")}
          >
            {t("settings.behaviorTelemetry.exportJson")}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void exportEvents("csv")}
          >
            {t("settings.behaviorTelemetry.exportCsv")}
          </Button>
          <Button
            type="button"
            variant="destructive"
            size="sm"
            onClick={async () => {
              await clearBehaviorEvents()
              await refreshPreview()
            }}
          >
            {t("settings.behaviorTelemetry.clear")}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={loadingPreview}
            onClick={() => void refreshPreview()}
          >
            <RefreshCwIcon className="mr-1.5 size-3.5" />
            {t("settings.behaviorTelemetry.preview.refresh")}
          </Button>
        </div>

        <div
          className="space-y-3 border-t border-border/60 pt-4"
          data-testid="logs-telemetry-local-preview"
        >
          <div className="space-y-1">
            <p className="text-sm font-medium">{t("settings.behaviorTelemetry.preview.title")}</p>
            <p className="text-xs text-muted-foreground">
              {t("settings.behaviorTelemetry.preview.description")}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="text-muted-foreground">
              {t("settings.behaviorTelemetry.preview.savedPolicy")}:
            </span>
            <Badge
              variant={savedBehavior.enabled ? "secondary" : "outline"}
              className="text-[10px]"
            >
              {t(
                savedBehavior.enabled
                  ? "settings.behaviorTelemetry.on"
                  : "settings.behaviorTelemetry.off"
              )}
            </Badge>
            <span className="text-muted-foreground">
              {t("settings.behaviorTelemetry.preview.activeDestinations")}:
            </span>
            {savedDestinations.length > 0 ? (
              savedDestinations.map((id) => (
                <Badge key={id} variant="outline" className="text-[10px]">
                  {destinationLabel(id)}
                </Badge>
              ))
            ) : (
              <span className="text-muted-foreground">
                {t("settings.behaviorTelemetry.preview.none")}
              </span>
            )}
          </div>
          {draft.changedCount > 0 ? (
            <p className="text-xs text-muted-foreground">
              {t("settings.behaviorTelemetry.preview.unsavedNotice")}
            </p>
          ) : null}
          {recentEvents.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {t("settings.behaviorTelemetry.preview.empty")}
            </p>
          ) : (
            <ul className="max-h-56 space-y-1.5 overflow-y-auto pr-1 text-xs">
              {recentEvents.map((row) => {
                const category =
                  TELEMETRY_EVENT_CATALOG[row.eventName as TelemetryEventName]?.category
                return (
                  <li
                    key={row.id}
                    className="rounded-md border border-border/60 bg-muted/40 px-2.5 py-2"
                    data-testid="logs-telemetry-preview-row"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-mono font-medium">{row.eventName}</span>
                      <div className="flex items-center gap-1.5">
                        {category ? (
                          <Badge variant="outline" className="text-[10px]">
                            {t(`settings.behaviorTelemetry.categories.${category}`)}
                          </Badge>
                        ) : null}
                        <span className="font-mono text-[10px] text-muted-foreground">
                          {new Date(row.at).toISOString()}
                        </span>
                      </div>
                    </div>
                    <pre className="mt-1 overflow-x-auto font-mono text-[11px] text-muted-foreground">
                      {JSON.stringify(row.attributes)}
                    </pre>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      </SettingsBlock>

      <SettingsBlock
        title={t("settings.posthog.title")}
        description={t("settings.posthog.description")}
        testid="logs-telemetry-posthog"
      >
        <PostHogScopeControls
          title={t("settings.posthog.managed.title")}
          description={
            managedAvailable
              ? t("settings.posthog.managed.available")
              : t("settings.posthog.managed.unavailable")
          }
          disabled={!managedAvailable}
          disabledReason={t("settings.posthog.unavailableBadge")}
          productChecked={posthog.managed.productAnalytics}
          aiChecked={posthog.managed.aiObservability}
          productTestId="posthog-managed-product-switch"
          aiTestId="posthog-managed-ai-switch"
          onProductChange={(checked) => {
            draft.setPostHog("managed", "productAnalytics", checked)
            setTestState({ kind: "idle" })
          }}
          onAiChange={(checked) => {
            draft.setPostHog("managed", "aiObservability", checked)
            setTestState({ kind: "idle" })
          }}
        />

        <div className="space-y-4 border-t border-border/60 pt-4">
          <div>
            <h4 className="text-sm font-medium">{t("settings.posthog.byo.title")}</h4>
            <p className="text-xs text-muted-foreground">{t("settings.posthog.byo.description")}</p>
          </div>
          <div className="grid gap-4 @md/settings-stack:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="posthog-byo-host" className="text-xs">
                {t("settings.posthog.byo.host")}
              </Label>
              <Input
                id="posthog-byo-host"
                value={posthog.byo.host}
                // i18n-exempt: canonical PostHog ingestion origin
                placeholder="https://us.i.posthog.com"
                onChange={(event) => {
                  draft.setPostHog("byo", "host", event.target.value)
                  setTestState({ kind: "idle" })
                }}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="posthog-byo-token" className="text-xs">
                {t("settings.posthog.byo.token")}
              </Label>
              <Input
                id="posthog-byo-token"
                type="password"
                autoComplete="off"
                value={posthog.byo.projectToken}
                placeholder={t("settings.posthog.byo.tokenPlaceholder")}
                onChange={(event) => {
                  draft.setPostHog("byo", "projectToken", event.target.value)
                  setTestState({ kind: "idle" })
                }}
              />
              <p className="text-xs text-muted-foreground">{t("settings.posthog.byo.tokenHint")}</p>
            </div>
          </div>
          <PostHogScopeControls
            title={t("settings.posthog.byo.scopes")}
            description={t("settings.posthog.byo.scopesDescription")}
            disabled={!byoAvailable}
            disabledReason={t("settings.posthog.incompleteBadge")}
            productChecked={posthog.byo.productAnalytics}
            aiChecked={posthog.byo.aiObservability}
            productTestId="posthog-byo-product-switch"
            aiTestId="posthog-byo-ai-switch"
            onProductChange={(checked) => {
              draft.setPostHog("byo", "productAnalytics", checked)
              setTestState({ kind: "idle" })
            }}
            onAiChange={(checked) => {
              draft.setPostHog("byo", "aiObservability", checked)
              setTestState({ kind: "idle" })
            }}
          />
        </div>

        <div className="space-y-2 border-t border-border/60 pt-4">
          <div className="flex flex-wrap items-center gap-3">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={testState.kind === "running"}
              onClick={async () => {
                // Guard on `changedCount > 0` and `saving` as well as `dirty` so
                // edits made immediately after a save can never probe a stale
                // saved URL (audit A05b).
                if (
                  draft.changedCount > 0 ||
                  draft.status === "dirty" ||
                  draft.status === "saving"
                ) {
                  setTestState({ kind: "unsaved" })
                  return
                }
                if (!hasProductDestination) {
                  setTestState({ kind: "noProductDestination" })
                  return
                }
                setTestState({ kind: "running" })
                const delivery = await trackEventDelivery(
                  "telemetry.posthog.test",
                  { source: "settings" },
                  { flushImmediately: true }
                )
                setTestState({
                  kind: "completed",
                  skippedReason: delivery.skippedReason,
                  delivered: delivery.delivered,
                  failed: delivery.failed,
                  expectedPostHogIds: productDestinationIds,
                })
                void refreshPreview()
              }}
            >
              {t("settings.posthog.sendTest")}
            </Button>
            {summaryKey ? (
              <span className="text-xs text-muted-foreground" role="status">
                {t(`settings.posthog.testStatus.${summaryKey}`)}
              </span>
            ) : null}
          </div>
          {probeDestinationIds.length > 0 && testState.kind === "completed" ? (
            <div className="flex flex-wrap gap-1.5" data-testid="posthog-test-destination-results">
              {probeDestinationIds.map((id) => {
                const accepted = testState.delivered.includes(id)
                return (
                  <Badge
                    key={id}
                    variant={accepted ? "secondary" : "destructive"}
                    className="text-[10px]"
                    data-testid={`posthog-test-result-${id}`}
                  >
                    {destinationLabel(id)}:{" "}
                    {t(
                      accepted
                        ? "settings.posthog.testDestinationStatus.accepted"
                        : "settings.posthog.testDestinationStatus.failed"
                    )}
                  </Badge>
                )
              })}
            </div>
          ) : null}
        </div>
      </SettingsBlock>
    </SettingsStack>
  )
}
