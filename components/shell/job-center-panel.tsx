"use client"

import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps } from "react"
import {
  BriefcaseBusinessIcon,
  ExternalLinkIcon,
  EyeIcon,
  HistoryIcon,
  TimerResetIcon,
  SquareIcon,
  Trash2Icon,
} from "lucide-react"
import { useRouter } from "next/navigation"
import { useFormatter, useTranslations } from "next-intl"
import { useVisibilityAwareInterval } from "@/hooks/ui/use-visibility-aware-interval"
import { useActiveDatabaseEpoch } from "@/hooks/db/use-active-database-epoch"
import { useProcessStop } from "@/components/scheduler/task-process-panel"
import { activeDatabaseEpoch } from "@/lib/db/schema"
import { toast } from "sonner"

import type {
  BackgroundTaskJournalRecord,
  BackgroundTaskStatus,
} from "@/lib/background-tasks/registry-core"
import { collectRendererBackgroundResult } from "@/lib/background-tasks/renderer-subagent-registry"
import { isSettledOutboxKind } from "@/lib/background-tasks/squad-handoff-outbox"
import { redispatchBackgroundRun } from "@/lib/background-tasks/redispatch"
import {
  cancelChildRun,
  cancelSubagentRun,
} from "@/lib/ai/agent/execution/delegation/cancel-subagent"
import { childJobExecutionRunId } from "@/lib/execution/launch-child-run"
import { resolveScheduledTaskNames } from "@/lib/scheduler/task-processes"
import { clearSettledBackgroundTasks, listBackgroundTaskRecords } from "@/lib/db/background-tasks"
import {
  cancelBackgroundMonitor,
  extendBackgroundJob,
  hasLeftoverProcesses,
  killBackgroundJob,
  listBackgroundJobs,
  listBackgroundMonitors,
  mayStopBackgroundJob,
  readBackgroundJobTail,
  type BackgroundJobRecord,
  type BackgroundMonitorRecord,
} from "@/lib/jobs/background-jobs"
import {
  mayStopProcess,
  type PersistentProcessRecord,
} from "@/lib/plugin/persistent-processes/client"
import { refreshPersistentProcesses } from "@/lib/plugin/persistent-processes/store"
import { controlManagedProcess, listUnconfirmedProcesses } from "@/lib/perf/backend/commands"
import type { ManagedProcess } from "@/lib/perf/backend/types"
import { isTauri } from "@/lib/tauri"
import {
  cancelSshExec,
  listSshExecJobs,
  readSshExecJobTail,
  type SshExecJobRecord,
} from "@/lib/terminal/ssh-exec-jobs"
import { useSubagentRuntimeStore } from "@/stores/agent/subagent-runtime-store"
import { useClientLiveQuery } from "@/hooks/data"
import { usePersistentProcesses } from "@/hooks/plugins/use-persistent-processes"
import { useDocumentHidden } from "@/hooks/use-document-hidden"
import { ExecutionMonitorPanel } from "@/components/execution/execution-monitor-panel"
import { useExecutionMonitor } from "@/components/execution/use-execution-monitor"
import { PersistentProcessList } from "@/components/plugins/processes/persistent-process-list"
import { StatusBadge } from "@/components/status-badge"
import { BackgroundedRunControls } from "@/components/chat/message-parts/backgrounded-run-controls"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { cn } from "@/lib/utils"

const STATUS_VARIANTS: Record<
  BackgroundTaskStatus,
  ComponentProps<typeof StatusBadge>["fallbackVariant"]
> = {
  running: "default",
  done: "success",
  error: "destructive",
  interrupted: "warning",
}

const EMPTY_RECORDS: BackgroundTaskJournalRecord[] = []

/** Supervisor poll cadence with the sheet open — a list somebody is watching. */
const SUPERVISOR_POLL_OPEN_MS = 2_000
/** …and with it shut, where the only consumer is the trigger's badge count. */
const SUPERVISOR_POLL_CLOSED_MS = 30_000

/**
 * An ended persistent process keeps its row, because the next start gets its
 * port back. The list shows why it ended for a day and then lets it go.
 */
const ENDED_PROCESS_SHOWN_MS = 24 * 60 * 60_000

export interface JobCenterPanelProps {
  compact?: boolean
  /** Controlled open state, for a host that opens the sheet from elsewhere. */
  open?: boolean
  onOpenChange?: (open: boolean) => void
  /**
   * Drop the trigger while there is nothing to count (no running, waiting,
   * settled or live work). The mobile app bar uses this: an idle briefcase
   * there was a permanent 44px control that only ever opened empty tabs. The
   * host reaches the sheet through `open` instead while `onIdleChange` says
   * the trigger is away, so the sheet is never reachable twice at once.
   */
  hideIdleTrigger?: boolean
  onIdleChange?: (idle: boolean) => void
}

