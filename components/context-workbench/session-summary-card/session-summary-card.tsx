"use client"

import { useMemo, type ReactNode } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { useShallow } from "zustand/react/shallow"
import {
  AlertTriangleIcon,
  BoxIcon,
  FileDiffIcon,
  FolderIcon,
  GitBranchIcon,
  HandIcon,
  LayoutGridIcon,
  LockIcon,
  PanelRightCloseIcon,
  PlusIcon,
  SearchIcon,
  Settings2Icon,
  UsersIcon,
  type LucideIcon,
} from "lucide-react"
import type { ChatSession } from "@cognia/agent-config-types"

import { Surface } from "@/components/surface/surface"
import { getArtifactTypeIcon } from "@/components/artifacts/artifact-icons"
import { RoomParticipantsChip } from "@/components/chat/room-participants-chip"
import { SharedSessionPanel } from "@/components/chat/shared-session-panel"
import { Button } from "@/components/ui/button"
import { useSessionNeedsYou } from "@/hooks/chat/use-session-needs-you"
import { useSessionResourceChanges } from "@/hooks/chat/use-session-resource-changes"
import { useSessionTasks } from "@/hooks/chat/use-session-tasks"
import { taskItemLabel } from "@/lib/tasks/task-view"
import { useSharedChatEnabled } from "@/hooks/collab/use-shared-chat-enabled"
import { revealArtifactInWorkspace, revealSessionPanel } from "@/lib/artifacts/reveal"
import { SESSION_ARTIFACT_LIST_PANEL_ID } from "@/lib/artifacts/session-workbench-scope-key"
import { jumpToSessionMessage } from "@/lib/chat/cross-session-jump"
import { collectSessionSources, groupSessionSourcesByLabel } from "@/lib/chat/session-sources"
import { cn } from "@/lib/utils"
import { resolveSessionExecutionRoot } from "@/lib/workspace/session-root"
import { useArtifactStore } from "@/stores/artifact/artifact-store"
import { useChatStore, useSessionMessages, useSessionStatus } from "@/stores/chat"
import { useGitStore } from "@/stores/git/git-store"
import { useProjectStore } from "@/stores/project/project-store"
import { isSummaryCardRowShown } from "@cognia/plugin-contract/types/shell/session-summary-card"
import type { Artifact } from "@cognia/plugin-contract/types/artifact/artifact"

import { useSessionSummaryCardPrefs } from "@/components/shell/use-session-summary-card-prefs"
import { SessionSummaryCardMenu } from "./session-summary-card-menu"
import {
  SummaryContextSection,
  SummaryEnvironmentSection,
  SummarySubagentsSection,
  useSummaryInspectionModel,
} from "./session-summary-context-sections"
import type { SummaryCardMode } from "./summary-card-placement"

/** How many source groups the card lists before deferring to the panel. */
export const SUMMARY_CARD_SOURCE_LIMIT = 3
/** How many artifact icons the stack shows. */
const ARTIFACT_STACK_LIMIT = 3

export interface SessionSummaryCardProps {
  session: ChatSession
  /** Rendered width; the trigger clamps it to the chat stage. */
  width: number
  /** Presentation: docked right Codex sidebar, floating beside chat, or popover. */
  mode: SummaryCardMode
  /** Tallest the card may grow before its body scrolls. */
  maxHeight?: number | string
  /** Called after a row hands the user somewhere else (closes a popover). */
  onNavigated: () => void
  /** Open the session settings sheet. */
  onManage: () => void
  /** Open the session settings sheet at the capabilities ("power") section. */
  onManageSources: () => void
  /** Dock / float mode only: put the summary away for this conversation. */
  onHide?: () => void
}

/**
 * The Codex-style summary of one conversation: what it is doing, what it is
 * waiting on, what it changed and made, and what it drew on.
 *
 * Every row is a way into the dock, which keeps the detail; the card itself
 * holds no state beyond the per-row visibility the user chose. It never opens
 * or closes the dock column, so it can sit beside whatever the dock shows.
 */
