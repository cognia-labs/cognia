"use client"

/**
 * Settings → Automation → Inspector.
 *
 * This surface is a direct consumer of the canonical app-session API. It does
 * not translate legacy element refs, actions, or coordinate contracts.
 */

import { useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties } from "react"
import { useTranslations } from "next-intl"
import {
  ChevronRightIcon,
  MousePointerClickIcon,
  RefreshCwIcon,
  ScanIcon,
  SearchIcon,
} from "lucide-react"
import { toast } from "sonner"

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import { useStableCallback } from "@/hooks/ui/use-stable-callback"
import {
  BackgroundWindowPicker,
  useBackgroundWindowAvailable,
  useBackgroundWindowTargets,
  windowError,
} from "@/components/automation/background-window-picker"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { supportsAppSessions } from "@/lib/automation/app-sessions"
import {
  backgroundWindow,
  RESULT_AREA,
  desktop,
  validWindowInsertion,
  validWindowQuery,
  type CallContext,
  type WindowAction,
  type WindowFindResult,
  type WindowGoal,
  type WindowOutcome,
  type WindowRevision,
  type WindowScope,
  type WindowWaitResult,
} from "@/lib/automation/client"
import {
  parseAutomationError,
  type ActionResult,
  type AppLocator,
  type AutomationError,
  type Capabilities,
  type ExpandedElements,
  type ResolvedApplication,
  type TruncationDescriptor,
  type UiStateRevision,
  type UiTreeNode,
} from "@/lib/automation/types"
import { isTauri } from "@/lib/tauri"
import { AutomationUnavailableNotice } from "./automation-unavailable-notice"

const INSPECTOR_SESSION_ID = "settings:automation-inspector"
const INSPECTOR_CONTEXT: CallContext = {
  surface: "workflow",
  sessionKey: INSPECTOR_SESSION_ID,
  turnKey: INSPECTOR_SESSION_ID,
}
const PAGE_SIZE = 250

type InspectorView = "compact" | "raw" | "diff" | "events" | "evidence"

interface InspectorEvent {
  id: number
  kind: "capture" | "query" | "expand" | "action"
  message: string
  revision: number | null
}

interface RevisionHistory {
  initial: UiStateRevision | null
  previous: UiStateRevision | null
  current: UiStateRevision | null
}

function appKey(app: ResolvedApplication): string {
  return JSON.stringify([app.bundleId, app.path, app.displayName, app.processId])
}

function appLocator(app: ResolvedApplication): AppLocator {
  if (app.bundleId) return { kind: "bundleId", bundleId: app.bundleId }
  if (app.path) return { kind: "path", path: app.path }
  return { kind: "displayName", displayName: app.displayName }
}

/** Why a tree is incomplete, for the reasons that come without a count. */
const TRUNCATION_REASONS = [
  "nodeBudget",
  "byteBudget",
  "textClipped",
  "depthLimit",
  "timeBudget",
  "readFailed",
  "agentDesktopPartial",
] as const

type RequestKind = "capture" | "query" | "expand" | "action"

/**
 * Tells the answer to the newest request of each kind from one that arrives
 * after the person moved on. Only the newest may change what is on screen.
 */
function useLatestRequests() {
  const latest = useRef<Record<RequestKind, number>>({ capture: 0, query: 0, expand: 0, action: 0 })
  const [pending, setPending] = useState<Partial<Record<RequestKind, boolean>>>({})

  const begin = useCallback((kind: RequestKind) => {
    const id = ++latest.current[kind]
    const isLatest = () => latest.current[kind] === id
    setPending((current) => ({ ...current, [kind]: true }))
    return {
      isLatest,
      end: () => {
        if (isLatest()) setPending((current) => ({ ...current, [kind]: false }))
      },
    }
  }, [])

  /** What the person did makes the answers still on their way pointless. */
  const supersede = useCallback((...kinds: RequestKind[]) => {
    for (const kind of kinds) latest.current[kind] += 1
    setPending((current) => ({
      ...current,
      ...Object.fromEntries(kinds.map((kind) => [kind, false])),
    }))
  }, [])

  return { pending, begin, supersede }
}

function nodeLabel(node: UiTreeNode, unnamed: string): string {
  return node.element.name ?? node.element.automationId ?? node.element.controlType ?? unnamed
}

function overlayStyle(state: UiStateRevision, node: UiTreeNode): CSSProperties | undefined {
  const rect = node.element.boundingRect
  const bounds = state.surface.logicalBounds
  if (!rect || bounds.width <= 0 || bounds.height <= 0) return undefined
  return {
    left: `${((rect.x - bounds.x) / bounds.width) * 100}%`,
    top: `${((rect.y - bounds.y) / bounds.height) * 100}%`,
    width: `${(rect.width / bounds.width) * 100}%`,
    height: `${(rect.height / bounds.height) * 100}%`,
  }
}

export interface InspectorTabProps {
  /** Switch the Automation section to its Permissions tab. */
  onOpenPermissions?: () => void
}

export function InspectorTab(props: InspectorTabProps = {}) {
  const t = useTranslations("automation.backgroundWindow")
  const available = useBackgroundWindowAvailable(isTauri())
  const [windowMode, setWindowMode] = useState(false)
  // Separate trees ensure no screenshot, revision, or input survives a mode switch.
  return (
    <div className="space-y-4">
      {(available || windowMode) && (
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant={windowMode ? "outline" : "secondary"}
            size="sm"
            aria-pressed={!windowMode}
            onClick={() => setWindowMode(false)}
          >
            {t("application")}
          </Button>
          <Button
            type="button"
            variant={windowMode ? "secondary" : "outline"}
            size="sm"
            disabled={!available}
            aria-pressed={windowMode}
            onClick={() => setWindowMode(true)}
          >
            {t("title")}
          </Button>
        </div>
      )}
      {windowMode ? (
        available ? (
          <WindowInspector {...props} />
        ) : (
          <p role="alert">{t("unavailable")}</p>
        )
      ) : (
        <AppInspector {...props} />
      )}
    </div>
  )
}