export function JobCenterPanel({
  compact = false,
  open: openProp,
  onOpenChange,
  hideIdleTrigger = false,
  onIdleChange,
}: JobCenterPanelProps) {
  const t = useTranslations("desktop.jobCenter")
  const liveRecords =
    useClientLiveQuery(() => listBackgroundTaskRecords({ host: "renderer" }), [], EMPTY_RECORDS) ??
    EMPTY_RECORDS
  // A shell's or monitor's outbox entry (ADR-0249) is listed by its own
  // section below, from the supervisor; it is not a task row as well. Nor is
  // a Squad hand-off's end: its Squad run is listed with the runs.
  const records = useMemo(
    () => liveRecords.filter((record) => !isSettledOutboxKind(record.kind)),
    [liveRecords]
  )
  const [now, setNow] = useState(() => Date.now())
  const [jobs, setJobs] = useState<BackgroundJobRecord[]>([])
  const [monitors, setMonitors] = useState<BackgroundMonitorRecord[]>([])
  // `!` lines run on lightweight SSH workspace hosts: this desktop's own
  // registry (`lib/terminal/ssh-exec-jobs.ts`), not the Host's supervisor.
  const [sshJobs, setSshJobs] = useState<SshExecJobRecord[]>([])
  // What the app told to stop, in this run or the last one, and may still run.
  const [leftProcesses, setLeftProcesses] = useState<ManagedProcess[]>([])
  const persistentProcesses = usePersistentProcesses()
  const processes = useMemo(
    () =>
      persistentProcesses.filter(
        (record) =>
          mayStopProcess(record) ||
          now - (record.endedAt ?? record.startedAt) < ENDED_PROCESS_SHOWN_MS
      ),
    [persistentProcesses, now]
  )
  // One whose stop is unconfirmed may still run, so it counts until it is gone.
  const liveProcesses = processes.filter(mayStopProcess).length
  // This panel lives in the status bar (and the mobile shell), so it is mounted
  // for the whole life of the app while its sheet is shut almost all of it.
  // Both timers below are scoped to that fact.
  const [ownOpen, setOwnOpen] = useState(false)
  const hidden = useDocumentHidden()
  const open = openProp ?? ownOpen
  const setOpen = (next: boolean) => {
    if (openProp === undefined) setOwnOpen(next)
    onOpenChange?.(next)
  }

  const anyRunning =
    records.some((record) => record.status === "running") ||
    jobs.some(mayStopBackgroundJob) ||
    sshJobs.some((job) => job.status === "running") ||
    monitors.some((monitor) => monitor.status === "waiting") ||
    liveProcesses > 0

  // The elapsed read-outs only exist inside the sheet, move only while
  // something is live, and pause while the window is hidden.
  useVisibilityAwareInterval(() => setNow(Date.now()), open && anyRunning ? 1000 : null, {
    fireOnVisible: true,
  })

  const supervisorRevision = useRef(0)
  const refreshSupervisor = useCallback(async (signal?: AbortSignal) => {
    const revision = ++supervisorRevision.current
    const current = () => !signal?.aborted && revision === supervisorRevision.current
    try {
      const [nextJobs, nextMonitors] = await Promise.all([
        listBackgroundJobs(),
        listBackgroundMonitors(),
      ])
      if (!current()) return
      setJobs(nextJobs)
      setMonitors(nextMonitors)
    } catch {
      if (!current()) return
      // Web-only builds have no native supervisor. Keep this surface empty;
      // an active remote transport starts returning rows without remounting.
      setJobs([])
      setMonitors([])
    }
    // Only a desktop has an SSH job registry, persistent processes and child
    // processes of its own; their failure leaves the Host's rows alone.
    if (!isTauri()) return
    // Changes arrive as events. A row that is gone does not.
    void refreshPersistentProcesses().catch(() => undefined)
    const [nextSshJobs, nextLeft] = await Promise.all([
      listSshExecJobs().catch(() => []),
      listUnconfirmedProcesses().catch(() => []),
    ])
    if (!current()) return
    setSshJobs(nextSshJobs)
    setLeftProcesses(nextLeft)
  }, [])

  // The closed sheet still needs a badge while visible. Refresh it immediately
  // on return without polling the native supervisor or SSH registry offscreen.
  useEffect(() => {
    if (hidden) return
    const period = open ? SUPERVISOR_POLL_OPEN_MS : SUPERVISOR_POLL_CLOSED_MS
    // Schedule the next pass after this one settles. A slow transport must
    // neither stack requests nor publish stale rows after a visibility change.
    const controller = new AbortController()
    const poll = async () => {
      await refreshSupervisor(controller.signal)
      if (!controller.signal.aborted) timer = window.setTimeout(poll, period)
    }
    let timer = window.setTimeout(poll, 0)
    return () => {
      controller.abort()
      window.clearTimeout(timer)
    }
  }, [refreshSupervisor, open, hidden])

  // Live cross-subsystem executions (broker legs + workflow steps + scheduler),
  // governed by the ExecutionBroker — the same source the scheduler dashboard
  // renders, surfaced here so the global status-bar entry is the one place to see
  // everything running. SSR/static-export safe (server snapshot is empty).
  const { runningCount } = useExecutionMonitor()

  const active = useMemo(() => records.filter((record) => record.status === "running"), [records])
  const history = useMemo(() => records.filter((record) => record.status !== "running"), [records])
  const hasAttention =
    active.length > 0 ||
    runningCount > 0 ||
    jobs.some(mayStopBackgroundJob) ||
    sshJobs.some((job) => job.status === "running") ||
    monitors.some((monitor) => monitor.status === "waiting") ||
    liveProcesses > 0 ||
    leftProcesses.length > 0 ||
    history.some((record) => record.status === "interrupted")
  const supervisorCount =
    jobs.length + sshJobs.length + monitors.length + liveProcesses + leftProcesses.length
  const badgeCount = records.length + runningCount + supervisorCount
  const idle = badgeCount === 0
  useEffect(() => {
    onIdleChange?.(idle)
  }, [idle, onIdleChange])
  const defaultTab =
    jobs.some(mayStopBackgroundJob) ||
    sshJobs.some((job) => job.status === "running") ||
    monitors.some((monitor) => monitor.status === "waiting") ||
    liveProcesses > 0 ||
    leftProcesses.length > 0
      ? "supervisor"
      : runningCount > 0
        ? "running"
        : "active"

  const clearSettled = async () => {
    try {
      await clearSettledBackgroundTasks({ host: "renderer" })
      toast.success(t("toast.cleared"))
    } catch (err) {
      toast.error(t("toast.clearFailed", { error: errorMessage(err) }))
    }
  }

  return (
    <Sheet
      open={open}
      // Reseed the clock on the way in rather than from inside the interval's
      // effect: `now` can be minutes stale after a long stretch with the sheet
      // shut, and the first elapsed read-out would be wrong until the next tick.
      onOpenChange={(next) => {
        if (next) setNow(Date.now())
        setOpen(next)
      }}
    >
      {hideIdleTrigger && idle ? null : (
        <SheetTrigger asChild>
          <button
            type="button"
            data-testid="status-job-center"
            aria-label={t("open")}
            // Compact is the mobile app bar, where it sits among ghost icon
            // buttons (search, ⋮): same 44px box, same full-strength glyph. The
            // muted tone and extra padding it used to carry read as a different
            // control and widened the gap to its neighbours.
            className={cn(
              "flex shrink-0 items-center transition-colors hover:bg-accent hover:text-foreground",
              compact
                ? "touch-target justify-center gap-1 rounded-md px-1.5"
                : "h-6 gap-1.5 px-2 text-muted-foreground"
            )}
          >
            <BriefcaseBusinessIcon aria-hidden className={compact ? "size-5" : "size-3"} />
            <span className={compact ? "sr-only" : undefined}>{t("trigger")}</span>
            {badgeCount > 0 ? (
              <Badge
                variant={hasAttention ? "secondary" : "outline"}
                className="h-4 min-w-4 px-1 text-[10px]"
              >
                {badgeCount}
              </Badge>
            ) : null}
          </button>
        </SheetTrigger>
      )}
      <SheetContent className="w-[min(92vw,34rem)] gap-0 p-0 sm:max-w-none">
        <SheetHeader className="border-b">
          <SheetTitle>{t("title")}</SheetTitle>
          <SheetDescription>{t("description")}</SheetDescription>
        </SheetHeader>

        <Tabs defaultValue={defaultTab} className="min-h-0 flex-1 gap-0">
          <div className="flex items-center justify-between gap-3 border-b px-4 py-3">
            <TabsList>
              <TabsTrigger value="running">
                {t("tabs.running")}
                {runningCount > 0 ? (
                  <Badge variant="secondary" className="ml-1 h-4 min-w-4 px-1 text-[10px]">
                    {runningCount}
                  </Badge>
                ) : null}
              </TabsTrigger>
              <TabsTrigger value="active">
                {t("tabs.active")}
                <Badge variant="secondary" className="ml-1 h-4 min-w-4 px-1 text-[10px]">
                  {active.length}
                </Badge>
              </TabsTrigger>
              <TabsTrigger value="history">
                {t("tabs.history")}
                <Badge variant="secondary" className="ml-1 h-4 min-w-4 px-1 text-[10px]">
                  {history.length}
                </Badge>
              </TabsTrigger>
              <TabsTrigger value="supervisor">
                {t("tabs.supervisor")}
                {supervisorCount > 0 ? (
                  <Badge variant="secondary" className="ml-1 h-4 min-w-4 px-1 text-[10px]">
                    {supervisorCount}
                  </Badge>
                ) : null}
              </TabsTrigger>
            </TabsList>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void clearSettled()}
              disabled={history.length === 0}
            >
              <Trash2Icon data-icon="inline-start" />
              {t("actions.clearSettled")}
            </Button>
          </div>

          <TabsContent value="running" className="min-h-0">
            <ScrollArea className="h-[min(68vh,38rem)]">
              <div className="p-4">
                <ExecutionMonitorPanel />
              </div>
            </ScrollArea>
          </TabsContent>
          <TabsContent value="active" className="min-h-0">
            <TaskList
              records={active}
              emptyTitle={t("empty.activeTitle")}
              emptyDescription={t("empty.activeDescription")}
              now={now}
            />
          </TabsContent>
          <TabsContent value="history" className="min-h-0">
            <TaskList
              records={history}
              emptyTitle={t("empty.historyTitle")}
              emptyDescription={t("empty.historyDescription")}
              now={now}
            />
          </TabsContent>
          <TabsContent value="supervisor" className="min-h-0">
            <SupervisorList
              jobs={jobs}
              sshJobs={sshJobs}
              leftProcesses={leftProcesses}
              monitors={monitors}
              processes={processes}
              now={now}
              onChanged={refreshSupervisor}
            />
          </TabsContent>
        </Tabs>
      </SheetContent>
    </Sheet>
  )
}

