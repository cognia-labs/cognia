"use client"

/**
 * Settings → Gateway → Overview.
 *
 * A focused command deck for the inbound gateway: setup checklist until the
 * first request lands, actionable health attention pills, live protocol
 * surfaces, real KPI cards (calls + error rate, P50/P95 latency sparkline,
 * provider/alias inventory, estimated window cost), quick actions, and routing
 * authority summary.
 *
 * Client onboarding lives in `connect-panel.tsx`; upstream self-check,
 * cooldowns, timeouts, retries and subscription rotation live in
 * `routing-panel.tsx`; text privacy and extensions live in `exposure-panel.tsx`.
 */

import { memo, useMemo } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { useFormatter, useNow, useTranslations } from "next-intl"
import {
  ActivityIcon,
  ArrowUpRightIcon,
  KeyRoundIcon,
  LockIcon,
  PlugIcon,
  RotateCwIcon,
  ScrollTextIcon,
  ShieldIcon,
  StethoscopeIcon,
} from "lucide-react"

import { estimateCallCostUsd } from "@cognia/provider-core/providers/model-pricing"
import { MotionCollapse } from "@/components/chat/motion/motion-reveal"
import { RollingNumber } from "@/components/settings/subagents/motion/rolling-number"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Item, ItemContent, ItemDescription, ItemTitle } from "@/components/ui/item"
import { Spinner } from "@/components/ui/spinner"
import { Switch } from "@/components/ui/switch"
import {
  isGatewayLogRowLatencyUnknown,
  listGatewayRequestLog,
  summarizeGatewayUsage,
} from "@/lib/db/gateway-request-log"
import { isGatewayAccountLocked } from "@/lib/gateway/status"
import { cn } from "@/lib/utils"
import type {
  GatewayConfig,
  GatewayKeyCooldown,
  GatewayRequestLogRow,
  GatewayStatus,
} from "@/types/gateway"

import type { GatewayNavigate, GatewayPanelContext } from "../gateway-section"
import { BIND_TIME_FIELD_PANEL, GATEWAY_ROUTING_TAB_PARAM } from "../nav-config"
import { GatewayPanelSection, GatewayPanelStack } from "../shared/panel-section"
import { SnapshotProblems } from "../shared/snapshot-problems"
import { SinceTime } from "../shared/since-time"
import { GatewaySetupSteps, isGatewaySetupComplete } from "./overview-setup-steps"

const OVERVIEW_LOG_WINDOW = 100
const NO_LOG_ROWS: GatewayRequestLogRow[] = []

const PROTOCOL_SURFACES = [
  { name: "OpenAI", path: "/v1" },
  { name: "Anthropic", path: "/v1/messages" },
  { name: "Gemini", path: "/v1beta" },
  { name: "Ollama", path: "/api" },
] as const

export interface GatewayOverviewPanelProps {
  ctx: GatewayPanelContext
  cooldowns?: readonly GatewayKeyCooldown[]
  /** True while a start/stop round-trip is in flight. */
  starting: boolean
  onToggleEnabled: (next: boolean) => Promise<void>
  /** Open another gateway panel (setup steps, KPIs, quick actions). */
  onNavigate: GatewayNavigate
}

/**
 * The origin external clients should dial: the operator's public origin when
 * one is set, otherwise loopback on the bound — or configured — port.
 */
export function gatewayClientOrigin(config: GatewayConfig, status: GatewayStatus | null): string {
  const publicOrigin = config.publicOrigin?.trim().replace(/\/+$/, "")
  if (publicOrigin) return publicOrigin
  return `http://127.0.0.1:${status?.boundPort ?? config.port}`
}

export function computeLatencyPercentiles(rows: readonly GatewayRequestLogRow[]): {
  p50: number | null
  p95: number | null
} {
  const measured = rows
    .filter((row) => !isGatewayLogRowLatencyUnknown(row))
    .map((row) => row.latencyMs)
    .sort((a, b) => a - b)
  if (measured.length === 0) return { p50: null, p95: null }
  const pick = (q: number) =>
    measured[Math.max(0, Math.min(measured.length - 1, Math.ceil(q * measured.length) - 1))]
  return { p50: pick(0.5), p95: pick(0.95) }
}

