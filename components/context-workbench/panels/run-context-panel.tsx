"use client"

import { memo, useEffect, useMemo, useState } from "react"
import Link from "next/link"
import { useLiveQuery } from "dexie-react-hooks"
import { ActivityIcon, ExternalLinkIcon, ListChecksIcon } from "lucide-react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import type { WorkingSetEntryKind } from "@cognia/agent-config-types/working-set"

import { Surface } from "@/components/surface/surface"
import { RunRetrospectiveView } from "@/components/context-workbench/run-retrospective-view"
import { AgentTraceTreeView } from "@/components/logging/agent-trace-tree"
import { ToolCallView } from "@/components/chat/message-parts/tool-call-view"
import { SubagentTree } from "@/components/chat/message-parts/subagent-tree"
import { PluginExtensionSlot } from "@/components/plugins/plugin-extension-slot"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Empty, EmptyDescription, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Textarea } from "@/components/ui/textarea"
import { queryBySession } from "@/lib/db/agent-traces"
import { listBackgroundTaskRecords } from "@/lib/db/background-tasks"
import { listExecutionRuns } from "@/lib/db/execution-runs"
import { listSessionRunRetrospectives } from "@/lib/db/run-retrospectives"
import { getSession } from "@/lib/db/sessions"
import {
  consumePendingConversationFocus,
  usePendingConversationFocus,
} from "@/lib/chat/conversation-focus"
import { deriveRunRecord, toRunStatus, type RunToolEntry } from "@/lib/chat/run-record"
import { formatTtftMs, measureTtftMs } from "@/lib/chat/run-status"
import { mutateSessionWorkingSet, WorkingSetConflictError } from "@/lib/chat/working-set"
import { generateConfiguredRunRetrospective } from "@/lib/execution/run-retrospective"
import {
  approveRunLearningProposal,
  rejectRunLearningProposal,
  retryRunLearningProposal,
} from "@/lib/execution/run-learning-materializer"
import { useArtifactStore } from "@/stores/artifact/artifact-store"
import {
  useSessionMessages,
  useSessionRunId,
  useSessionRunTiming,
  useSessionStatus,
  useSessionToolTimestamps,
} from "@/stores/chat"
import { cn } from "@/lib/utils"

const ENTRY_KINDS: WorkingSetEntryKind[] = [
  "fact",
  "decision",
  "open-question",
  "resource",
  "subtask",
]

const LiveToolTraceItem = memo(function LiveToolTraceItem({
  entry,
  sessionId,
  focused,
}: {
  entry: RunToolEntry
  sessionId: string
  focused: boolean
}) {
  const slotContext = useMemo(
    () => ({
      toolName: entry.part.type,
      toolState: entry.part.state,
      toolInput: entry.part.input,
      messageId: entry.messageId,
      sessionId,
    }),
    [entry.messageId, entry.part.input, entry.part.state, entry.part.type, sessionId]
  )
  return (
    <div
      data-focused-tool={focused ? "true" : undefined}
      className={cn("rounded-md", focused && "bg-primary/[0.04] ring-1 ring-primary/40")}
    >
      <ToolCallView part={entry.part} defaultOpen={focused} />
      {entry.messageId ? (
        <PluginExtensionSlot
          point="chat.tool-call.actions"
          className="mt-1 flex items-center gap-1 empty:hidden"
          context={slotContext}
        />
      ) : null}
    </div>
  )
})

export interface RunContextPanelProps {
  sessionId: string
}