function SupervisorList({
  jobs,
  sshJobs,
  leftProcesses,
  monitors,
  processes,
  now,
  onChanged,
  resolveTaskNames = resolveScheduledTaskNames,
}: {
  jobs: BackgroundJobRecord[]
  /** `!` lines on lightweight SSH workspace hosts, from this desktop's registry. */
  sshJobs: SshExecJobRecord[]
  /** Child processes of the app that were told to stop and may still run. */
  leftProcesses: ManagedProcess[]
  monitors: BackgroundMonitorRecord[]
  /** Long-lived processes that plugins run on this computer (ADR-0277). */
  processes: readonly PersistentProcessRecord[]
  now: number
  onChanged: () => Promise<void>
  /** Injected in tests, so the suite needs no scheduler database. */
  resolveTaskNames?: typeof resolveScheduledTaskNames
}) {
  const t = useTranslations("desktop.jobCenter")
  const router = useRouter()
  const format = useFormatter()
  const tKind = useTranslations("performance.managed.subsystems")
  const [tails, setTails] = useState<Record<string, string>>({})
  const [extending, setExtending] = useState<string>()
  const [ending, setEnding] = useState<string>()

  const epoch = useActiveDatabaseEpoch()
  const requestStop = useProcessStop(epoch)
  const [taskNames, setTaskNames] = useState<{
    epoch: number
    owners: Awaited<ReturnType<typeof resolveScheduledTaskNames>>
  }>()
  const scheduledOwnerIds = [...jobs, ...monitors]
    .map((row) => (row.owner.kind === "scheduledTask" ? row.owner.taskId : null))
    .filter((id): id is string => id !== null)
  const scheduledOwnerKey = JSON.stringify(Array.from(new Set(scheduledOwnerIds)).sort())

  useEffect(() => {
    const ids: string[] = JSON.parse(scheduledOwnerKey)
    // No eager clear when the list empties. Setting state synchronously here
    // would cascade a render, and a stale name is unreachable anyway: the map
    // is only consulted for owner ids that are currently on screen.
    if (ids.length === 0) return
    let cancelled = false
    void resolveTaskNames(ids).then((owners) => {
      if (!cancelled) setTaskNames({ epoch, owners })
    })
    return () => {
      cancelled = true
    }
  }, [scheduledOwnerKey, resolveTaskNames, epoch])

  /**
   * The owner label, and for a schedule a way back to it.
   *
   * A deleted task keeps its id as the label rather than vanishing: an orphan
   * process outliving its schedule is exactly when this list earns its keep.
   */
  const displayOwner = (owner: BackgroundJobRecord["owner"]) => {
    switch (owner.kind) {
      case "session":
        return (
          <Badge variant="outline">{t("supervisor.owner.session", { id: owner.sessionId })}</Badge>
        )
      case "scheduledTask": {
        const key = owner.taskId
        const task = taskNames?.epoch === epoch ? taskNames.owners.get(key) : undefined
        return (
          <Badge
            variant="outline"
            asChild
            className={task ? "cursor-pointer hover:bg-accent" : undefined}
            data-testid="job-owner-scheduled-task"
          >
            <button
              type="button"
              disabled={!task}
              onClick={async () => {
                if (!task || activeDatabaseEpoch() !== epoch) return
                const [{ useSchedulerStore }, owners] = await Promise.all([
                  import("@/stores/scheduler/scheduler-store"),
                  resolveTaskNames([key]),
                ])
                if (activeDatabaseEpoch() !== epoch || owners.get(key)?.id !== task.id) return
                useSchedulerStore.getState().selectTask(task.id)
                router.push("/scheduler")
              }}
            >
              {t("supervisor.owner.scheduledTask", { id: task?.name ?? key })}
            </button>
          </Badge>
        )
      }
      default:
        return <Badge variant="outline">{t("supervisor.owner.app")}</Badge>
    }
  }
  const displayDuration = (startedAt: number, endedAt?: number) => {
    const elapsed = elapsedParts(startedAt, endedAt, now)
    return elapsed.minutes > 0
      ? t("duration.minutesSeconds", { minutes: elapsed.minutes, seconds: elapsed.seconds })
      : t("duration.seconds", { seconds: elapsed.seconds })
  }

  const rows = [jobs, sshJobs, leftProcesses, monitors, processes]
  if (rows.every(({ length }) => length === 0)) {
    return (
      <div className="flex min-h-[22rem] p-4">
        <Empty className="min-h-0 border">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <BriefcaseBusinessIcon aria-hidden />
            </EmptyMedia>
            <EmptyTitle>{t("empty.supervisorTitle")}</EmptyTitle>
            <EmptyDescription>{t("empty.supervisorDescription")}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      </div>
    )
  }

  const showTail = async (job: BackgroundJobRecord) => {
    try {
      const output = await readBackgroundJobTail(job)
      setTails((current) => ({ ...current, [job.id]: output.data || t("supervisor.noOutput") }))
    } catch (error) {
      toast.error(t("toast.logFailed", { error: errorMessage(error) }))
    }
  }

  const stopJob = async (jobId: string) => {
    const received = await requestStop(
      () => killBackgroundJob(jobId),
      t("toast.jobStopped"),
      (error) => t("toast.jobStopFailed", { error: errorMessage(error) })
    )
    if (received) await onChanged()
  }

  const displayMoment = (atMs: number) =>
    format.dateTime(new Date(atMs), {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
    })

  const extendJob = async (jobId: string) => {
    setExtending(jobId)
    try {
      const time = displayMoment(await extendBackgroundJob(jobId))
      toast.success(t("toast.jobExtended", { time }))
      await onChanged()
    } catch (error) {
      toast.error(t("toast.jobExtendFailed", { error: errorMessage(error) }))
    } finally {
      setExtending(undefined)
    }
  }

  const showSshTail = async (job: SshExecJobRecord) => {
    try {
      const output = await readSshExecJobTail(job)
      setTails((current) => ({ ...current, [job.id]: output.data || t("supervisor.noOutput") }))
    } catch (error) {
      toast.error(t("toast.logFailed", { error: errorMessage(error) }))
    }
  }

  /**
   * Ask the registry to stop it: the host is sent TERM, then KILL, and the
   * channel is closed. That takes a few seconds, so the row says "Stopping"
   * until the registry reports how it ended.
   */
  const stopSshJob = async (job: SshExecJobRecord) => {
    const host = job.host ?? "?"
    try {
      const stopping = await cancelSshExec(job.id)
      await onChanged()
      if (stopping) toast.success(t("toast.sshJobStopping", { host }))
      else toast.error(t("toast.sshJobNotRunning"))
    } catch (error) {
      toast.error(t("toast.jobStopFailed", { error: errorMessage(error) }))
    }
  }

  const endLeftProcess = async (process: ManagedProcess) => {
    setEnding(process.id)
    try {
      await controlManagedProcess(process.subsystem, process.id, "kill")
      toast.success(t("toast.leftProcessEnded", { name: process.name }))
    } catch {
      toast.error(t("toast.leftProcessStillRuns", { name: process.name }))
    } finally {
      setEnding(undefined)
    }
    await onChanged()
  }

  const stopMonitor = async (monitorId: string) => {
    const received = await requestStop(
      () => cancelBackgroundMonitor(monitorId),
      t("toast.monitorCancelled"),
      (error) => t("toast.monitorCancelFailed", { error: errorMessage(error) })
    )
    if (received) await onChanged()
  }

  return (
    <ScrollArea className="h-[min(68vh,38rem)]">
      <div className="flex flex-col gap-4 p-4">
        <PersistentProcessList records={processes} now={now} />
        {jobs.length > 0 ? (
          <section className="space-y-2" aria-label={t("supervisor.jobs")}>
            <h3 className="text-sm font-semibold">{t("supervisor.jobs")}</h3>
            {jobs.map((job) => (
              <article key={job.id} className="space-y-2 rounded-md border bg-background p-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-sm font-medium">
                        {job.label ?? job.command}
                      </span>
                      <Badge variant={job.status === "running" ? "secondary" : "outline"}>
                        {t(`supervisor.jobStatus.${job.status}`)}
                      </Badge>
                      {hasLeftoverProcesses(job) ? (
                        <Badge variant="secondary">{t("supervisor.leftoverProcesses")}</Badge>
                      ) : null}
                      {displayOwner(job.owner)}
                    </div>
                    <p className="mt-1 truncate text-xs text-muted-foreground">{job.cwd}</p>
                    <p className="text-xs text-muted-foreground">
                      {t("fields.elapsed", {
                        value: displayDuration(job.startedAtMs, job.endedAtMs),
                      })}
                    </p>
                    {job.status === "running" && job.expiresAtMs !== undefined ? (
                      <p className="text-xs text-muted-foreground">
                        {t("fields.expiresAt", { value: displayMoment(job.expiresAtMs) })}
                      </p>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 flex-wrap justify-end gap-1">
                    {job.status === "running" && job.expiresAtMs !== undefined ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={extending === job.id}
                        onClick={() => void extendJob(job.id)}
                      >
                        <TimerResetIcon data-icon="inline-start" />
                        {t("actions.extend")}
                      </Button>
                    ) : null}
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => void showTail(job)}
                    >
                      <EyeIcon data-icon="inline-start" />
                      {t("actions.logTail")}
                    </Button>
                    {mayStopBackgroundJob(job) ? (
                      <Button
                        type="button"
                        variant="destructive"
                        size="sm"
                        onClick={() => void stopJob(job.id)}
                      >
                        <SquareIcon data-icon="inline-start" />
                        {t("actions.stop")}
                      </Button>
                    ) : null}
                  </div>
                </div>
                {tails[job.id] ? (
                  <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded bg-muted p-2 text-xs">
                    {tails[job.id]}
                  </pre>
                ) : null}
              </article>
            ))}
          </section>
        ) : null}

        {leftProcesses.length > 0 ? (
          <section className="space-y-2" aria-label={t("supervisor.leftProcesses")}>
            <h3 className="text-sm font-semibold">{t("supervisor.leftProcesses")}</h3>
            <p className="text-xs text-muted-foreground">{t("supervisor.leftProcessesHint")}</p>
            {leftProcesses.map((process) => (
              <article
                key={process.id}
                data-testid="left-process-row"
                className="flex items-start justify-between gap-3 rounded-md border bg-background p-3"
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate text-sm font-medium" title={process.name}>
                      {process.name}
                    </span>
                    <Badge variant="outline">{tKind(process.subsystem)}</Badge>
                  </div>
                  {process.detail ? (
                    <p className="truncate text-xs text-muted-foreground" title={process.detail}>
                      {process.detail}
                    </p>
                  ) : null}
                  {process.pid != null ? (
                    <p className="text-xs text-muted-foreground">
                      {t("fields.pid", { value: String(process.pid) })}
                    </p>
                  ) : null}
                </div>
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  disabled={ending === process.id}
                  onClick={() => void endLeftProcess(process)}
                >
                  <SquareIcon data-icon="inline-start" />
                  {t("actions.stop")}
                </Button>
              </article>
            ))}
          </section>
        ) : null}

        {sshJobs.length > 0 ? (
          <section className="space-y-2" aria-label={t("supervisor.sshJobs")}>
            <h3 className="text-sm font-semibold">{t("supervisor.sshJobs")}</h3>
            {sshJobs.map((job) => (
              <article
                key={job.id}
                data-testid="ssh-job-row"
                className="space-y-2 rounded-md border bg-background p-3"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-sm font-medium" title={job.command}>
                        {job.label ?? job.command}
                      </span>
                      <Badge variant={job.status === "running" ? "secondary" : "outline"}>
                        {job.stopping && job.status === "running"
                          ? t("supervisor.sshStopping")
                          : t(`supervisor.jobStatus.${job.status}`)}
                      </Badge>
                      {job.host ? (
                        <Badge variant="outline">
                          {t("supervisor.sshHost", { host: job.host })}
                        </Badge>
                      ) : null}
                      <Badge variant="outline">
                        {t("supervisor.owner.session", { id: job.sessionId })}
                      </Badge>
                    </div>
                    <p className="mt-1 truncate font-mono text-xs text-muted-foreground">
                      {job.command}
                    </p>
                    <p className="truncate text-xs text-muted-foreground">{job.cwd}</p>
                    <p className="text-xs text-muted-foreground">
                      {t("fields.elapsed", {
                        value: displayDuration(job.startedAtMs, job.endedAtMs ?? undefined),
                      })}
                    </p>
                    {job.status === "killed" && job.stopConfirmed === false ? (
                      <p className="text-xs text-muted-foreground">
                        {t("supervisor.sshStopUnconfirmed", { host: job.host ?? "?" })}
                      </p>
                    ) : null}
                    {(job.status === "failed" || job.status === "interrupted") && job.detail ? (
                      <p className="text-xs text-muted-foreground">{job.detail}</p>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 gap-1">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => void showSshTail(job)}
                    >
                      <EyeIcon data-icon="inline-start" />
                      {t("actions.logTail")}
                    </Button>
                    {job.status === "running" ? (
                      <Button
                        type="button"
                        variant="destructive"
                        size="sm"
                        disabled={job.stopping}
                        onClick={() => void stopSshJob(job)}
                      >
                        <SquareIcon data-icon="inline-start" />
                        {t("actions.stop")}
                      </Button>
                    ) : null}
                  </div>
                </div>
                {tails[job.id] ? (
                  <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded bg-muted p-2 text-xs">
                    {tails[job.id]}
                  </pre>
                ) : null}
              </article>
            ))}
          </section>
        ) : null}

        {monitors.length > 0 ? (
          <section className="space-y-2" aria-label={t("supervisor.monitors")}>
            <h3 className="text-sm font-semibold">{t("supervisor.monitors")}</h3>
            {monitors.map((monitor) => (
              <article
                key={monitor.id}
                className="flex items-start justify-between gap-3 rounded-md border bg-background p-3"
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate text-sm font-medium">
                      {monitor.label ?? monitor.condition.kind}
                    </span>
                    <Badge variant={monitor.status === "waiting" ? "secondary" : "outline"}>
                      {t(`supervisor.monitorStatus.${monitor.status}`)}
                    </Badge>
                    {displayOwner(monitor.owner)}
                  </div>
                  {monitor.detail ? (
                    <p className="mt-1 text-xs text-muted-foreground">{monitor.detail}</p>
                  ) : null}
                </div>
                {monitor.status === "waiting" ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => void stopMonitor(monitor.id)}
                  >
                    {t("actions.cancel")}
                  </Button>
                ) : null}
              </article>
            ))}
          </section>
        ) : null}
      </div>
    </ScrollArea>
  )
}