export function GatewayOverviewPanel({
  ctx,
  cooldowns = [],
  starting,
  onToggleEnabled,
  onNavigate,
}: GatewayOverviewPanelProps) {
  const t = useTranslations("settings.gateway")
  const format = useFormatter()
  const now = useNow({ updateInterval: 15_000 })
  const { config, status, pendingRestartFields } = ctx

  const recentRows =
    useLiveQuery(async () => {
      try {
        return await listGatewayRequestLog({ limit: OVERVIEW_LOG_WINDOW })
      } catch {
        return NO_LOG_ROWS
      }
    }, []) ?? NO_LOG_ROWS

  const running = status?.running ?? false
  const accountLocked = isGatewayAccountLocked(status)
  const lastCall = status?.lastCallAt ? new Date(status.lastCallAt) : null
  const snapshotAt = status?.snapshotGeneratedAtMs ? new Date(status.snapshotGeneratedAtMs) : null
  const showSetup =
    status !== null &&
    !isGatewaySetupComplete({
      hasToken: status.hasToken,
      running: status.running,
      callsTotal: status.callsTotal,
    })

  const usage = useMemo(() => summarizeGatewayUsage(recentRows), [recentRows])
  const percentiles = useMemo(() => computeLatencyPercentiles(recentRows), [recentRows])

  const windowCost = useMemo(() => {
    let pricedCount = 0
    let total = 0
    for (const row of recentRows) {
      if (!row.providerId || !row.model) continue
      const cost = estimateCallCostUsd({
        providerId: row.providerId,
        modelId: row.model,
        inputTokens: row.inputTokens ?? 0,
        outputTokens: row.outputTokens ?? 0,
      })
      if (cost !== undefined) {
        pricedCount += 1
        total += cost
      }
    }
    return {
      total: pricedCount > 0 ? total : undefined,
      partial: pricedCount > 0 && pricedCount < recentRows.length,
    }
  }, [recentRows])

  const errorRateLabel = format.number(usage.requests > 0 ? usage.errors / usage.requests : 0, {
    style: "percent",
    maximumFractionDigits: 1,
  })

  const costLabel =
    windowCost.total === undefined
      ? t("costUnknown")
      : `${windowCost.partial ? "≥ " : ""}${format.number(windowCost.total, {
          style: "currency",
          currency: "USD",
          minimumFractionDigits: 4,
          maximumFractionDigits: 4,
        })}`

  const hasAttention = cooldowns.length > 0 || pendingRestartFields.length > 0

  return (
    <GatewayPanelStack>
      {showSetup && status ? (
        <GatewaySetupSteps
          hasToken={status.hasToken}
          running={status.running}
          callsTotal={status.callsTotal}
          accountLocked={accountLocked}
          starting={starting}
          onCreateKey={() => onNavigate("keys")}
          onStart={() => void onToggleEnabled(true)}
          onShowConnect={() => onNavigate("connect")}
        />
      ) : null}

      <GatewayPanelSection
        icon={<ActivityIcon className="size-4" />}
        title={t("serverHeading")}
        description={t("enabledHelp")}
        badge={running ? t("badgeRunning") : t("badgeStopped")}
        badgeVariant={running ? "default" : "outline"}
        action={
          <div className="flex items-center gap-2">
            {starting ? (
              <Spinner
                className="size-3.5 text-muted-foreground"
                data-testid="gateway-toggle-pending"
                aria-hidden
              />
            ) : null}
            <Switch
              id="gw-enabled"
              disabled={starting || (!running && !status?.hasToken)}
              title={!running && !status?.hasToken ? t("requiresKey") : undefined}
              checked={running}
              onCheckedChange={(next) => void onToggleEnabled(next)}
              aria-label={t("enabled")}
            />
          </div>
        }
      >
        <MotionCollapse open={accountLocked}>
          <Alert data-testid="gateway-account-locked">
            <LockIcon />
            <AlertDescription>{t("accountLocked")}</AlertDescription>
          </Alert>
        </MotionCollapse>

        {hasAttention ? (
          <div
            className="flex flex-wrap items-center gap-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-xs"
            data-testid="gateway-overview-attention"
          >
            <span className="font-medium">{t("attentionHeading")}:</span>
            {cooldowns.length > 0 ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                className={cn(
                  "h-6 rounded-full bg-background",
                  cooldowns.some((c) => c.permanent) && "text-destructive"
                )}
                onClick={() => onNavigate("routing")}
              >
                <ShieldIcon className="size-3" aria-hidden />
                {t("attentionCooldowns", { count: cooldowns.length })}
              </Button>
            ) : null}
            {pendingRestartFields.length > 0 ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                className="h-6 rounded-full bg-background"
                onClick={() => {
                  const target = BIND_TIME_FIELD_PANEL[pendingRestartFields[0]]
                  onNavigate(
                    target,
                    target === "routing" ? { [GATEWAY_ROUTING_TAB_PARAM]: "timeouts" } : undefined
                  )
                }}
              >
                <RotateCwIcon className="size-3" aria-hidden />
                {t("attentionRestart", { count: pendingRestartFields.length })}
              </Button>
            ) : null}
          </div>
        ) : null}

        <div className="space-y-1.5" data-testid="gateway-protocol-surfaces">
          <p className="text-xs font-medium text-muted-foreground">{t("protocolsHeading")}</p>
          <div className="flex flex-wrap gap-1.5">
            {PROTOCOL_SURFACES.map((surface) => (
              <Badge
                key={surface.name}
                variant="outline"
                className="gap-1.5 rounded-md font-mono text-[11px] font-normal"
              >
                <span
                  aria-hidden
                  className={cn(
                    "size-1.5 rounded-full",
                    running ? "bg-success" : "bg-muted-foreground/45"
                  )}
                />
                <span className="font-sans font-medium text-foreground">{surface.name}</span>
                <span className="text-muted-foreground">{surface.path}</span>
              </Badge>
            ))}
          </div>
        </div>

        <div className="grid grid-cols-1 gap-2 @sm/gateway-pane:grid-cols-2 @lg/gateway-pane:grid-cols-4">
          <StatTile
            label={t("statCalls")}
            value={<RollingNumber value={status?.callsTotal ?? 0} />}
            sub={
              usage.requests > 0 ? t("statRequestsErrorRate", { rate: errorRateLabel }) : undefined
            }
            testId="gateway-stat-calls"
            onOpen={() => onNavigate("logs")}
            openLabel={t("statCallsOpenLog")}
          />
          <StatTile
            label={t("statLatencyPercentiles")}
            value={
              percentiles.p50 != null && percentiles.p95 != null
                ? `${t("latencyMs", { ms: format.number(percentiles.p50) })} / ${t("latencyMs", { ms: format.number(percentiles.p95) })}`
                : t("latencyUnknown")
            }
            sparkline={<LatencySparkline rows={recentRows} />}
            sub={
              lastCall ? (
                <span className="inline-flex items-center gap-1">
                  <SinceTime date={lastCall} now={now} />
                </span>
              ) : (
                t("statNever")
              )
            }
            testId="gateway-stat-last-call"
          />
          <StatTile
            label={t("statRoutingInventory")}
            value={
              <span className="inline-flex items-center gap-1">
                <RollingNumber value={status?.snapshotProviderCount ?? 0} />
                <span className="text-muted-foreground">/</span>
                <RollingNumber value={status?.snapshotAliasCount ?? 0} />
              </span>
            }
            sub={t("statRoutingInventorySub", {
              providers: status?.snapshotProviderCount ?? 0,
              aliases: status?.snapshotAliasCount ?? 0,
            })}
            testId="gateway-stat-providers"
            onOpen={() => onNavigate("exposure")}
            openLabel={t("nav.items.exposure.label")}
          />
          <StatTile
            label={t("statWindowCost")}
            value={costLabel}
            sub={
              recentRows.length > 0
                ? t("statWindowCostSub", { count: recentRows.length })
                : undefined
            }
            testId="gateway-stat-cost"
            onOpen={() => onNavigate("logs")}
            openLabel={t("statCallsOpenLog")}
          />
        </div>
      </GatewayPanelSection>

      <GatewayPanelSection title={t("quickActionsHeading")}>
        <div
          className="grid grid-cols-1 gap-2 @sm/gateway-pane:grid-cols-2 @lg/gateway-pane:grid-cols-4"
          data-testid="gateway-quick-actions"
        >
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="justify-start"
            onClick={() => onNavigate("connect")}
          >
            <PlugIcon className="size-3.5 text-muted-foreground" aria-hidden />
            {t("quickActionConnect")}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="justify-start"
            onClick={() => onNavigate("keys")}
          >
            <KeyRoundIcon className="size-3.5 text-muted-foreground" aria-hidden />
            {t("quickActionNewKey")}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="justify-start"
            onClick={() => onNavigate("routing")}
          >
            <StethoscopeIcon className="size-3.5 text-muted-foreground" aria-hidden />
            {t("quickActionProbe")}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="justify-start"
            onClick={() => onNavigate("logs")}
          >
            <ScrollTextIcon className="size-3.5 text-muted-foreground" aria-hidden />
            {t("quickActionLogs")}
          </Button>
        </div>
      </GatewayPanelSection>

      <GatewayPanelSection
        icon={<ShieldIcon className="size-4" />}
        title={t("routingLabel")}
        description={t(config.gatewayLocalRoutingV2 ? "routingLocalHelp" : "routingLiveHelp")}
        badge={status?.localRoutingEnabled ? (status.routingStrategy ?? undefined) : undefined}
        action={
          <Button type="button" size="sm" variant="outline" onClick={() => onNavigate("routing")}>
            {t("nav.items.routing.label")}
          </Button>
        }
      >
        <dl className="grid grid-cols-1 gap-x-4 gap-y-1.5 text-xs @lg/gateway-pane:grid-cols-[auto_1fr]">
          <dt className="text-muted-foreground">{t("snapshotLabel")}</dt>
          <dd data-testid="gateway-snapshot-age">
            {snapshotAt ? (
              <SinceTime
                date={snapshotAt}
                now={now}
                label={(time) => t("snapshotGeneratedAt", { time })}
              />
            ) : (
              <span className="text-muted-foreground">{t("snapshotNone")}</span>
            )}
          </dd>
          <dt className="text-muted-foreground">{t("routingLabel")}</dt>
          <dd data-testid="gateway-routing-authority">
            {status?.localRoutingEnabled
              ? t("localRoutingActive", {
                  revision: status.routingPolicyRevision ?? t("routingRevisionUnavailable"),
                })
              : t("localRoutingLegacy")}
            {status?.localRoutingEnabled && status.routingStrategy ? (
              <span className="text-muted-foreground" data-testid="gateway-auto-strategy">
                {" · "}
                {t("autoStrategy", { strategy: status.routingStrategy })}
              </span>
            ) : null}
          </dd>
          <dt className="text-muted-foreground">{t("routingModeLabel")}</dt>
          <dd>{t(config.gatewayLocalRoutingV2 ? "routingLocalHelp" : "routingLiveHelp")}</dd>
          <dt className="text-muted-foreground">{t("privacyHeading")}</dt>
          <dd>{config.privacyMode === "mask" ? t("privacyMaskText") : t("privacyStatusOff")}</dd>
        </dl>
        <SnapshotProblems problems={status?.snapshotProblems} />
        {status?.routingStrategyUnavailable ? (
          <Alert variant="destructive">
            <AlertDescription>
              {t("strategyUnavailable", { strategy: status.routingStrategyUnavailable })}
            </AlertDescription>
          </Alert>
        ) : null}
      </GatewayPanelSection>
    </GatewayPanelStack>
  )
}