export function SessionSummaryCard({
  session,
  width,
  mode,
  maxHeight,
  onNavigated,
  onManage,
  onManageSources,
  onHide,
}: SessionSummaryCardProps) {
  const t = useTranslations("contextWorkbench.summaryCard")
  const tSources = useTranslations("contextWorkbench.sessionSources")
  const { rows } = useSessionSummaryCardPrefs()
  const status = useSessionStatus(session.id)
  const tasks = useSessionTasks(session.id)
  const needsYou = useSessionNeedsYou(session.id)
  const changes = useSessionResourceChanges(session.id)
  const sharedChatEnabled = useSharedChatEnabled()
  const messages = useSessionMessages(session.id)
  const sessionArtifacts = useArtifactStore(
    useShallow((state) =>
      Object.values(state.artifacts).filter((artifact) => artifact.sessionId === session.id)
    )
  )
  const artifacts = useMemo(
    () => [...sessionArtifacts].sort((a, b) => toTime(b.updatedAt) - toTime(a.updatedAt)),
    [sessionArtifacts]
  )
  const sourceGroups = useMemo(
    () =>
      groupSessionSourcesByLabel(
        collectSessionSources(messages, {
          document: tSources("labels.document"),
          file: tSources("labels.file"),
        })
      ),
    [messages, tSources]
  )

  const navigate = (panelId: string) => {
    revealSessionPanel(session.id, panelId)
    onNavigated()
  }
  const openArtifacts = () => {
    if (artifacts.length === 1) {
      revealArtifactInWorkspace(artifacts[0].id)
      onNavigated()
    } else navigate(SESSION_ARTIFACT_LIST_PANEL_ID)
  }
  // Lands on the turn that made the waiting request. Only a jump that landed
  // closes the card: with nothing to land on (a request with no tool call in
  // the loaded history) the conversation is brought forward so its own prompt
  // shows, and the card stays open and says so.
  const jumpToWaiting = async () => {
    const messageId = needsYou.jumpMessageId
    if (messageId && (await jumpToSessionMessage(session.id, messageId))) {
      onNavigated()
      return
    }
    const chat = useChatStore.getState()
    if (chat.activeSessionId !== session.id) chat.setActiveSession(session.id)
    toast.info(t("needsYouNoMessage"))
  }

  const inspection = useSummaryInspectionModel(session, messages, status)

  const running = status === "streaming"
  // A finished list folds away everywhere (the Tasks panel keeps it as "last
  // tasks"); the card shows the row only while there is open work.
  const progress = tasks && !tasks.finished ? tasks.progress : null
  const showContext = isSummaryCardRowShown(
    rows.context ?? "always",
    inspection.reported || inspection.used > 0 || inspection.breakdown.groups.length > 0
  )
  const showProgress = isSummaryCardRowShown(rows.progress, progress !== null)
  const showNeedsYou = isSummaryCardRowShown(rows.needsYou, needsYou.items.length > 0)
  const showChanges = isSummaryCardRowShown(rows.changes, changes.totals.files > 0)
  const showSubagents = isSummaryCardRowShown(
    rows.subagents ?? "auto",
    inspection.subagentTotal > 0
  )
  const showArtifacts = isSummaryCardRowShown(rows.artifacts, artifacts.length > 0)
  const showSources = isSummaryCardRowShown(rows.sources, sourceGroups.length > 0)
  const showEnvironment = isSummaryCardRowShown(
    rows.environment ?? "always",
    inspection.hasEnvironmentContent
  )
  const showSharing = isSummaryCardRowShown(
    rows.sharing,
    sharedChatEnabled || Boolean(session.collaboration)
  )

  const body = (
    <>
      <CardHeader
        session={session}
        mode={mode}
        onManage={onManage}
        onOpenOverview={() => navigate("metadata")}
        onManageSources={onManageSources}
        onHide={onHide}
      />

      <div className={cn("min-h-0 flex-1 overflow-y-auto", mode === "dock" && "px-1.5 py-2")}>
        {showNeedsYou && mode === "dock" && needsYou.items.length > 0 ? (
          <Row
            onClick={() => void jumpToWaiting()}
            icon={HandIcon}
            iconClassName="text-warning"
            tone="warning"
            testId="summary-row-needs-you"
            className="mb-1.5"
            label={t("needsYou", { count: needsYou.items.length })}
            value={needsYou.items[0].label}
          />
        ) : null}

        {showContext ? (
          <SummaryContextSection sessionId={session.id} model={inspection} mode={mode} />
        ) : null}

        {showProgress && tasks && progress ? (
          <Row
            onClick={() => navigate("plan")}
            className="h-auto flex-col items-stretch gap-1.5 py-2"
            testId="summary-row-progress"
          >
            <span className="flex min-w-0 items-center gap-2">
              <span
                className={cn(
                  "relative size-2 shrink-0 rounded-full",
                  running ? "bg-info" : tasks.stopped ? "bg-amber-500" : "bg-muted-foreground/60"
                )}
                aria-hidden
              >
                {running ? (
                  <span className="absolute -inset-1 animate-ping rounded-full border border-info/70 motion-reduce:hidden" />
                ) : null}
              </span>
              <span className="min-w-0 flex-1 truncate text-left">
                {progress.current
                  ? t(tasks.stopped ? "progressStopped" : "progressCurrent", {
                      done: progress.done,
                      total: progress.total,
                      step: taskItemLabel(progress.current),
                    })
                  : t("progressDone", { total: progress.total })}
              </span>
              <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                {progress.done}/{progress.total}
              </span>
            </span>
            <span className="flex gap-0.5" aria-hidden>
              {tasks.items.map((item) => (
                <span
                  key={item.id}
                  className={cn(
                    "h-[3px] flex-1 rounded-full",
                    item.status === "completed"
                      ? "bg-foreground/80"
                      : item.status === "in_progress"
                        ? "bg-info motion-safe:animate-pulse"
                        : item.status === "stopped"
                          ? "bg-amber-500"
                          : "bg-border"
                  )}
                />
              ))}
            </span>
          </Row>
        ) : null}

        {showNeedsYou && !(mode === "dock" && needsYou.items.length > 0) ? (
          <Row
            onClick={() => void jumpToWaiting()}
            icon={HandIcon}
            iconClassName="text-warning"
            tone={needsYou.items.length > 0 ? "warning" : undefined}
            testId="summary-row-needs-you"
            label={
              needsYou.items.length > 0
                ? t("needsYou", { count: needsYou.items.length })
                : t("rows.needsYou")
            }
            value={needsYou.items.length > 0 ? needsYou.items[0].label : t("changesNone")}
          />
        ) : null}

        {showChanges ? (
          <Row
            onClick={() => navigate("workspace")}
            icon={FileDiffIcon}
            testId="summary-row-changes"
            label={t("rows.changes")}
            value={<ChangesValue changes={changes} />}
          />
        ) : null}

        {showSubagents ? (
          <SummarySubagentsSection
            total={inspection.subagentTotal}
            running={inspection.subagentRunning}
            onOpenRunContext={() => navigate("run-context")}
          />
        ) : null}

        {showArtifacts ? (
          <Row
            onClick={openArtifacts}
            icon={BoxIcon}
            testId="summary-row-artifacts"
            label={t("rows.artifacts")}
            value={<ArtifactStack artifacts={artifacts} />}
            valueLabel={t("artifactCount", { count: artifacts.length })}
          />
        ) : null}

        {showSources ? (
          <div className="mt-1 border-t border-border/60 pt-1" data-testid="summary-sources">
            <div className="flex h-7 items-center justify-between px-2 text-xs text-muted-foreground">
              <span>{t("rows.sources")}</span>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-6 text-muted-foreground hover:text-foreground"
                aria-label={t("addSource")}
                title={t("addSource")}
                onClick={onManageSources}
              >
                <PlusIcon className="size-3.5" aria-hidden />
              </Button>
            </div>
            {sourceGroups.length === 0 ? (
              <p className="px-2 pb-1.5 text-xs text-muted-foreground">{t("sourcesNone")}</p>
            ) : (
              <>
                {sourceGroups.slice(0, SUMMARY_CARD_SOURCE_LIMIT).map((group) => (
                  <Row
                    key={group.label}
                    onClick={() => navigate("session-sources")}
                    icon={group.label === "tool" ? SearchIcon : LayoutGridIcon}
                    label={tSources(`labels.${group.label}`)}
                    value={
                      <span className="text-muted-foreground">
                        {t("sourceCount", { count: group.count })}
                      </span>
                    }
                  />
                ))}
                <Row
                  onClick={() => navigate("session-sources")}
                  icon={LayoutGridIcon}
                  label={<span className="text-muted-foreground">{t("viewAll")}</span>}
                  testId="summary-sources-view-all"
                />
              </>
            )}
          </div>
        ) : null}

        {showEnvironment ? (
          <SummaryEnvironmentSection model={inspection} onManageSources={onManageSources} />
        ) : null}

        {showSharing ? <SharingRow session={session} /> : null}
      </div>
    </>
  )

  if (mode === "dock") {
    return (
      <aside
        aria-label={t("card", { title: session.title || session.id })}
        data-testid="session-summary-card"
        data-mode="dock"
        style={{ width }}
        className="flex h-full min-h-0 shrink-0 flex-col overflow-hidden border-l border-border/70 bg-background text-foreground"
      >
        {body}
      </aside>
    )
  }

  return (
    <Surface
      as="section"
      layer="overlay"
      radius="stage"
      aria-label={t("card", { title: session.title || session.id })}
      data-testid="session-summary-card"
      data-mode={mode}
      style={{ width, maxHeight }}
      className="flex min-h-0 flex-col overflow-hidden border border-border/70 p-1.5 text-popover-foreground shadow-(--elevation-2)"
    >
      {body}
    </Surface>
  )
}

