"use client"

/**
 * The single-agent task board (the agents console's `?mode=tasks`, ADR-0220).
 *
 * Columns, drag and drop, keyboard movement, the drag overlay and the empty
 * states come from the shared `components/board/kanban-board.tsx`; what a
 * drop means comes from `lib/agent-tasks/board-model.ts` (the shared reducer
 * bound to `AGENT_TASK_MOVE_RULES`). Every move a person makes, by drag or by
 * a card button, goes through `useAgentTaskGesture`, which carries it out on
 * the computer that runs the task, Scheduler included.
 *
 * A result is accepted only where it is shown, in the panel beside the board
 * (ADR-0288). A card carries the start of it and the way in, so 150 folded
 * cards read no attempts.
 */

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react"
import Link from "next/link"
import { useLiveQuery } from "dexie-react-hooks"
import { useTranslations } from "next-intl"
import { useSortable } from "@dnd-kit/sortable"
import { CSS } from "@dnd-kit/utilities"
import {
  ActivityIcon,
  AudioWaveformIcon,
  CalendarClockIcon,
  ChevronDownIcon,
  Clock3Icon,
  FileCheckIcon,
  HistoryIcon,
  LinkIcon,
  ListTodoIcon,
  MessageSquareIcon,
  PlayIcon,
  RotateCcwIcon,
  TriangleAlertIcon,
} from "lucide-react"
import { toast } from "sonner"
import { Surface } from "@/components/surface/surface"
import { runHref } from "@/components/agent-runs/run-evidence"
import { ConfirmActionDialog } from "@/components/shared/confirm-action-dialog"
import {
  KanbanBoard,
  type KanbanColumnModel,
  type KanbanDragState,
} from "@/components/board/kanban-board"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Spinner } from "@/components/ui/spinner"
import { Textarea } from "@/components/ui/textarea"
import { Toggle } from "@/components/ui/toggle"
import { IssuePriorityIcon, IssueStatusIcon } from "@/components/issues/issue-glyphs"
import {
  useAgentTaskGesture,
  type AgentTaskGestureControls,
} from "@/hooks/agents/use-agent-task-gesture"
import {
  useAgentTaskPlacement,
  type AgentTaskPlacement,
} from "@/hooks/agents/use-agent-task-placement"
import { useWaitingAgentTasks } from "@/hooks/agents/use-waiting-agent-tasks"
import {
  agentTaskAttemptRunId,
  createAgentTask,
  listAgentTaskAttempts,
  listAgentTasks,
  newAgentTaskId,
  removeAgentTaskDependency,
  reorderAgentTasks,
} from "@/lib/db/agent-tasks"
import {
  AgentTaskIssueOwnedError,
  AgentTaskRunChangedError,
  type AgentTaskRunReview,
  ensureAgentTaskSchedule,
  reviewAgentTaskRun,
  runAgentTaskNow,
  withdrawAgentTaskStart,
} from "@/lib/agent-tasks/runtime"
import { manualRunConfirmation } from "@/lib/scheduler/sources/app-task-mapper"
import {
  buildAgentTaskColumns,
  reorderAgentTaskColumn,
  resolveAgentTaskDrop,
  resolveAgentTaskDropPreview,
} from "@/lib/agent-tasks/board-model"
import { attemptEnding, isUnfinished } from "@/lib/agent-tasks/attempt-result"
import { AgentTaskDesktopError } from "@/lib/agent-tasks/desktop"
import { allowedAgentTaskMoves, isAgentTaskVerdictMove } from "@/lib/agent-tasks/state-machine"
import { columnDropId } from "@/lib/board/dnd"
import {
  agentTaskPriorityToIssuePriority,
  agentTaskStatusToIssueStatus,
} from "@/lib/issues/sources/agent-status-map"
import { cn } from "@/lib/utils"
import { acceptsWorkspaceMove } from "@/lib/workspace/workspace-removal"
import { useProjectStore } from "@/stores/project/project-store"
import type { AgentTask, AgentTaskPriority, AgentTaskStatus } from "@/types/agent/agent-task"
import { AgentTaskNotes } from "./agent-task-notes"
import { AgentTaskResultPanel } from "./agent-task-result-panel"
import { ReviewLine, VerdictLine } from "./result-panel"

type TaskColumnModel = KanbanColumnModel<AgentTaskStatus, AgentTask>
type TaskDrag = KanbanDragState<AgentTask>

const EMPTY_TASKS: AgentTask[] = []
const taskId = (task: AgentTask) => task.id
const taskLabel = (task: AgentTask) => task.title
const columnClassName = () => "rounded-lg bg-muted/40"