function TaskList({
  records,
  emptyTitle,
  emptyDescription,
  now,
}: {
  records: BackgroundTaskJournalRecord[]
  emptyTitle: string
  emptyDescription: string
  now: number
}) {
  if (records.length === 0) {
    return (
      <div className="flex min-h-[22rem] p-4">
        <Empty className="min-h-0 border">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <HistoryIcon aria-hidden />
            </EmptyMedia>
            <EmptyTitle>{emptyTitle}</EmptyTitle>
            <EmptyDescription>{emptyDescription}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      </div>
    )
  }

  return (
    <ScrollArea className="h-[min(68vh,38rem)]">
      <div className="flex flex-col gap-2 p-4">
        {records.map((record) => (
          <TaskRow key={record.runId} record={record} now={now} />
        ))}
      </div>
    </ScrollArea>
  )
}

function TaskRow({ record, now }: { record: BackgroundTaskJournalRecord; now: number }) {
  const t = useTranslations("desktop.jobCenter")
  const router = useRouter()
  const [collecting, setCollecting] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [rerunning, setRerunning] = useState(false)
  const isRunning = record.status === "running"
  const isForeground = record.mode === "foreground"
  const isSubagent = record.kind === "subagent"
  const isInterrupted = record.status === "interrupted"
  const alreadyRedispatched = !!record.resumedByRunId
  const pendingDelivery =
    (record.status === "done" || record.status === "error") && record.deliveryState === "pending"
  // Live telemetry for a running subagent run (runId === runtime-store id).
  const live = useSubagentRuntimeStore((s) => s.subAgents[record.runId])
  const liveTokens = live?.tokenUsage?.totalTokens
  const liveToolUses = live?.toolUses
  const elapsed = elapsedParts(record.startedAt, record.settledAt, now)
  const elapsedText =
    elapsed.minutes > 0
      ? t("duration.minutesSeconds", { minutes: elapsed.minutes, seconds: elapsed.seconds })
      : t("duration.seconds", { seconds: elapsed.seconds })

  const collect = async () => {
    setCollecting(true)
    try {
      const result = await collectRendererBackgroundResult(record.runId)
      if (!result) {
        toast.error(t("toast.collectMissing"))
        return
      }
      if (result.finishReason === "error") {
        toast.error(result.text)
      } else if (result.finishReason === "waiting") {
        toast.info(t("toast.collectWaiting"))
      } else {
        toast.success(t("toast.collected"))
      }
    } catch (err) {
      toast.error(t("toast.collectFailed", { error: errorMessage(err) }))
    } finally {
      setCollecting(false)
    }
  }

  const cancel = async () => {
    setCancelling(true)
    try {
      // One stop for every kind of row: a launched child through its run's
      // tree stop, anything not launched yet through its own registry. A
      // subagent's card also learns it was cancelled.
      const cancelled = isSubagent
        ? await cancelSubagentRun(record.runId, { backgrounded: !isForeground })
        : await cancelChildRun(record.runId)
      if (cancelled) toast.success(t("toast.cancelled"))
      else toast.error(t("toast.cancelUnavailable"))
    } finally {
      setCancelling(false)
    }
  }

  const rerun = async () => {
    setRerunning(true)
    try {
      const outcome = await redispatchBackgroundRun(record, { kind: "manual" })
      if (outcome.ok) toast.success(t("toast.rerunStarted"))
      else toast.error(t("toast.rerunFailed", { reason: outcome.message }))
    } finally {
      setRerunning(false)
    }
  }

  return (
    <article className="flex flex-col gap-3 rounded-md border bg-background p-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="truncate text-sm font-medium">
              {record.label ?? record.subagentId}
            </span>
            <StatusBadge
              value={record.status}
              labelNamespace="desktop.jobCenter.status"
              fallbackVariant={STATUS_VARIANTS[record.status]}
              pulse={isRunning}
              className="text-[10px]"
            />
            <Badge variant="outline" className="text-[10px] text-muted-foreground">
              {t(`kind.${kindKey(record.kind)}`)}
            </Badge>
            {isForeground ? (
              <Badge variant="outline" className="text-[10px] text-muted-foreground">
                {t("mode.foreground")}
              </Badge>
            ) : null}
            {record.pluginId ? (
              <Badge variant="outline" className="text-[10px] text-muted-foreground">
                {record.pluginId}
              </Badge>
            ) : null}
            {pendingDelivery ? (
              <Badge
                variant="outline"
                className="text-[10px] text-amber-600"
                title={t("delivery.pendingHint")}
                data-testid={`job-pending-delivery-${record.runId}`}
              >
                {t("delivery.pending")}
              </Badge>
            ) : null}
            {alreadyRedispatched ? (
              <Badge variant="outline" className="text-[10px] text-muted-foreground">
                {t("actions.reDispatched")}
              </Badge>
            ) : null}
          </div>
          <p className="mt-1 line-clamp-2 text-xs text-muted-foreground">{record.prompt}</p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {/*
            Into the cockpit, not into a detail view of its own. The job bridge
            projects this row onto `kind: "job"`, so the run's timeline, changes,
            tests and approvals already exist there — growing a second, thinner
            copy of them inside this sheet is what this link exists to avoid.
          */}
          <SheetClose asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-7"
              aria-label={t("actions.openInRuns")}
              title={t("actions.openInRuns")}
              data-testid={`job-open-run-${record.runId}`}
              onClick={() =>
                router.push(
                  `/agent-runs?run=${encodeURIComponent(childJobExecutionRunId(record.runId))}`
                )
              }
            >
              <ExternalLinkIcon className="size-3.5" />
            </Button>
          </SheetClose>
          {isInterrupted && isSubagent && !alreadyRedispatched ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void rerun()}
              disabled={rerunning}
              data-testid={`job-rerun-${record.runId}`}
            >
              {t("actions.rerun")}
            </Button>
          ) : null}
          <BackgroundedRunControls
            variant="labeled"
            isRunning={isRunning}
            // Foreground rows are awaited inline by their parent turn — never
            // collectable; only background subagent rows expose Collect.
            {...(isForeground || !isSubagent
              ? {}
              : {
                  onCollect: () => void collect(),
                  collecting,
                  collectLabel: t("actions.collect"),
                  collectAria: t("actions.collectAria", { runId: record.runId }),
                  collectTestId: `job-collect-${record.runId}`,
                })}
            onAbort={() => void cancel()}
            aborting={cancelling}
            abortLabel={t("actions.cancel")}
            abortAria={t("actions.cancelAria", { runId: record.runId })}
            abortTestId={`job-cancel-${record.runId}`}
          />
        </div>
      </div>

      <div className="grid gap-1 text-[11px] text-muted-foreground sm:grid-cols-2">
        <span>{t("fields.startedAt", { value: formatTime(record.startedAt) })}</span>
        <span>{t("fields.elapsed", { value: elapsedText })}</span>
        {isRunning && typeof liveTokens === "number" && liveTokens > 0 ? (
          <span data-testid={`job-tokens-${record.runId}`}>
            {t("fields.tokens", { value: liveTokens })}
          </span>
        ) : null}
        {isRunning && typeof liveToolUses === "number" && liveToolUses > 0 ? (
          <span data-testid={`job-tools-${record.runId}`}>
            {t("fields.toolCalls", { value: liveToolUses })}
          </span>
        ) : null}
      </div>

      <p
        className={cn(
          "min-h-8 rounded border bg-muted/30 p-2 text-xs leading-relaxed",
          record.status === "error" && "text-destructive"
        )}
      >
        {preview(record)}
      </p>
    </article>
  )
}

function preview(record: BackgroundTaskJournalRecord): string {
  return record.resultText ?? record.error ?? record.prompt
}

/** Journal kind → i18n key segment. */
function kindKey(kind: BackgroundTaskJournalRecord["kind"]): string {
  switch (kind) {
    case "plugin-agent":
      return "pluginAgent"
    case "team-delegation":
      return "teamDelegation"
    default:
      return "subagent"
  }
}

function formatTime(timestamp: number): string {
  return new Intl.DateTimeFormat(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).format(new Date(timestamp))
}

function elapsedParts(
  startedAt: number,
  settledAt: number | undefined,
  now: number
): { minutes: number; seconds: number } {
  const end = settledAt ?? now
  const totalSeconds = Math.max(0, Math.floor((end - startedAt) / 1000))
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return { minutes, seconds }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