/**
 * Who the conversation is shared with, and the controls to share it. Not a
 * `Row`: the participants chip and the sharing panel's trigger are buttons of
 * their own, and a shared conversation's panel adds its connection status and
 * "Request AI" inline — the controls a shared room needs while it runs.
 */
function SharingRow({ session }: { session: ChatSession }) {
  const t = useTranslations("contextWorkbench.summaryCard")
  const tSharing = useTranslations("chatCollaboration")
  const shared = Boolean(session.collaboration)
  const Icon = shared ? UsersIcon : LockIcon
  return (
    <div
      className="mt-1 flex min-h-8 min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 border-t border-border/60 px-2 pt-1 text-[13px]"
      data-testid="summary-row-sharing"
      aria-label={t("rows.sharing")}
      role="group"
    >
      <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      <span className="min-w-0 flex-1 truncate">{tSharing(shared ? "shared" : "private")}</span>
      <span className="flex shrink-0 items-center gap-1 text-xs">
        <RoomParticipantsChip session={session} />
        <SharedSessionPanel session={session} />
      </span>
    </div>
  )
}

function toTime(value: unknown): number {
  if (typeof value === "number") return value
  if (value instanceof Date) return value.getTime()
  if (typeof value === "string") return Date.parse(value) || 0
  return 0
}