/** Radix refuses an empty item value, and "no workspace" is a real choice. */
const NO_WORKSPACE = "__none__"

/** A toast for a local step that failed. A gesture says its own refusals. */
function useBoardErrorToast() {
  const t = useTranslations("agentTaskBoard")
  return useCallback(
    (error: unknown) => {
      if (error instanceof AgentTaskRunChangedError) {
        toast.error(t("runChanged"))
        return
      }
      if (error instanceof AgentTaskIssueOwnedError) {
        toast.error(t("refused.issue-owned"))
        return
      }
      toast.error(t("error", { message: error instanceof Error ? error.message : String(error) }))
    },
    [t]
  )
}

/** The pointer-following clone: just enough of the card to recognise it. */
function TaskCardPreview({ task }: { task: AgentTask }) {
  return (
    <Card
      className="w-62 cursor-grabbing gap-0 p-2.5 shadow-(--elevation-2)"
      data-testid="agent-task-overlay"
    >
      <span className="flex items-start gap-1.5">
        <span className="mt-px shrink-0">
          <IssuePriorityIcon priority={agentTaskPriorityToIssuePriority(task.priority)} />
        </span>
        <span className="line-clamp-2 text-[13px] font-medium leading-snug">{task.title}</span>
      </span>
    </Card>
  )
}

/** Completed by its policy, without a person looking at the result. */
function passedUnasked(task: AgentTask): boolean {
  return task.status === "completed" && task.review?.asked === false
}

/** The last attempt stopped half way, so going on from it is what the card offers first. */
function isUnfinishedTask(task: AgentTask): boolean {
  return (
    task.status === "failed" &&
    task.latestAttemptId !== undefined &&
    // An attempt that sent nothing left the one before it to go on from.
    task.nextAttempt === undefined &&
    isUnfinished(task.lastErrorCode)
  )
}

const cardElementId = (taskId: string) => `agent-task-card-${taskId}`

interface TaskCardProps {
  task: AgentTask
  controls: AgentTaskGestureControls
  placement: AgentTaskPlacement
  workspaceName: (projectId: string) => string | undefined
  /** The unfinished tasks a blocked one waits for. `undefined`: that task is gone. */
  waitsFor: readonly { id: string; task: AgentTask | undefined }[]
  /** It was started and waits for a free slot on this computer. */
  waiting: boolean
  /** A link named this task: bring it into view. */
  focused: boolean
  onOpenResult: (attemptId?: string) => void
}

