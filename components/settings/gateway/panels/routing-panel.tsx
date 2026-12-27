"use client"

/**
 * Settings → Gateway → Routing & protection.
 *
 * Unifies upstream health, timeouts, failover retries, cooldowns, subscription
 * rotation, concurrency caps, and outbound field stripping behind four focused
 * sub-tabs so operators never wade through a multi-screen scroll:
 *
 * - `live`: parked upstream accounts + interactive alias self-check
 * - `timeouts`: 4-stage lifecycle timeline (including `streamHeaderTimeoutSecs`),
 *   retry policy, backoff schedule preview, and local routing engine switch
 * - `protection`: cooldown policy, permanent-disable keywords, subscription
 *   account rotation, and per-key / per-upstream concurrency caps
 * - `stripping`: outbound field stripping rules with a live payload preview
 */

import { useCallback, useEffect, useMemo, useState } from "react"
import { providerDisplayName } from "@cognia/provider-routing/provider-model-catalog"
import { useVisibilityAwareInterval } from "@/hooks/ui/use-visibility-aware-interval"
import { useTranslations } from "next-intl"
import {
  CheckCircle2Icon,
  GaugeIcon,
  GitBranchIcon,
  RefreshCwIcon,
  RepeatIcon,
  ScissorsIcon,
  ShieldIcon,
  StethoscopeIcon,
  TimerIcon,
  TimerResetIcon,
  XCircleIcon,
} from "lucide-react"
import { toast } from "sonner"

import {
  MotionCollapse,
  MotionReveal,
  MotionStatusSwap,
} from "@/components/chat/motion/motion-reveal"
import { SettingsEmptyState } from "@/components/settings/common/settings-section"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Field, FieldContent, FieldDescription, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Item, ItemContent, ItemDescription, ItemGroup, ItemTitle } from "@/components/ui/item"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Spinner } from "@/components/ui/spinner"
import { Switch } from "@/components/ui/switch"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { useModelLabel } from "@/hooks/ai/use-model-label"
import { useProviderModelSources } from "@/hooks/ai/use-model-settings"
import { useStableCallback } from "@/hooks/ui/use-stable-callback"
import { isValidFieldStripException } from "@/lib/gateway/config-schema"
import { gatewayProbeUpstream, gatewayResetCooldowns } from "@/lib/tauri/gateway"
import { cn } from "@/lib/utils"
import type { GatewayKeyCooldown, GatewayUpstreamProbeResult } from "@/types/gateway"

import { clampNumber } from "../../common/clamped-number-input"
import { NumberRow } from "../../common/number-row"
import type { GatewayPanelContext } from "../gateway-section"
import type { GatewayRoutingSubTab } from "../nav-config"
import { BindTimeBadge } from "../shared/bind-time-badge"
import { ChipInput } from "../shared/chip-input"
import { GatewayPanelSection, GatewayPanelStack } from "../shared/panel-section"
import { SnapshotProblems } from "../shared/snapshot-problems"

const U32_MAX = 4_294_967_295
const PREVIEW_PROVIDERS = ["openai", "anthropic", "google", "groq"] as const
const SAMPLE_PAYLOAD_FIELDS: ReadonlyArray<readonly [string, string]> = [
  ["model", '"claude-sonnet-5"'],
  ["messages", "[...]"],
  ["service_tier", '"auto"'],
  ["store", "true"],
  ["safety_identifier", '"usr_9f2a"'],
  ["stream_options.include_obfuscation", "true"],
]

type CooldownAction = "refresh" | `reset:${string}`

const RESET_ALL: CooldownAction = "reset:*"

/** A retry status is an integer HTTP status in the 1xx–5xx range. */
export function isValidRetryStatus(value: string): boolean {
  if (!/^\d{3}$/.test(value)) return false
  const code = Number(value)
  return code >= 100 && code <= 599
}

/** Parked rows grouped by provider, providers in first-seen order. */
export function groupCooldownsByProvider(
  cooldowns: readonly GatewayKeyCooldown[]
): Array<[string, GatewayKeyCooldown[]]> {
  const groups = new Map<string, GatewayKeyCooldown[]>()
  for (const row of cooldowns) {
    const rows = groups.get(row.providerId)
    if (rows) rows.push(row)
    else groups.set(row.providerId, [row])
  }
  return [...groups.entries()]
}

export interface GatewayRoutingPanelProps {
  ctx: GatewayPanelContext
  cooldowns: GatewayKeyCooldown[]
  activeTab?: GatewayRoutingSubTab
  onTabChange?: (tab: GatewayRoutingSubTab) => void
  onRefreshStatus: () => Promise<void>
  onRefreshCooldowns: () => Promise<void>
}

