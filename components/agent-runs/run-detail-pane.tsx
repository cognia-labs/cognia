"use client"

/**
 * The cockpit's detail pane: Overview, Activity, Changes, Tests, Artifacts,
 * Approvals for one run.
 *
 * Everything it renders comes from the run journal, so the same pane works for
 * a chat turn, a workflow, a delegation and a background job without knowing
 * anything about the engine behind them.
 *
 * Control buttons are rendered from `allowedActions` on the live snapshot, via
 * `useRunControlActions`. The pane never decides for itself what a kind can do
 * — those rules live in `run-reducer.ts` and a second copy here would drift.
 *
 * Note for the harness work (`docs/plans/2026-08-21-codex-open-harness-adoption.md`
 * WP4): this is the surface that plan generalizes from `components/chat/run-panel.tsx`.
 * When WP4 lands, this pane should CONSUME that component rather than keep a
 * second implementation of the same sections.
 */

import { useCallback, useRef, useState } from "react"
import { useFormatter, useNow, useTranslations } from "next-intl"
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  ChevronRightIcon,
  CircleHelpIcon,
  FileIcon,
  XCircleIcon,
} from "lucide-react"

import { Badge } from "@/components/ui/badge"
import Link from "next/link"
import { buildSessionHref } from "@/lib/chat/message-permalink"
import { perfDashboardHref } from "@/lib/perf/dashboard-url"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { InspectRow } from "@/components/scheduler/details/_shared/inspect-row"
import { RunImOrigin, useRunImOrigin } from "@/components/execution/run-im-origin"
import { formatDuration } from "@/lib/scheduler/format-utils"
import { cn } from "@/lib/utils"
import type { DecisionTone } from "@/components/shared/decision-dialog-shell"
import { DecisionDeck } from "./decision-deck"
import { RunDock } from "./run-dock"
import { isSquadRun, RunCoordinationTab } from "./run-coordination-tab"
import { ManagedDesktopResults } from "./managed-desktop-results"
import { PeerRequestDetail } from "./peer-request-detail"
import { SandboxRunReceipts } from "@/components/agent/external-agent/sandbox-run-receipt"
import { RunOperationsTab } from "./run-operations-tab"
import { RunNotificationsTab } from "./run-notifications-tab"
import { useExecutionRunDetail } from "@/hooks/agent-runs/use-execution-run-detail"
import { useHostProfile } from "@/hooks/use-host-profile"
import {
  changeKindLabelKey,
  changesAreComplete,
  countedChanges,
  unlistedChangesState,
} from "@/lib/execution/run-detail-model"
import { remoteSessionChangesHref } from "@/lib/companion/remote-session-link"
import { runKindLabelKey } from "@/lib/execution/cockpit-model"
import { safeStableActivityId } from "@/lib/execution/run-activity"
import { dispatchInterruptApproval } from "@/lib/execution/run-control-dispatch"
import type { RunControlActions, RunControlOutcome } from "@/hooks/agent-runs/use-agent-run-actions"
import { mapExecutionStatus, type UnifiedExecutionRow } from "@/lib/execution/monitor-model"
import {
  fusionApprovalRunIdOf,
  type DeliveryDecisionAnswer,
  type ExecutionRunInterrupt,
  type RunControlAction,
  type RunVerificationConclusion,
  type SquadReviewDecision,
} from "@cognia/plugin-contract/types/execution/run"
import { interruptTitleOf } from "./interrupt-title"
import { RunMasthead } from "./run-masthead"
import { SquadReviewForm, isRenderableSquadReview } from "./squad-review-form"
import {
  DeliveryDecisionForm,
  isPendingDeliveryDecision,
  type DeliveryDecisionFormInterrupt,
} from "./delivery-decision-form"
import { DelegateReviewPane, isFusionApprovalInterrupt } from "./delegate-review-pane"
import { useAcknowledgeRun } from "@/hooks/use-acknowledge-run"
import { executionRunWorkKey } from "@/lib/island/work-keys"
import { DiffViewer } from "@/components/source-control/diff-viewer"
import type { BotWorkspaceSnapshot } from "@/lib/plugin/workspace/bot-run"

/** Verbs that steer the run itself. Answering what it asks is the dock's (`run-dock.tsx`). */
const CONTROL_ORDER: readonly RunControlAction[] = ["pause", "resume", "retry", "stop"]

const CONCLUSION_ICON: Record<RunVerificationConclusion, typeof CheckCircle2Icon> = {
  passed: CheckCircle2Icon,
  failed: XCircleIcon,
  inconclusive: CircleHelpIcon,
}

const CONCLUSION_CLASS: Record<RunVerificationConclusion, string> = {
  passed: "text-emerald-600 dark:text-emerald-400",
  failed: "text-red-600 dark:text-red-400",
  // Deliberately amber, not green: output that could not be parsed is a
  // question, and colouring it like a pass is exactly the silent green the
  // verification projection exists to avoid.
  inconclusive: "text-amber-600 dark:text-amber-400",
}

export interface RunDetailPaneProps {
  row: UnifiedExecutionRow
  actions: RunControlActions
}

