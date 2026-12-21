"use client"

/**
 * Inbound LLM Gateway settings (desktop only).
 *
 * Master/detail shell over the persisted `gateway_*` config. Keeps a persistent
 * service header strip (status pill, one-click endpoint copy, direct start/stop)
 * visible across all nine panels while individual panels own their domain UI.
 */

import { writeTextToClipboardOrThrow } from "@/hooks/ui/use-copy"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useRouter, useSearchParams } from "next/navigation"
import { useTranslations } from "next-intl"
import {
  AlertTriangleIcon,
  CheckIcon,
  CopyIcon,
  NetworkIcon,
  PlayIcon,
  SquareIcon,
} from "lucide-react"
import { toast } from "sonner"

import { MotionStatusSwap } from "@/components/chat/motion/motion-reveal"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { Spinner } from "@/components/ui/spinner"
import { PanelTransition } from "@/components/settings/common/panel-transition"
import {
  SETTINGS_DETAIL_PANE_CLASS,
  SettingsMasterDetail,
} from "@/components/settings/common/settings-master-detail"
import { isGatewayAccountLocked } from "@/lib/gateway/status"
import { isTauri } from "@/lib/tauri"
import {
  gatewayGetConfig,
  gatewayGetStatus,
  gatewayListCooldowns,
  gatewayStart,
  gatewayStop,
  gatewayUpdateConfig,
} from "@/lib/tauri/gateway"
import { cn } from "@/lib/utils"
import {
  DEFAULT_GATEWAY_CONFIG,
  type GatewayBindTimeField,
  type GatewayConfig,
  type GatewayKeyCooldown,
  type GatewayStatus,
} from "@/types/gateway"

import { GatewayConfigGate, type GatewayConfigLoadState } from "./components/config-gate"
import { GatewayNav, type GatewayNavBadge } from "./components/gateway-nav"
import { GatewayRestartBanner, type GatewayRestartFieldDiff } from "./components/restart-banner"
import {
  BIND_TIME_FIELD_PANEL,
  CONFIG_BACKED_PANELS,
  GATEWAY_LOG_KEY_PARAM,
  GATEWAY_NAV_GROUPS,
  GATEWAY_PANEL_PARAM,
  GATEWAY_PANEL_SCOPED_PARAMS,
  GATEWAY_ROUTING_TAB_PARAM,
  resolveGatewayPanel,
  resolveGatewayRoutingSubTab,
  type GatewayPanelId,
  type GatewayRoutingSubTab,
} from "./nav-config"
import { gatewayClientOrigin, GatewayOverviewPanel } from "./panels/overview-panel"
import { GatewayConnectPanel } from "./panels/connect-panel"
import { GatewayListenerPanel } from "./panels/listener-panel"
import { GatewayKeysCard } from "./gateway-keys-card"
import { GatewayRoutingPanel } from "./panels/routing-panel"
import { GatewayExposurePanel } from "./panels/exposure-panel"
import { GatewayLogViewer } from "./gateway-log-viewer"
import { GatewayRouteTicketsPanel } from "./panels/route-tickets-panel"
import { GatewayCustomPanel } from "./panels/custom-panel"

/**
 * Open another gateway panel, optionally with panel-scoped query params (e.g.
 * the request log's key filter). Params from the panel being left are dropped.
 */
export type GatewayNavigate = (
  panel: GatewayPanelId,
  params?: Readonly<Record<string, string | null>>
) => void

/** Shared handles every config-editing panel needs. */
export interface GatewayPanelContext {
  config: GatewayConfig
  status: GatewayStatus | null
  persist: (patch: Partial<GatewayConfig>) => Promise<void>
  replace: (config: GatewayConfig) => Promise<void>
  /** Bind-time fields saved but not yet served — see `BindTimeBadge`. */
  pendingRestartFields: readonly GatewayBindTimeField[]
}

/** How often live status is re-read while the page is visible. */
const STATUS_POLL_MS = 5_000
/** How often the cooldown list is refetched so the nav badge stays honest. */
const COOLDOWN_POLL_MS = 15_000

const NO_PENDING_FIELDS: readonly GatewayBindTimeField[] = []

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function isPageVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState !== "hidden"
}