function CardHeader({
  session,
  mode,
  onManage,
  onOpenOverview,
  onManageSources,
  onHide,
}: {
  session: ChatSession
  mode: SummaryCardMode
  onManage: () => void
  onOpenOverview: () => void
  onManageSources: () => void
  onHide?: () => void
}) {
  const t = useTranslations("contextWorkbench.summaryCard")
  const tOverview = useTranslations("contextWorkbench.taskOverview")
  const projects = useProjectStore((state) => state.projects)
  const target = resolveSessionExecutionRoot(session, projects)
  const gitRoot = useGitStore((state) => state.rootDir)
  const gitBranch = useGitStore((state) => state.status?.branch ?? null)
  // The managed worktree names its branch; otherwise only a git panel bound to
  // this very root can say which branch is checked out.
  const branch =
    session.executionContext?.branch ?? (target.root && gitRoot === target.root ? gitBranch : null)
  return (
    <div
      className={cn(
        "flex min-w-0 shrink-0 items-center gap-1.5 text-xs text-muted-foreground",
        mode === "dock" ? "h-10 border-b border-border/60 px-3" : "h-8 px-2"
      )}
    >
      <FolderIcon className="size-3.5 shrink-0" aria-hidden />
      <span className="min-w-0 shrink truncate">
        {projects.find((project) => project.id === target.project?.id)?.name ?? t("noWorkspace")}
      </span>
      {branch ? (
        <span
          className="flex min-w-0 shrink items-center gap-1 truncate rounded-md bg-muted px-1.5 font-mono text-[11px]"
          title={t("branch", { branch })}
        >
          <GitBranchIcon className="size-3 shrink-0" aria-hidden />
          <span className="truncate">{branch}</span>
        </span>
      ) : null}
      <span className="flex-1" />
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="size-6 shrink-0 text-muted-foreground hover:text-foreground"
        aria-label={tOverview("manage")}
        title={tOverview("manage")}
        onClick={onManage}
      >
        <Settings2Icon className="size-3.5" aria-hidden />
      </Button>
      <SessionSummaryCardMenu
        mode={mode}
        onOpenOverview={onOpenOverview}
        onManageSources={onManageSources}
        onHide={onHide}
      />
      {mode === "dock" && onHide ? (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-6 shrink-0 text-muted-foreground hover:text-foreground"
          aria-label={t("collapseSidebar")}
          title={t("collapseSidebar")}
          data-testid="summary-dock-collapse"
          onClick={onHide}
        >
          <PanelRightCloseIcon className="size-3.5" aria-hidden />
        </Button>
      ) : null}
    </div>
  )
}