export function RunDetailPane({ row, actions }: RunDetailPaneProps) {
  const format = useFormatter()
  const now = useNow({ updateInterval: 60_000 })
  const t = useTranslations("agentRuns")
  const hostProfile = useHostProfile()
  const { run, detail, interrupts, journalAvailable, isLoading, botResult, botCost } =
    useExecutionRunDetail(row.runId)
  const [outcome, setOutcome] = useState<RunControlOutcome | null>(null)
  const [lastAction, setLastAction] = useState<RunControlAction | null>(null)
  const [steerText, setSteerText] = useState("")
  // Folded for the questions it was folded for; another one opens it again.
  const [foldedFor, setFoldedFor] = useState<string>()
  const dock = useRef<HTMLDivElement>(null)
  const toQuestion = useCallback(() => {
    setFoldedFor(undefined)
    dock.current?.focus()
  }, [])
  const [busyChildRunIds, setBusyChildRunIds] = useState<ReadonlySet<string>>(() => new Set())
  const controlRow = run?.latestSnapshot
    ? { ...row, allowedActions: run.latestSnapshot.allowedActions }
    : row

  useAcknowledgeRun(run ? executionRunWorkKey(run) : null, run?.endedAt)

  const busy = actions.pendingRowId === row.rowId
  const duration = row.endedAt ? formatDuration(row.endedAt - row.startedAt) : undefined
  // Null for every run started on the desktop, which is what gates the row.
  const imOrigin = useRunImOrigin(row.runId)
  // Only a Squad run has consensus and delegations to show.
  const squadRun = isSquadRun(row)

  const ownRunId = run?.id ?? row.runId
  const pendingSnapshotId = run?.latestSnapshot?.pendingInterrupt?.id
  const isOwnInterrupt = (interrupt: Pick<ExecutionRunInterrupt, "runId">) =>
    !interrupt.runId || !ownRunId || interrupt.runId === ownRunId
  const matchesPendingInterrupt = (interrupt: Pick<ExecutionRunInterrupt, "id" | "runId">) =>
    Boolean(
      pendingSnapshotId &&
      isOwnInterrupt(interrupt) &&
      (interrupt.id === pendingSnapshotId ||
        safeStableActivityId(interrupt.id) === pendingSnapshotId)
    )
  const pendingOwnInterrupt = interrupts.find(
    (interrupt) => interrupt.status === "pending" && matchesPendingInterrupt(interrupt)
  )

  const dispatch = async (
    action: RunControlAction,
    steerMessage?: string,
    reviewDecision?: SquadReviewDecision,
    deliveryAnswer?: DeliveryDecisionAnswer
  ) => {
    const result = await actions.dispatch(controlRow, action, {
      ...(steerMessage ? { steerMessage } : {}),
      ...(reviewDecision ? { reviewDecision } : {}),
      ...(deliveryAnswer ? { deliveryAnswer } : {}),
      ...((action === "approve" || action === "deny") &&
      pendingOwnInterrupt &&
      pendingOwnInterrupt.id !== pendingSnapshotId
        ? { interruptId: pendingOwnInterrupt.id }
        : {}),
      ...((action === "approve" || action === "deny") && run ? { reviewedRun: run } : {}),
    })
    setLastAction(action)
    setOutcome(result)
    // A steer that was not accepted leaves the text in the box: the message is
    // still the user's and clearing it would drop what they typed.
    if (result.accepted && action === "steer") setSteerText("")
  }

  const dispatchChildApproval = async (
    interrupt: ExecutionRunInterrupt,
    action: "approve" | "deny"
  ) => {
    setBusyChildRunIds((current) => {
      const next = new Set(current)
      next.add(interrupt.runId)
      return next
    })
    try {
      const result = await dispatchInterruptApproval({
        runId: interrupt.runId,
        interruptId: interrupt.id,
        action,
        surface: "cockpit",
        hostProfile,
      })
      setLastAction(action)
      setOutcome(result)
    } finally {
      setBusyChildRunIds((current) => {
        if (!current.has(interrupt.runId)) return current
        const next = new Set(current)
        next.delete(interrupt.runId)
        return next
      })
    }
  }

  // The Squad review waiting on a person, if the pending interrupt is one.
  // Its typed form replaces the bare Approve / Deny buttons: the gate refuses
  // an approve that does not say how much budget, which teammates or which
  // host, so offering the bare verb would be offering a refusal.
  const pendingReview = interrupts.find(
    (interrupt) =>
      interrupt.status === "pending" &&
      matchesPendingInterrupt(interrupt) &&
      isRenderableSquadReview(interrupt)
  )
  // A delivery decision (ADR-0264 §4) is answered approve, revise with what
  // should change, or reject; its form replaces the bare verbs, which could
  // not say "revise".
  const pendingDeliveryDecision = interrupts.find(
    (interrupt): interrupt is ExecutionRunInterrupt & DeliveryDecisionFormInterrupt =>
      isPendingDeliveryDecision(interrupt) && matchesPendingInterrupt(interrupt)
  )
  const pendingBotApproval = interrupts.find(
    (interrupt) =>
      interrupt.type === "bot_approval" &&
      interrupt.status === "pending" &&
      matchesPendingInterrupt(interrupt)
  )
  // A request one Bot or Squad makes of another (ADR-0278). The bare verbs
  // above answer it; what is asked has to be readable before that.
  const pendingPeerRequest = interrupts.find(
    (interrupt) =>
      interrupt.type === "delegation_approval" &&
      interrupt.status === "pending" &&
      matchesPendingInterrupt(interrupt)
  )
  // Child `agent-turn` tool approvals parked under a Bot run: answered directly
  // against `interrupt.runId` (never `botRunId`, whose control handler is a no-op).
  const pendingChildToolApprovals = interrupts.filter(
    (interrupt) =>
      interrupt.type === "tool_approval" &&
      interrupt.status === "pending" &&
      Boolean(interrupt.runId && ownRunId && interrupt.runId !== ownRunId)
  )
  // A Router + Fusion delegate run parked on a person (ADR-0188). Like the
  // Squad review above, its decision is typed — what is approved is a digest
  // over paths and a revision — so `DelegateReviewPane` owns approve / deny
  // and the bare verbs are hidden.
  const pendingFusionApproval = interrupts.find(
    (interrupt) =>
      isFusionApprovalInterrupt(interrupt) &&
      interrupt.status === "pending" &&
      matchesPendingInterrupt(interrupt)
  )
  // The fusion run whose delegate review this pane shows. A `fusion` row IS
  // one. A workflow or Squad run carries one when a delegate step parked its
  // approval on it (ADR-0188): the pending one while it waits, otherwise the
  // newest it ever raised, whose record stays reviewable.
  const carriedFusionApproval =
    row.kind === "fusion"
      ? undefined
      : (pendingFusionApproval ?? interrupts.filter(isFusionApprovalInterrupt).at(-1))
  const delegateReviewRunId =
    row.kind === "fusion"
      ? row.runId
      : carriedFusionApproval
        ? fusionApprovalRunIdOf(carriedFusionApproval)
        : undefined
  const botEvidence = botDetailRecord(botResult?.output) ?? pendingBotApproval?.approvalDetail
  const botSnapshot = botSnapshotFrom(botEvidence)
  const botTests = botTestsFrom(botEvidence)
  const botPaths = new Set(botSnapshot?.files?.map((file) => file.path))
  const journalChanges = detail.changes.filter((change) => !botPaths.has(change.path))
  const changeCount = journalChanges.length + (botSnapshot?.files?.length ?? 0)
  const hasRawBotDiff = typeof botSnapshot?.diff === "string" && Boolean(botSnapshot.diff.trim())
  const snapshotError =
    typeof botEvidence?.snapshotError === "string" ? botEvidence.snapshotError : undefined
  const status = run ? mapExecutionStatus(run.status) : row.status
  const runSettled = status === "done" || status === "error" || status === "cancelled"
  // A Bot's own snapshot is a complete answer: it lists every file, or none.
  const unlistedChanges = botSnapshot
    ? "none"
    : unlistedChangesState(detail.changeSummary, runSettled)
  // The conversation's Changes tab reads the Host's patch set, which a paired
  // device may ask for file by file; on the Host itself the names are above.
  const paired = hostProfile === "mobile-companion" || hostProfile === "cloud-companion"
  const changesSessionId = paired ? (run?.sessionId ?? row.sessionId) : undefined

  // The bare verbs, for a question no form of its own answers. A Bot run's own
  // approve handler is a no-op, so without its approval there is none to offer;
  // a Router + Fusion approval is answered in its review.
  const verbs = (["deny", "approve"] as const).filter((action) => actions.can(controlRow, action))
  const answer = (
    offered: readonly ("approve" | "deny")[],
    disabled: boolean,
    onAnswer: (action: "approve" | "deny") => void
  ) =>
    offered.map((action) => (
      <Button
        key={action}
        size="sm"
        variant={action === "deny" ? "ghost" : "default"}
        className={cn(action === "deny" && "text-destructive hover:text-destructive")}
        disabled={disabled}
        onClick={() => onAnswer(action)}
      >
        {t(`actions.${action}`)}
      </Button>
    ))
  const ownAnswer = answer(verbs, busy, (action) => void dispatch(action))
  const bareQuestion =
    verbs.length > 0 &&
    row.kind !== "bot" &&
    !pendingReview &&
    !pendingDeliveryDecision &&
    !pendingPeerRequest &&
    !pendingBotApproval &&
    !pendingFusionApproval
  // A device that never received the question knows only what the snapshot says.
  const bareTitle = pendingOwnInterrupt
    ? interruptTitleOf(pendingOwnInterrupt, t)
    : (run?.latestSnapshot?.pendingInterrupt?.title ?? t("dock.question"))
  const questions: { id: string; title: string; content: React.ReactNode }[] = [
    ...(pendingReview?.reviewKind
      ? [
          {
            id: pendingReview.id,
            title: interruptTitleOf(pendingReview, t),
            content: (
              <SquadReviewForm
                interrupt={pendingReview}
                busy={busy}
                onDecide={(action, decision) => void dispatch(action, undefined, decision)}
              />
            ),
          },
        ]
      : []),
    ...(pendingDeliveryDecision
      ? [
          {
            id: pendingDeliveryDecision.id,
            title: t(
              `deliveryDecision.kinds.${pendingDeliveryDecision.deliveryDecision.kind}.title`
            ),
            content: (
              <DeliveryDecisionForm
                interrupt={pendingDeliveryDecision}
                busy={busy}
                embedded
                onDecide={(action, given) => void dispatch(action, undefined, undefined, given)}
              />
            ),
          },
        ]
      : []),
    ...(pendingPeerRequest
      ? [
          {
            id: pendingPeerRequest.id,
            title: pendingPeerRequest.title,
            content: (
              <DecisionDeck
                title={pendingPeerRequest.title}
                description={t("peerRequest.title")}
                actions={ownAnswer}
                data-testid="peer-request-approval"
              >
                <PeerRequestDetail
                  message={pendingPeerRequest.approvalMessage}
                  detail={pendingPeerRequest.approvalDetail}
                />
              </DecisionDeck>
            ),
          },
        ]
      : []),
    ...(pendingBotApproval
      ? [
          {
            id: pendingBotApproval.id,
            title: pendingBotApproval.title,
            content: (
              <DecisionDeck
                title={pendingBotApproval.title}
                description={t(
                  pendingBotApproval.approvalDetail?.externalAgent
                    ? "botApproval.commandTitle"
                    : "botApproval.title"
                )}
                {...(pendingBotApproval.approvalRisk
                  ? {
                      badge: {
                        label: t(`botApproval.risk.${pendingBotApproval.approvalRisk}`),
                        tone: BOT_RISK_TONES[pendingBotApproval.approvalRisk],
                      },
                    }
                  : {})}
                {...(pendingBotApproval.approvalDetail ? { actions: ownAnswer } : {})}
                data-testid="bot-approval"
              >
                {pendingBotApproval.approvalDetail ? (
                  <BotApprovalDetail detail={pendingBotApproval.approvalDetail} />
                ) : (
                  <p role="status" className="text-sm text-muted-foreground">
                    {t("botApproval.detailUnavailable")}
                  </p>
                )}
              </DecisionDeck>
            ),
          },
        ]
      : []),
    ...(bareQuestion
      ? [
          {
            id: pendingOwnInterrupt?.id ?? pendingSnapshotId ?? "own",
            title: bareTitle,
            content: (
              <DecisionDeck
                title={bareTitle}
                {...(pendingOwnInterrupt?.toolName
                  ? { badge: { label: pendingOwnInterrupt.toolName } }
                  : {})}
                actions={ownAnswer}
                data-testid="run-question"
              />
            ),
          },
        ]
      : []),
    ...pendingChildToolApprovals.map((interrupt) => ({
      id: interrupt.id,
      title: interruptTitleOf(interrupt, t),
      content: (
        <DecisionDeck
          title={interruptTitleOf(interrupt, t)}
          {...(interrupt.toolName ? { badge: { label: interrupt.toolName } } : {})}
          actions={answer(
            ["deny", "approve"],
            busyChildRunIds.has(interrupt.runId),
            (action) => void dispatchChildApproval(interrupt, action)
          )}
          data-testid={`child-tool-approval-${interrupt.id}`}
        />
      ),
    })),
  ]
  const said =
    outcome &&
    (outcome.accepted
      ? Boolean(outcome.retryRunId) || lastAction === "steer"
      : outcome.reason !== undefined)
  const asked = questions.map(({ id }) => id).join("\n")

  return (
    <div className="flex min-h-full flex-col gap-3 pt-3">
      <RunMasthead
        row={row}
        links={[
          ...((run?.sessionId ?? row.sessionId)
            ? [
                {
                  href: `/${buildSessionHref((run?.sessionId ?? row.sessionId)!)}`,
                  label: t("actions.openConversation"),
                },
              ]
            : []),
          ...(row.runId
            ? [
                {
                  href: perfDashboardHref({ tab: "captures", runId: row.runId }),
                  label: t("actions.performanceEvidence"),
                },
              ]
            : []),
        ]}
        controls={
          <ControlBar
            row={controlRow}
            actions={actions}
            busy={busy}
            onDispatch={(action) => void dispatch(action)}
          />
        }
      />

      {/* A Router + Fusion run (`kind: "fusion"`), or a workflow / Squad run
          one of whose delegate steps raised its approval here. The pane
          renders nothing unless the run is a delegation and Router + Fusion
          is switched on — it reads that behind the gate — so every other run
          keeps this pane exactly as it was. */}
      {delegateReviewRunId && (
        <DelegateReviewPane
          runId={delegateReviewRunId}
          interrupt={pendingFusionApproval ?? null}
          busy={busy}
          onDecide={(action) => void dispatch(action)}
        />
      )}

      <Tabs defaultValue="overview" className="min-h-0 pb-4">
        {/* Seven or more tabs: on a phone the strip scrolls, not the page. */}
        <TabsList
          variant="line"
          // Stays in reach while a long tab is read; the pane's own padding is
          // undone so its rule runs edge to edge.
          className="sticky top-0 z-10 -mx-4 h-9 w-auto max-w-none justify-start overflow-x-auto overflow-y-hidden border-b bg-background px-4 [&>[data-slot=tabs-trigger]]:flex-none [&>[data-slot=tabs-trigger]]:px-2.5"
        >
          <TabsTrigger value="overview">{t("tabs.overview")}</TabsTrigger>
          {/*
            Only a Squad run has coordination. Offering the tab on a direct-chat
            or workflow run would be a permanently empty section rather than a
            capability.
          */}
          {squadRun ? (
            <TabsTrigger value="coordination">{t("tabs.coordination")}</TabsTrigger>
          ) : null}
          <TabsTrigger value="activity">
            {t("tabs.activity")}
            <SectionCount value={detail.activities.length} />
          </TabsTrigger>
          <TabsTrigger value="changes">
            {t("tabs.changes")}
            <SectionCount value={changeCount} />
          </TabsTrigger>
          <TabsTrigger value="tests">
            {t("tabs.tests")}
            <SectionCount value={detail.verifications.length + botTests.length} />
          </TabsTrigger>
          <TabsTrigger value="artifacts">
            {t("tabs.artifacts")}
            <SectionCount value={detail.artifacts.length + (botResult ? 1 : 0)} />
          </TabsTrigger>
          <TabsTrigger value="approvals">
            {t("tabs.approvals")}
            <SectionCount value={interrupts.length} />
          </TabsTrigger>
          {/* External notification deliveries for this run — the V2 ledger.
              Always offered: any run kind can fan out to a configured target. */}
          <TabsTrigger value="notifications">{t("tabs.notifications")}</TabsTrigger>
          {squadRun ? <TabsTrigger value="operations">{t("tabs.operations")}</TabsTrigger> : null}
        </TabsList>

        {squadRun ? (
          <>
            <TabsContent value="coordination" className="pt-2">
              <RunCoordinationTab row={row} interrupts={interrupts} onAttend={toQuestion} />
            </TabsContent>
            {/* The durable-operations half of the retired workspace's
                operations tab (ADR-0140): every durable control a running
                Squad has. */}
            <TabsContent value="operations" className="pt-2">
              <RunOperationsTab row={row} />
            </TabsContent>
          </>
        ) : null}

        <TabsContent value="overview" className="max-w-3xl pt-2">
          <InspectRow label={t("detail.kind")} value={t(`kind.${runKindLabelKey(row)}`)} />
          <InspectRow label={t("detail.status")} value={t(`status.${row.status}`)} />
          <InspectRow
            label={t("detail.started")}
            value={format.relativeTime(new Date(row.startedAt), now)}
          />
          {row.endedAt !== undefined && (
            <InspectRow
              label={t("detail.finished")}
              value={`${format.relativeTime(new Date(row.endedAt), now)} (${duration})`}
            />
          )}
          {row.progressRatio !== undefined && (
            <InspectRow
              label={t("detail.progress")}
              value={`${Math.round(row.progressRatio * 100)}%`}
            />
          )}
          {run?.latestSnapshot?.waitingReason && (
            <InspectRow
              label={t("detail.waitingReason")}
              value={waitingReasonLabel(t, run.latestSnapshot.waitingReason)}
            />
          )}
          {row.error && <InspectRow label={t("detail.error")} value={row.error} />}
          {/* A Bot run's ledger: what it spent, and how many calls could not
              be priced (those are left out of the figure, not counted as 0). */}
          {botCost && (
            <InspectRow
              label={t("detail.modelCost")}
              value={
                <span className="flex flex-col gap-0.5" data-testid="run-bot-cost">
                  <span>
                    {t("detail.modelCostValue", {
                      amount: format.number(botCost.spentUsd, {
                        style: "currency",
                        currency: "USD",
                        maximumFractionDigits: 4,
                      }),
                      count: botCost.invocations,
                    })}
                  </span>
                  {botCost.unpricedInvocations > 0 && (
                    <span className="text-amber-700 dark:text-amber-400">
                      {t("detail.modelCostUnpriced", { count: botCost.unpricedInvocations })}
                    </span>
                  )}
                </span>
              }
            />
          )}
          {/* Only for a run a chat handed over. `RunImOrigin` renders nothing
              otherwise, so the row is gated on the same lookup rather than on
              a guess about the run kind. */}
          {imOrigin && (
            <InspectRow label={t("detail.imOrigin")} value={<RunImOrigin runId={row.runId} />} />
          )}
          {row.source !== "journal" && !controlRow.allowedActions && (
            <p className="pt-2 text-xs text-muted-foreground">{t("detail.notJournalled")}</p>
          )}
          <SandboxRunReceipts runId={row.runId} />
          <ManagedDesktopResults runId={row.runId} taskId={row.taskId} />
        </TabsContent>

        <TabsContent value="activity" className="pt-2">
          <Unavailable
            when={!journalAvailable && !isLoading}
            label={t("detail.journalUnavailable")}
          >
            <EmptyOr
              empty={detail.activities.length === 0}
              label={isLoading ? t("detail.loading") : t("detail.noActivity")}
            >
              <ul className="space-y-1">
                {detail.activities.map((activity) => (
                  <li
                    key={activity.id}
                    className="flex items-center gap-2 rounded border px-2 py-1 text-xs"
                  >
                    <Badge variant="outline" className="shrink-0 text-[10px]">
                      {t(`activityCategory.${activity.category}`)}
                    </Badge>
                    <span className="min-w-0 flex-1 truncate">{activity.label}</span>
                    <span className="shrink-0 text-muted-foreground">
                      {t(`activityStatus.${activity.status}`)}
                    </span>
                  </li>
                ))}
              </ul>
              {detail.omittedActivityCount > 0 && (
                <p className="pt-2 text-xs text-muted-foreground">
                  {t("detail.activityOmitted", { count: detail.omittedActivityCount })}
                </p>
              )}
            </EmptyOr>
          </Unavailable>
        </TabsContent>

        <TabsContent value="changes" className="pt-2">
          <Unavailable
            when={!journalAvailable && !isLoading && !botSnapshot && !snapshotError}
            label={t("detail.journalUnavailable")}
          >
            {!changesAreComplete(detail.changeSummary) && (
              <p className="mb-2 flex items-center gap-1.5 rounded-md border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-xs text-amber-700 dark:text-amber-400">
                <AlertTriangleIcon className="size-3.5 shrink-0" />
                {t("detail.changesIncomplete")}
              </p>
            )}
            {snapshotError && (
              <p role="status" className="mb-2 text-xs text-amber-700 dark:text-amber-400">
                {t("detail.changesIncomplete")} {snapshotError}
              </p>
            )}
            {changeCount === 0 && !hasRawBotDiff && !snapshotError ? (
              isLoading ? (
                <p className="py-4 text-center text-xs text-muted-foreground">
                  {t("detail.loading")}
                </p>
              ) : unlistedChanges === "counted" ? (
                <div className="space-y-2 py-2 text-xs" data-testid="run-changes-counted">
                  <div className="flex flex-wrap gap-1.5">
                    {countedChanges(detail.changeSummary).map(({ kind, times }) => (
                      <Badge key={kind} variant="outline">
                        {t("detail.changeTimes", { kind: t(`changeKind.${kind}`), count: times })}
                      </Badge>
                    ))}
                  </div>
                  <p>{t("detail.changesUnnamed")}</p>
                  {changesSessionId && (
                    <Button asChild size="sm" variant="outline">
                      <Link href={remoteSessionChangesHref(changesSessionId, run?.id ?? row.runId)}>
                        {t("detail.changesInConversation")}
                        <ChevronRightIcon className="size-3.5" aria-hidden="true" />
                      </Link>
                    </Button>
                  )}
                </div>
              ) : (
                <p
                  className="py-4 text-center text-xs text-muted-foreground"
                  data-testid={`run-changes-${unlistedChanges}`}
                >
                  {t(UNLISTED_CHANGES_LABEL[unlistedChanges])}
                </p>
              )
            ) : (
              <>
                <ul className="space-y-1">
                  {journalChanges.map((change) => (
                    <li
                      key={change.path}
                      className="flex items-center gap-2 rounded border px-2 py-1 text-xs"
                    >
                      <FileIcon className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 flex-1 truncate font-mono">{change.path}</span>
                      {change.sensitive && (
                        <Badge variant="outline" className="shrink-0 text-[10px]">
                          {t("detail.sensitive")}
                        </Badge>
                      )}
                      {changeKindLabelKey(change.changeKind) && (
                        <span className="shrink-0 text-muted-foreground">
                          {t(`changeKind.${changeKindLabelKey(change.changeKind)}`)}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
                {botSnapshot && <BotSnapshotDetail snapshot={botSnapshot} />}
              </>
            )}
          </Unavailable>
        </TabsContent>

        <TabsContent value="tests" className="pt-2">
          <EmptyOr
            empty={detail.verifications.length === 0 && botTests.length === 0}
            label={t("detail.noTests")}
          >
            <>
              <ul className="space-y-1">
                {detail.verifications.map((artifact) => {
                  const summary = artifact.verification
                  const Icon = CONCLUSION_ICON[summary.conclusion]
                  return (
                    <li
                      key={artifact.id}
                      className="flex items-center gap-2 rounded border px-2 py-1 text-xs"
                    >
                      <Icon
                        className={cn("size-3.5 shrink-0", CONCLUSION_CLASS[summary.conclusion])}
                      />
                      <span
                        className={cn("shrink-0 font-medium", CONCLUSION_CLASS[summary.conclusion])}
                      >
                        {t(`tests.${summary.conclusion}`)}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-muted-foreground">
                        {summary.conclusion === "inconclusive"
                          ? t("tests.inconclusiveHint")
                          : t("tests.counts", {
                              passed: summary.passed,
                              failed: summary.failed,
                              skipped: summary.skipped,
                            })}
                      </span>
                      {summary.durationMs !== undefined && (
                        <span className="shrink-0 tabular-nums text-muted-foreground">
                          {formatDuration(summary.durationMs)}
                        </span>
                      )}
                    </li>
                  )
                })}
              </ul>
              {botTests.length > 0 && (
                <div className="space-y-2">
                  <p className="text-xs text-amber-700 dark:text-amber-400">
                    {t("botApproval.agentReported")}
                  </p>
                  {botTests.map((test, index) => (
                    <div
                      key={`${index}:${test.command}`}
                      className="space-y-1 rounded border p-2 text-xs"
                    >
                      <p className="break-words font-mono">{test.command}</p>
                      <InspectRow label={t("tests.exitCode")} value={String(test.exitCode)} />
                      <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded bg-muted p-2">
                        {test.output}
                      </pre>
                    </div>
                  ))}
                </div>
              )}
            </>
          </EmptyOr>
        </TabsContent>

        <TabsContent value="artifacts" className="pt-2">
          <EmptyOr
            empty={detail.artifacts.length === 0 && !botResult}
            label={t("detail.noArtifacts")}
          >
            <ul className="space-y-1">
              {botResult && (
                <li className="rounded border px-2 py-1 text-xs">
                  {botResult.summary && (
                    <p className="whitespace-pre-wrap break-words">{botResult.summary}</p>
                  )}
                  {botResult.output &&
                  typeof botResult.output === "object" &&
                  !Array.isArray(botResult.output) ? (
                    <BotApprovalDetail
                      detail={botResult.output as Record<string, unknown>}
                      context="result"
                    />
                  ) : botResult.output !== undefined ? (
                    <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words">
                      {JSON.stringify(botResult.output, null, 2)}
                    </pre>
                  ) : null}
                </li>
              )}
              {detail.artifacts.map((artifact) => (
                <li key={artifact.id} className="rounded border px-2 py-1 text-xs">
                  <span className="truncate">{artifact.title}</span>
                </li>
              ))}
            </ul>
          </EmptyOr>
        </TabsContent>

        <TabsContent value="approvals" className="pt-2">
          <Unavailable when={!journalAvailable} label={t("detail.journalUnavailable")}>
            <EmptyOr empty={interrupts.length === 0} label={t("detail.noApprovals")}>
              <ul className="space-y-1">
                {interrupts.map((interrupt) => (
                  <li key={interrupt.id} className="rounded border px-2 py-1 text-xs">
                    <Badge variant="outline" className="shrink-0 text-[10px]">
                      {t(`approvals.${interrupt.status}`)}
                    </Badge>
                    <span className="min-w-0 flex-1 truncate">
                      {interruptTitleOf(interrupt, t)}
                    </span>
                    <span className="shrink-0 text-muted-foreground">
                      {format.relativeTime(new Date(interrupt.createdAt), now)}
                    </span>
                    {interrupt.type === "bot_approval" && interrupt.approvalDetail && (
                      <BotApprovalDetail detail={interrupt.approvalDetail} />
                    )}
                    {interrupt.type === "delegation_approval" && (
                      <PeerRequestDetail
                        message={interrupt.approvalMessage}
                        detail={interrupt.approvalDetail}
                      />
                    )}
                  </li>
                ))}
              </ul>
            </EmptyOr>
          </Unavailable>
        </TabsContent>

        <TabsContent value="notifications" className="pt-2">
          <RunNotificationsTab row={row} />
        </TabsContent>
      </Tabs>

      <RunDock
        ref={dock}
        questions={questions}
        collapsed={asked !== "" && foldedFor === asked}
        onCollapsed={(folded) => setFoldedFor(folded ? asked : undefined)}
        receipt={said ? <Receipt outcome={outcome!} steered={lastAction === "steer"} /> : undefined}
        composer={
          actions.can(controlRow, "steer") ? (
            <form
              className="flex items-center gap-2 p-1.5"
              onSubmit={(event) => {
                event.preventDefault()
                if (steerText.trim()) void dispatch("steer", steerText.trim())
              }}
            >
              <Input
                value={steerText}
                onChange={(event) => setSteerText(event.target.value)}
                placeholder={t("actions.steerPlaceholder")}
                aria-label={t("actions.steerPlaceholder")}
                className="h-9 border-0 bg-transparent text-sm shadow-none focus-visible:ring-0 dark:bg-transparent"
              />
              <Button type="submit" size="sm" disabled={busy || !steerText.trim()}>
                {t("actions.steer")}
              </Button>
            </form>
          ) : undefined
        }
      />
    </div>
  )
}

const BOT_RISK_TONES: Record<NonNullable<ExecutionRunInterrupt["approvalRisk"]>, DecisionTone> = {
  low: "neutral",
  medium: "warning",
  high: "danger",
}

function botDetailRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function botSnapshotFrom(
  detail: Record<string, unknown> | undefined
): Partial<BotWorkspaceSnapshot> | undefined {
  const candidate = detail?.snapshot as Partial<BotWorkspaceSnapshot> | undefined
  return candidate &&
    typeof candidate.id === "string" &&
    Array.isArray(candidate.files) &&
    candidate.files.every(
      (file) =>
        file &&
        typeof file.path === "string" &&
        (file.oldContent === null || typeof file.oldContent === "string") &&
        (file.newContent === null || typeof file.newContent === "string")
    )
    ? candidate
    : undefined
}

interface BotReportedTest {
  command: string
  exitCode: number
  output: string
}

function botTestsFrom(detail: Record<string, unknown> | undefined): BotReportedTest[] {
  const report = botDetailRecord(detail?.report)
  const tests = report?.tests
  return Array.isArray(tests) &&
    tests.every(
      (test) =>
        test &&
        typeof test.command === "string" &&
        test.command.trim() &&
        Number.isInteger(test.exitCode) &&
        typeof test.output === "string"
    )
    ? (tests as BotReportedTest[])
    : []
}

function BotSnapshotDetail({ snapshot }: { snapshot: Partial<BotWorkspaceSnapshot> }) {
  const t = useTranslations("agentRuns")
  return (
    <div className="space-y-3 py-2">
      <>
        <InspectRow label={t("botApproval.baseSha")} value={snapshot.baseSha} />
        <InspectRow label={t("botApproval.headSha")} value={snapshot.headSha} />
        {snapshot.files!.map((file) => (
          <div key={file.path} className="space-y-1">
            <p className="break-all font-mono text-xs">{file.path}</p>
            {typeof file.mode === "string" && (
              <InspectRow label={t("botApproval.fileMode")} value={file.mode} />
            )}
            <div className="h-80 overflow-hidden rounded border">
              <DiffViewer
                staged={false}
                readOnly
                diff={{
                  path: file.path,
                  oldContent: file.oldContent ?? "",
                  newContent: file.newContent ?? "",
                  hunks: [],
                  isBinary: false,
                }}
              />
            </div>
          </div>
        ))}
      </>

      {snapshot.files?.length === 0 &&
        typeof snapshot.diff === "string" &&
        snapshot.diff.trim() && (
          <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded bg-muted p-2 text-xs">
            {snapshot.diff}
          </pre>
        )}
    </div>
  )
}

function BotApprovalDetail({
  detail,
  context = "approval",
}: {
  detail: Record<string, unknown>
  context?: "approval" | "result"
}) {
  const t = useTranslations("agentRuns")
  const snapshot = botSnapshotFrom(detail)
  return (
    <div className="space-y-3 py-2">
      {typeof detail.model === "string" && (
        <InspectRow label={t("botApproval.model")} value={detail.model} />
      )}
      {typeof detail.sessionId === "string" && (
        <InspectRow label={t("botApproval.session")} value={detail.sessionId} />
      )}
      {snapshot && <BotSnapshotDetail snapshot={snapshot} />}
      {detail.testEvidence === "agent-reported" && (
        <p className="text-xs text-amber-700 dark:text-amber-400">
          {t("botApproval.agentReported")}
        </p>
      )}
      {detail.report !== undefined && (
        <div>
          <h4 className="text-xs font-medium">{t("botApproval.report")}</h4>
          <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded bg-muted p-2 text-xs">
            {JSON.stringify(detail.report, null, 2)}
          </pre>
        </div>
      )}
      <div>
        <h4 className="text-xs font-medium">
          {t(
            context === "result"
              ? "botApproval.result"
              : detail.externalAgent
                ? "botApproval.command"
                : "botApproval.publication"
          )}
        </h4>
        <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded bg-muted p-2 text-xs">
          {JSON.stringify(
            Object.fromEntries(
              Object.entries(detail).filter(([key]) => !["snapshot", "report"].includes(key))
            ),
            null,
            2
          )}
        </pre>
      </div>
    </div>
  )
}

/**
 * The waiting reason is a code (`waiting_review`, `recovery_required`). A
 * code this catalogue does not know (an older journal, another engine's own
 * vocabulary) is shown verbatim rather than as a missing-key marker.
 */
function waitingReasonLabel(
  t: ReturnType<typeof useTranslations<"agentRuns">>,
  code: string
): string {
  const key = `waitingReasons.${code}` as const
  return typeof t.has === "function" && t.has(key as never) ? t(key as never) : code
}

const UNLISTED_CHANGES_LABEL = {
  none: "detail.noChanges",
  uncertain: "detail.changesUncertain",
  pending: "detail.changesPending",
  untracked: "detail.changesUntracked",
} as const

function SectionCount({ value }: { value: number }) {
  if (value === 0) return null
  return <span className="ml-1 tabular-nums opacity-70">{value}</span>
}

function EmptyOr({
  empty,
  label,
  children,
}: {
  empty: boolean
  label: string
  children: React.ReactNode
}) {
  if (empty) return <p className="py-4 text-center text-xs text-muted-foreground">{label}</p>
  return <>{children}</>
}

/**
 * Says "not available here" instead of rendering an empty list.
 *
 * The distinction is the point: an empty Changes list on a device that never
 * received the journal would claim the run touched no files.
 */
function Unavailable({
  when,
  label,
  children,
}: {
  when: boolean
  label: string
  children: React.ReactNode
}) {
  if (when) return <p className="py-4 text-center text-xs text-muted-foreground">{label}</p>
  return <>{children}</>
}

/** Whether the last answer or instruction was taken, and what became of it. */
function Receipt({ outcome, steered }: { outcome: RunControlOutcome; steered: boolean }) {
  const t = useTranslations("agentRuns")
  if (!outcome.accepted)
    return (
      <p role="status" className="text-warning-ink">
        {t(`outcome.${outcome.reason!}`)}
        {outcome.degradedReason ? ` (${t(`degraded.${outcome.degradedReason}`)})` : ""}
        {outcome.consentCode && (
          <span className="block">
            {t("outcome.consentCode")} <code>{outcome.consentCode}</code>
          </span>
        )}
      </p>
    )
  const delivery = outcome.steerDelivery
  return (
    <div className="space-y-1 text-muted-foreground">
      {outcome.retryRunId && <p role="status">{t("outcome.retried")}</p>}
      {steered && (
        <p role="status" data-testid="run-steer-status">
          {delivery?.status === "delivered"
            ? t("outcome.steer_delivered")
            : delivery?.status === "queued"
              ? t("outcome.steer_queued")
              : delivery?.status === "partial"
                ? t("outcome.steer_partial", {
                    delivered: delivery.deliveredCount,
                    queued: delivery.queuedCount,
                    total: delivery.totalTargets,
                  })
                : t("outcome.steer_unconfirmed")}
        </p>
      )}
    </div>
  )
}

function ControlBar({
  row,
  actions,
  busy,
  onDispatch,
}: {
  row: UnifiedExecutionRow
  actions: RunControlActions
  busy: boolean
  onDispatch: (action: RunControlAction) => void
}) {
  const t = useTranslations("agentRuns")
  const available = CONTROL_ORDER.filter((action) => actions.can(row, action))
  if (available.length === 0) return null
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-2">
      {available.map((action) => (
        <Button
          key={action}
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => onDispatch(action)}
        >
          {t(`actions.${action}`)}
        </Button>
      ))}
    </div>
  )
}