export function GatewaySection() {
  const t = useTranslations("settings.gateway")
  const router = useRouter()
  const searchParams = useSearchParams()
  const desktop = isTauri()

  const [config, setConfig] = useState<GatewayConfig>(DEFAULT_GATEWAY_CONFIG)
  const [status, setStatus] = useState<GatewayStatus | null>(null)
  const [cooldowns, setCooldowns] = useState<GatewayKeyCooldown[]>([])
  const [starting, setStarting] = useState(false)
  const [restarting, setRestarting] = useState(false)
  const [configLoad, setConfigLoad] = useState<GatewayConfigLoadState>({ kind: "loading" })
  const [retryingConfig, setRetryingConfig] = useState(false)
  const [copiedEndpoint, setCopiedEndpoint] = useState(false)
  const panelBodyRef = useRef<HTMLDivElement>(null)

  const rawPanelParam = searchParams.get(GATEWAY_PANEL_PARAM)
  const activePanel = resolveGatewayPanel(rawPanelParam)
  const routingSubTab = resolveGatewayRoutingSubTab(
    rawPanelParam,
    searchParams.get(GATEWAY_ROUTING_TAB_PARAM)
  )
  const logKeyFilter = searchParams.get(GATEWAY_LOG_KEY_PARAM)
  const pendingRestartFields = status?.pendingRestartFields ?? NO_PENDING_FIELDS

  // Reset the detail pane scroll when switching panels so arriving at a new
  // panel never inherits the previous panel's scroll offset.
  useEffect(() => {
    if (panelBodyRef.current) panelBodyRef.current.scrollTop = 0
  }, [activePanel])

  const setStatusIfChanged = useCallback((next: GatewayStatus) => {
    setStatus((prev) => (prev && JSON.stringify(prev) === JSON.stringify(next) ? prev : next))
  }, [])

  const setCooldownsIfChanged = useCallback((next: GatewayKeyCooldown[]) => {
    setCooldowns((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next))
  }, [])

  const refreshStatus = useCallback(
    () =>
      gatewayGetStatus()
        .then(setStatusIfChanged)
        .catch(() => {}),
    [setStatusIfChanged]
  )

  const refreshConfigAndStatus = useCallback(async () => {
    const [nextConfig, nextStatus] = await Promise.all([gatewayGetConfig(), gatewayGetStatus()])
    setConfig(nextConfig)
    setConfigLoad({ kind: "ready" })
    setStatusIfChanged(nextStatus)
  }, [setStatusIfChanged])

  const loadConfig = useCallback(
    () =>
      gatewayGetConfig()
        .then((next) => {
          setConfig(next)
          setConfigLoad({ kind: "ready" })
        })
        .catch((e: unknown) => setConfigLoad({ kind: "error", message: errorMessage(e) })),
    []
  )

  const onRetryConfig = useCallback(() => {
    setRetryingConfig(true)
    void loadConfig().finally(() => setRetryingConfig(false))
  }, [loadConfig])

  const refreshCooldowns = useCallback(
    () => gatewayListCooldowns().then(setCooldownsIfChanged),
    [setCooldownsIfChanged]
  )

  useEffect(() => {
    if (!desktop) return
    void loadConfig()
    void refreshStatus()
    void refreshCooldowns().catch(() => {})
  }, [desktop, loadConfig, refreshStatus, refreshCooldowns])

  useEffect(() => {
    if (!desktop) return
    const pollStatus = () => {
      if (isPageVisible()) void refreshStatus()
    }
    const pollCooldowns = () => {
      if (isPageVisible()) void refreshCooldowns().catch(() => {})
    }
    const onVisibility = () => {
      pollStatus()
      pollCooldowns()
    }
    const statusTimer = setInterval(pollStatus, STATUS_POLL_MS)
    const cooldownTimer = setInterval(pollCooldowns, COOLDOWN_POLL_MS)
    document.addEventListener("visibilitychange", onVisibility)
    return () => {
      clearInterval(statusTimer)
      clearInterval(cooldownTimer)
      document.removeEventListener("visibilitychange", onVisibility)
    }
  }, [desktop, refreshStatus, refreshCooldowns])

  const configRef = useRef(config)
  // eslint-disable-next-line react-hooks/refs -- sync during render so `persist` reads the config of the render it was called from; the same ref-tracked-async-state pattern as `components/settings/shortcuts-section.tsx`.
  configRef.current = config

  const persist = useCallback(
    async (patch: Partial<GatewayConfig>) => {
      const next: GatewayConfig = { ...configRef.current, ...patch }
      try {
        await gatewayUpdateConfig(next)
        configRef.current = next
        setConfig(next)
        await refreshStatus()
      } catch (e) {
        await refreshConfigAndStatus().catch(() => {})
        toast.error(errorMessage(e))
      }
    },
    [refreshConfigAndStatus, refreshStatus]
  )

  const replace = useCallback(
    async (next: GatewayConfig) => {
      if (next.enabled && !status?.hasToken) {
        const error = new Error(t("requiresKey"))
        toast.error(error.message)
        throw error
      }
      try {
        await gatewayUpdateConfig(next)
        if (next.enabled !== Boolean(status?.running)) {
          if (next.enabled) await gatewayStart()
          else await gatewayStop()
        }
        configRef.current = next
        setConfig(next)
        await refreshConfigAndStatus()
        toast.success(t("customApplied"))
      } catch (e) {
        await refreshConfigAndStatus().catch(() => {})
        toast.error(errorMessage(e))
        throw e
      }
    },
    [refreshConfigAndStatus, status, t]
  )

  const onToggleEnabled = useCallback(
    async (nextEnabled: boolean) => {
      if (nextEnabled && !status?.hasToken) {
        toast.error(t("requiresKey"))
        return
      }
      setStarting(true)
      try {
        if (nextEnabled) await gatewayStart()
        else await gatewayStop()
        await refreshConfigAndStatus()
      } catch (e) {
        toast.error(errorMessage(e))
      } finally {
        setStarting(false)
      }
    },
    [status?.hasToken, refreshConfigAndStatus, t]
  )

  const onRestart = useCallback(async () => {
    setRestarting(true)
    try {
      await gatewayStop()
      await gatewayStart()
      toast.success(t("restarted"))
    } catch (e) {
      toast.error(errorMessage(e))
    } finally {
      await refreshConfigAndStatus().catch(() => {})
      setRestarting(false)
    }
  }, [refreshConfigAndStatus, t])

  const navigate = useCallback<GatewayNavigate>(
    (panel, params) => {
      const next = new URLSearchParams(searchParams.toString())
      for (const scoped of GATEWAY_PANEL_SCOPED_PARAMS) next.delete(scoped)
      next.set(GATEWAY_PANEL_PARAM, panel)
      for (const [name, value] of Object.entries(params ?? {})) {
        if (value === null) next.delete(name)
        else next.set(name, value)
      }
      router.replace(`?${next.toString()}`, { scroll: false })
    },
    [router, searchParams]
  )

  const onSelect = useCallback((id: GatewayPanelId) => navigate(id), [navigate])

  const onLogKeyFilterChange = useCallback(
    (keyId: string | null) => navigate("logs", { [GATEWAY_LOG_KEY_PARAM]: keyId }),
    [navigate]
  )

  const onRoutingSubTabChange = useCallback(
    (tab: GatewayRoutingSubTab) => navigate("routing", { [GATEWAY_ROUTING_TAB_PARAM]: tab }),
    [navigate]
  )

  const endpoint = useMemo(() => gatewayClientOrigin(config, status), [config, status])

  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(
    () => () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    },
    []
  )

  const onCopyEndpoint = useCallback(async () => {
    try {
      await writeTextToClipboardOrThrow(endpoint)
      setCopiedEndpoint(true)
      toast.success(t("copied"))
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => setCopiedEndpoint(false), 1800)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t("copyFailed"))
    }
  }, [endpoint, t])

  const restartDiffs = useMemo<GatewayRestartFieldDiff[]>(() => {
    if (!status?.running || configLoad.kind !== "ready") return []
    const out: GatewayRestartFieldDiff[] = []
    for (const field of pendingRestartFields) {
      if (field === "port" && status.boundPort != null && status.boundPort !== config.port) {
        out.push({ field, from: String(status.boundPort), to: String(config.port) })
      } else if (field === "bindInterface" && status.bindInterface !== config.bindInterface) {
        out.push({
          field,
          from: t(status.bindInterface === "lan" ? "bindLan" : "bindLoopback"),
          to: t(config.bindInterface === "lan" ? "bindLan" : "bindLoopback"),
        })
      }
    }
    return out
  }, [config.bindInterface, config.port, configLoad.kind, pendingRestartFields, status, t])

  const badges = useMemo(() => {
    const result: Partial<Record<GatewayPanelId, GatewayNavBadge>> = {}
    if (status && !status.hasToken) {
      result.keys = {
        text: "!",
        variant: "destructive",
        ariaLabel: t("nav.badgeNoKeyAria"),
      }
    }
    const routingPending = pendingRestartFields.some(
      (field) => BIND_TIME_FIELD_PANEL[field] === "routing"
    )
    if (cooldowns.length > 0 || routingPending) {
      const onlyRestart = routingPending && cooldowns.length === 0
      const parkedLabel = t("nav.badgeParkedKeysAria", { count: cooldowns.length })
      const restartLabel = t("nav.badgeRestartRequiredAria")
      result.routing = {
        text: onlyRestart ? "!" : String(cooldowns.length),
        variant: routingPending || cooldowns.some((c) => c.permanent) ? "destructive" : "secondary",
        ariaLabel: onlyRestart
          ? restartLabel
          : routingPending
            ? `${parkedLabel} · ${restartLabel}`
            : parkedLabel,
      }
    }
    for (const field of pendingRestartFields) {
      const targetPanel = BIND_TIME_FIELD_PANEL[field]
      if (targetPanel === "routing") continue
      result[targetPanel] = {
        text: "!",
        variant: "destructive",
        ariaLabel: t("nav.badgeRestartRequiredAria"),
      }
    }
    return result
  }, [status, cooldowns, pendingRestartFields, t])

  const panelContext = useMemo<GatewayPanelContext>(
    () => ({
      config,
      status,
      persist,
      replace,
      pendingRestartFields,
    }),
    [config, status, persist, replace, pendingRestartFields]
  )

  if (!desktop) {
    return (
      <Alert>
        <AlertTriangleIcon />
        <AlertDescription>{t("desktopOnlyNotice")}</AlertDescription>
      </Alert>
    )
  }

  const running = status?.running ?? false
  const lifecycleBusy = starting || restarting
  const canToggleHeader =
    configLoad.kind === "ready" && !lifecycleBusy && (running || Boolean(status?.hasToken))

  const panelBody = (
    <GatewayPanelBody
      panel={activePanel}
      routingSubTab={routingSubTab}
      onRoutingSubTabChange={onRoutingSubTabChange}
      panelContext={panelContext}
      cooldowns={cooldowns}
      starting={lifecycleBusy}
      onToggleEnabled={onToggleEnabled}
      refreshStatus={refreshStatus}
      refreshCooldowns={refreshCooldowns}
      navigate={navigate}
      logKeyFilter={logKeyFilter}
      onLogKeyFilterChange={onLogKeyFilterChange}
    />
  )

  const navNode = (
    <GatewayNav
      groups={GATEWAY_NAV_GROUPS}
      activeId={activePanel}
      onSelect={onSelect}
      badges={badges}
    />
  )

  return (
    <div className="flex h-full min-h-0 flex-col gap-4" data-testid="gateway-section">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <Label className="flex items-center gap-2">
            <NetworkIcon className="size-4" />
            {t("title")}
          </Label>
          <p className="text-xs text-muted-foreground">{t("description")}</p>
        </div>
        {status ? (
          <div className="flex flex-wrap items-center gap-2">
            <GatewayHeaderStatus status={status} />
            {configLoad.kind === "ready" ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                className="font-mono text-[11px]"
                onClick={() => void onCopyEndpoint()}
                aria-label={t("copyEndpoint")}
                title={t("copyEndpoint")}
                data-testid="gateway-header-endpoint"
              >
                <span className="max-w-44 truncate">{endpoint}</span>
                {copiedEndpoint ? (
                  <CheckIcon className="size-3" aria-hidden />
                ) : (
                  <CopyIcon className="size-3" aria-hidden />
                )}
              </Button>
            ) : null}
            <Button
              type="button"
              size="xs"
              variant={running ? "outline" : "default"}
              disabled={!canToggleHeader}
              title={!running && !status.hasToken ? t("requiresKey") : undefined}
              onClick={() => void onToggleEnabled(!running)}
              data-testid="gateway-header-toggle"
            >
              {lifecycleBusy ? (
                <Spinner className="size-3" aria-hidden />
              ) : running ? (
                <SquareIcon className="size-3" aria-hidden />
              ) : (
                <PlayIcon className="size-3" aria-hidden />
              )}
              {t(running ? "stopGateway" : "startGateway")}
            </Button>
          </div>
        ) : null}
      </div>

      <SettingsMasterDetail
        nav={() => navNode}
        navTitle={t("nav.title")}
        mobileTriggerLabel={t("nav.mobileTrigger")}
        activeKey={activePanel}
        activeLabel={t(`nav.items.${activePanel}.label`)}
        navWidth={320}
        triggerTestId="gateway-mobile-nav-trigger"
      >
        <div className={cn(SETTINGS_DETAIL_PANE_CLASS, "@container/gateway-shell")}>
          <GatewayRestartBanner
            pending={pendingRestartFields}
            diffs={restartDiffs}
            restarting={restarting}
            onRestart={() => void onRestart()}
          />
          <div
            ref={panelBodyRef}
            className="min-h-0 flex-1 overflow-y-auto p-3 @container/gateway-pane @lg/gateway-shell:p-4"
            data-testid="gateway-panel-body"
          >
            <PanelTransition activeKey={activePanel}>
              {CONFIG_BACKED_PANELS.has(activePanel) ? (
                <GatewayConfigGate
                  state={configLoad}
                  retrying={retryingConfig}
                  onRetry={onRetryConfig}
                >
                  {panelBody}
                </GatewayConfigGate>
              ) : (
                panelBody
              )}
            </PanelTransition>
          </div>
        </div>
      </SettingsMasterDetail>
    </div>
  )
}