export function RunContextPanel({ sessionId }: RunContextPanelProps) {
  const t = useTranslations("contextWorkbench.runContext")
  const session = useLiveQuery(() => getSession(sessionId), [sessionId])
  const bundles = useLiveQuery(() => listSessionRunRetrospectives(sessionId), [sessionId], [])
  const runs = useLiveQuery(() => listExecutionRuns({ sessionId, limit: 30 }), [sessionId], [])
  const backgroundTasks = useLiveQuery(
    async () => (await listBackgroundTaskRecords()).filter((task) => task.sessionId === sessionId),
    [sessionId],
    []
  )
  const artifactMap = useArtifactStore((state) => state.artifacts)
  const artifacts = useMemo(
    () => Object.values(artifactMap).filter((artifact) => artifact.sessionId === sessionId),
    [artifactMap, sessionId]
  )
  const [summary, setSummary] = useState("")
  const [kind, setKind] = useState<WorkingSetEntryKind>("fact")
  const [busyProposalId, setBusyProposalId] = useState<string | null>(null)
  const [generating, setGenerating] = useState(false)
  // Scope tab + highlighted span to `sessionId` so switching conversations
  // resets cleanly without leaking stale highlight state across sessions.
  const [viewState, setViewState] = useState<{
    sessionId: string
    tab: "working-set" | "trace" | "review"
    focusedId?: string
  }>({ sessionId, tab: "working-set" })

  const activeTab = viewState.sessionId === sessionId ? viewState.tab : "working-set"
  const focusedSpanId = viewState.sessionId === sessionId ? viewState.focusedId : undefined
  const setActiveTab = (tab: "working-set" | "trace" | "review") =>
    setViewState((prev) => ({
      sessionId,
      tab,
      focusedId: prev.sessionId === sessionId ? prev.focusedId : undefined,
    }))

  const pendingFocus = usePendingConversationFocus(sessionId)
  useEffect(() => {
    if (!pendingFocus) return
    if (pendingFocus.kind === "run-trace" || pendingFocus.kind === "tool-call") {
      const targetId = pendingFocus.kind === "tool-call" ? pendingFocus.callId : pendingFocus.spanId
      // eslint-disable-next-line react-hooks/set-state-in-effect -- one-shot external focus handoff from ConversationFocus
      setViewState({ sessionId, tab: "trace", focusedId: targetId })
      consumePendingConversationFocus(sessionId)
    }
  }, [pendingFocus, sessionId])

  const liveMessages = useSessionMessages(sessionId)
  const liveRunId = useSessionRunId(sessionId)
  const liveTiming = useSessionRunTiming(sessionId)
  const liveStatus = useSessionStatus(sessionId)
  const liveToolTimestamps = useSessionToolTimestamps(sessionId)
  const liveRecord = useMemo(
    () =>
      deriveRunRecord({
        sessionId,
        runId: liveRunId,
        messages: liveMessages,
        runTiming: liveTiming,
        status: toRunStatus(liveStatus),
        toolTimestamps: liveToolTimestamps,
      }),
    [liveMessages, liveRunId, liveStatus, liveTiming, liveToolTimestamps, sessionId]
  )
  const liveTtftMs = measureTtftMs(liveTiming)
  const sessionSpans = useLiveQuery(
    () => (activeTab === "trace" ? queryBySession(sessionId, 200) : Promise.resolve([])),
    [activeTab, sessionId],
    []
  )
  const { latestTraceSpans, resolvedActiveSpanId } = useMemo(() => {
    if (!sessionSpans || sessionSpans.length === 0) {
      return { latestTraceSpans: [], resolvedActiveSpanId: undefined as string | undefined }
    }
    const matchedSpan = focusedSpanId
      ? sessionSpans.find(
          (s) =>
            s.id === focusedSpanId ||
            s.spanId === focusedSpanId ||
            s.metadata?.toolCallId === focusedSpanId
        )
      : undefined
    // Pick the matched span's trace or explicitly the trace with the newest startTime.
    let targetTraceId = matchedSpan?.traceId
    if (!targetTraceId) {
      let newestStart = -Infinity
      for (const span of sessionSpans) {
        if (span.startTime > newestStart) {
          newestStart = span.startTime
          targetTraceId = span.traceId
        }
      }
    }
    if (!targetTraceId) {
      return { latestTraceSpans: [], resolvedActiveSpanId: undefined as string | undefined }
    }
    return {
      latestTraceSpans: sessionSpans.filter((span) => span.traceId === targetTraceId),
      resolvedActiveSpanId: matchedSpan?.id ?? focusedSpanId,
    }
  }, [focusedSpanId, sessionSpans])

  const workingSet = session?.workingSet ?? {
    contractVersion: 1 as const,
    revision: 0,
    entries: [],
    updatedAt: 0,
  }
  const reviewedRunIds = useMemo(
    () => new Set(bundles.map((bundle) => bundle.retrospective.runId)),
    [bundles]
  )
  const terminalRun = runs.find(
    (run) =>
      ["completed", "failed", "cancelled"].includes(run.status) && !reviewedRunIds.has(run.id)
  )
  const pendingCount = bundles.reduce(
    (count, bundle) =>
      count + bundle.proposals.filter((proposal) => proposal.status === "pending").length,
    0
  )

  const mutate = async (
    action: { type: "upsert" } | { type: "resolve" | "remove"; entryId: string }
  ) => {
    try {
      if (action.type === "upsert") {
        const value = summary.trim()
        if (!value) return
        await mutateSessionWorkingSet({
          sessionId,
          expectedRevision: workingSet.revision,
          action: "upsert",
          entry: { kind, summary: value, origin: "user", refs: [] },
        })
        setSummary("")
      } else {
        await mutateSessionWorkingSet({
          sessionId,
          expectedRevision: workingSet.revision,
          action: action.type,
          entryId: action.entryId,
        })
      }
    } catch (error) {
      toast.error(
        error instanceof WorkingSetConflictError
          ? t("workingSet.revisionConflict")
          : error instanceof Error
            ? error.message
            : String(error)
      )
    }
  }

  const proposalAction = async (proposalId: string, action: "approve" | "reject" | "retry") => {
    setBusyProposalId(proposalId)
    try {
      if (action === "approve") await approveRunLearningProposal(proposalId)
      else if (action === "retry") await retryRunLearningProposal(proposalId)
      else await rejectRunLearningProposal(proposalId)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    } finally {
      setBusyProposalId(null)
    }
  }

  return (
    <Tabs
      value={activeTab}
      onValueChange={(value) => setActiveTab(value as "working-set" | "trace" | "review")}
      className="flex h-full flex-col"
      data-testid="run-context-panel"
    >
      <div className="border-b p-3">
        <TabsList className="w-full">
          <TabsTrigger value="working-set" className="flex-1">
            {t("tabs.workingSet")}
          </TabsTrigger>
          <TabsTrigger value="trace" className="flex-1" data-testid="run-context-tab-trace">
            {t("tabs.trace")}
            {liveRecord.counts.tools > 0 ? (
              <Badge variant="secondary" className="ml-1">
                {liveRecord.counts.tools}
              </Badge>
            ) : null}
          </TabsTrigger>
          <TabsTrigger value="review" className="flex-1">
            {t("tabs.review")}
            {pendingCount > 0 ? <Badge className="ml-1">{pendingCount}</Badge> : null}
          </TabsTrigger>
        </TabsList>
      </div>

      <TabsContent value="working-set" className="min-h-0 flex-1 overflow-hidden">
        <ScrollArea className="h-full">
          <div className="space-y-3 p-3">
            <div>
              <h3 className="text-sm font-medium">{t("workingSet.title")}</h3>
              <p className="text-xs text-muted-foreground">{t("workingSet.description")}</p>
            </div>
            <Surface className="space-y-2 rounded-lg border border-transparent bg-muted/50 p-3">
              <Textarea
                value={summary}
                maxLength={512}
                rows={3}
                aria-label={t("workingSet.summaryLabel")}
                placeholder={t("workingSet.summaryPlaceholder")}
                onChange={(event) => setSummary(event.target.value)}
              />
              <div className="flex gap-2">
                <Select
                  value={kind}
                  onValueChange={(value) => setKind(value as WorkingSetEntryKind)}
                >
                  <SelectTrigger className="flex-1" aria-label={t("workingSet.kindLabel")}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {ENTRY_KINDS.map((entryKind) => (
                      <SelectItem key={entryKind} value={entryKind}>
                        {t(`workingSet.kinds.${entryKind}`)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Button
                  type="button"
                  disabled={!summary.trim()}
                  onClick={() => void mutate({ type: "upsert" })}
                >
                  {t("workingSet.add")}
                </Button>
              </div>
            </Surface>

            {workingSet.entries.length === 0 ? (
              <Empty className="min-h-48 border">
                <EmptyMedia variant="icon">
                  <ListChecksIcon />
                </EmptyMedia>
                <EmptyTitle className="text-base">{t("workingSet.emptyTitle")}</EmptyTitle>
                <EmptyDescription>{t("workingSet.emptyDescription")}</EmptyDescription>
              </Empty>
            ) : (
              workingSet.entries.map((entry) => (
                <Surface
                  as="article"
                  key={entry.id}
                  className="space-y-2 rounded-lg border border-transparent bg-muted/50 p-3"
                >
                  <div className="flex items-start justify-between gap-2">
                    <p className="text-sm">{entry.summary}</p>
                    <Badge variant="outline">{t(`workingSet.${entry.status}`)}</Badge>
                  </div>
                  <p className="text-[11px] text-muted-foreground">
                    {t(`workingSet.kinds.${entry.kind}`)}
                  </p>
                  <div className="flex gap-2">
                    {entry.status === "active" ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => void mutate({ type: "resolve", entryId: entry.id })}
                      >
                        {t("workingSet.resolve")}
                      </Button>
                    ) : null}
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => void mutate({ type: "remove", entryId: entry.id })}
                    >
                      {t("workingSet.remove")}
                    </Button>
                  </div>
                </Surface>
              ))
            )}

            <Surface
              as="section"
              className="space-y-2 rounded-lg border border-transparent bg-muted/50 p-3"
            >
              <h4 className="text-sm font-medium">{t("workingSet.projectionTitle")}</h4>
              <p className="text-xs text-muted-foreground">
                {t("workingSet.projectionDescription")}
              </p>
              <div className="flex flex-wrap gap-1.5">
                {runs
                  .filter((run) => !["completed", "failed", "cancelled"].includes(run.status))
                  .map((run) => (
                    <Badge key={run.id} variant="outline">
                      {t("workingSet.projection.run", {
                        kind: t(`workingSet.runKinds.${run.kind}`),
                        status: t(`workingSet.runStatuses.${run.status}`),
                      })}
                    </Badge>
                  ))}
                {backgroundTasks.map((task) => (
                  <Badge key={task.runId} variant="outline">
                    {t("workingSet.projection.backgroundTask", {
                      id: task.subagentId,
                      status: t(`workingSet.backgroundTaskStatuses.${task.status}`),
                    })}
                  </Badge>
                ))}
                {session?.executionContext?.taskWorkspace ? (
                  <Badge variant="outline">
                    {t("workingSet.projection.taskWorkspace", {
                      id: session.executionContext.taskWorkspace.taskId,
                    })}
                  </Badge>
                ) : null}
                {artifacts.map((artifact) => (
                  <Badge key={artifact.id} variant="outline">
                    {t("workingSet.projection.artifact", { title: artifact.title })}
                  </Badge>
                ))}
              </div>
            </Surface>
          </div>
        </ScrollArea>
      </TabsContent>

      <TabsContent value="trace" className="min-h-0 flex-1 overflow-hidden">
        <ScrollArea className="h-full">
          <div className="space-y-3 p-3" data-testid="run-context-trace-panel">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <h3 className="text-sm font-medium">{t("trace.title")}</h3>
                <p className="text-xs text-muted-foreground">{t("trace.description")}</p>
              </div>
              <Button variant="ghost" size="xs" asChild className="shrink-0 gap-1 text-xs">
                <Link href="/logging">
                  <span>{t("trace.openLogs")}</span>
                  <ExternalLinkIcon className="size-3" aria-hidden />
                </Link>
              </Button>
            </div>

            {liveRecord.counts.tools > 0 || liveTtftMs != null ? (
              <div
                className="flex flex-wrap items-center gap-1.5"
                data-testid="run-context-trace-metrics"
              >
                {liveRecord.counts.tools > 0 ? (
                  <Badge variant="outline" className="font-mono text-[11px]">
                    {t("trace.tools")}: {liveRecord.counts.tools}
                  </Badge>
                ) : null}
                {liveTtftMs != null ? (
                  <Badge variant="outline" className="font-mono text-[11px]">
                    {t("trace.ttft")}: {formatTtftMs(liveTtftMs)}
                  </Badge>
                ) : null}
              </div>
            ) : null}

            {liveRecord.tools.length === 0 &&
            liveRecord.subagentParts.length === 0 &&
            latestTraceSpans.length === 0 ? (
              <Empty className="min-h-48 border">
                <EmptyMedia variant="icon">
                  <ActivityIcon />
                </EmptyMedia>
                <EmptyTitle className="text-base">{t("trace.emptyTitle")}</EmptyTitle>
                <EmptyDescription>{t("trace.emptyDescription")}</EmptyDescription>
              </Empty>
            ) : (
              <>
                {liveRecord.tools.length > 0 ? (
                  <Surface as="section" className="space-y-2 rounded-lg border bg-muted/35 p-3">
                    <h4 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                      {t("trace.liveTools")}
                    </h4>
                    <div className="flex flex-col gap-1.5">
                      {liveRecord.tools.map((entry) => (
                        <LiveToolTraceItem
                          key={entry.id}
                          entry={entry}
                          sessionId={sessionId}
                          focused={focusedSpanId === entry.id}
                        />
                      ))}
                    </div>
                  </Surface>
                ) : null}

                {liveRecord.subagentParts.length > 0 ? (
                  <Surface as="section" className="space-y-2 rounded-lg border bg-muted/35 p-3">
                    <h4 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                      {t("trace.subagents")}
                    </h4>
                    <SubagentTree parts={liveRecord.subagentParts as never} mode="standard" />
                  </Surface>
                ) : null}

                {latestTraceSpans.length > 0 ? (
                  <Surface as="section" className="space-y-2 rounded-lg border bg-muted/35 p-3">
                    <h4 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                      {t("trace.spans")}
                    </h4>
                    <AgentTraceTreeView
                      spans={latestTraceSpans}
                      activeSpanId={resolvedActiveSpanId}
                    />
                  </Surface>
                ) : null}
              </>
            )}
          </div>
        </ScrollArea>
      </TabsContent>

      <TabsContent value="review" className="min-h-0 flex-1 overflow-auto">
        <RunRetrospectiveView
          bundles={bundles}
          canGenerate={Boolean(terminalRun) && !generating}
          busyProposalId={busyProposalId}
          onGenerate={
            terminalRun
              ? () => {
                  setGenerating(true)
                  void generateConfiguredRunRetrospective(terminalRun.id)
                    .catch((error) =>
                      toast.error(error instanceof Error ? error.message : String(error))
                    )
                    .finally(() => setGenerating(false))
                }
              : undefined
          }
          onApprove={(id) => void proposalAction(id, "approve")}
          onReject={(id) => void proposalAction(id, "reject")}
          onRetry={(id) => void proposalAction(id, "retry")}
        />
      </TabsContent>
    </Tabs>
  )
}