function Row({
  onClick,
  icon: Icon,
  iconClassName,
  label,
  value,
  valueLabel,
  tone,
  className,
  testId,
  children,
}: {
  onClick: () => void
  icon?: LucideIcon
  iconClassName?: string
  label?: ReactNode
  value?: ReactNode
  /** Accessible text for a value that is drawn rather than written. */
  valueLabel?: string
  tone?: "warning"
  className?: string
  testId?: string
  children?: ReactNode
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      data-testid={testId}
      className={cn(
        "flex h-8 w-full min-w-0 items-center gap-2.5 rounded-lg px-2 text-left text-[13px] transition-colors",
        "hover:bg-accent focus-visible:bg-accent focus-visible:outline-none",
        tone === "warning" && "bg-warning/10 hover:bg-warning/15 focus-visible:bg-warning/15",
        className
      )}
    >
      {children ?? (
        <>
          {Icon ? (
            <Icon
              className={cn("size-4 shrink-0 text-muted-foreground", iconClassName)}
              aria-hidden
            />
          ) : null}
          <span className="min-w-0 flex-1 truncate">{label}</span>
          {value !== undefined ? (
            <span className="flex min-w-0 max-w-[55%] shrink-0 items-center justify-end gap-1 truncate text-xs">
              {valueLabel ? (
                <>
                  <span aria-hidden>{value}</span>
                  <span className="sr-only">{valueLabel}</span>
                </>
              ) : (
                value
              )}
            </span>
          ) : null}
        </>
      )}
    </button>
  )
}

function ChangesValue({ changes }: { changes: ReturnType<typeof useSessionResourceChanges> }) {
  const t = useTranslations("contextWorkbench.summaryCard")
  const { totals } = changes
  if (!changes.available) {
    return <span className="text-muted-foreground">{t("changesUnavailable")}</span>
  }
  // Some workspaces failed to list while others loaded: the totals below are
  // only what loaded, so they say so rather than reading as complete.
  const partial =
    changes.unreadWorkspaces > 0 ? (
      <span
        className="flex shrink-0 items-center text-warning"
        title={t("changesPartial", { count: changes.unreadWorkspaces })}
        data-testid="summary-changes-partial"
      >
        <AlertTriangleIcon className="size-3" aria-hidden />
        <span className="sr-only">{t("changesPartial", { count: changes.unreadWorkspaces })}</span>
      </span>
    ) : null
  if (totals.files === 0) {
    return (
      <span className="flex items-center gap-1.5 text-muted-foreground">
        {partial}
        {t("changesNone")}
      </span>
    )
  }
  // Files and change records are different counts once a later run touches a
  // file an earlier one did; the line totals add up every record.
  const summary = t("changesSummary", { files: totals.files, changes: totals.changes })
  if (!totals.linesKnown) {
    return (
      <span className="flex items-center gap-1.5 text-muted-foreground" title={t("linesUnknown")}>
        {partial}
        {t("changesFiles", { count: totals.files })}
      </span>
    )
  }
  return (
    <span className="flex items-center gap-1.5 font-mono tabular-nums" title={summary}>
      {partial}
      <span className="font-sans text-muted-foreground" aria-hidden>
        {t("changesFiles", { count: totals.files })}
      </span>
      <span className="text-success" aria-hidden>
        +{totals.insertions.toLocaleString()}
      </span>
      <span className="text-destructive" aria-hidden>
        −{totals.deletions.toLocaleString()}
      </span>
      <span className="sr-only">
        {summary}. {t("linesAdded", { count: totals.insertions })},{" "}
        {t("linesRemoved", { count: totals.deletions })}
      </span>
    </span>
  )
}

function ArtifactStack({ artifacts }: { artifacts: readonly Artifact[] }) {
  if (artifacts.length === 0) return <span className="text-muted-foreground">0</span>
  return (
    <span className="flex items-center gap-1.5">
      <span className="flex" aria-hidden>
        {artifacts.slice(0, ARTIFACT_STACK_LIMIT).map((artifact) => (
          <span
            key={artifact.id}
            className="-ml-1 flex size-5 items-center justify-center rounded-md bg-muted text-muted-foreground ring-2 ring-popover first:ml-0"
          >
            {getArtifactTypeIcon(artifact.type, "size-3")}
          </span>
        ))}
      </span>
      <span className="tabular-nums text-muted-foreground">{artifacts.length}</span>
    </span>
  )
}