function GatewayHeaderStatus({ status }: { status: GatewayStatus }) {
  const t = useTranslations("settings.gateway")
  const running = status.running

  return (
    <MotionStatusSwap swapKey={running ? `on-${status.boundPort}` : "off"}>
      <Badge
        variant={running ? "success" : "outline"}
        className="gap-1.5 font-normal tabular-nums"
        data-testid="gateway-header-status"
      >
        <span
          aria-hidden
          className={cn("size-1.5 rounded-full", running ? "bg-current" : "bg-muted-foreground/60")}
        />
        {!running
          ? t("badgeStopped")
          : status.boundPort != null
            ? t("headerRunningOn", { port: status.boundPort })
            : t("badgeRunning")}
      </Badge>
    </MotionStatusSwap>
  )
}

interface RenderArgs {
  panel: GatewayPanelId
  routingSubTab: GatewayRoutingSubTab
  onRoutingSubTabChange: (tab: GatewayRoutingSubTab) => void
  panelContext: GatewayPanelContext
  cooldowns: GatewayKeyCooldown[]
  starting: boolean
  onToggleEnabled: (next: boolean) => Promise<void>
  refreshStatus: () => Promise<void>
  refreshCooldowns: () => Promise<void>
  navigate: GatewayNavigate
  logKeyFilter: string | null
  onLogKeyFilterChange: (keyId: string | null) => void
}