function TaskCard({
  task,
  controls,
  placement,
  workspaceName,
  waitsFor,
  waiting,
  focused,
  onOpenResult,
}: TaskCardProps) {
  const t = useTranslations("agentTaskBoard")
  const scheduler = useTranslations("scheduler")
  const { send, remote } = controls
  const [review, setReview] = useState<AgentTaskRunReview | null>(null)
  if (review && (review.task.id !== task.id || review.task.revision !== task.revision))
    setReview(null)
  const confirmation = review?.exception
    ? manualRunConfirmation(review.exception, review.schedule, scheduler)
    : null
  const [expanded, setExpanded] = useState(false)
  // The revision a gesture was made on. The task moving on ends the wait, so a
  // run that takes an hour does not keep its card's buttons disabled.
  const [sentAt, setSentAt] = useState<number | null>(null)
  const busy = sentAt === task.revision
  const showError = useBoardErrorToast()
  const run = async (operation: () => Promise<unknown>) => {
    if (busy) return
    setSentAt(task.revision)
    try {
      await operation()
    } catch (error) {
      showError(error)
    } finally {
      setSentAt(null)
    }
  }
  const move = (to: AgentTaskStatus) => void run(() => send(task, { kind: "move", to }))

  // Sortable under the task id; only the title button carries the drag
  // listeners, so the action buttons and the note box stay clickable.
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: task.id,
  })
  const element = useRef<HTMLDivElement | null>(null)
  const setElement = useCallback(
    (node: HTMLDivElement | null) => {
      element.current = node
      setNodeRef(node)
    },
    [setNodeRef]
  )
  useEffect(() => {
    if (focused) element.current?.scrollIntoView({ block: "center", inline: "center" })
  }, [focused])

  const actionClass = "h-6 px-2 text-[11px]"
  // Why the desktop cannot be used, and what the person can do about it, is the gesture's to say.
  const runReviewed = (request: AgentTaskRunReview) =>
    runAgentTaskNow(request).catch((error) => {
      if (error instanceof AgentTaskDesktopError) return send(task, { kind: "start" })
      throw error
    })
  const start = async () => {
    // What it goes on from can be an issue's work, which only the gesture knows to start.
    if (remote || task.nextAttempt || (!task.scheduledTaskId && task.scheduledFor === undefined)) {
      return send(task, { kind: "start" })
    }
    const request = await reviewAgentTaskRun(task)
    if (!request.exception) return runReviewed(request)
    setReview(request)
  }
  const goOn = () =>
    task.latestAttemptId
      ? void run(() =>
          send(task, { kind: "continue", as: "continue", attemptId: task.latestAttemptId! })
        )
      : move("pending")
  const startable = !waiting && (task.status === "pending" || task.status === "failed")
  const unfinished = isUnfinishedTask(task)
  const ending = task.status === "failed" ? attemptEnding(task.lastErrorCode) : undefined
  const unscheduled =
    task.scheduledFor !== undefined &&
    !task.scheduledTaskId &&
    (task.status === "pending" || task.status === "blocked")
  const counters = t("details", {
    attempts: task.latestAttemptNo,
    comments: task.comments.length,
  })

  return (
    <Card
      ref={setElement}
      className={cn(
        "gap-2 p-2.5 shadow-none",
        isDragging && "opacity-50",
        focused && "ring-2 ring-ring"
      )}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      data-testid={`agent-task-${task.id}`}
    >
      {review && confirmation && (
        <ConfirmActionDialog
          open
          tone="warning"
          onOpenChange={(open) => {
            if (!open) setReview(null)
          }}
          title={confirmation.title}
          description={confirmation.text}
          confirmLabel={scheduler("manualException.confirm")}
          cancelLabel={scheduler("cancel")}
          onConfirm={() => {
            setReview(null)
            void run(() => runReviewed(review))
          }}
        />
      )}
      <button
        type="button"
        id={cardElementId(task.id)}
        className="flex w-full cursor-grab items-start gap-1.5 text-left active:cursor-grabbing"
        aria-label={task.title}
        {...listeners}
        {...attributes}
      >
        <span className="mt-px shrink-0" title={t(`priority.${task.priority}`)}>
          <IssuePriorityIcon priority={agentTaskPriorityToIssuePriority(task.priority)} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="line-clamp-2 text-[13px] font-medium leading-snug">{task.title}</span>
          {task.description && (
            <span className="mt-0.5 line-clamp-2 block text-xs text-muted-foreground">
              {task.description}
            </span>
          )}
        </span>
      </button>
      {(task.scheduledFor || task.dependencies.length > 0) && (
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 pl-5 text-[11px] text-muted-foreground">
          {task.scheduledFor && (
            <span className="inline-flex items-center gap-1">
              <CalendarClockIcon className="size-3" aria-hidden />
              {new Date(task.scheduledFor).toLocaleString()}
            </span>
          )}
          {task.dependencies.length > 0 && (
            <span className="inline-flex items-center gap-1">
              <LinkIcon className="size-3" aria-hidden />
              {t("dependencyCount", { count: task.dependencies.length })}
            </span>
          )}
        </div>
      )}
      {unscheduled && (
        <div
          className="flex flex-wrap items-center gap-1 pl-5 text-[11px] text-destructive"
          data-testid="agent-task-unscheduled"
        >
          <TriangleAlertIcon className="size-3 shrink-0" aria-hidden />
          <span className="min-w-0 flex-1">{t("notScheduled")}</span>
          {!remote && (
            <Button
              size="sm"
              variant="outline"
              className={actionClass}
              disabled={busy}
              onClick={() => void run(() => ensureAgentTaskSchedule(task.id))}
            >
              {t("scheduleAgain")}
            </Button>
          )}
        </div>
      )}
      {task.status === "blocked" && waitsFor.length > 0 && (
        <ul className="space-y-1 pl-5 text-[11px]" data-testid="agent-task-waits-for">
          {waitsFor.map(({ id, task: dependency }) => (
            <li key={id} className="flex flex-wrap items-center gap-1 text-muted-foreground">
              <span className="min-w-0 flex-1 basis-36 break-words">
                {dependency
                  ? t("waitsFor", {
                      title: dependency.title,
                      status: t(`status.${dependency.status}`),
                    })
                  : t("waitsForGone")}
              </span>
              {(!dependency || dependency.status === "cancelled") && !remote && (
                <Button
                  size="sm"
                  variant="outline"
                  className={actionClass}
                  disabled={busy}
                  onClick={() => void run(() => removeAgentTaskDependency(task.id, id))}
                >
                  {t("removeDependency")}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {ending && (
        <p
          className="flex items-start gap-1 pl-5 text-[11px] text-destructive"
          data-testid="agent-task-ending"
        >
          <TriangleAlertIcon className="mt-0.5 size-3 shrink-0" aria-hidden />
          <span className="min-w-0">{t(`attemptError.${ending}`)}</span>
        </p>
      )}
      {task.pauseRequestedAt !== undefined && (
        <p
          role="status"
          className="flex items-center gap-1 pl-5 text-[11px] text-muted-foreground"
          data-testid="agent-task-stopping"
        >
          <Spinner className="size-3" />
          {t("pauseRequested")}
        </p>
      )}
      {task.dispatchedBy?.callId && (
        <p
          className="flex items-center gap-1 pl-5 text-[11px] text-muted-foreground"
          data-testid="agent-task-from-call"
        >
          <AudioWaveformIcon className="size-3 shrink-0" aria-hidden />
          {t("startedInCall")}
        </p>
      )}
      {waiting && (
        <p
          role="status"
          className="flex items-center gap-1 pl-5 text-[11px] text-muted-foreground"
          data-testid="agent-task-waiting"
        >
          <Clock3Icon className="size-3 shrink-0" aria-hidden />
          {t("waitingForSlot")}
        </p>
      )}
      {startable && task.nextAttempt && (
        <p className="pl-5 text-[11px] text-muted-foreground" data-testid="agent-task-next-attempt">
          {t(`next.${task.nextAttempt.kind}`)}
          {task.nextAttempt.reason ? (
            <span className="line-clamp-2 break-words">{task.nextAttempt.reason}</span>
          ) : null}
        </p>
      )}
      {task.resultPreview && task.latestAttemptNo > 0 && (
        <p
          className="line-clamp-3 rounded bg-muted px-2 py-1 text-xs break-words"
          data-testid="agent-task-result-preview"
        >
          {task.resultPreview}
        </p>
      )}
      {task.review && (task.status === "review" || passedUnasked(task)) && (
        <ReviewLine review={task.review} />
      )}
      <div className="flex flex-wrap items-center gap-1">
        {(task.status === "paused" || unfinished) && (
          <Button size="sm" className={actionClass} disabled={busy} onClick={goOn}>
            <PlayIcon className="size-3" aria-hidden /> {t("continue")}
          </Button>
        )}
        {startable && (
          <Button
            size="sm"
            variant={unfinished ? "outline" : "default"}
            className={actionClass}
            disabled={busy}
            onClick={() => void run(start)}
          >
            {unfinished ? (
              <RotateCcwIcon className="size-3" aria-hidden />
            ) : (
              <PlayIcon className="size-3" aria-hidden />
            )}{" "}
            {task.status === "failed" ? t("retry") : t("start")}
          </Button>
        )}
        {waiting && (
          <Button
            size="sm"
            variant="outline"
            className={actionClass}
            disabled={busy}
            onClick={() => void run(() => withdrawAgentTaskStart(task.id))}
          >
            {t("leaveQueue")}
          </Button>
        )}
        {task.status === "in_progress" && (
          <Button
            size="sm"
            variant="outline"
            className={actionClass}
            disabled={busy}
            onClick={() => move("paused")}
          >
            {t("pause")}
          </Button>
        )}
        {task.status === "in_progress" && task.activeAttemptId && (
          <Button asChild size="sm" variant="outline" className={actionClass}>
            <Link href={runHref(agentTaskAttemptRunId(task.activeAttemptId))}>
              <ActivityIcon className="size-3" aria-hidden /> {t("openRun")}
            </Link>
          </Button>
        )}
        {task.status === "review" && (
          <Button size="sm" className={actionClass} onClick={() => onOpenResult()}>
            <FileCheckIcon className="size-3" /> {t("reviewResult")}
          </Button>
        )}
        {task.status === "completed" && task.latestAttemptNo > 0 && (
          <Button
            size="sm"
            variant="outline"
            className={actionClass}
            onClick={() => onOpenResult()}
          >
            <FileCheckIcon className="size-3" aria-hidden /> {t("viewResult")}
          </Button>
        )}
        {allowedAgentTaskMoves(task.status).includes("cancelled") && (
          <Button
            size="sm"
            variant="ghost"
            className={cn(actionClass, "text-muted-foreground")}
            disabled={busy}
            onClick={() => move("cancelled")}
          >
            {t("cancel")}
          </Button>
        )}
        <Button
          size="sm"
          variant="ghost"
          className="ml-auto h-6 gap-1 px-1.5 text-[11px] text-muted-foreground tabular-nums"
          aria-label={counters}
          aria-expanded={expanded}
          title={counters}
          onClick={() => setExpanded((value) => !value)}
        >
          <HistoryIcon className="size-3" aria-hidden />
          {task.latestAttemptNo}
          <MessageSquareIcon className="ml-1 size-3" aria-hidden />
          {task.comments.length}
        </Button>
      </div>
      {startable && (
        <TaskPlacement task={task} placement={placement} workspaceName={workspaceName} />
      )}
      {expanded && (
        <div className="space-y-2 border-t pt-2">
          <TaskAttempts taskId={task.id} onOpenResult={onOpenResult} />
          <AgentTaskNotes task={task} send={send} />
        </div>
      )}
    </Card>
  )
}

/** Where a start would run, folded to one line, with what decides each part. */
function TaskPlacement({
  task,
  placement,
  workspaceName,
}: Pick<TaskCardProps, "task" | "placement" | "workspaceName">) {
  const t = useTranslations("agentTaskBoard.placement")
  const projectId = task.projectId ?? task.executionContext?.projectId
  const workspace = projectId
    ? (workspaceName(projectId) ?? t("unknownWorkspace"))
    : t("noWorkspace")
  const parts = [
    { key: "device", value: placement.device, why: t("why.device") },
    {
      key: "workspace",
      value: workspace,
      why: t(
        task.executionContext
          ? "why.workspaceDelivery"
          : projectId
            ? "why.workspace"
            : "why.noWorkspace"
      ),
    },
    { key: "model", value: placement.model, why: t(`why.model.${placement.modelSource}`) },
  ] as const
  const summary = parts.map((part) => part.value).join(" · ")
  return (
    <details className="group text-[11px] text-muted-foreground" data-testid="agent-task-placement">
      <summary
        className="flex cursor-pointer list-none items-center gap-1 rounded-sm focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none [&::-webkit-details-marker]:hidden"
        title={summary}
      >
        <span className="sr-only">{t("label")}</span>
        <span className="min-w-0 truncate">{summary}</span>
        <ChevronDownIcon
          className="size-3 shrink-0 transition-transform group-open:rotate-180"
          aria-hidden
        />
      </summary>
      <dl className="mt-1 space-y-1">
        {parts.map((part) => (
          <div key={part.key}>
            <dt className="inline font-medium">{t(part.key)}</dt>{" "}
            <dd className="inline break-words">
              {part.value}
              <span className="block">{part.why}</span>
            </dd>
          </div>
        ))}
      </dl>
    </details>
  )
}

/** The attempts of an unfolded card, newest first. */
function TaskAttempts({
  taskId,
  onOpenResult,
}: {
  taskId: string
  onOpenResult: (attemptId: string) => void
}) {
  const t = useTranslations("agentTaskBoard")
  const attempts = useLiveQuery(() => listAgentTaskAttempts(taskId), [taskId])
  if (!attempts?.length) return null
  return (
    <ol className="space-y-1.5">
      {[...attempts].reverse().map((attempt, index) => (
        <li key={attempt.id} className="space-y-0.5">
          <div className="flex items-center justify-between gap-1 text-[11px] text-muted-foreground">
            {t("attempt", {
              number: attempt.attemptNo,
              status: t(`attemptStatus.${attempt.status}`),
            })}
            {(attempt.result || attempt.sessionId || attempt.errorMessage) && (
              <Button
                size="sm"
                variant="ghost"
                className="h-6 px-1.5 text-[11px]"
                aria-label={t("viewResultOf", { number: attempt.attemptNo })}
                onClick={() => onOpenResult(attempt.id)}
              >
                {t("viewResult")}
              </Button>
            )}
          </div>
          {attempt.verdict ? (
            <VerdictLine verdict={attempt.verdict} />
          ) : attempt.review && index > 0 ? (
            // The card itself says it of the latest one.
            <ReviewLine review={attempt.review} />
          ) : null}
        </li>
      ))}
    </ol>
  )
}

/**
 * The durable-task form for one agent: title, priority, description, approval
 * policy, workspace, schedule and dependencies. Shared by the board below and by the
 * agents console's "Assign work" dialog (ADR-0220), so both create a task the
 * same way, scheduling included.
 */
export function AgentTaskCreateForm({
  agentId,
  onCreated,
  className,
}: {
  agentId: string
  onCreated?: (task: AgentTask) => void
  className?: string
}) {
  const t = useTranslations("agentTaskBoard")
  const tasks = useLiveQuery(() => listAgentTasks(agentId), [agentId]) ?? EMPTY_TASKS
  const [title, setTitle] = useState("")
  const [description, setDescription] = useState("")
  const [priority, setPriority] = useState<AgentTaskPriority>("normal")
  const [approvalPolicy, setApprovalPolicy] = useState<AgentTask["approvalPolicy"]>("on-risk")
  const riskHintId = useId()
  const priorityHintId = useId()
  const [scheduledFor, setScheduledFor] = useState("")
  const [dependencies, setDependencies] = useState<string[]>([])
  // Taken before the first press, so pressing again finds the same task.
  const [newTaskId, setNewTaskId] = useState(newAgentTaskId)
  const [creating, setCreating] = useState(false)
  const { remote, hostName } = useAgentTaskGesture()
  const projects = useProjectStore((state) => state.projects)
  const activeProjectId = useProjectStore((state) => state.activeProjectId)
  const workspaces = useMemo(() => projects.filter(acceptsWorkspaceMove), [projects])
  // Follows the current workspace until the person picks one, or none.
  const [pickedWorkspace, setPickedWorkspace] = useState<string | null>()
  const workspace = pickedWorkspace === undefined ? activeProjectId : pickedWorkspace
  const projectId = workspaces.some((row) => row.id === workspace) ? workspace : null
  // A cancelled task never finishes, so nothing can wait for it.
  const candidates = useMemo(() => tasks.filter((task) => task.status !== "cancelled"), [tasks])

  const create = async () => {
    if (creating) return
    setCreating(true)
    try {
      const task = await createAgentTask({
        id: newTaskId,
        agentId,
        ...(projectId ? { projectId } : {}),
        title,
        description,
        priority,
        approvalPolicy,
        dependencies: dependencies.filter((id) => candidates.some((row) => row.id === id)),
        scheduledFor: scheduledFor ? new Date(scheduledFor).getTime() : undefined,
      })
      if (task.scheduledFor) {
        try {
          await ensureAgentTaskSchedule(task.id)
        } catch {
          // The task exists. Its card says the time is not set and offers to
          // set it again, which a second task from this form would not.
          toast.error(t("createdNotScheduled", { title: task.title }))
        }
      }
      setNewTaskId(newAgentTaskId())
      setTitle("")
      setDescription("")
      setScheduledFor("")
      setDependencies([])
      onCreated?.(task)
    } catch (error) {
      toast.error(t("error", { message: error instanceof Error ? error.message : String(error) }))
    } finally {
      setCreating(false)
    }
  }

  // The Host has no command that adds a task, and one written here would live
  // in this device's copy alone.
  if (remote) {
    return (
      <p
        className={cn("rounded-lg bg-muted/50 p-3 text-sm text-muted-foreground", className)}
        data-testid="agent-task-create-elsewhere"
      >
        {t("createElsewhere", { host: hostName })}
      </p>
    )
  }

  return (
    <Surface
      className={cn(
        "grid gap-2 rounded-lg border border-transparent bg-muted/50 p-3 sm:grid-cols-2",
        className
      )}
      data-testid="agent-task-create-form"
    >
      <div className="space-y-1">
        <Label htmlFor={`agent-task-title-${agentId}`}>{t("titleLabel")}</Label>
        <Input
          id={`agent-task-title-${agentId}`}
          value={title}
          onChange={(event) => setTitle(event.target.value)}
        />
      </div>
      <div className="space-y-1">
        <Label>{t("priorityLabel")}</Label>
        <Select value={priority} onValueChange={(value) => setPriority(value as AgentTaskPriority)}>
          <SelectTrigger aria-describedby={priorityHintId}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {(["low", "normal", "high", "critical"] as const).map((value) => (
              <SelectItem key={value} value={value}>
                {t(`priority.${value}`)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <p id={priorityHintId} className="text-[11px] text-muted-foreground">
          {t("priorityHint")}
        </p>
      </div>
      <div className="space-y-1 sm:col-span-2">
        <Label htmlFor={`agent-task-description-${agentId}`}>{t("descriptionLabel")}</Label>
        <Textarea
          id={`agent-task-description-${agentId}`}
          value={description}
          onChange={(event) => setDescription(event.target.value)}
        />
      </div>
      <div className="space-y-1">
        <Label>{t("approvalLabel")}</Label>
        <Select
          value={approvalPolicy}
          onValueChange={(value) => setApprovalPolicy(value as AgentTask["approvalPolicy"])}
        >
          <SelectTrigger
            {...(approvalPolicy === "on-risk" ? { "aria-describedby": riskHintId } : {})}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {(["auto", "on-risk", "manual"] as const).map((value) => (
              <SelectItem key={value} value={value}>
                {t(`approval.${value}`)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {approvalPolicy === "on-risk" && (
          <p id={riskHintId} className="text-xs text-muted-foreground">
            {t("approvalRiskHint")}
          </p>
        )}
      </div>
      <div className="space-y-1">
        <Label htmlFor={`agent-task-workspace-${agentId}`}>{t("workspaceLabel")}</Label>
        <Select
          value={projectId ?? NO_WORKSPACE}
          onValueChange={(value) => setPickedWorkspace(value === NO_WORKSPACE ? null : value)}
        >
          <SelectTrigger id={`agent-task-workspace-${agentId}`} className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={NO_WORKSPACE}>{t("placement.noWorkspace")}</SelectItem>
            {workspaces.map((row) => (
              <SelectItem key={row.id} value={row.id}>
                {row.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="space-y-1">
        <Label htmlFor={`agent-task-schedule-${agentId}`}>{t("scheduleLabel")}</Label>
        <Input
          id={`agent-task-schedule-${agentId}`}
          type="datetime-local"
          value={scheduledFor}
          onChange={(event) => setScheduledFor(event.target.value)}
        />
      </div>
      {candidates.length > 0 && (
        <div className="space-y-1 sm:col-span-2">
          <Label>{t("dependenciesLabel")}</Label>
          <div className="flex flex-wrap gap-2">
            {candidates.map((task) => (
              <label key={task.id} className="flex items-center gap-1 text-xs">
                <Checkbox
                  checked={dependencies.includes(task.id)}
                  onCheckedChange={(checked) =>
                    setDependencies((current) =>
                      checked ? [...current, task.id] : current.filter((id) => id !== task.id)
                    )
                  }
                />
                {task.title}
              </label>
            ))}
          </div>
        </div>
      )}
      <Button
        disabled={creating || !title.trim()}
        onClick={() => void create()}
        className="sm:col-span-2"
      >
        {t("create")}
      </Button>
    </Surface>
  )
}

export function AgentTaskBoard({
  agentId,
  showCreateForm = true,
  focusTaskId,
  emptyState,
  className,
}: {
  agentId: string
  /** A link named this task: show its card, and its result when one waits. */
  focusTaskId?: string
  /**
   * Give the board a bounded height (e.g. `min-h-0 flex-1` in a flex column)
   * and the columns fill it, each scrolling its own cards.
   */
  className?: string
  /** The agents console opens the form from its header instead (ADR-0220). */
  showCreateForm?: boolean
  /**
   * Shown instead of the board's own empty panel. The default panel points at
   * the inline form above it, which a host without the form must not say.
   */
  emptyState?: React.ReactNode
}) {
  const t = useTranslations("agentTaskBoard")
  const tasks = useLiveQuery(() => listAgentTasks(agentId), [agentId]) ?? EMPTY_TASKS
  const waiting = useWaitingAgentTasks(tasks)
  const controls = useAgentTaskGesture()
  const { send, remote, hostName, hostLabel } = controls
  const placement = useAgentTaskPlacement(agentId, remote ? hostLabel : undefined)
  const projects = useProjectStore((state) => state.projects)
  const workspaceName = useCallback(
    (projectId: string) => projects.find((project) => project.id === projectId)?.name,
    [projects]
  )
  const showError = useBoardErrorToast()
  const [result, setResult] = useState<{
    taskId: string
    attemptId?: string
    /** Counts openings: each starts on the newest attempt, not where the last one ended. */
    opened: number
  } | null>(null)
  const [resultOpen, setResultOpen] = useState(false)
  const openResult = useCallback((taskId: string, attemptId?: string) => {
    setResult((before) => ({
      taskId,
      ...(attemptId ? { attemptId } : {}),
      opened: (before?.opened ?? 0) + 1,
    }))
    setResultOpen(true)
  }, [])
  const tasksById = useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks])
  const unfinishedCount = useMemo(() => tasks.filter(isUnfinishedTask).length, [tasks])
  const [onlyUnfinished, setOnlyUnfinished] = useState(false)
  const columns = useMemo<TaskColumnModel[]>(
    () =>
      buildAgentTaskColumns(onlyUnfinished ? tasks.filter(isUnfinishedTask) : tasks).map(
        (column) => ({ id: column.status, items: column.tasks })
      ),
    [onlyUnfinished, tasks]
  )

  // Once per link. The rows can arrive after the board does.
  const [followedLink, setFollowedLink] = useState<string>()
  const linkedTask = focusTaskId ? tasksById.get(focusTaskId) : undefined
  if (linkedTask && followedLink !== focusTaskId) {
    setFollowedLink(focusTaskId)
    if (linkedTask.status === "review") openResult(linkedTask.id)
  }

  const resultTask = result ? tasksById.get(result.taskId) : undefined

  const columnLabel = useCallback((status: AgentTaskStatus) => t(`status.${status}`), [t])

  // The card's own column, the guard's targets and the columns a verdict leads
  // to stay open mid-drag.
  const isDimmed = useCallback((column: TaskColumnModel, drag: TaskDrag) => {
    const active = drag.activeItem
    if (!active || active.status === column.id) return false
    return (
      !allowedAgentTaskMoves(active.status).includes(column.id) &&
      !isAgentTaskVerdictMove(active.status, column.id)
    )
  }, [])

  /** Cross-column only: the sortable strategy's gap already shows a reorder. */
  const insertionIndex = useCallback(
    (column: TaskColumnModel, drag: TaskDrag) => {
      const active = drag.activeItem
      if (!active || active.status === column.id) return null
      const preview = resolveAgentTaskDropPreview(drag.activeId, drag.overId, tasksById)
      return preview !== null && preview.status === column.id ? preview.index : null
    },
    [tasksById]
  )

  const handleDrop = (activeId: string, overId: string | null) => {
    const action = resolveAgentTaskDrop(activeId, overId, tasksById)
    if (!action) return
    if (action.type === "denied") {
      // Letting go over "completed" is not a verdict on a result nobody opened.
      if (action.reason === "verdict-required") openResult(activeId)
      else toast.error(t(`denied.${action.reason}`))
      return
    }
    const task = tasksById.get(action.itemId)
    if (!task) return
    if (action.type === "reorder") {
      if (remote) {
        toast.error(t("orderElsewhere", { host: hostName }))
        return
      }
      void reorderAgentTasks(
        reorderAgentTaskColumn(tasksById, action.itemId, action.targetIndex)
      ).catch(showError)
      return
    }
    void send(task, { kind: "move", to: action.to, targetIndex: action.targetIndex })
  }

  return (
    <div className={cn("flex min-h-0 flex-col gap-4", className)} data-testid="agent-task-board">
      {showCreateForm ? <AgentTaskCreateForm agentId={agentId} /> : null}
      {unfinishedCount > 0 || onlyUnfinished ? (
        <Toggle
          size="sm"
          variant="outline"
          className="w-fit"
          pressed={onlyUnfinished}
          onPressedChange={setOnlyUnfinished}
          data-testid="agent-task-only-unfinished"
        >
          {t("onlyUnfinished", { count: unfinishedCount })}
        </Toggle>
      ) : null}
      <KanbanBoard<AgentTaskStatus, AgentTask>
        columns={columns}
        itemId={taskId}
        itemLabel={taskLabel}
        columnLabel={columnLabel}
        dropId={columnDropId}
        renderColumnIcon={(column) => (
          <IssueStatusIcon status={agentTaskStatusToIssueStatus(column.id)} className="size-3.5" />
        )}
        columnClassName={columnClassName}
        renderCard={(task) => (
          <TaskCard
            key={task.id}
            task={task}
            controls={controls}
            placement={placement}
            workspaceName={workspaceName}
            waitsFor={
              task.status === "blocked"
                ? task.dependencies
                    .map((id) => ({ id, task: tasksById.get(id) }))
                    .filter((row) => row.task?.status !== "completed")
                : []
            }
            waiting={waiting.has(task.id)}
            focused={task.id === focusTaskId}
            onOpenResult={(attemptId) => openResult(task.id, attemptId)}
          />
        )}
        renderOverlay={(task) => <TaskCardPreview task={task} />}
        isDimmed={isDimmed}
        insertionIndex={insertionIndex}
        onDrop={handleDrop}
        emptyState={
          onlyUnfinished ? (
            <p className="p-8 text-center text-sm text-muted-foreground">{t("noUnfinished")}</p>
          ) : (
            (emptyState ?? (
              <div className="rounded-lg border border-dashed p-8 text-center">
                <ListTodoIcon className="mx-auto mb-2 size-6 text-muted-foreground" />
                <p className="text-sm font-medium">{t("emptyTitle")}</p>
                <p className="text-xs text-muted-foreground">{t("emptyDescription")}</p>
              </div>
            ))
          )
        }
        emptyText={t("emptyColumn")}
        testId="agent-task-columns"
        testIdPrefix="agent-task"
        className="min-h-0 flex-1 p-0 pb-1"
      />
      {result && resultTask ? (
        <AgentTaskResultPanel
          key={result.opened}
          task={resultTask}
          {...(result.attemptId ? { attemptId: result.attemptId } : {})}
          open={resultOpen}
          onOpenChange={setResultOpen}
          send={send}
          {...(remote ? { remoteHostName: hostLabel } : {})}
          // A verdict moves the card to another column, so look it up again.
          returnFocus={() => document.getElementById(cardElementId(result.taskId))}
        />
      ) : null}
    </div>
  )
}