function AppInspector({ onOpenPermissions }: InspectorTabProps) {
  const t = useTranslations("automation.inspector")
  const [caps, setCaps] = useState<Capabilities | null>()
  const [apps, setApps] = useState<ResolvedApplication[]>([])
  const [selectedAppKey, setSelectedAppKey] = useState("")
  const [history, setHistory] = useState<RevisionHistory>({
    initial: null,
    previous: null,
    current: null,
  })
  const [selected, setSelected] = useState<UiTreeNode | null>(null)
  const [query, setQuery] = useState("")
  const [queryResults, setQueryResults] = useState<UiTreeNode[] | null>(null)
  const [expanded, setExpanded] = useState<ExpandedElements | null>(null)
  const [page, setPage] = useState(0)
  const [view, setView] = useState<InspectorView>("compact")
  const [events, setEvents] = useState<InspectorEvent[]>([])
  const [actionResult, setActionResult] = useState<ActionResult | null>(null)
  const [loadingApps, setLoadingApps] = useState(true)
  const { pending, begin, supersede } = useLatestRequests()
  // A capture carries a window frame, so unlike the app list it goes through
  // the full permission gate (`Call::is_passive_inspection`). A refusal there
  // is a settings state to explain in place, not a transient failure to toast.
  const [captureDenied, setCaptureDenied] = useState(false)

  const describeError = useCallback(
    (error: unknown): string => {
      const parsed: AutomationError | null = parseAutomationError(error)
      if (!parsed) return String(error)
      switch (parsed.code) {
        case "UNSUPPORTED_PLATFORM":
          return t("errors.unsupportedPlatform")
        case "KILL_SWITCH_ACTIVE":
          return t("errors.killSwitchActive")
        case "PERMISSION_DENIED":
          return t("errors.permissionDenied", { reason: parsed.reason })
        case "USER_DECLINED":
          return t("errors.userDeclined")
        case "WHITELIST_MISS":
          return t("errors.whitelistMiss")
        case "ELEMENT_NOT_FOUND":
          return t("errors.elementNotFound")
        case "STALE_ELEMENT":
          return t("errors.staleElement")
        case "BACKEND_ERROR":
          return t("errors.backend", { message: parsed.message })
        case "INTERNAL":
          return t("errors.internal", { message: parsed.message })
      }
    },
    [t]
  )

  const pushEvent = useCallback(
    (kind: InspectorEvent["kind"], message: string, revision: number | null) => {
      setEvents((current) =>
        [{ id: Date.now() + Math.random(), kind, message, revision }, ...current].slice(0, 100)
      )
    },
    []
  )

  const loadApps = useStableCallback(async () => {
    setLoadingApps(true)
    try {
      const next = await desktop.listApps(INSPECTOR_CONTEXT)
      setApps(next)
      setSelectedAppKey((current) => {
        if (next.some((app) => appKey(app) === current)) return current
        return next[0] ? appKey(next[0]) : ""
      })
    } catch (error) {
      toast.error(t("appsFailed"), { description: describeError(error) })
    } finally {
      setLoadingApps(false)
    }
  })

  const appActive = useRef(false)
  useEffect(() => {
    if (!isTauri()) return
    appActive.current = true
    let active = true
    desktop.capabilities().then(
      (capabilities) => {
        if (!active) return
        setCaps(capabilities)
        if (supportsAppSessions(capabilities)) void loadApps()
      },
      () => {
        if (active) setCaps(null)
      }
    )
    return () => {
      active = false
      appActive.current = false
    }
  }, [loadApps])

  const selectedApp = useMemo(
    () => apps.find((app) => appKey(app) === selectedAppKey) ?? null,
    [apps, selectedAppKey]
  )

  const captureState = useCallback(async () => {
    if (!selectedApp) return null
    const request = begin("capture")
    try {
      const next = await desktop.getAppState(
        INSPECTOR_SESSION_ID,
        appLocator(selectedApp),
        {
          projection: "inspector",
          maxNodes: 25_000,
          processId: selectedApp.processId,
        },
        INSPECTOR_CONTEXT
      )
      if (!request.isLatest()) return null
      setCaptureDenied(false)
      if (next.app.processId !== selectedApp.processId) {
        toast.error(t("stateFailed"), { description: t("errors.elementNotFound") })
        return null
      }
      supersede("query", "expand")
      setHistory((current) => ({
        initial: current.initial ?? next,
        previous: current.current,
        current: next,
      }))
      setQueryResults(null)
      setExpanded(null)
      setPage(0)
      pushEvent("capture", t("events.capture", { revision: next.revision }), next.revision)
      return next
    } catch (error) {
      if (!request.isLatest()) return null
      if (parseAutomationError(error)?.code === "PERMISSION_DENIED") {
        setCaptureDenied(true)
      } else {
        toast.error(t("stateFailed"), { description: describeError(error) })
      }
      return null
    } finally {
      request.end()
    }
  }, [begin, describeError, pushEvent, selectedApp, supersede, t])

  const currentState = history.current

  const runQuery = useCallback(async () => {
    const state = currentState
    if (!state || !query.trim()) return
    const request = begin("query")
    try {
      const nodes = await desktop.queryElements(
        {
          sessionId: state.sessionId,
          lineageId: state.lineageId,
          revision: state.revision,
        },
        { nameContains: query.trim() },
        1_000,
        INSPECTOR_CONTEXT
      )
      if (!request.isLatest()) return
      supersede("expand")
      setQueryResults(nodes)
      setExpanded(null)
      setPage(0)
      pushEvent("query", t("events.query", { count: nodes.length }), state.revision)
    } catch (error) {
      if (request.isLatest()) toast.error(t("queryFailed"), { description: describeError(error) })
    } finally {
      request.end()
    }
  }, [begin, currentState, describeError, pushEvent, query, supersede, t])

  const expandSelected = useCallback(async () => {
    if (!selected) return
    const request = begin("expand")
    try {
      const result = await desktop.expandElement(
        selected.handle,
        expanded?.continuationToken ?? null,
        PAGE_SIZE,
        INSPECTOR_CONTEXT
      )
      if (!request.isLatest()) return
      setExpanded((current) => ({
        nodes: [...(current?.nodes ?? []), ...result.nodes],
        continuationToken: result.continuationToken,
      }))
      pushEvent(
        "expand",
        t("events.expand", { count: result.nodes.length }),
        selected.handle.revision
      )
    } catch (error) {
      if (request.isLatest()) toast.error(t("expandFailed"), { description: describeError(error) })
    } finally {
      request.end()
    }
  }, [begin, describeError, expanded, pushEvent, selected, t])

  const performSemanticClick = useCallback(async () => {
    const state = currentState
    if (!state || !selected || selected.handle.revision !== state.revision) return
    const request = begin("action")
    try {
      const result = await desktop.performAction(
        {
          turnToken: state.turnToken,
          target: { kind: "element", handle: selected.handle },
          action: { kind: "click" },
          strategy: "semantic",
        },
        INSPECTOR_CONTEXT
      )
      if (!appActive.current || !request.isLatest()) return
      setActionResult(result)
      pushEvent("action", t("events.action", { status: result.status }), state.revision)
      await captureState()
    } catch (error) {
      if (appActive.current && request.isLatest()) {
        toast.error(t("actionFailed"), { description: describeError(error) })
      }
    } finally {
      request.end()
    }
  }, [begin, captureState, currentState, describeError, pushEvent, selected, t])

  if (!isTauri()) return <AutomationUnavailableNotice />

  if (caps === undefined) return <Skeleton className="h-72 w-full" />
  if (!caps)
    return (
      <Alert>
        <AlertDescription>{t("capabilitiesFailed")}</AlertDescription>
      </Alert>
    )

  if (!supportsAppSessions(caps)) {
    return (
      <Alert>
        <AlertDescription>{t("unavailable", { platform: caps.platform })}</AlertDescription>
      </Alert>
    )
  }

  const describeTruncation = (item: TruncationDescriptor): string => {
    if (item.omittedNodes > 0) {
      return t("truncation", {
        materialized: item.materializedNodes,
        omitted: item.omittedNodes,
      })
    }
    const reason = TRUNCATION_REASONS.find((known) => known === item.reason)
    return reason
      ? t(`truncationReasons.${reason}`)
      : t("truncationReasons.other", { reason: item.reason })
  }

  const state = history.current
  const sourceNodes = expanded?.nodes ?? queryResults ?? state?.tree.nodes ?? []
  const depthByIndex = new Map<number, number>()
  for (const node of sourceNodes) {
    depthByIndex.set(
      node.handle.index,
      node.parentIndex == null ? 0 : (depthByIndex.get(node.parentIndex) ?? 0) + 1
    )
  }
  const pageCount = Math.max(1, Math.ceil(sourceNodes.length / PAGE_SIZE))
  const safePage = Math.min(page, pageCount - 1)
  const visibleNodes = sourceNodes.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE)
  const selectedIsFresh = Boolean(
    state &&
    selected &&
    selected.handle.sessionId === state.sessionId &&
    selected.handle.lineageId === state.lineageId &&
    selected.handle.revision === state.revision
  )
  // A frame with no bytes is not a frame: `<img src="data:image/png;base64,">`
  // renders as a broken image rather than as "no screenshot". An app-state read
  // can legitimately come back empty — a capture the platform refused, or (on a
  // model-facing surface, which the Inspector is not) a frame `screenshotDedup`
  // withheld as unchanged.
  const screenshot = state?.screenshot?.bytes ? state.screenshot : null
  const overlay = state && selected ? overlayStyle(state, selected) : undefined

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle>{t("session.title")}</CardTitle>
          <CardDescription>{t("session.description")}</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-wrap items-end gap-3">
          <div className="min-w-64 flex-1 space-y-1">
            <Label>{t("app")}</Label>
            <Select
              value={selectedAppKey}
              onValueChange={(value) => {
                supersede("capture", "query", "expand", "action")
                setSelectedAppKey(value)
                setHistory({ initial: null, previous: null, current: null })
                setSelected(null)
                setQueryResults(null)
                setExpanded(null)
                setActionResult(null)
                setCaptureDenied(false)
                setPage(0)
              }}
            >
              <SelectTrigger aria-label={t("app")}>
                <SelectValue placeholder={t("selectApp")} />
              </SelectTrigger>
              <SelectContent>
                {apps.map((app) => (
                  <SelectItem key={appKey(app)} value={appKey(app)}>
                    {t("appOption", { name: app.displayName, pid: app.processId })}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <Button variant="outline" onClick={loadApps} disabled={loadingApps}>
            <RefreshCwIcon className="mr-1 size-4" />
            {t("refreshApps")}
          </Button>
          <Button onClick={() => void captureState()} disabled={!selectedApp || pending.capture}>
            <RefreshCwIcon className="mr-1 size-4" />
            {pending.capture ? t("reading") : t("captureState")}
          </Button>
        </CardContent>
      </Card>

      {captureDenied && (
        <Alert>
          <AlertTitle>{t("permissionNotice.title")}</AlertTitle>
          <AlertDescription className="space-y-3">
            <p>{t("permissionNotice.description")}</p>
            {onOpenPermissions && (
              <Button variant="outline" size="sm" onClick={onOpenPermissions}>
                {t("permissionNotice.action")}
              </Button>
            )}
          </AlertDescription>
        </Alert>
      )}

      {state && (
        <>
          <div className="grid gap-4 xl:grid-cols-[minmax(0,1.1fr),minmax(360px,0.9fr)]">
            <Card>
              <CardHeader>
                <CardTitle>{t("tree")}</CardTitle>
                <CardDescription>
                  {t("treeSummary", {
                    revision: state.revision,
                    count: state.tree.nodes.length,
                    total: state.tree.totalNodes,
                  })}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                <div className="flex flex-wrap gap-2">
                  {(["compact", "raw", "diff", "events", "evidence"] as InspectorView[]).map(
                    (item) => (
                      <Button
                        key={item}
                        size="sm"
                        variant={view === item ? "default" : "outline"}
                        onClick={() => setView(item)}
                      >
                        {t(`views.${item}`)}
                      </Button>
                    )
                  )}
                </div>

                {view === "compact" && (
                  <>
                    <div className="flex gap-2">
                      <Input
                        value={query}
                        onChange={(event) => setQuery(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") void runQuery()
                        }}
                        placeholder={t("queryPlaceholder")}
                      />
                      <Button
                        variant="secondary"
                        onClick={() => void runQuery()}
                        disabled={!query.trim() || pending.query}
                        aria-label={t("query")}
                      >
                        <SearchIcon className="size-4" />
                      </Button>
                      {queryResults && (
                        <Button variant="ghost" onClick={() => setQueryResults(null)}>
                          {t("clearQuery")}
                        </Button>
                      )}
                    </div>
                    <ScrollArea className="h-[440px] rounded-md border">
                      {visibleNodes.length === 0 ? (
                        <p className="p-3 text-xs text-muted-foreground">{t("emptyResult")}</p>
                      ) : (
                        <div className="divide-y">
                          {visibleNodes.map((node) => (
                            <Button
                              key={`${node.handle.revision}:${node.handle.index}`}
                              type="button"
                              variant="ghost"
                              onClick={() => {
                                supersede("expand")
                                setSelected(node)
                                setExpanded(null)
                              }}
                              className={
                                "h-auto w-full justify-start whitespace-normal rounded-none px-3 py-2 text-left text-xs font-normal hover:bg-muted/40 " +
                                (selected?.handle.index === node.handle.index ? "bg-muted" : "")
                              }
                            >
                              <span
                                className="inline-block"
                                style={{
                                  marginLeft: `${(depthByIndex.get(node.handle.index) ?? 0) * 12}px`,
                                }}
                              >
                                <span className="font-mono text-muted-foreground">
                                  #{node.handle.index}
                                </span>
                                <span className="ml-2 font-medium">
                                  {nodeLabel(node, t("unnamed"))}
                                </span>
                                {node.element.controlType && (
                                  <span className="ml-2 text-muted-foreground">
                                    [{node.element.controlType}]
                                  </span>
                                )}
                              </span>
                            </Button>
                          ))}
                        </div>
                      )}
                    </ScrollArea>
                    <Pagination
                      page={safePage}
                      pageCount={pageCount}
                      onPage={setPage}
                      previous={t("previousPage")}
                      next={t("nextPage")}
                      summary={t("pageSummary", { page: safePage + 1, pages: pageCount })}
                    />
                  </>
                )}

                {view === "raw" && (
                  <>
                    <pre className="max-h-[480px] overflow-auto rounded-md border border-transparent bg-muted/60 p-3 text-[11px]">
                      {JSON.stringify(visibleNodes, null, 2)}
                    </pre>
                    <Pagination
                      page={safePage}
                      pageCount={pageCount}
                      onPage={setPage}
                      previous={t("previousPage")}
                      next={t("nextPage")}
                      summary={t("pageSummary", { page: safePage + 1, pages: pageCount })}
                    />
                  </>
                )}

                {view === "diff" && (
                  <RevisionDiff
                    history={history}
                    empty={history.previous ? t("diffNotComparable") : t("noDiff")}
                  />
                )}

                {view === "events" && <EventList events={events} empty={t("noEvents")} />}

                {view === "evidence" && (
                  <pre className="max-h-[480px] overflow-auto rounded-md border border-transparent bg-muted/60 p-3 text-[11px]">
                    {actionResult ? JSON.stringify(actionResult, null, 2) : t("noEvidence")}
                  </pre>
                )}
              </CardContent>
            </Card>

            <div className="space-y-4">
              <Card>
                <CardHeader>
                  <CardTitle>{t("screenshot")}</CardTitle>
                  <CardDescription>{t("screenshotDescription")}</CardDescription>
                </CardHeader>
                <CardContent>
                  {screenshot ? (
                    <div className="relative overflow-hidden rounded-md border bg-black">
                      {/* eslint-disable-next-line @next/next/no-img-element -- runtime base64 artifact */}
                      <img
                        src={`data:image/${screenshot.format};base64,${screenshot.bytes}`}
                        alt={t("screenshotAlt")}
                        className="h-auto w-full"
                      />
                      {overlay && (
                        <div
                          className="pointer-events-none absolute border-2 border-red-500 bg-red-500/15"
                          style={overlay}
                          aria-label={t("selectedOverlay")}
                        />
                      )}
                    </div>
                  ) : (
                    <p className="text-xs text-muted-foreground">{t("noScreenshot")}</p>
                  )}
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <CardTitle>{t("elementDetails")}</CardTitle>
                  <CardDescription>{t("elementDetailsDescription")}</CardDescription>
                </CardHeader>
                <CardContent className="space-y-3">
                  {!selected ? (
                    <p className="text-xs text-muted-foreground">{t("selectRow")}</p>
                  ) : (
                    <>
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge variant={selectedIsFresh ? "default" : "destructive"}>
                          {selectedIsFresh ? t("handleFresh") : t("handleStale")}
                        </Badge>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={pending.expand || !selectedIsFresh}
                          onClick={() => void expandSelected()}
                        >
                          <ChevronRightIcon className="mr-1 size-4" />
                          {expanded?.continuationToken ? t("expandMore") : t("expand")}
                        </Button>
                        <Button
                          size="sm"
                          disabled={pending.action || !selectedIsFresh}
                          onClick={() => void performSemanticClick()}
                        >
                          <MousePointerClickIcon className="mr-1 size-4" />
                          {t("semanticClick")}
                        </Button>
                      </div>
                      <div className="space-y-1.5 text-xs">
                        <Detail
                          label={t("details.name")}
                          value={selected.element.name}
                          none={t("none")}
                        />
                        <Detail
                          label={t("details.role")}
                          value={selected.element.controlType}
                          none={t("none")}
                        />
                        <Detail
                          label={t("details.automationId")}
                          value={selected.element.automationId}
                          none={t("none")}
                        />
                        <Detail
                          label={t("details.className")}
                          value={selected.element.className}
                          none={t("none")}
                        />
                        <Detail
                          label={t("details.fingerprint")}
                          value={selected.handle.fingerprint}
                          none={t("none")}
                          mono
                        />
                        <Detail
                          label={t("details.revision")}
                          value={String(selected.handle.revision)}
                          none={t("none")}
                        />
                      </div>
                    </>
                  )}
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <CardTitle>{t("coordinates")}</CardTitle>
                  <CardDescription>{t("coordinatesDescription")}</CardDescription>
                </CardHeader>
                <CardContent className="space-y-1.5 text-xs">
                  <Detail
                    label={t("details.windowId")}
                    value={state.surface.windowId == null ? null : String(state.surface.windowId)}
                    none={t("none")}
                  />
                  <Detail
                    label={t("details.displayId")}
                    value={state.surface.displayId}
                    none={t("none")}
                  />
                  <Detail
                    label={t("details.logicalBounds")}
                    value={JSON.stringify(state.surface.logicalBounds)}
                    none={t("none")}
                    mono
                  />
                  <Detail
                    label={t("details.sourcePixels")}
                    value={`${screenshot?.sourceWidth ?? state.surface.pixelWidth}×${screenshot?.sourceHeight ?? state.surface.pixelHeight}`}
                    none={t("none")}
                  />
                  <Detail
                    label={t("details.modelPixels")}
                    value={`${screenshot?.width ?? state.surface.pixelWidth}×${screenshot?.height ?? state.surface.pixelHeight}`}
                    none={t("none")}
                  />
                  <Detail
                    label={t("details.scaleFactor")}
                    value={String(state.surface.scaleFactor)}
                    none={t("none")}
                  />
                  <Detail
                    label={t("details.coordinateSpace")}
                    value={state.surface.coordinateSpace}
                    none={t("none")}
                  />
                </CardContent>
              </Card>

              {state.truncation.length > 0 && (
                <Alert>
                  <AlertDescription>
                    {state.truncation.map((item) => (
                      <p key={`${item.reason}:${item.omittedNodes}`}>{describeTruncation(item)}</p>
                    ))}
                  </AlertDescription>
                </Alert>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  )
}

function Pagination({
  page,
  pageCount,
  onPage,
  previous,
  next,
  summary,
}: {
  page: number
  pageCount: number
  onPage: (page: number) => void
  previous: string
  next: string
  summary: string
}) {
  return (
    <div className="flex items-center justify-between">
      <Button size="sm" variant="outline" disabled={page === 0} onClick={() => onPage(page - 1)}>
        {previous}
      </Button>
      <span className="text-xs text-muted-foreground">{summary}</span>
      <Button
        size="sm"
        variant="outline"
        disabled={page + 1 >= pageCount}
        onClick={() => onPage(page + 1)}
      >
        {next}
      </Button>
    </div>
  )
}

function RevisionDiff({ history, empty }: { history: RevisionHistory; empty: string }) {
  if (!history.current?.diff) {
    return <p className="text-xs text-muted-foreground">{empty}</p>
  }
  return (
    <pre className="max-h-[480px] overflow-auto rounded-md border border-transparent bg-muted/60 p-3 text-[11px]">
      {JSON.stringify(
        {
          initialRevision: history.initial?.revision ?? null,
          previousRevision: history.previous?.revision ?? null,
          currentRevision: history.current.revision,
          diff: history.current.diff,
        },
        null,
        2
      )}
    </pre>
  )
}

function EventList({ events, empty }: { events: InspectorEvent[]; empty: string }) {
  if (events.length === 0) {
    return <p className="text-xs text-muted-foreground">{empty}</p>
  }
  return (
    <div className="max-h-[480px] space-y-2 overflow-auto">
      {events.map((event) => (
        <div key={event.id} className="rounded-md border px-3 py-2 text-xs">
          <span>{event.message}</span>
        </div>
      ))}
    </div>
  )
}

function Detail({
  label,
  value,
  none,
  mono,
}: {
  label: string
  value: string | null | undefined
  none: string
  mono?: boolean
}) {
  return (
    <div className="flex items-baseline gap-2">
      <span className="shrink-0 text-muted-foreground">{label}:</span>
      <span
        className={(mono ? "break-all font-mono text-[11px] " : "") + "min-w-0 truncate"}
        title={value ?? undefined}
      >
        {value ?? (
          <Badge variant="outline" className="text-[10px]">
            {none}
          </Badge>
        )}
      </span>
    </div>
  )
}

const verifiedEffect = {
  setValue: "fieldVerified",
  click: "clickVerified",
  insertText: "insertVerified",
  zoomIn: "zoomInVerified",
  zoomOut: "zoomOutVerified",
  sortByName: "sortVerified",
} as const satisfies Record<WindowAction["kind"], string>

type ObservationStatus =
  WindowWaitResult["status"] | (typeof verifiedEffect)[WindowAction["kind"]] | "observed"
type InspectionRequest =
  { kind: "read" } | { kind: "find" } | { kind: "check"; goal: WindowGoal; action?: WindowAction }

type FindResult = WindowFindResult | { status: "cancelled" }

function WindowInspector({ onOpenPermissions }: InspectorTabProps) {
  const t = useTranslations("automation.backgroundWindow")
  const permissions = useTranslations("automation.inspector.permissionNotice")
  const [owner] = useState<WindowScope>(() => ({
    source: "inspector",
    sessionId: crypto.randomUUID(),
  }))
  const windows = useBackgroundWindowTargets(owner)
  const [active, setActive] = useState<WindowScope>()
  const selection = windows.targets.find((entry) => entry.scope === active)
  const [observation, setObservation] = useState<WindowRevision>()
  const [busy, setBusy] = useState<"reading" | "acting" | "waiting" | "finding">()
  const [canFind, setCanFind] = useState(false)
  const [findText, setFindText] = useState("")
  const [findResult, setFindResult] = useState<FindResult>()
  const findHintId = useId()
  const validFind = validWindowQuery(findText)
  const invalidFind = findText.length > 0 && !validFind
  const [delivery, setDelivery] = useState<WindowOutcome["disposition"]>()
  const [evidence, setEvidence] = useState<ObservationStatus>()
  const [error, setError] = useState<ReturnType<typeof windowError>>()
  // A reused slot can have the same scope as its previous binding. Key
  // receipts by the selected entry so only a still-bound window restores one.
  const receipts = useRef(
    new WeakMap<
      NonNullable<typeof selection>,
      {
        delivery: WindowOutcome["disposition"]
        evidence?: ObservationStatus
      }
    >()
  )
  const request = useRef<AbortController | null>(null)

  useEffect(() => {
    let current = true
    void backgroundWindow.canFind().then(
      (supported) => {
        if (current) setCanFind(supported)
      },
      () => undefined
    )
    return () => {
      current = false
      request.current?.abort()
    }
  }, [])

  function clearFind() {
    setFindText("")
    setFindResult(undefined)
  }

  function release() {
    if (selection) windows.disconnect(selection.scope)
    clearFind()
    setActive(undefined)
    setObservation(undefined)
  }

  // Even a return to the same slot needs a new read before another action.
  function switchWindow(next?: WindowScope) {
    if (selection) {
      if (busy === "acting" || error === "deliveryUncertain") {
        receipts.current.set(selection, { delivery: "deliveryUncertain" })
      } else if (delivery) {
        receipts.current.set(selection, {
          delivery,
          evidence: busy === "waiting" ? "cancelled" : evidence,
        })
      } else {
        receipts.current.delete(selection)
      }
    }
    const target = windows.targets.find((entry) => entry.scope === next)
    const previous = target && receipts.current.get(target)
    request.current?.abort()
    request.current = null
    clearFind()
    setBusy(undefined)
    setActive(next)
    setObservation(undefined)
    setDelivery(previous?.delivery)
    setEvidence(previous?.evidence)
    setError(undefined)
  }

  async function frameArea() {
    // The host drops what it read before the area.
    if (selection && (await windows.frame(selection.scope))) setObservation(undefined)
  }

  function cancelCheck() {
    request.current?.abort()
    request.current = null
    setBusy(undefined)
    if (busy === "finding") setFindResult({ status: "cancelled" })
    else setEvidence("cancelled")
  }

  async function inspect(operation: InspectionRequest) {
    if (request.current || !selection || (operation.kind === "find" && (!canFind || !validFind)))
      return
    const { scope } = selection
    const controller = new AbortController()
    const { signal } = controller
    request.current = controller
    // A write consumes its token even when transport loses the reply. Only a
    // new read or a successful observation may offer more actions.
    setObservation(undefined)
    setFindResult(undefined)
    if (operation.kind !== "find") {
      setDelivery(undefined)
      setEvidence(undefined)
    } else if (error === "deliveryUncertain") {
      // A content match cannot settle a previous action's delivery.
      setDelivery(error)
    }
    setError(undefined)
    let writing = false
    try {
      if (operation.kind === "find") {
        setBusy("finding")
        const result = await backgroundWindow.find(scope, findText, signal)
        if (!signal.aborted) setFindResult(result)
        return
      }
      if (operation.kind === "read") {
        setBusy("reading")
        const revision = await backgroundWindow.read(scope, signal)
        if (!signal.aborted) setObservation(revision)
        return
      }
      let actionId: string | undefined
      if (operation.action) {
        if (!observation) return
        writing = true
        setBusy("acting")
        const receipt = await backgroundWindow.act(
          scope,
          observation,
          operation.action,
          operation.goal,
          crypto.randomUUID(),
          signal
        )
        if (signal.aborted) return
        writing = false
        setDelivery(receipt.disposition)
        if (receipt.disposition !== "deliveredUnverified") return
        // A manual wait has no receipt and cannot verify a dispatched action.
        if (!receipt.actionId?.trim()) {
          setEvidence("inconclusive")
          return
        }
        actionId = receipt.actionId
      }
      setBusy("waiting")
      const result = await backgroundWindow.wait(scope, operation.goal, actionId, 10_000, signal)
      if (signal.aborted) return
      if (result.status === "matched") {
        if (!operation.action) setEvidence("observed")
        else if (!result.verified) setEvidence("matched")
        else setEvidence(verifiedEffect[operation.action.kind])
        if (!operation.action || result.verified) setObservation(result.revision)
      } else {
        setEvidence(result.status)
        if (result.status === "windowInvalidated" || result.status === "permissionDenied") release()
      }
    } catch (reason) {
      if (signal.aborted) return
      const message = windowError(reason, writing)
      setError(message)
      if (message === "findUnavailable") {
        setCanFind(false)
        clearFind()
      }
      if (
        message === "windowInvalidated" ||
        message === "permissionDenied" ||
        message === "restricted" ||
        message === "unavailable" ||
        message === "stopped"
      )
        release()
    } finally {
      if (request.current === controller) {
        request.current = null
        setBusy(undefined)
      }
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("title")}</CardTitle>
        <CardDescription>
          {windows.limit > 1 ? t("multiDescription", { limit: windows.limit }) : t("description")}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {windows.limit > 1 && windows.targets.length > 0 && (
          <div role="group" aria-label={t("targets")} className="flex flex-wrap items-center gap-2">
            {windows.targets.map((entry) => (
              <Button
                key={entry.scope.slot ?? 1}
                type="button"
                variant={entry === selection ? "secondary" : "outline"}
                size="sm"
                className="h-auto max-w-full py-1.5 break-all whitespace-normal"
                aria-pressed={entry === selection}
                onClick={() => {
                  if (entry !== selection) switchWindow(entry.scope)
                }}
              >
                {windows.display(entry)}
              </Button>
            ))}
            {selection && windows.next && (
              <Button type="button" variant="outline" size="sm" onClick={() => switchWindow()}>
                {t("addWindow")}
              </Button>
            )}
          </div>
        )}
        {!selection ? (
          error || evidence ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                setError(undefined)
                setDelivery(undefined)
                setEvidence(undefined)
              }}
            >
              {t("selectAgain")}
            </Button>
          ) : (
            windows.next && (
              <>
                {windows.limit > 1 && (
                  <p className="text-sm font-medium">
                    {t("bindSlot", { slot: windows.next.slot ?? 1 })}
                  </p>
                )}
                <BackgroundWindowPicker
                  scope={windows.next}
                  onBound={(_, label) => {
                    windows.add(label)
                    switchWindow(windows.next)
                  }}
                />
              </>
            )
          )
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            {windows.limit === 1 && (
              <span className="min-w-0 flex-1 break-all text-sm font-medium" role="status">
                {selection.label}
              </span>
            )}
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                switchWindow()
                windows.disconnect(selection.scope)
              }}
            >
              {t("unbind")}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={!!busy}
              onClick={() => void inspect({ kind: "read" })}
            >
              {t("read")}
            </Button>
            {windows.canFrame && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={!!busy}
                onClick={() => void frameArea()}
              >
                <ScanIcon className="size-4" />
                {t("frameArea")}
              </Button>
            )}
          </div>
        )}
        {selection && canFind && (
          <form
            className="space-y-1.5"
            aria-label={t("find")}
            onSubmit={(event) => {
              event.preventDefault()
              void inspect({ kind: "find" })
            }}
          >
            <div className="flex flex-wrap items-center gap-2">
              <Input
                className="min-w-32 flex-1"
                aria-label={t("findText")}
                aria-describedby={findHintId}
                aria-invalid={invalidFind}
                placeholder={t("findText")}
                autoComplete="off"
                spellCheck={false}
                disabled={!!busy}
                value={findText}
                onChange={(event) => {
                  setFindText(event.target.value)
                  setFindResult(undefined)
                }}
              />
              <Button type="submit" size="sm" variant="outline" disabled={!!busy || !validFind}>
                <SearchIcon className="size-4" />
                {t("find")}
              </Button>
              {busy === "finding" && (
                <Button type="button" variant="outline" size="sm" onClick={cancelCheck}>
                  {t("cancelFind")}
                </Button>
              )}
            </div>
            <p id={findHintId} className="text-xs text-muted-foreground">
              {t("findHint")}
            </p>
            {invalidFind && (
              <p role="alert" className="text-sm text-destructive">
                {t("valueLimit")}
              </p>
            )}
            <div role="status" className="text-sm font-medium">
              {findResult?.status === "matched" &&
                t("findMatched", { count: findResult.matchCount })}
              {findResult?.status === "noMatch" && t("findNoMatch")}
              {findResult?.status === "inconclusive" && t("findInconclusive")}
              {findResult?.status === "cancelled" && t("findCancelled")}
            </div>
          </form>
        )}
        <div role="status" aria-atomic="true" className="space-y-1 text-sm text-muted-foreground">
          {delivery && <p>{t(delivery)}</p>}
          {evidence && <p>{t(evidence)}</p>}
          {busy && <p>{t(busy)}</p>}
        </div>
        {busy === "waiting" && (
          <Button type="button" variant="outline" size="sm" onClick={cancelCheck}>
            {t("cancel")}
          </Button>
        )}
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {t(error)}
          </p>
        )}
        {onOpenPermissions &&
          (error === "permissionDenied" ||
            error === "restricted" ||
            evidence === "permissionDenied") && (
            <Button type="button" size="sm" variant="outline" onClick={onOpenPermissions}>
              {permissions("action")}
            </Button>
          )}
        {observation && (
          <WindowObservation
            key={observation.revision}
            state={observation}
            onCheck={(goal, action) => void inspect({ kind: "check", goal, action })}
          />
        )}
      </CardContent>
    </Card>
  )
}