function GatewayPanelBody(args: RenderArgs) {
  const {
    panel,
    routingSubTab,
    onRoutingSubTabChange,
    panelContext,
    cooldowns,
    starting,
    onToggleEnabled,
    refreshStatus,
    refreshCooldowns,
    navigate,
    logKeyFilter,
    onLogKeyFilterChange,
  } = args
  switch (panel) {
    case "overview":
      return (
        <GatewayOverviewPanel
          ctx={panelContext}
          cooldowns={cooldowns}
          starting={starting}
          onToggleEnabled={onToggleEnabled}
          onNavigate={navigate}
        />
      )
    case "connect":
      return <GatewayConnectPanel ctx={panelContext} onNavigate={navigate} />
    case "listener":
      return <GatewayListenerPanel ctx={panelContext} />
    case "keys":
      return (
        <GatewayKeysCard
          legacyKeyCount={panelContext.status?.legacyKeyCount}
          accountLocked={isGatewayAccountLocked(panelContext.status)}
          onChanged={() => void refreshStatus()}
          onViewLogs={(keyId) => navigate("logs", { [GATEWAY_LOG_KEY_PARAM]: keyId })}
        />
      )
    case "routing":
      return (
        <GatewayRoutingPanel
          ctx={panelContext}
          cooldowns={cooldowns}
          activeTab={routingSubTab}
          onTabChange={onRoutingSubTabChange}
          onRefreshStatus={refreshStatus}
          onRefreshCooldowns={refreshCooldowns}
        />
      )
    case "exposure":
      return <GatewayExposurePanel ctx={panelContext} />
    case "logs":
      return <GatewayLogViewer keyFilter={logKeyFilter} onKeyFilterChange={onLogKeyFilterChange} />
    case "tickets":
      return <GatewayRouteTicketsPanel />
    case "custom":
      return <GatewayCustomPanel ctx={panelContext} />
  }
}