export function GatewayRoutingPanel({
  ctx,
  cooldowns,
  activeTab,
  onTabChange,
  onRefreshStatus,
  onRefreshCooldowns,
}: GatewayRoutingPanelProps) {
  const t = useTranslations("settings.gateway")
  const { config, status, persist, pendingRestartFields } = ctx
  const providerSources = useProviderModelSources()
  const providerName = (providerId: string) => providerDisplayName(providerId, providerSources)
  const [localSubTab, setLocalSubTab] = useState<GatewayRoutingSubTab>(activeTab ?? "live")
  const subTab = activeTab ?? localSubTab
  const setSubTab = (next: GatewayRoutingSubTab) => {
    if (onTabChange) onTabChange(next)
    else setLocalSubTab(next)
  }
  const [cooldownAction, setCooldownAction] = useState<CooldownAction | null>(null)
  const [previewProvider, setPreviewProvider] = useState<string>("openai")

  const previewProviders = useMemo(() => {
    const dynamic = config.fieldStripAllow
      .map((entry) => entry.slice(0, entry.indexOf(":")).trim())
      .filter(Boolean)
    return [...new Set([...PREVIEW_PROVIDERS, ...dynamic])]
  }, [config.fieldStripAllow])

  const groups = useMemo(() => groupCooldownsByProvider(cooldowns), [cooldowns])
  const connectPending = pendingRestartFields.includes("connectTimeoutSecs")
  const running = status?.running ?? false
  const aliases = status?.modelAliases ?? []

  async function refreshCooldownsSafe() {
    try {
      await onRefreshCooldowns()
    } catch {
      toast.error(t("cooldownsRefreshFailed"))
    }
  }

  async function runCooldownAction(action: CooldownAction) {
    setCooldownAction(action)
    try {
      if (action !== "refresh") {
        const provider = action.slice("reset:".length)
        const count =
          provider === "*" ? await gatewayResetCooldowns() : await gatewayResetCooldowns(provider)
        toast.success(t("cooldownsResetSuccess", { count }))
      }
      await refreshCooldownsSafe()
    } catch {
      toast.error(t("cooldownsResetFailed"))
    } finally {
      setCooldownAction(null)
    }
  }

  const onCooldownElapsed = useStableCallback(() => {
    void onRefreshCooldowns().catch(() => {})
  })

  const backoffSteps = [0, 1, 2, 3].map((i) =>
    Math.min(config.retryBackoffMaxMs, config.retryBackoffBaseMs * Math.pow(2, i))
  )

  const headerVal = config.streamHeaderTimeoutSecs ?? null
  const headerDisplay =
    headerVal == null
      ? config.streamIdleTimeoutSecs === 0
        ? t("timeoutUnlimited")
        : t("timeoutInherit", { seconds: config.streamIdleTimeoutSecs })
      : headerVal === 0
        ? t("timeoutUnlimited")
        : `${headerVal}s`

  const sampleFields = useMemo(() => {
    const known = new Set(SAMPLE_PAYLOAD_FIELDS.map(([k]) => k))
    const extras = config.strippedRequestFields
      .filter((field) => !known.has(field))
      .map((field) => [field, '"..."'] as const)
    return [...SAMPLE_PAYLOAD_FIELDS, ...extras]
  }, [config.strippedRequestFields])

  return (
    <Tabs
      value={subTab}
      onValueChange={(value) => setSubTab(value as GatewayRoutingSubTab)}
      className="gap-4"
      data-testid="gateway-routing-tabs"
    >
      <TabsList className="h-auto flex-wrap">
        <TabsTrigger value="live" className="text-xs" data-testid="gateway-routing-tab-live">
          <StethoscopeIcon className="size-3.5" aria-hidden />
          {t("routingTabLive")}
          {cooldowns.length > 0 ? (
            <Badge
              variant={cooldowns.some((c) => c.permanent) ? "destructive" : "secondary"}
              className="px-1.5 text-[10px]"
            >
              {cooldowns.length}
            </Badge>
          ) : null}
        </TabsTrigger>
        <TabsTrigger
          value="timeouts"
          className="text-xs"
          data-testid="gateway-routing-tab-timeouts"
        >
          <TimerIcon className="size-3.5" aria-hidden />
          {t("routingTabTimeouts")}
          {connectPending ? (
            <Badge variant="warning" className="px-1.5 text-[10px]">
              !
            </Badge>
          ) : null}
        </TabsTrigger>
        <TabsTrigger
          value="protection"
          className="text-xs"
          data-testid="gateway-routing-tab-protection"
        >
          <TimerResetIcon className="size-3.5" aria-hidden />
          {t("routingTabProtection")}
        </TabsTrigger>
        <TabsTrigger
          value="stripping"
          className="text-xs"
          data-testid="gateway-routing-tab-stripping"
        >
          <ScissorsIcon className="size-3.5" aria-hidden />
          {t("routingTabStripping")}
        </TabsTrigger>
      </TabsList>

      {/* Tab 1: Live parked accounts & interactive upstream self-check */}
      <TabsContent value="live" className="mt-0">
        <GatewayPanelStack>
          <SnapshotProblems problems={status?.snapshotProblems} />
          {status?.routingStrategyUnavailable ? (
            <Alert variant="destructive">
              <AlertDescription>
                {t("strategyUnavailable", { strategy: status.routingStrategyUnavailable })}
              </AlertDescription>
            </Alert>
          ) : null}

          <GatewayPanelSection
            icon={<ShieldIcon className="size-4" />}
            title={t("cooldownsHeading")}
            description={t("cooldownsHelp")}
            badge={cooldowns.length > 0 ? String(cooldowns.length) : undefined}
            badgeVariant={cooldowns.some((c) => c.permanent) ? "destructive" : "secondary"}
            action={
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={cooldownAction !== null}
                  onClick={() => void runCooldownAction("refresh")}
                  data-testid="gateway-cooldowns-refresh"
                >
                  <RefreshCwIcon
                    className={cn(
                      "mr-1.5 size-3.5",
                      cooldownAction === "refresh" && "animate-spin"
                    )}
                    aria-hidden
                  />
                  {t("cooldownsRefresh")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={cooldownAction !== null || cooldowns.length === 0}
                  onClick={() => void runCooldownAction(RESET_ALL)}
                >
                  {cooldownAction === RESET_ALL ? (
                    <Spinner className="mr-1.5 size-3.5" aria-hidden />
                  ) : null}
                  {t(cooldownAction === RESET_ALL ? "cooldownsResetting" : "cooldownsReset")}
                </Button>
              </div>
            }
          >
            {cooldowns.length === 0 ? (
              <SettingsEmptyState
                icon={<ShieldIcon className="size-5" />}
                title={t("cooldownsEmpty")}
                className="py-6"
              />
            ) : (
              <div className="flex flex-col gap-3" data-testid="gateway-cooldowns">
                {groups.map(([providerId, rows], groupIndex) => {
                  const action: CooldownAction = `reset:${providerId}`
                  return (
                    <MotionReveal key={providerId} index={groupIndex}>
                      <section
                        aria-label={providerName(providerId)}
                        className="overflow-hidden rounded-md border"
                        data-testid={`gateway-cooldown-group-${providerId}`}
                      >
                        <div className="flex items-center justify-between gap-2 border-b bg-muted/40 px-3 py-1.5">
                          <span className="min-w-0 truncate text-xs font-medium">
                            {providerName(providerId)}
                          </span>
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            disabled={cooldownAction !== null}
                            onClick={() => void runCooldownAction(action)}
                            aria-label={t("cooldownsRestoreProviderAria", {
                              provider: providerName(providerId),
                            })}
                          >
                            {cooldownAction === action ? (
                              <Spinner className="size-3" aria-hidden />
                            ) : null}
                            {t("cooldownsRestoreProvider")}
                          </Button>
                        </div>
                        <ItemGroup>
                          {rows.map((c) => (
                            <Item
                              key={`${c.providerId}-${c.keyHint}`}
                              role="listitem"
                              size="sm"
                              className="rounded-none"
                            >
                              <ItemContent className="min-w-0">
                                <ItemTitle className="w-full truncate font-mono text-xs">
                                  {c.keyHint}
                                </ItemTitle>
                                {c.reason ? (
                                  <ItemDescription
                                    className="line-clamp-none break-words text-[11px]"
                                    data-testid={`gateway-cooldown-reason-${c.providerId}`}
                                  >
                                    {c.reason}
                                  </ItemDescription>
                                ) : null}
                              </ItemContent>
                              {c.permanent ? (
                                <Badge variant="destructive" className="shrink-0">
                                  {t("cooldownsPermanent")}
                                </Badge>
                              ) : (
                                <CooldownCountdown
                                  untilMs={c.untilMs}
                                  onElapsed={onCooldownElapsed}
                                />
                              )}
                            </Item>
                          ))}
                        </ItemGroup>
                      </section>
                    </MotionReveal>
                  )
                })}
              </div>
            )}
          </GatewayPanelSection>

          <UpstreamSelfCheckSection
            running={running}
            aliases={aliases}
            onProbed={onRefreshStatus}
          />
        </GatewayPanelStack>
      </TabsContent>

      {/* Tab 2: Request lifecycle timeouts, failover retries, and routing engine */}
      <TabsContent value="timeouts" className="mt-0">
        <GatewayPanelStack>
          <GatewayPanelSection
            icon={<TimerIcon className="size-4" />}
            title={t("timeoutsHeading")}
            description={t("timeoutsHelp")}
          >
            <div
              className="grid grid-cols-2 gap-2 rounded-md bg-muted/50 p-3 @lg/gateway-pane:grid-cols-4"
              data-testid="gateway-timeout-timeline"
            >
              <TimelineCell label={t("timelineConnect")} value={`${config.connectTimeoutSecs}s`} />
              <TimelineCell label={t("timelineStreamHeader")} value={headerDisplay} accent />
              <TimelineCell
                label={t("timelineStreamIdle")}
                value={
                  config.streamIdleTimeoutSecs === 0
                    ? t("timeoutUnlimited")
                    : `${config.streamIdleTimeoutSecs}s`
                }
              />
              <TimelineCell
                label={t("timelineRequestTotal")}
                value={
                  config.requestTimeoutSecs === 0
                    ? t("timeoutUnlimited")
                    : `${config.requestTimeoutSecs}s`
                }
              />
            </div>

            <NumberRow
              id="gw-connect-timeout"
              label={t("connectTimeout")}
              help={t("connectTimeoutHelp")}
              adornment={
                <BindTimeBadge field="connectTimeoutSecs" pending={pendingRestartFields} />
              }
              value={config.connectTimeoutSecs}
              min={1}
              max={600}
              onCommit={(v) => void persist({ connectTimeoutSecs: v })}
            />
            <OptionalStreamHeaderTimeoutRow
              value={config.streamHeaderTimeoutSecs}
              idleFallback={config.streamIdleTimeoutSecs}
              onCommit={(next) => void persist({ streamHeaderTimeoutSecs: next })}
            />
            <NumberRow
              id="gw-request-timeout"
              label={t("requestTimeout")}
              help={t("requestTimeoutHelp")}
              value={config.requestTimeoutSecs}
              min={0}
              max={3600}
              onCommit={(v) => void persist({ requestTimeoutSecs: v })}
            />
            <NumberRow
              id="gw-stream-idle"
              label={t("streamIdleTimeout")}
              help={t("streamIdleTimeoutHelp")}
              value={config.streamIdleTimeoutSecs}
              min={0}
              max={3600}
              onCommit={(v) => void persist({ streamIdleTimeoutSecs: v })}
            />
          </GatewayPanelSection>

          <GatewayPanelSection
            icon={<RepeatIcon className="size-4" />}
            title={t("reliabilityHeading")}
            description={t("reliabilityHelp")}
            badge={t("liveBadge")}
            badgeVariant="secondary"
          >
            <p className="font-mono text-xs text-muted-foreground">
              {t("backoffSchedulePreview", {
                steps: backoffSteps.map((ms) => `${ms}ms`).join(" → "),
                cap: config.maxRetryWaitMs,
              })}
            </p>
            <NumberRow
              id="gw-max-retries"
              label={t("maxRetries")}
              help={t("maxRetriesHelp")}
              value={config.maxRetries}
              min={0}
              max={20}
              onCommit={(v) => void persist({ maxRetries: v })}
            />

            <div className="space-y-2">
              <Label>{t("retryStatusCodes")}</Label>
              <ChipInput
                values={config.retryStatusCodes.map(String)}
                onCommit={(next) => void persist({ retryStatusCodes: next.map(Number) })}
                validate={(value) =>
                  isValidRetryStatus(value) ? null : t("retryStatusCodesInvalid")
                }
                placeholder={t("retryStatusCodesPlaceholder")}
                ariaLabel={t("retryStatusCodes")}
                addLabel={t("add")}
                removeLabel={t("remove")}
              />
              <p className="text-xs text-muted-foreground">{t("retryStatusCodesHelp")}</p>
            </div>

            <NumberRow
              id="gw-retry-backoff-base"
              label={t("retryBackoffBase")}
              help={t("retryBackoffBaseHelp")}
              value={config.retryBackoffBaseMs}
              min={0}
              max={config.retryBackoffMaxMs}
              onCommit={(v) => void persist({ retryBackoffBaseMs: v })}
            />
            <NumberRow
              id="gw-retry-backoff-max"
              label={t("retryBackoffMax")}
              help={t("retryBackoffMaxHelp")}
              value={config.retryBackoffMaxMs}
              min={config.retryBackoffBaseMs}
              max={U32_MAX}
              onCommit={(v) => void persist({ retryBackoffMaxMs: v })}
            />
            <NumberRow
              id="gw-max-retry-wait"
              label={t("maxRetryWait")}
              help={t("maxRetryWaitHelp")}
              value={config.maxRetryWaitMs}
              min={0}
              max={U32_MAX}
              onCommit={(v) => void persist({ maxRetryWaitMs: v })}
            />

            <Field orientation="horizontal">
              <FieldContent>
                <FieldLabel htmlFor="gw-respect-retry-after">{t("respectRetryAfter")}</FieldLabel>
                <FieldDescription>{t("respectRetryAfterHelp")}</FieldDescription>
              </FieldContent>
              <Switch
                id="gw-respect-retry-after"
                checked={config.respectRetryAfter}
                onCheckedChange={(checked) => void persist({ respectRetryAfter: checked })}
              />
            </Field>
          </GatewayPanelSection>

          <GatewayPanelSection
            icon={<GitBranchIcon className="size-4" />}
            title={t("routingEngineHeading")}
            description={t("routingEngineHelp")}
            badge={t("liveBadge")}
            badgeVariant="secondary"
          >
            <Field orientation="horizontal">
              <FieldContent>
                <FieldLabel htmlFor="gw-local-routing-v2">{t("gatewayLocalRoutingV2")}</FieldLabel>
                <FieldDescription>{t("gatewayLocalRoutingV2Help")}</FieldDescription>
              </FieldContent>
              <Switch
                id="gw-local-routing-v2"
                checked={config.gatewayLocalRoutingV2}
                onCheckedChange={(checked) => void persist({ gatewayLocalRoutingV2: checked })}
              />
            </Field>
          </GatewayPanelSection>
        </GatewayPanelStack>
      </TabsContent>

      {/* Tab 3: Cooldown policy, subscription rotation, and concurrency caps */}
      <TabsContent value="protection" className="mt-0">
        <GatewayPanelStack>
          <GatewayPanelSection
            icon={<TimerResetIcon className="size-4" />}
            title={t("cooldownHeading")}
            description={t("cooldownHelp")}
            badge={t("liveBadge")}
            badgeVariant="secondary"
          >
            <NumberRow
              id="gw-cooldown-fallback"
              label={t("cooldownFallback")}
              help={t("cooldownFallbackHelp")}
              value={config.cooldownFallbackSecs}
              min={0}
              max={3600}
              onCommit={(v) => void persist({ cooldownFallbackSecs: v })}
            />
            <NumberRow
              id="gw-overload-cooldown"
              label={t("overloadCooldown")}
              help={t("overloadCooldownHelp")}
              value={config.overloadCooldownSecs}
              min={0}
              max={3600}
              onCommit={(v) => void persist({ overloadCooldownSecs: v })}
            />
            <div className="space-y-2">
              <Label>{t("disableKeywords")}</Label>
              <ChipInput
                values={config.disableKeywords}
                onCommit={(next) => void persist({ disableKeywords: next })}
                placeholder={t("disableKeywordsPlaceholder")}
                ariaLabel={t("disableKeywords")}
                addLabel={t("add")}
                removeLabel={t("remove")}
              />
              <p className="text-xs text-muted-foreground">{t("disableKeywordsHelp")}</p>
            </div>
          </GatewayPanelSection>

          {(status?.subscriptionRotationProviders ?? []).length > 0 ? (
            <GatewayPanelSection
              icon={<RepeatIcon className="size-4" />}
              title={t("subscriptionRotationHeading")}
              description={t("subscriptionRotationHelp")}
              badge={t("liveBadge")}
              badgeVariant="secondary"
            >
              {(status?.subscriptionRotationProviders ?? []).map(({ providerId, accountCount }) => (
                <div key={providerId} className="flex items-center gap-2">
                  <Checkbox
                    id={`gw-rotate-${providerId}`}
                    aria-label={t("subscriptionRotationProvider", {
                      provider: providerName(providerId),
                      count: accountCount,
                    })}
                    checked={config.subscriptionRotationProviderIds?.includes(providerId) ?? false}
                    onCheckedChange={(checked) =>
                      void persist({
                        subscriptionRotationProviderIds:
                          checked === true
                            ? [
                                ...new Set([
                                  ...(config.subscriptionRotationProviderIds ?? []),
                                  providerId,
                                ]),
                              ]
                            : (config.subscriptionRotationProviderIds ?? []).filter(
                                (id) => id !== providerId
                              ),
                      })
                    }
                  />
                  <Label htmlFor={`gw-rotate-${providerId}`}>
                    {t("subscriptionRotationProvider", {
                      provider: providerName(providerId),
                      count: accountCount,
                    })}
                  </Label>
                </div>
              ))}
            </GatewayPanelSection>
          ) : null}

          <GatewayPanelSection
            icon={<GaugeIcon className="size-4" />}
            title={t("concurrencyHeading")}
            description={t("concurrencyHelp")}
            badge={t("liveBadge")}
            badgeVariant="secondary"
          >
            <NumberRow
              id="gw-cc-per-key"
              label={t("maxConcurrentPerKey")}
              help={t("maxConcurrentPerKeyHelp")}
              value={config.maxConcurrentPerKey}
              min={0}
              max={1000}
              onCommit={(v) => void persist({ maxConcurrentPerKey: v })}
            />
            <NumberRow
              id="gw-cc-per-upstream"
              label={t("maxConcurrentPerUpstreamKey")}
              help={t("maxConcurrentPerUpstreamKeyHelp")}
              value={config.maxConcurrentPerUpstreamKey}
              min={0}
              max={1000}
              onCommit={(v) => void persist({ maxConcurrentPerUpstreamKey: v })}
            />
            <NumberRow
              id="gw-cc-wait"
              label={t("concurrencyWait")}
              help={t("concurrencyWaitHelp")}
              value={config.concurrencyWaitMs}
              min={0}
              max={120000}
              onCommit={(v) => void persist({ concurrencyWaitMs: v })}
            />
          </GatewayPanelSection>
        </GatewayPanelStack>
      </TabsContent>

      {/* Tab 4: Outbound field stripping with live payload preview */}
      <TabsContent value="stripping" className="mt-0">
        <GatewayPanelSection
          icon={<ScissorsIcon className="size-4" />}
          title={t("fieldStripHeading")}
          description={t("fieldStripHelp")}
          badge={t("liveBadge")}
          badgeVariant="secondary"
        >
          <div
            className="flex flex-col gap-2 rounded-md border bg-muted/35 p-3"
            data-testid="gateway-strip-preview"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-medium">{t("stripPreviewTitle")}</span>
              <div className="flex items-center gap-2">
                <Label
                  htmlFor="gw-strip-preview-provider"
                  className="text-[11px] text-muted-foreground"
                >
                  {t("stripPreviewProvider")}
                </Label>
                <Select value={previewProvider} onValueChange={setPreviewProvider}>
                  <SelectTrigger
                    id="gw-strip-preview-provider"
                    size="sm"
                    className="h-7 w-32 text-xs"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {previewProviders.map((prov) => (
                      <SelectItem key={prov} value={prov}>
                        {prov}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
            <div className="flex flex-col gap-1 font-mono text-[11px]">
              {sampleFields.map(([key, sampleValue]) => {
                const stripped = config.strippedRequestFields.includes(key)
                const allowed =
                  stripped && config.fieldStripAllow.includes(`${previewProvider}:${key}`)
                return (
                  <div
                    key={key}
                    className={cn(
                      "flex items-center justify-between gap-2 rounded px-2 py-0.5",
                      allowed
                        ? "bg-success/12 text-success-ink"
                        : stripped
                          ? "bg-destructive/10 text-destructive line-through"
                          : "text-muted-foreground"
                    )}
                  >
                    <span className="truncate">
                      {/* i18n-exempt: JSON key syntax of a request body sample, not prose */}
                      &quot;{key}&quot;: {sampleValue}
                    </span>
                    <span className="shrink-0 font-sans text-[10px] no-underline">
                      {t(
                        allowed ? "stripTagAllowed" : stripped ? "stripTagRemoved" : "stripTagKept"
                      )}
                    </span>
                  </div>
                )
              })}
            </div>
          </div>

          <div className="space-y-2">
            <Label>{t("strippedFields")}</Label>
            <ChipInput
              values={config.strippedRequestFields}
              onCommit={(next) => void persist({ strippedRequestFields: next })}
              placeholder={t("strippedFieldsPlaceholder")}
              ariaLabel={t("strippedFields")}
              addLabel={t("add")}
              removeLabel={t("remove")}
            />
            <p className="text-xs text-muted-foreground">{t("strippedFieldsHelp")}</p>
          </div>

          <div className="space-y-2">
            <Label>{t("fieldStripAllow")}</Label>
            <ChipInput
              values={config.fieldStripAllow}
              onCommit={(next) => void persist({ fieldStripAllow: next })}
              validate={(value) =>
                isValidFieldStripException(value) ? null : t("fieldStripAllowInvalid")
              }
              placeholder={t("fieldStripAllowPlaceholder")}
              ariaLabel={t("fieldStripAllow")}
              addLabel={t("add")}
              removeLabel={t("remove")}
            />
            <p className="text-xs text-muted-foreground">{t("fieldStripAllowHelp")}</p>
          </div>
        </GatewayPanelSection>
      </TabsContent>
    </Tabs>
  )
}

function TimelineCell({
  label,
  value,
  accent = false,
}: {
  label: string
  value: string
  accent?: boolean
}) {
  return (
    <div
      className={cn(
        "flex flex-col gap-0.5 border-l-2 pl-2",
        accent ? "border-info" : "border-primary"
      )}
    >
      <span className="text-[11px] text-muted-foreground">{label}</span>
      <span className="font-mono text-xs font-semibold tabular-nums">{value}</span>
    </div>
  )
}

/**
 * Optional numeric row for `streamHeaderTimeoutSecs`: blank clears back to
 * `undefined` (inherit `streamIdleTimeoutSecs`), `0` disables, positive ints
 * clamp to `[0, 3600]`.
 */
function OptionalStreamHeaderTimeoutRow({
  value,
  idleFallback,
  onCommit,
}: {
  value: number | null | undefined
  idleFallback: number
  onCommit: (next: number | undefined) => void
}) {
  const t = useTranslations("settings.gateway")
  const committedStr = value == null ? "" : String(value)
  const [seed, setSeed] = useState(committedStr)
  const [draft, setDraft] = useState(committedStr)

  if (seed !== committedStr) {
    setSeed(committedStr)
    setDraft(committedStr)
  }

  function commitDraft() {
    const trimmed = draft.trim()
    if (trimmed === "") {
      if (value != null) onCommit(undefined)
      return
    }
    const parsed = Number(trimmed)
    if (!Number.isFinite(parsed) || parsed < 0) {
      setDraft(committedStr)
      return
    }
    const next = clampNumber(parsed, 0, 3600, true)
    setDraft(String(next))
    if (next !== value) onCommit(next)
  }

  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-4">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
          <Label htmlFor="gw-stream-header-timeout">{t("streamHeaderTimeout")}</Label>
          <Badge variant="secondary" className="text-[10px] font-normal">
            {t("liveBadge")}
          </Badge>
        </div>
        <Input
          id="gw-stream-header-timeout"
          type="number"
          min={0}
          max={3600}
          className="w-28"
          value={draft}
          placeholder={String(idleFallback)}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commitDraft}
          onKeyDown={(e) => {
            if (e.key === "Enter") commitDraft()
            else if (e.key === "Escape") setDraft(committedStr)
          }}
        />
      </div>
      <p className="text-xs text-muted-foreground">{t("streamHeaderTimeoutHelp")}</p>
    </div>
  )
}

function UpstreamSelfCheckSection({
  running,
  aliases,
  onProbed,
}: {
  running: boolean
  aliases: readonly string[]
  onProbed: () => Promise<void>
}) {
  const t = useTranslations("settings.gateway")
  const modelLabel = useModelLabel()
  const [model, setModel] = useState("")
  const [busy, setBusy] = useState(false)
  const [results, setResults] = useState<GatewayUpstreamProbeResult[] | null>(null)
  const [error, setError] = useState<string | null>(null)

  const onProbe = useCallback(async () => {
    const target = model.trim()
    if (!target) return
    setBusy(true)
    setError(null)
    try {
      const rows = await gatewayProbeUpstream(target)
      setResults(rows)
      await onProbed()
    } catch (e) {
      setResults(null)
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }, [model, onProbed])

  const okCount = (results ?? []).filter((row) => row.ok).length
  const maxLatency = Math.max(...(results ?? []).map((r) => r.latencyMs), 100)

  return (
    <GatewayPanelSection
      icon={<StethoscopeIcon className="size-4" />}
      title={t("selfCheckHeading")}
      description={t("selfCheckHelp")}
    >
      {aliases.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-xs text-muted-foreground">{t("selfCheckAliasQuickPick")}</span>
          {aliases.map((alias) => (
            <Button
              key={alias}
              type="button"
              size="xs"
              variant={model === alias ? "default" : "outline"}
              className="rounded-full font-mono"
              onClick={() => setModel(alias)}
            >
              {alias}
            </Button>
          ))}
        </div>
      ) : null}

      <div className="flex flex-col gap-2 @lg/gateway-pane:flex-row @lg/gateway-pane:items-end">
        <div className="min-w-0 flex-1 space-y-1">
          <Label htmlFor="gw-probe-model" className="text-xs">
            {t("selfCheckModel")}
          </Label>
          <Input
            id="gw-probe-model"
            value={model}
            placeholder={t("selfCheckModelPlaceholder")}
            className="font-mono text-xs"
            onChange={(e) => setModel(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== "Enter") return
              e.preventDefault()
              void onProbe()
            }}
          />
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="self-start @lg/gateway-pane:self-auto"
          disabled={!running || busy || !model.trim()}
          onClick={() => void onProbe()}
          data-testid="gateway-probe-run"
        >
          {busy ? (
            <Spinner className="mr-1.5 size-3.5" aria-hidden />
          ) : (
            <StethoscopeIcon className="mr-1.5 size-3.5" aria-hidden />
          )}
          {t("selfCheckRun")}
        </Button>
      </div>

      {!running ? (
        <Alert>
          <AlertDescription>{t("selfCheckNeedsRunning")}</AlertDescription>
        </Alert>
      ) : null}
      <p className="text-xs text-muted-foreground">{t("selfCheckBillingWarning")}</p>

      <MotionCollapse open={error !== null}>
        {error ? (
          <Alert variant="destructive" data-testid="gateway-probe-error">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}
      </MotionCollapse>

      <MotionCollapse open={results !== null && results.length > 0}>
        <div className="flex flex-col gap-2">
          <p className="text-xs text-muted-foreground" data-testid="gateway-probe-summary">
            {t("selfCheckSummary", { ok: okCount, total: results?.length ?? 0 })}
          </p>
          <ItemGroup className="gap-1.5" data-testid="gateway-probe-results">
            {(results ?? []).map((row, index) => {
              const barPct = Math.max(8, Math.round((row.latencyMs / maxLatency) * 100))
              return (
                <MotionReveal key={`${row.providerId}-${row.modelId}`} index={index}>
                  <Item role="listitem" size="sm" variant="muted" className="items-start">
                    <ItemContent className="min-w-0 gap-1.5">
                      <ItemTitle className="w-full truncate text-xs">
                        {modelLabel({ providerId: row.providerId, model: row.modelId })}
                      </ItemTitle>
                      <div className="flex items-center gap-2">
                        <div className="h-2 flex-1 overflow-hidden rounded-full bg-muted">
                          <div
                            className={cn(
                              "h-full rounded-full",
                              row.ok ? "bg-success" : "bg-destructive"
                            )}
                            style={{ width: `${barPct}%` }}
                          />
                        </div>
                        <ItemDescription className="line-clamp-none shrink-0 text-xs tabular-nums">
                          {t("latencyMs", { ms: row.latencyMs })}
                        </ItemDescription>
                      </div>
                      {row.error ? (
                        <p
                          className="whitespace-pre-wrap break-words text-[11px] text-destructive"
                          data-testid={`gateway-probe-error-${row.providerId}`}
                        >
                          {row.error}
                        </p>
                      ) : null}
                    </ItemContent>
                    <MotionStatusSwap swapKey={`${row.providerId}-${row.ok}`}>
                      <Badge
                        variant={row.ok ? "secondary" : "destructive"}
                        aria-label={t(row.ok ? "logFilterOk" : "logFilterErrors")}
                      >
                        {row.ok ? (
                          <CheckCircle2Icon className="size-3.5" aria-hidden />
                        ) : (
                          <XCircleIcon className="size-3.5" aria-hidden />
                        )}
                        {row.status ?? t("selfCheckNoStatus")}
                      </Badge>
                    </MotionStatusSwap>
                  </Item>
                </MotionReveal>
              )
            })}
          </ItemGroup>
        </div>
      </MotionCollapse>
    </GatewayPanelSection>
  )
}

function CooldownCountdown({ untilMs, onElapsed }: { untilMs: number; onElapsed: () => void }) {
  const t = useTranslations("settings.gateway")
  const [now, setNow] = useState(() => Date.now())
  const elapsed = untilMs - now <= 0

  useVisibilityAwareInterval(() => setNow(Date.now()), elapsed ? null : 1000, {
    fireOnVisible: true,
  })

  useEffect(() => {
    if (elapsed) onElapsed()
  }, [elapsed, onElapsed])

  if (elapsed) {
    return (
      <Badge variant="outline" className="shrink-0" data-testid="gateway-cooldown-recovered">
        {t("cooldownsRecovered")}
      </Badge>
    )
  }

  const remaining = Math.ceil((untilMs - now) / 1000)
  return (
    <Badge
      variant="secondary"
      className="shrink-0 tabular-nums"
      data-testid="gateway-cooldown-remaining"
    >
      {remaining < 60
        ? t("cooldownsRecoversIn", { seconds: remaining })
        : t("cooldownsRecoversInMinutes", {
            minutes: Math.floor(remaining / 60),
            seconds: remaining % 60,
          })}
    </Badge>
  )
}