const conditions = ["exists", "absent", "valueEquals", "valueContains", "nameContains"] as const
type ManualCondition = (typeof conditions)[number]

function WindowObservation({
  state,
  onCheck,
}: {
  state: WindowRevision
  onCheck: (goal: WindowGoal, action?: WindowAction) => void
}) {
  const t = useTranslations("automation.backgroundWindow")
  const [values, setValues] = useState<Record<string, string>>({})
  const [alias, setAlias] = useState("")
  const [kind, setKind] = useState<ManualCondition>("valueContains")
  const [text, setText] = useState("")
  const expectsText = kind !== "exists" && kind !== "absent"
  const encoder = new TextEncoder()
  const textTooLong = expectsText && encoder.encode(text).length > 512
  const valid =
    !!alias && !textTooLong && (!expectsText || kind === "valueEquals" || text.length > 0)
  const goal: WindowGoal = expectsText ? { alias, kind, text } : { alias, kind }

  const hasClick = state.controls.some((control) => control.enabled && control.action === "click")
  const hasField = state.controls.some(
    (control) => control.enabled && control.action === "setValue"
  )
  const readOnly = !state.controls.some((control) => control.enabled && control.action)
  const results = state.controls.filter(
    (control) => control.role === "AXStaticText" || control.role === RESULT_AREA
  )
  const canClick = valid && expectsText && results.some((control) => control.alias === alias)
  if (!state.controls.length)
    return (
      <p role="status" className="text-sm">
        {t("noControls")}
      </p>
    )
  return (
    <div className="space-y-3">
      <p className="text-sm font-medium">{t("revision", { number: state.revision })}</p>
      <div className="space-y-2">
        <div className="text-sm text-muted-foreground">
          {hasClick && <p>{results.length ? t("clickHint") : t("clickNeedsText")}</p>}
          {hasField && <p>{t("goalHint")}</p>}
          {readOnly && <p>{t("readOnly")}</p>}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <NativeSelect
            native
            aria-label={t("goal")}
            value={alias}
            onChange={(event) => setAlias(event.target.value)}
            wrapperClassName="min-w-32 flex-1"
          >
            <NativeSelectOption value="">{t("choose")}</NativeSelectOption>
            {state.controls.map((control, index) => {
              const name = control.name || control.value || control.role
              return (
                <NativeSelectOption key={control.alias} value={control.alias}>
                  {t("control", {
                    number: index + 1,
                    name:
                      control.role === RESULT_AREA
                        ? t("resultArea")
                        : control.role === "AXStaticText"
                          ? t("staticText", { name })
                          : name,
                  })}
                </NativeSelectOption>
              )
            })}
          </NativeSelect>
          <NativeSelect
            native
            aria-label={t("condition")}
            value={kind}
            onChange={(event) => setKind(event.target.value as ManualCondition)}
          >
            {conditions.map((option) => (
              <NativeSelectOption key={option} value={option}>
                {t(option)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
          {expectsText && (
            <Input
              className="min-w-32 flex-1"
              aria-label={t("text")}
              placeholder={t("text")}
              value={text}
              maxLength={512}
              aria-invalid={textTooLong}
              autoComplete="off"
              onChange={(event) => setText(event.target.value)}
            />
          )}
          <Button type="button" variant="outline" disabled={!valid} onClick={() => onCheck(goal)}>
            {t("wait")}
          </Button>
          {textTooLong && (
            <p role="alert" className="basis-full text-sm text-destructive">
              {t("goalLimit")}
            </p>
          )}
        </div>
      </div>
      <ul className="max-h-96 divide-y overflow-auto rounded-md border px-3">
        {state.controls.map((control, index) => {
          const name = control.name || control.role
          const action = control.enabled ? control.action : undefined
          const value = values[control.alias] ?? ""
          const insert = action === "insertText"
          const validValue = insert ? validWindowInsertion(value) : validWindowQuery(value)
          const invalid = value.length > 0 && !validValue
          const effect: WindowGoal = { alias: control.alias, kind: "actionEffect" }
          return (
            <li key={control.alias} className="flex flex-wrap items-center gap-2 py-3">
              <div className="min-w-32 flex-1 break-all text-sm">
                <p className="font-mono text-xs text-muted-foreground">
                  {t("control", {
                    number: index + 1,
                    name: control.role === RESULT_AREA ? t("resultArea") : control.role,
                  })}
                </p>
                {control.name && <p className="font-medium">{control.name}</p>}
                {control.value != null && <p className="whitespace-pre-wrap">{control.value}</p>}
                {!control.enabled && <p className="text-muted-foreground">{t("disabled")}</p>}
                {control.enabled && !control.action && control.role !== RESULT_AREA && (
                  <p className="text-muted-foreground">
                    {t(control.unclear ? "unclearControl" : "readOnlyControl")}
                  </p>
                )}
                {insert && <p className="text-muted-foreground">{t("insertHint")}</p>}
                {action === "sortByName" && (
                  <p className="text-muted-foreground">{t("sortHint")}</p>
                )}
              </div>
              {(action === "setValue" || action === "insertText") && (
                <>
                  <Input
                    className="min-w-32 flex-1"
                    aria-label={t(insert ? "insertInput" : "newValue", { name })}
                    placeholder={t(insert ? "insertInput" : "newValue", { name })}
                    maxLength={insert ? undefined : 256}
                    aria-invalid={invalid}
                    autoComplete="off"
                    spellCheck={false}
                    value={value}
                    onChange={(event) =>
                      setValues({ ...values, [control.alias]: event.target.value })
                    }
                  />
                  <Button
                    type="button"
                    disabled={!validValue}
                    onClick={() =>
                      onCheck(
                        insert
                          ? effect
                          : { alias: control.alias, kind: "valueEquals", text: value },
                        { alias: control.alias, kind: action, value }
                      )
                    }
                  >
                    {t(action)}
                  </Button>
                  {invalid && (
                    <p role="alert" className="basis-full text-sm text-destructive">
                      {insert ? t("insertLimit") : t("valueLimit")}
                    </p>
                  )}
                </>
              )}
              {(action === "zoomIn" || action === "zoomOut" || action === "sortByName") && (
                <Button
                  type="button"
                  onClick={() => onCheck(effect, { alias: control.alias, kind: action })}
                >
                  {t(action)}
                </Button>
              )}
              {action === "click" && (
                <Button
                  type="button"
                  disabled={!canClick}
                  onClick={() => onCheck(goal, { alias: control.alias, kind: "click" })}
                >
                  {t("click", { name })}
                </Button>
              )}
            </li>
          )
        })}
      </ul>
    </div>
  )
}