const LatencySparkline = memo(function LatencySparkline({
  rows,
}: {
  rows: readonly GatewayRequestLogRow[]
}) {
  const points = useMemo(() => {
    const sample = rows
      .filter((r) => !isGatewayLogRowLatencyUnknown(r))
      .slice(0, 12)
      .reverse()
      .map((r) => Math.min(r.latencyMs, 15_000))
    if (sample.length < 2) return null
    const max = Math.max(...sample, 500)
    const w = 120
    const h = 18
    return sample
      .map(
        (v, i) =>
          `${((i / (sample.length - 1)) * w).toFixed(1)},${(h - 2 - (v / max) * (h - 4)).toFixed(1)}`
      )
      .join(" ")
  }, [rows])

  if (!points) return null
  return (
    <svg
      className="h-4 w-full text-muted-foreground/70"
      viewBox="0 0 120 18"
      preserveAspectRatio="none"
      aria-hidden
    >
      <polyline
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        points={points}
      />
    </svg>
  )
})

function StatTile({
  label,
  value,
  sub,
  sparkline,
  testId,
  onOpen,
  openLabel,
}: {
  label: string
  value: React.ReactNode
  sub?: React.ReactNode
  sparkline?: React.ReactNode
  testId: string
  onOpen?: () => void
  openLabel?: string
}) {
  if (!onOpen) {
    return (
      <Item variant="muted" size="sm" data-testid={testId}>
        <ItemContent className="min-w-0">
          <ItemDescription className="flex items-center gap-1 text-[11px]">
            <span className="truncate">{label}</span>
          </ItemDescription>
          <ItemTitle className="w-full truncate text-sm tabular-nums">{value}</ItemTitle>
          {sparkline}
          {sub ? <p className="truncate text-[11px] text-muted-foreground">{sub}</p> : null}
        </ItemContent>
      </Item>
    )
  }
  return (
    <Button
      type="button"
      variant="ghost"
      className="flex h-auto w-full flex-col items-start justify-start gap-1 whitespace-normal rounded-md bg-muted/50 px-4 py-3 text-left font-normal hover:bg-accent/60"
      onClick={onOpen}
      title={openLabel}
      data-testid={testId}
    >
      <span className="flex w-full items-center gap-1 text-[11px] text-muted-foreground">
        <span className="truncate">{label}</span>
        <ArrowUpRightIcon className="size-3 shrink-0" aria-hidden />
      </span>
      <span className="block w-full truncate text-sm font-medium tabular-nums">{value}</span>
      {sparkline}
      {sub ? (
        <span className="block w-full truncate text-[11px] text-muted-foreground">{sub}</span>
      ) : null}
      {openLabel ? <span className="sr-only">{openLabel}</span> : null}
    </Button>
  )
}
