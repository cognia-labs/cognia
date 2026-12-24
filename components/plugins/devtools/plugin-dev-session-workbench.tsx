"use client"

/**
 * The Devtools "Session & hot reload" view: the Cognia CLI and its launcher,
 * the current dev session with its eight-stage activation pipeline, and, side
 * by side, the reload loop (hot-reload history and the file watcher) and what
 * the running plugin said (runtime logs, attempt diagnostics, attempt
 * history).
 *
 * Every part is on the page at once. These used to sit behind Activity /
 * Diagnostics / Advanced tabs nested under the section, so the log a failed
 * reload wrote was one click away from the pipeline that showed the failure.
 * Manifest validation and the API / lifecycle diagnostics have views of their
 * own in the section header.
 */

import { useEffect, useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import {
  AlertTriangleIcon,
  ExternalLinkIcon,
  FileJson2Icon,
  RotateCcwIcon,
  SquareIcon,
} from "lucide-react"
import { toast } from "sonner"
import { DesktopActiveWorkDialog } from "@/components/updates/active-work-dialog"
import { DesktopActiveWorkError } from "@/lib/tauri/updater"
import {
  inspectDesktopActiveWork,
  type DesktopActiveWorkSummary,
} from "@/lib/updates/desktop-readiness"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { Surface } from "@/components/surface/surface"
import { useCogniaCliStatus } from "@/hooks/plugins/use-cognia-cli-status"
import {
  clearPluginRuntimeLogs,
  getPluginRuntimeLogs,
  subscribePluginRuntimeLogs,
  type PluginLogLevel,
  type PluginRuntimeLogEntry,
} from "@/lib/plugin/devtools/runtime-log-stream"
import { WASM_LOG_DRAIN_FAILURE_KIND } from "@/lib/plugin/wasm-bridge/log-buffer"
import { getLiveSession } from "@/lib/terminal/session-registry"
import { launchCognia } from "@/lib/terminal/run-cognia"
import { usePluginsStore } from "@/stores/plugins"
import { useDevProjectStore } from "@/stores/plugins/dev-project-store"
import {
  type PluginDevAttemptStage,
  usePluginDevSessionStore,
} from "@/stores/plugins/plugin-dev-session-store"
import { useTerminalStore } from "@/stores/terminal/terminal-store"

import { CogniaCliLauncher } from "./cognia-cli-launcher"
import { CogniaCliStatusCard } from "./cognia-cli-status-card"
import { HotReloadDiagnostics } from "./hot-reload-diagnostics"
import { PluginWatchCard } from "./plugin-watch-card"

/** Newest lines kept in view. The rings themselves are larger. */
const RUNTIME_LOG_LIMIT = 200

/** The runtime-log level filter: every line, or one level. */
export type RuntimeLogLevelFilter = "all" | PluginLogLevel
export const RUNTIME_LOG_LEVEL_FILTERS: RuntimeLogLevelFilter[] = [
  "all",
  "error",
  "warn",
  "info",
  "debug",
]

/** Pure, so the rule is pinned without driving the toggle group. */
export function filterRuntimeLogs(
  entries: readonly PluginRuntimeLogEntry[],
  level: RuntimeLogLevelFilter
): PluginRuntimeLogEntry[] {
  return level === "all" ? [...entries] : entries.filter((entry) => entry.level === level)
}

const STAGES: PluginDevAttemptStage[] = [
  "detected",
  "building",
  "installing",
  "discovering",
  "quiescing",
  "activating",
  "verifying",
  "active",
]

export function PluginDevSessionWorkbench() {
  const t = useTranslations("plugins.devSession")
  const status = useCogniaCliStatus()
  const setDevtoolsView = usePluginsStore((state) => state.setDevtoolsView)
  const projectDir = useDevProjectStore((state) => state.projectDir)
  const sessions = usePluginDevSessionStore((state) => state.sessions)
  const [actionPending, setActionPending] = useState(false)
  const [restarting, setRestarting] = useState(false)
  const [pendingActiveWork, setPendingActiveWork] = useState<DesktopActiveWorkSummary | null>(null)
  const session = sessions[0]
  const attempt = session?.attempts[0]
  const isAppSession = Boolean(session?.terminalSessionId)

  const stageSet = useMemo(() => new Set(attempt?.stages ?? []), [attempt?.stages])

  async function restartApp(confirmedActiveWork?: DesktopActiveWorkSummary): Promise<void> {
    if (!confirmedActiveWork) {
      const summary = inspectDesktopActiveWork()
      if (summary.hasActiveWork) {
        setPendingActiveWork(summary)
        return
      }
    }
    setRestarting(true)
    try {
      const { relaunchApp } = await import("@/lib/tauri/updater")
      await relaunchApp({ confirmedActiveWork })
    } catch (error) {
      setRestarting(false)
      if (error instanceof DesktopActiveWorkError) {
        setPendingActiveWork(error.summary)
        return
      }
      toast.error(
        t("actions.restartFailed", {
          message: error instanceof Error ? error.message : String(error),
        })
      )
    }
  }

  async function stopSession(): Promise<void> {
    if (!session?.terminalSessionId || session.state === "stopping") return
    const terminal = getLiveSession(session.terminalSessionId)
    if (!terminal || terminal.isExited) {
      toast.error(t("actions.terminalUnavailable"))
      return
    }
    usePluginDevSessionStore.getState().ingest({
      schemaVersion: 1,
      sessionId: session.id,
      attempt: attempt?.attempt ?? 0,
      event: "session_stopping",
      occurredAt: new Date().toISOString(),
    })
    await terminal.write("\u0003")
  }

  async function restartSession(): Promise<void> {
    if (!projectDir || !session?.terminalSessionId) return
    setActionPending(true)
    try {
      await stopSession()
      const sessionId = crypto.randomUUID()
      const outcome = await launchCognia({
        command: `plugin dev --session-id ${sessionId}`,
        cwd: projectDir,
        store: useTerminalStore.getState(),
      })
      if (outcome.kind === "launched") {
        usePluginDevSessionStore.getState().attachTerminal(sessionId, outcome.sessionId)
      } else {
        toast.error(
          outcome.kind === "error"
            ? t("actions.launchFailed", { message: outcome.message })
            : t("actions.launchDenied")
        )
      }
    } finally {
      setActionPending(false)
    }
  }

  function openTerminal(): void {
    if (!session?.terminalSessionId) return
    const terminalStore = useTerminalStore.getState()
    terminalStore.setPanelOpen(true)
    const projectId = terminalStore.sessions[session.terminalSessionId]?.projectId ?? null
    terminalStore.setActiveSession(projectId, session.terminalSessionId)
  }

  return (
    <div className="flex min-w-0 flex-col gap-4" data-testid="plugin-dev-session-workbench">
      <div className="grid min-w-0 grid-cols-1 gap-4 @4xl:grid-cols-12">
        <CogniaCliStatusCard className="min-w-0 @4xl:col-span-5" />
        <CogniaCliLauncher className="min-w-0 @4xl:col-span-7" />
      </div>

      {!status.supported && (
        <Card
          className="border-amber-500/40 bg-amber-500/5 p-4"
          data-testid="dev-session-desktop-required"
        >
          <div className="flex flex-wrap items-start gap-3">
            <AlertTriangleIcon
              className="mt-0.5 size-4 shrink-0 text-amber-600"
              aria-hidden="true"
            />
            <div className="min-w-0 flex-1 space-y-1">
              <h3 className="text-sm font-semibold">{t("desktopRequired.title")}</h3>
              <p className="text-xs text-muted-foreground">{t("desktopRequired.description")}</p>
            </div>
            {/* Validation is the one part that works in this shell, and it
                lives in another view: take the author there. */}
            <Button
              size="sm"
              variant="outline"
              onClick={() => setDevtoolsView("manifest")}
              data-testid="dev-session-open-validator"
            >
              <FileJson2Icon aria-hidden="true" />
              {t("desktopRequired.openValidator")}
            </Button>
          </div>
        </Card>
      )}

      <Card className="@container min-w-0 gap-4 p-4" data-testid="dev-session-current">
        <div className="flex flex-col gap-3 @2xl:flex-row @2xl:items-start @2xl:justify-between">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-semibold">{t("current.title")}</h2>
              <Badge variant={attempt?.state === "active" ? "secondary" : "outline"}>
                {session ? t(`sessionState.${session.state}`) : t("sessionState.idle")}
              </Badge>
              {attempt && (
                <Badge variant={attempt.state.endsWith("failed") ? "destructive" : "outline"}>
                  {t("current.attempt", { attempt: attempt.attempt })} ·{" "}
                  {t(`attemptState.${attempt.state}`)}
                </Badge>
              )}
              {/*
                `resolvePluginDevCapability` has always returned an `action`
                string for a dirty runtime, and the workbench rendered it as
                prose telling the user to restart. The one thing only the app
                can do was the one thing it did not offer.
              */}
              {attempt?.state === "restart_required" && (
                <Button
                  size="sm"
                  variant="destructive"
                  disabled={restarting}
                  title={t("actions.restartRequired")}
                  onClick={() => void restartApp()}
                  data-testid="dev-session-restart-app"
                >
                  <RotateCcwIcon aria-hidden="true" />
                  {t("actions.restartApp")}
                </Button>
              )}
            </div>
            <p className="truncate text-xs text-muted-foreground">
              {[
                session?.projectName,
                session?.pluginId
                  ? `${session.pluginId}${session.pluginType ? ` · ${session.pluginType}` : ""}`
                  : undefined,
              ]
                .filter(Boolean)
                .join(" · ") || t("current.waiting")}
            </p>
          </div>
          {isAppSession && (
            <div className="flex flex-wrap gap-2" data-testid="dev-session-terminal-actions">
              <Button size="sm" variant="outline" onClick={openTerminal}>
                <ExternalLinkIcon aria-hidden="true" />
                {t("actions.openTerminal")}
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={session?.state === "stopping" || actionPending}
                onClick={() => void stopSession()}
              >
                <SquareIcon aria-hidden="true" />
                {t("actions.stop")}
              </Button>
              <Button
                size="sm"
                disabled={!projectDir || actionPending}
                onClick={() => void restartSession()}
              >
                <RotateCcwIcon aria-hidden="true" />
                {t("actions.restart")}
              </Button>
            </div>
          )}
        </div>

        <ol
          className="grid grid-cols-2 gap-2 @md:grid-cols-4 @4xl:grid-cols-8"
          aria-label={t("timeline.ariaLabel")}
        >
          {STAGES.map((stage) => (
            <Surface asChild key={stage} layer="raised" radius="control">
              <li
                className={
                  stageSet.has(stage)
                    ? "min-w-0 truncate border border-primary/40 bg-primary/5 px-2 py-2 text-xs font-medium"
                    : "min-w-0 truncate border border-dashed px-2 py-2 text-xs text-muted-foreground"
                }
                data-active={stageSet.has(stage) || undefined}
              >
                {t(`stage.${stage}`)}
              </li>
            </Surface>
          ))}
        </ol>

        {attempt?.activationProof && (
          <Surface
            layer="raised"
            className="grid gap-2 rounded-md border p-3 text-xs @lg:grid-cols-3"
            data-testid="dev-session-activation-proof"
          >
            <span>{t("proof.generation", { generation: attempt.activationProof.generation })}</span>
            <span>{t("proof.version", { version: attempt.activationProof.packageVersion })}</span>
            <code className="truncate" title={attempt.activationProof.artifactRevision}>
              {attempt.activationProof.artifactRevision}
            </code>
          </Surface>
        )}
      </Card>

      {/* The reload loop beside what the reloaded plugin said. One column
          until the pane is wide enough for two readable ones. */}
      <div className="grid min-w-0 grid-cols-1 items-start gap-4 @4xl:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-4">
          <HotReloadDiagnostics />
          <PluginWatchCard />
        </div>
        <div className="flex min-w-0 flex-col gap-4">
          <RuntimeLogs />
          <AttemptDiagnostics />
          <ActivityList />
        </div>
      </div>

      <DesktopActiveWorkDialog
        summary={pendingActiveWork}
        onWait={() => setPendingActiveWork(null)}
        onProceed={() => {
          const confirmed = pendingActiveWork
          setPendingActiveWork(null)
          if (confirmed) void restartApp(confirmed)
        }}
      />
    </div>
  )
}

function ActivityList() {
  const t = useTranslations("plugins.devSession")
  const sessions = usePluginDevSessionStore((state) => state.sessions)
  const attempts = sessions.flatMap((session) =>
    session.attempts.map((attempt) => ({ sessionId: session.id, attempt }))
  )
  return (
    <Card className="min-w-0 gap-0 p-4" data-testid="dev-session-activity">
      <h3 className="text-sm font-semibold">{t("activity.title")}</h3>
      {attempts.length === 0 ? (
        <p className="mt-3 text-sm text-muted-foreground">{t("activity.empty")}</p>
      ) : (
        <ul className="mt-2 divide-y">
          {attempts.map(({ sessionId, attempt }) => (
            <li
              key={`${sessionId}:${attempt.attempt}`}
              className="flex items-center gap-3 py-2 text-xs"
            >
              <Badge variant={attempt.state.endsWith("failed") ? "destructive" : "outline"}>
                #{attempt.attempt}
              </Badge>
              <span className="font-medium">{t(`attemptState.${attempt.state}`)}</span>
              <span className="ml-auto text-muted-foreground">
                {attempt.durationMs != null
                  ? t("activity.duration", { duration: attempt.durationMs })
                  : "—"}
              </span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  )
}

function AttemptDiagnostics() {
  const t = useTranslations("plugins.devSession")
  const attempt = usePluginDevSessionStore((state) => state.sessions[0]?.attempts[0])
  return (
    <Card className="min-w-0 gap-0 p-4" data-testid="dev-session-attempt-diagnostics">
      <h3 className="text-sm font-semibold">{t("diagnostics.title")}</h3>
      <p className="mt-1 text-xs text-muted-foreground">{t("diagnostics.structuredOnly")}</p>
      {attempt?.diagnostics.length ? (
        <ul className="mt-3 space-y-2">
          {attempt.diagnostics.map((diagnostic, index) => (
            <li
              key={`${index}:${diagnostic}`}
              className="break-words rounded-md border p-2 font-mono text-xs"
            >
              {diagnostic}
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-3 text-sm text-muted-foreground">{t("diagnostics.empty")}</p>
      )}
    </Card>
  )
}

function RuntimeLogs() {
  const t = useTranslations("plugins.devSession")
  const session = usePluginDevSessionStore((state) => state.sessions[0])
  const pluginId = session?.pluginId
  const proof = session?.attempts[0]?.activationProof
  const generation = proof?.generation ?? null
  const [entries, setEntries] = useState<PluginRuntimeLogEntry[]>([])
  const [level, setLevel] = useState<RuntimeLogLevelFilter>("all")
  const shown = useMemo(() => filterRuntimeLogs(entries, level), [entries, level])

  useEffect(() => {
    if (!pluginId) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setEntries([])
      return
    }
    const read = () =>
      setEntries(getPluginRuntimeLogs(pluginId, { generation, limit: RUNTIME_LOG_LIMIT }))
    read()
    return subscribePluginRuntimeLogs(pluginId, read)
  }, [pluginId, generation])

  return (
    <Card className="min-w-0 gap-0 p-4" data-testid="dev-session-runtime-logs">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-semibold">{t("runtimeLogs.title")}</h3>
          <p className="mt-1 text-xs text-muted-foreground" data-testid="runtime-logs-scope">
            {!pluginId
              ? t("runtimeLogs.waiting")
              : proof
                ? t("runtimeLogs.filter", { pluginId, generation: proof.generation })
                : // Before this, no verified activation meant no logs at all, so a
                  // Python plugin author watched an empty card while their output
                  // sat on the plugin detail page. Show everything and say so.
                  t("runtimeLogs.unverified", { pluginId })}
          </p>
        </div>
        {pluginId && (
          <div className="flex flex-wrap items-center gap-2">
            <ToggleGroup
              type="single"
              size="sm"
              variant="outline"
              spacing={0}
              value={level}
              onValueChange={(value) => {
                // Radix emits "" when the active item is re-clicked; a filter
                // is never "none".
                if (value) setLevel(value as RuntimeLogLevelFilter)
              }}
              aria-label={t("runtimeLogs.levelFilter")}
              data-testid="runtime-logs-level"
            >
              {RUNTIME_LOG_LEVEL_FILTERS.map((value) => (
                <ToggleGroupItem
                  key={value}
                  value={value}
                  className="h-7 px-2 text-[11px] data-[state=on]:bg-accent data-[state=on]:text-accent-foreground"
                  data-testid={`runtime-logs-level-${value}`}
                >
                  {t(`runtimeLogs.levels.${value}`)}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
            <Button
              size="sm"
              variant="ghost"
              disabled={entries.length === 0}
              onClick={() => {
                clearPluginRuntimeLogs(pluginId)
                setEntries([])
              }}
            >
              {t("runtimeLogs.clear")}
            </Button>
          </div>
        )}
      </div>

      {pluginId && entries.length === 0 && (
        <p className="mt-3 text-sm text-muted-foreground" data-testid="runtime-logs-empty">
          {t("runtimeLogs.empty")}
        </p>
      )}

      {entries.length > 0 && shown.length === 0 && (
        <p className="mt-3 text-sm text-muted-foreground" data-testid="runtime-logs-no-match">
          {t("runtimeLogs.noMatch")}
        </p>
      )}

      {shown.length > 0 && (
        <ul className="mt-3 max-h-72 divide-y overflow-y-auto rounded-md border">
          {shown.map((entry) => (
            <li
              key={entry.id}
              className="flex min-w-0 gap-2 px-3 py-2 font-mono text-xs"
              data-runtime={entry.runtime}
              data-level={entry.level}
            >
              <Badge variant={entry.level === "error" ? "destructive" : "outline"}>
                {entry.level}
              </Badge>
              {/*
                Which runtime produced the line. A hybrid plugin emits from two
                hosts at once, and without this its Python and frontend output
                are indistinguishable.
              */}
              <span className="shrink-0 text-[10px] uppercase text-muted-foreground">
                {entry.runtime}
              </span>
              <div className="min-w-0 flex-1 break-words">
                <span>
                  {entry.kind === WASM_LOG_DRAIN_FAILURE_KIND
                    ? t("runtimeLogs.wasmDrainFailed")
                    : (entry.kind ?? "")}{" "}
                  {entry.message}
                </span>
                {(entry.stack || entry.args) && (
                  <details className="mt-1" data-testid="runtime-log-details">
                    <summary className="cursor-pointer text-[10px] text-muted-foreground">
                      {t("runtimeLogs.details")}
                    </summary>
                    {entry.args && (
                      <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap rounded bg-muted p-2">
                        {JSON.stringify(entry.args, null, 2)}
                      </pre>
                    )}
                    {entry.stack && (
                      <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap rounded bg-muted p-2">
                        {entry.stack}
                      </pre>
                    )}
                  </details>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </Card>
  )
}
