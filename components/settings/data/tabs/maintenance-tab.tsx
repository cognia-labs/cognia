"use client"

// Cleanup + destructive operations + privacy controls. Top-down:
//   • Storage cleanup — Quick / Custom / Deep dialog (preview + commit)
//   • Clear data — wipe one or more Dexie tables (typed-DELETE confirm)
//   • Privacy — telemetry toggle + keyring-migration preview note

import { useCallback, useEffect, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { Surface } from "@/components/surface/surface"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import {
  clearAll,
  clearTables,
  dismissUnfinishedReset,
  readUnfinishedReset,
  retryUnfinishedReset,
  type ClearableTable,
  type ResetCleanupStep,
  type ResetRecord,
} from "@/lib/data/clear"
import { useSettingsStore } from "@/stores/settings"
import { toast } from "sonner"
import { createLogger } from "@cognia/logging"

const log = createLogger("settings.data.maintenance")
import { RotateCcwIcon, ShieldAlertIcon, ShieldIcon, Trash2Icon } from "lucide-react"
import { StorageCleanupDialog } from "@/components/data/storage/storage-cleanup-dialog"
import { PortLeasesBlock } from "@/components/settings/data/port-leases-block"
import { useStorageBreakdown } from "@/hooks/storage"
import {
  getBehaviorTelemetrySettings,
  saveBehaviorTelemetrySettings,
} from "@/lib/telemetry/events/settings"
import { trackEvent } from "@/lib/telemetry/events/track-event"
import { classifySettingsErrorCode } from "@/lib/telemetry/settings-metrics"
import {
  getWorkspaceLifecyclePolicy,
  listWorkspaceMaintenanceEvents,
  runWorkspaceMaintenance,
  setWorkspaceLifecyclePolicy,
} from "@/lib/task-workspace/client"
import { runWorkspaceUserAction } from "@/lib/task-workspace/user-action"
import { hasHostRuntime } from "@/lib/platform/capabilities"
import { isTauri } from "@/lib/tauri"
import { useWorkspaceActionController } from "@/hooks/use-workspace-action-controller"
import type {
  WorkspaceLifecyclePolicy,
  WorkspaceMaintenanceEvent,
  WorkspaceMaintenanceResult,
} from "@/lib/task-workspace/types"

const CLEAR_TARGETS: readonly (ClearableTable | "all")[] = [
  "sessions",
  "characters",
  "skills",
  "teams",
  "promptPresets",
  "mcpServers",
  "settings",
  "all",
]

/** Message key naming each thing a reset removes outside the database. */
const CLEANUP_STEP_LABELS: Record<ResetCleanupStep, string> = {
  providerSecrets: "clearAllProviderSecrets",
  syncSecrets: "clearAllSyncSecrets",
  mcpSecrets: "clearAllMcpSecrets",
  workflowKeys: "clearAllWorkflowKeys",
  browserPreview: "clearAllBrowserPreview",
  passwordVault: "clearAllPasswordVault",
  appData: "clearAllAppData",
}

export function MaintenanceTab() {
  return (
    <div className="space-y-6">
      <CleanupBlock />
      <WorkspaceLifecyclePolicyBlock />
      <PortLeasesBlock />
      <WorkspaceMaintenanceBlock />
      <RetentionBlock />
      <ClearBlock />
      <PrivacyBlock />
    </div>
  )
}

/**
 * The rules the maintenance run below actually enforces.
 *
 * `task_workspace_policy_get` / `_set` and the whole `WorkspaceLifecyclePolicy`
 * were implemented in Rust and reachable over the companion transport, and had
 * exactly one caller in the repo: their own unit test. So "Run maintenance"
 * existed and the three numbers deciding what it would reclaim did not, which
 * meant a machine could accumulate worktree directories with nothing on screen
 * saying how many it would keep.
 *
 * All three values must be greater than zero: the host rejects a zero
 * (`service.rs::set_workspace_lifecycle_policy`), so refusing it here is the
 * difference between a disabled Save and a raw Rust error string.
 */
type EditableLifecycleField = Exclude<keyof WorkspaceLifecyclePolicy, "sandboxSnapshotBudgetBytes">

function WorkspaceLifecyclePolicyBlock() {
  const t = useTranslations("settings.data.workspaceLifecycle")
  const [policy, setPolicy] = useState<WorkspaceLifecyclePolicy | null>(null)
  const [draft, setDraft] = useState<Record<EditableLifecycleField, string> | null>(null)
  const [unavailable, setUnavailable] = useState(false)
  const [saved, setSaved] = useState(false)
  const { error, setError, run, busy } = useWorkspaceActionController()

  useEffect(() => {
    if (!hasHostRuntime()) return
    let cancelled = false
    void getWorkspaceLifecyclePolicy().then(
      (next) => {
        if (cancelled) return
        setPolicy(next)
        setDraft({
          activeDirectoryCap: String(next.activeDirectoryCap),
          snapshotRetentionDays: String(next.snapshotRetentionDays),
          blobBudgetBytes: String(next.blobBudgetBytes),
          portRangeStart: String(next.portRangeStart),
          portRangeEnd: String(next.portRangeEnd),
          portBlockSize: String(next.portBlockSize),
        })
      },
      (cause: unknown) => {
        if (!cancelled) {
          setUnavailable(true)
          setError(cause instanceof Error ? cause.message : String(cause))
        }
      }
    )
    return () => {
      cancelled = true
    }
  }, [setError])

  const parsed = draft
    ? {
        activeDirectoryCap: Math.floor(Number(draft.activeDirectoryCap)),
        snapshotRetentionDays: Math.floor(Number(draft.snapshotRetentionDays)),
        blobBudgetBytes: Math.floor(Number(draft.blobBudgetBytes)),
        portRangeStart: Number(draft.portRangeStart),
        portRangeEnd: Number(draft.portRangeEnd),
        portBlockSize: Number(draft.portBlockSize),
      }
    : null
  const lifecycleValid =
    parsed !== null &&
    [parsed.activeDirectoryCap, parsed.snapshotRetentionDays, parsed.blobBudgetBytes].every(
      (value) => Number.isFinite(value) && value > 0
    )
  const portsValid =
    parsed !== null &&
    [parsed.portRangeStart, parsed.portRangeEnd, parsed.portBlockSize].every(Number.isInteger) &&
    parsed.portRangeStart >= 1024 &&
    parsed.portRangeEnd <= 65535 &&
    parsed.portRangeStart <= parsed.portRangeEnd &&
    parsed.portBlockSize >= 1 &&
    parsed.portBlockSize <= parsed.portRangeEnd - parsed.portRangeStart + 1
  const capacity =
    portsValid && parsed
      ? Math.floor((parsed.portRangeEnd - parsed.portRangeStart + 1) / parsed.portBlockSize)
      : 0
  const valid = lifecycleValid && portsValid
  const dirty =
    policy !== null &&
    parsed !== null &&
    (Object.keys(parsed) as EditableLifecycleField[]).some((key) => parsed[key] !== policy[key])

  const save = async () => {
    if (!valid || !parsed || !policy) return
    setSaved(false)
    const next = await run("workspace-lifecycle-policy", () =>
      runWorkspaceUserAction("task_workspace_policy_set", () =>
        setWorkspaceLifecyclePolicy({ ...policy, ...parsed })
      )
    )
    if (!next) return
    setPolicy(next)
    setSaved(true)
  }

  if (unavailable)
    return (
      <Card className="space-y-3 p-4">
        <h3 className="text-sm font-medium">{t("title")}</h3>
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      </Card>
    )
  if (!draft) return null

  const field = (key: EditableLifecycleField) => (
    <div className="grid gap-1.5">
      <Label className="text-xs" htmlFor={`workspace-lifecycle-${key}`}>
        {t(`fields.${key}`)}
      </Label>
      <Input
        id={`workspace-lifecycle-${key}`}
        type="number"
        min={key === "portRangeStart" || key === "portRangeEnd" ? 1024 : 1}
        max={key === "portRangeStart" || key === "portRangeEnd" ? 65535 : undefined}
        step={1}
        inputMode="numeric"
        value={draft[key]}
        data-testid={`workspace-lifecycle-${key}`}
        onChange={(event) => {
          setSaved(false)
          setError(null)
          setDraft((current) => (current ? { ...current, [key]: event.target.value } : current))
        }}
        className="h-8"
      />
      <p className="text-[11px] text-muted-foreground">{t(`hints.${key}`)}</p>
    </div>
  )

  return (
    <Card className="space-y-3 p-4" data-testid="workspace-lifecycle-policy">
      <div className="flex items-center gap-2">
        <RotateCcwIcon className="size-4" />
        <Label className="text-sm">{t("title")}</Label>
      </div>
      <p className="text-xs text-muted-foreground">{t("description")}</p>

      <div className="grid gap-3 @md:grid-cols-3">
        {field("activeDirectoryCap")}
        {field("snapshotRetentionDays")}
        {field("blobBudgetBytes")}
      </div>
      <p className="text-xs text-muted-foreground">{t("newLeasesOnly")}</p>
      <div className="grid gap-3 @md:grid-cols-3">
        {field("portRangeStart")}
        {field("portRangeEnd")}
        {field("portBlockSize")}
      </div>
      <p className="text-xs text-muted-foreground" role="status">
        {t("capacity", { count: capacity })}
      </p>

      {error ? (
        <p className="text-xs text-destructive" role="alert">
          {error}
        </p>
      ) : null}
      {!lifecycleValid ? (
        <p className="text-xs text-destructive" role="alert">
          {t("mustBePositive")}
        </p>
      ) : null}

      {!portsValid ? (
        <p className="text-xs text-destructive" role="alert">
          {t("invalidPorts")}
        </p>
      ) : null}

      <div className="flex items-center justify-end gap-3">
        {saved ? <span className="text-xs text-muted-foreground">{t("saved")}</span> : null}
        <Button
          variant="outline"
          size="sm"
          disabled={!valid || !dirty || busy}
          onClick={() => void save()}
          data-testid="workspace-lifecycle-save"
        >
          {t("save")}
        </Button>
      </div>
    </Card>
  )
}

function WorkspaceMaintenanceBlock() {
  const t = useTranslations("settings.data.workspaceMaintenance")
  // Managed workspaces live on a host. A standalone browser has none, and
  // reading the events anyway painted "tauri-only command from web mode" in
  // red on every visit, beside a Run button that could only fail the same way.
  const hostAvailable = hasHostRuntime()
  const [events, setEvents] = useState<WorkspaceMaintenanceEvent[]>([])
  const [runResult, setRunResult] = useState<WorkspaceMaintenanceResult | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    const next = await listWorkspaceMaintenanceEvents({ pageSize: 20 })
    setEvents(next.items)
  }, [])

  useEffect(() => {
    if (!hostAvailable) return
    let cancelled = false
    void listWorkspaceMaintenanceEvents({ pageSize: 20 }).then(
      (next) => {
        if (!cancelled) setEvents(next.items)
      },
      (cause: unknown) => {
        if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause))
      }
    )
    return () => {
      cancelled = true
    }
  }, [hostAvailable])

  const run = async () => {
    setBusy(true)
    setError(null)
    setRunResult(null)
    try {
      const outcome = await runWorkspaceUserAction("task_workspace_maintenance_run", () =>
        runWorkspaceMaintenance()
      )
      setRunResult(outcome)
      await refresh()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card
      className="space-y-3 p-4"
      data-testid="workspace-maintenance"
      data-last-event-detail={events[0]?.detail}
    >
      <div className="flex items-center gap-2">
        <RotateCcwIcon className="size-4" />
        <Label className="text-sm">{t("title")}</Label>
      </div>
      <p className="text-xs text-muted-foreground">{t("description")}</p>
      {hostAvailable ? null : (
        <p className="text-xs text-muted-foreground" data-testid="workspace-maintenance-needs-host">
          {t("needsHost")}
        </p>
      )}
      {error ? (
        <p className="text-xs text-destructive" role="alert">
          {t("error", { error })}
        </p>
      ) : null}
      <div className="flex items-center justify-between gap-3">
        <span className="text-xs text-muted-foreground">
          {events.length > 0
            ? t("lastEvent", {
                kind: t(`kinds.${events[0].kind}`),
                detail: events[0].detail,
              })
            : t("noEvents")}
        </span>
        <Button
          variant="outline"
          size="sm"
          disabled={busy || !hostAvailable}
          onClick={() => void run()}
          data-testid="workspace-maintenance-run"
        >
          {busy ? t("running") : t("runNow")}
        </Button>
      </div>
      {runResult ? (
        <section aria-label={t("runResult")} className="space-y-2 text-xs">
          <p role={runResult.events.some((event) => event.kind === "failed") ? "alert" : "status"}>
            {t(
              runResult.events.some((event) => event.kind === "failed")
                ? "runPartial"
                : "runComplete"
            )}
          </p>
          <p>
            {t("runSummary", {
              directories: runResult.reclaimedWorkspaceIds.length,
              snapshots: runResult.expiredSnapshotTaskIds.length,
              blobs: runResult.removedBlobCount,
              bytes: runResult.reclaimedBytes,
            })}
          </p>
          <ul className="space-y-1">
            {runResult.events.map((event) => (
              <li
                key={event.eventId}
                className={event.kind === "failed" ? "text-destructive" : undefined}
              >
                {t("lastEvent", { kind: t(`kinds.${event.kind}`), detail: event.detail })}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </Card>
  )
}

function RetentionBlock() {
  const t = useTranslations("settings.data.retention")
  const settings = useSettingsStore((s) => s.settings)
  const save = useSettingsStore((s) => s.save)
  const days = settings?.storageRetention?.traceRetentionDays ?? 30
  const [draft, setDraft] = useState<string>(String(days))

  const commit = (raw: string) => {
    // A number input only ever yields a numeric string or empty; `|| 0` maps
    // an empty / unparseable entry to 0 (keep forever).
    const next = Math.max(0, Math.floor(Number(raw) || 0))
    setDraft(String(next))
    void save({ storageRetention: { traceRetentionDays: next } })
    log.info("trace_retention_changed", { days: next })
  }

  return (
    <Card className="space-y-3 p-4">
      <div className="flex items-center gap-2">
        <RotateCcwIcon className="size-4" />
        <Label className="text-sm" htmlFor="trace-retention-days">
          {t("title")}
        </Label>
      </div>
      <p className="text-xs text-muted-foreground">{t("desc")}</p>
      <div className="flex items-center gap-2">
        <Input
          id="trace-retention-days"
          type="number"
          min={0}
          inputMode="numeric"
          className="w-24"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={(e) => commit(e.target.value)}
        />
        <span className="text-xs text-muted-foreground">{t("unit")}</span>
      </div>
      <p className="text-[11px] text-muted-foreground">{t("zeroHint")}</p>
    </Card>
  )
}

function CleanupBlock() {
  const t = useTranslations("settings.data.cleanup")
  const { formatBytes, refresh } = useStorageBreakdown()
  return (
    <Card className="space-y-3 p-4">
      <div className="flex items-center gap-2">
        <RotateCcwIcon className="size-4" />
        <Label className="text-sm">{t("title")}</Label>
      </div>
      <p className="text-xs text-muted-foreground">{t("desc")}</p>
      <div className="flex justify-end">
        <StorageCleanupDialog
          formatBytes={formatBytes}
          onCleanupComplete={() => void refresh()}
          trigger={
            <Button variant="outline" size="sm">
              <Trash2Icon className="mr-1.5 size-3.5" />
              {t("button")}
            </Button>
          }
        />
      </div>
    </Card>
  )
}

function ClearBlock() {
  const t = useTranslations("settings.data")
  const [target, setTarget] = useState<ClearableTable | "all">("sessions")
  const [confirm, setConfirm] = useState("")
  const [includePasswordVault, setIncludePasswordVault] = useState(false)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [retrying, setRetrying] = useState(false)
  const [unfinished, setUnfinished] = useState<ResetRecord | null>(null)
  // The page still runs against the database a full reset just deleted.
  const [needsReload, setNeedsReload] = useState(false)
  const reloadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const cancelReload = useCallback(() => {
    if (reloadTimerRef.current) clearTimeout(reloadTimerRef.current)
    reloadTimerRef.current = null
  }, [])
  const scheduleReload = () => {
    reloadTimerRef.current = setTimeout(() => window.location.reload(), 250)
  }

  useEffect(() => cancelReload, [cancelReload])

  // A reset that was cut short, or left something behind, before this visit.
  useEffect(() => {
    let cancelled = false
    void Promise.resolve()
      .then(readUnfinishedReset)
      .then((record) => {
        if (!cancelled) setUnfinished(record)
      })
      .catch((error: unknown) => log.warn("unfinished_reset_unreadable", { error: String(error) }))
    return () => {
      cancelled = true
    }
  }, [])

  const labelSteps = (steps: readonly ResetCleanupStep[]) =>
    steps.map((step) => t(CLEANUP_STEP_LABELS[step])).join(", ")

  // Each confirmation starts empty: what was typed or switched on for another
  // target must not arm this one.
  const changeOpen = (next: boolean) => {
    if (busy) return
    setConfirm("")
    setIncludePasswordVault(false)
    setOpen(next)
  }

  const run = async () => {
    setBusy(true)
    try {
      if (target === "all") {
        log.warn("clear_all_initiated")
        const result = includePasswordVault
          ? await clearAll({ includePasswordVault: true })
          : await clearAll()
        log.warn("clear_all_completed")
        cancelReload()
        if (result.cleanupFailures.length > 0) {
          setNeedsReload(true)
          toast.warning(t("clearAllPartial", { items: labelSteps(result.cleanupFailures) }), {
            duration: 5000,
          })
        } else {
          toast.success(t("clearAllSuccess"))
          scheduleReload()
        }
      } else {
        log.info("clear_table_initiated", { table: target })
        const { cleanupFailures } = await clearTables([target])
        log.info("clear_table_completed", { table: target })
        if (cleanupFailures.length > 0)
          toast.warning(t("clearPartial", { items: labelSteps(cleanupFailures) }), {
            duration: 5000,
          })
        else toast.success(t("clearSuccess"))
      }
      setOpen(false)
      setConfirm("")
    } catch (err) {
      log.error("clear_failed", err, { target })
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setUnfinished(readUnfinishedReset())
      setBusy(false)
    }
  }

  const retry = async () => {
    cancelReload()
    setRetrying(true)
    try {
      const remaining = await retryUnfinishedReset()
      setUnfinished(readUnfinishedReset())
      if (remaining.length > 0) {
        toast.warning(t("clearLeftovers", { items: labelSteps(remaining) }), { duration: 5000 })
      } else if (needsReload) {
        toast.success(t("clearAllRetryResolved"))
        scheduleReload()
      } else {
        toast.success(t("clearRetryResolved"))
      }
    } catch (err) {
      log.error("clear_retry_failed", err)
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setRetrying(false)
    }
  }

  const targetLabel = t(`clearTargets.${target}`)

  return (
    <Card className="space-y-3 border-destructive/50 p-4">
      <div className="flex items-center gap-2 text-destructive">
        <Trash2Icon className="size-4" />
        <Label className="text-sm">{t("clearTitle")}</Label>
      </div>
      <p className="text-xs text-muted-foreground">{t("clearHint")}</p>

      <div className="grid gap-2 sm:grid-cols-[1fr_auto] sm:items-end">
        <div className="space-y-1">
          <Label className="text-[11px]" htmlFor="clear-target">
            {t("clearTargetLabel")}
          </Label>
          <Select value={target} onValueChange={(v) => setTarget(v as ClearableTable | "all")}>
            <SelectTrigger id="clear-target">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {CLEAR_TARGETS.map((value) => (
                <SelectItem key={value} value={value}>
                  {t(`clearTargets.${value}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <AlertDialog open={open} onOpenChange={changeOpen}>
          <AlertDialogTrigger asChild>
            <Button variant="destructive" size="sm">
              {t("clearButton")}
            </Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle className="flex items-center gap-2">
                <ShieldAlertIcon className="size-4 shrink-0 text-destructive" />
                {t("clearConfirmTitle", { target: targetLabel })}
              </AlertDialogTitle>
              <AlertDialogDescription>{t("clearConfirmBody")}</AlertDialogDescription>
            </AlertDialogHeader>
            {target === "all" && (
              <Surface className="space-y-2 rounded-md border bg-muted/40 p-2.5 text-xs">
                <p className="text-muted-foreground">{t("clearAllScopeNote")}</p>
                {isTauri() && (
                  <label className="flex items-start gap-2">
                    <Switch
                      checked={includePasswordVault}
                      onCheckedChange={setIncludePasswordVault}
                      data-testid="clear-all-password-vault-switch"
                    />
                    <span>
                      <span className="font-medium">{t("clearAllPasswordVaultLabel")}</span>
                      <span className="block text-[11px] text-muted-foreground">
                        {t("clearAllPasswordVaultHint")}
                      </span>
                    </span>
                  </label>
                )}
              </Surface>
            )}
            <div className="space-y-1">
              <Label className="text-xs" htmlFor="clear-confirm">
                {t("typeToConfirm")}
              </Label>
              <Input
                id="clear-confirm"
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                // i18n-exempt: type-to-confirm token must match the required literal input
                placeholder="DELETE"
                autoFocus
              />
            </div>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={busy}>{t("cancel")}</AlertDialogCancel>
              <AlertDialogAction
                disabled={confirm !== "DELETE" || busy}
                onClick={(e) => {
                  e.preventDefault()
                  void run()
                }}
                className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              >
                {busy ? t("clearing") : t("clearConfirmAction")}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
      {unfinished && (
        <Surface
          role="alert"
          data-testid="unfinished-reset"
          className="flex flex-col gap-2 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-xs"
        >
          <p className="text-destructive">
            {unfinished.interrupted
              ? t("clearInterrupted")
              : t("clearLeftovers", { items: labelSteps(unfinished.steps) })}
          </p>
          {!unfinished.interrupted &&
            !needsReload &&
            unfinished.steps.some((s) => s === "browserPreview" || s === "passwordVault") && (
              <p className="text-muted-foreground">{t("clearRetryScope")}</p>
            )}
          <div className="flex flex-wrap gap-2">
            {!unfinished.interrupted && (
              <Button
                size="sm"
                variant="outline"
                disabled={retrying || busy}
                data-testid="clear-all-retry-button"
                onClick={() => void retry()}
              >
                {t("clearAllRetryButton")}
              </Button>
            )}
            {needsReload ? (
              <Button size="sm" variant="ghost" onClick={() => window.location.reload()}>
                {t("clearAllReloadNow")}
              </Button>
            ) : (
              <Button
                size="sm"
                variant="ghost"
                disabled={retrying || busy}
                onClick={() => {
                  dismissUnfinishedReset()
                  setUnfinished(null)
                }}
              >
                {t("clearDismiss")}
              </Button>
            )}
          </div>
        </Surface>
      )}
    </Card>
  )
}

function PrivacyBlock() {
  const t = useTranslations("settings.data")
  const save = useSettingsStore((s) => s.save)
  const [savingTelemetry, setSavingTelemetry] = useState(false)
  const [localOptOutOverride, setLocalOptOutOverride] = useState(false)
  const canonicalTelemetryEnabled = useSettingsStore(
    (s) => s.settings?.behaviorTelemetry?.enabled ?? s.settings?.telemetryEnabled
  )
  const telemetryEnabled = localOptOutOverride
    ? false
    : (canonicalTelemetryEnabled ?? getBehaviorTelemetrySettings().enabled)

  return (
    <Card className="space-y-3 p-4" data-setting-id="telemetry">
      <div className="flex items-center gap-2">
        <ShieldIcon className="size-4" />
        <Label className="text-sm">{t("privacyTitle")}</Label>
      </div>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium">{t("telemetryLabel")}</p>
          <p className="text-xs text-muted-foreground">{t("telemetryHint")}</p>
        </div>
        <Switch
          checked={telemetryEnabled}
          disabled={savingTelemetry}
          onCheckedChange={async (v) => {
            log.info("telemetry_toggled", { enabled: v })
            const nextBehavior = { ...getBehaviorTelemetrySettings(), enabled: v }
            setSavingTelemetry(true)
            try {
              if (!v) {
                // Opt-out applies locally first and never blocks or emits over
                // remote telemetry (audit F01 / F08). Keep UI reflecting OFF
                // even if account persistence fails.
                setLocalOptOutOverride(true)
                saveBehaviorTelemetrySettings(nextBehavior)
                await save({ telemetryEnabled: false, behaviorTelemetry: nextBehavior })
              } else {
                // Opt-in persists before activating runtime collection so a
                // failed or pending save never sends events (audit A03 / F08).
                await save({ telemetryEnabled: true, behaviorTelemetry: nextBehavior })
                setLocalOptOutOverride(false)
                saveBehaviorTelemetrySettings(nextBehavior)
                void trackEvent("telemetry.preference.changed", { enabled: true })
                void trackEvent("settings.change.settled", {
                  surface: "quick_toggle_data",
                  outcome: "persisted",
                })
              }
            } catch (error) {
              toast.error(t("telemetrySaveError"))
              void trackEvent("settings.change.settled", {
                surface: "quick_toggle_data",
                outcome: "failed",
                errorCode: classifySettingsErrorCode(error),
              })
            } finally {
              setSavingTelemetry(false)
            }
          }}
        />
      </div>
      <p className="text-[11px] text-muted-foreground">{t("keyringFollowup")}</p>
    </Card>
  )
}
