"use client"

/**
 * Unified Personal Responsibility Center (`/inbox/needs-me`, F10).
 *
 * Surfaces everything waiting on the owner in one actionable Inbox view:
 *  - Pending outbound drafts (`connectorDrafts`)
 *  - Live & durable HITL approvals (`AttentionItem`s / `executionRunInterrupts`),
 *    and what workflows wait on
 *  - Overdue SLA conversations (`conversationOverrides`)
 *  - Messages nobody knows the fate of (`outboundQueue`)
 *  - Results of issues and board tasks to accept or reject
 *  - Blocked commitments (stalled inbound jobs, paused/limited Goals, failed
 *    tasks, board tasks whose dependency can no longer finish)
 *  - Undecided Attention Radar suggestions (`radarReports`)
 *
 * It says "all caught up" only when every queue answered. `?report=` names the
 * briefing a notification was about: its suggestions come first and are marked.
 */

import { useRef, useState, type ReactNode } from "react"
import { useRouter, useSearchParams } from "next/navigation"
import { useLocale, useTranslations } from "next-intl"
import { toast } from "sonner"
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  ClockIcon,
  ExternalLinkIcon,
  FileCheckIcon,
  FileTextIcon,
  HelpCircleIcon,
  InboxIcon,
  ShieldAlertIcon,
  SparklesIcon,
} from "lucide-react"

import { AssistantReadinessSheet } from "./assistant-readiness"
import { InboundRecoveryNotice, useAbandonRecovery } from "./inbound-recovery-panel"
import { useInboundRecoveryText } from "./use-inbound-recovery-text"
import { OutboundRecipients } from "@/components/chat/decisions/outbound-recipients"
import { RadarSuggestionCard } from "@/components/radar/radar-suggestions"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { Item, ItemActions, ItemContent, ItemGroup, ItemTitle } from "@/components/ui/item"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Surface } from "@/components/surface/surface"
import type { ResponsibilityGap, ResponsibilityList } from "@/hooks/inbox/responsibility-feed"
import type { PersonalResponsibilityItem, ResponsibilityKind } from "@/lib/inbox/responsibilities"
import { agentTaskBoardHref } from "@/lib/agents/routes"
import type { InboundRecoveryJob } from "@/lib/connectors/inbound-recovery"
import { mutateConversationOverride } from "@/lib/connectors/inbox-writes"
import { INBOX_WRITE_COMMANDS, type InboxWriteRoute } from "@/lib/connectors/inbox-writes/route"
import { useInboxWriteReadiness } from "@/lib/connectors/inbox-writes/use-inbox-write-route"
import { isRunApprovalType } from "@/lib/execution/run-approval-push"
import { respondRunApproval, type RunApprovalRespondOutcome } from "@/lib/execution/run-approvals"
import { isAwaitingAcceptance } from "@/lib/goal/overview-filter"
import { inboxConversationHref, inboxSessionHref } from "@/lib/inbox/conversation-href"
import { issueHref } from "@/lib/issues/hrefs"
import { BRIEFING_REPORT_PARAM } from "@/lib/radar/briefing-link"
import { setPreferredSchedulerHostTarget } from "@/lib/scheduler/scheduler-host-target"
import { transport } from "@/lib/tauri/transport-instance"
import { respondToApproval } from "@/lib/workflow/runtime/approval-registry"
import { workflowRunHref } from "@/lib/workflow/runs/run-href"
import { workflowRequestHref } from "@/lib/workflow/runs/workflow-push-tap"
import { usePairedHostName } from "@/hooks/companion/use-paired-host-name"
import { useNowTicker } from "@/hooks/fleet/use-now-ticker"
import { usePersonalResponsibilities } from "@/hooks/inbox/use-personal-responsibilities"
import { parseConversationKey } from "@cognia/plugin-contract/types/connectors/event"
import type { PlatformKind } from "@cognia/plugin-contract/types/connectors/platform-kind"
import { cn } from "@/lib/utils"
import { DraftEditor } from "./draft-editor"
import { DraftFollowUpStatus } from "./draft-follow-up"
import { PlatformBadge } from "./platform-badge"
import { StateCard } from "./state/state-card"
import { UnknownDeliveryActions, UnknownDeliveryNote } from "./unknown-delivery-actions"

type FilterKind = "all" | ResponsibilityKind

const FILTER_ORDER: readonly FilterKind[] = [
  "all",
  "hitl_approval",
  "sla_overdue",
  "outbound_draft",
  "result_verdict",
  "delivery_unknown",
  "blocked_commitment",
  "radar_suggestion",
]

export function NeedsMeCenter() {
  const t = useTranslations("inbox.needsMe")
  const router = useRouter()
  const reportId = useSearchParams().get(BRIEFING_REPORT_PARAM)
  const list = usePersonalResponsibilities()
  const { loading, items, countsByKind, gaps, route, refresh } = list
  const [filter, setFilter] = useState<FilterKind>(reportId ? "radar_suggestion" : "all")
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set())
  const busyIdsRef = useRef<Set<string>>(new Set())
  const { abandon, dialog: abandonDialog } = useAbandonRecovery(route)
  // A briefing opened while the page is already showing moves it there too.
  const [openedReport, setOpenedReport] = useState(reportId)
  if (reportId !== openedReport) {
    setOpenedReport(reportId)
    if (reportId) setFilter("radar_suggestion")
  }

  const ofReport = (item: PersonalResponsibilityItem) =>
    reportId !== null && item.kind === "radar_suggestion" && item.suggestion.reportId === reportId
  const inCategory = filter === "all" ? items : items.filter((item) => item.kind === filter)
  const filtered = [...inCategory.filter(ofReport), ...inCategory.filter((item) => !ofReport(item))]

  const runAction = async (id: string, fn: () => Promise<void>) => {
    if (busyIdsRef.current.has(id)) return
    busyIdsRef.current.add(id)
    setBusyIds((prev) => {
      const next = new Set(prev)
      next.add(id)
      return next
    })
    try {
      await fn()
    } catch {
      toast.error(t("actionFailed"))
    } finally {
      busyIdsRef.current.delete(id)
      setBusyIds((prev) => {
        if (!prev.has(id)) return prev
        const next = new Set(prev)
        next.delete(id)
        return next
      })
    }
  }

  const openChatSession = (sessionId: string) => {
    void import("@/lib/chat/focus-session").then(({ CHAT_ROUTE, focusSessionInItsWorkspace }) =>
      focusSessionInItsWorkspace(sessionId).then((opened) => {
        if (opened) router.push(CHAT_ROUTE)
      })
    )
  }

  if (loading && items.length === 0 && gaps.length === 0) {
    return (
      <div
        className="flex-1"
        role="status"
        aria-busy="true"
        aria-label={t("loading")}
        data-testid="needs-me-loading"
      >
        <StateCard.Loading rows={3} className="gap-3 p-4" />
      </div>
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col" data-testid="needs-me-center">
      <div className="flex flex-col gap-2 border-b px-4 py-3">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold">{t("title")}</h3>
            <p className="text-xs text-muted-foreground">{t("subtitle")}</p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <AssistantReadinessSheet remote={route === "remote"} />
            <Badge variant="secondary" data-testid="needs-me-total-badge">
              {items.length}
            </Badge>
          </div>
        </div>

        <div className="flex flex-wrap gap-1.5" role="group" aria-label={t("filterAria")}>
          {FILTER_ORDER.map((kind) => {
            const count = kind === "all" ? items.length : countsByKind[kind]
            const active = filter === kind
            return (
              <Button
                key={kind}
                type="button"
                size="sm"
                variant={active ? "secondary" : "ghost"}
                aria-pressed={active}
                className="h-7 gap-1.5 px-2.5 text-xs"
                data-testid={`needs-me-filter-${kind}`}
                onClick={() => setFilter(kind)}
              >
                <span>{t(`filters.${kind}`)}</span>
                {count > 0 && (
                  <Badge variant="outline" className="h-4 px-1 text-[10px] leading-none">
                    {count}
                  </Badge>
                )}
              </Button>
            )
          })}
        </div>

        {route === "unavailable" && (
          <p
            role="status"
            className="rounded-md border bg-muted/40 px-2.5 py-1.5 text-xs text-muted-foreground"
            data-testid="needs-me-host-unavailable"
          >
            {t("hostUnavailable")}
          </p>
        )}
        <GapNotice gaps={gaps} onRetry={refresh} />
        <BriefingNotice
          shown={filter === "radar_suggestion" || items.length === 0}
          reportId={reportId}
          list={list}
          remote={route === "remote"}
          found={items.some(ofReport)}
        />
      </div>

      {filtered.length === 0 ? (
        <NothingHere
          list={list}
          filter={filter}
          remote={route === "remote"}
          onShowAll={() => setFilter("all")}
        />
      ) : (
        <ScrollArea className="min-h-0 flex-1">
          <div className="space-y-3 p-4">
            {filtered.map((item) => (
              <div
                key={item.id}
                aria-current={ofReport(item) || undefined}
                className={cn("rounded-xl", ofReport(item) && "ring-2 ring-primary")}
              >
                <ResponsibilityCard
                  item={item}
                  route={route}
                  refresh={refresh}
                  busy={busyIds.has(item.id)}
                  onRunAction={(fn) => runAction(item.id, fn)}
                  onAbandonRecovery={(job) => void abandon(job, (work) => runAction(item.id, work))}
                  onOpenConversation={(conversationKey, sessionId) =>
                    router.push(
                      sessionId
                        ? inboxSessionHref(conversationKey, sessionId)
                        : inboxConversationHref(conversationKey)
                    )
                  }
                  onOpenSession={openChatSession}
                  onNavigate={(href) => router.push(href)}
                />
              </div>
            ))}
          </div>
        </ScrollArea>
      )}
      {abandonDialog}
    </div>
  )
}

/** The queues that did not answer, so nobody takes a shorter list for a finished one. */
function GapNotice({
  gaps,
  onRetry,
}: {
  gaps: readonly ResponsibilityGap[]
  onRetry: () => Promise<void>
}) {
  const t = useTranslations("inbox.needsMe.gaps")
  const locale = useLocale()
  const [retrying, setRetrying] = useState(false)
  if (gaps.length === 0) return null
  const failed = gaps.some((gap) => gap.reason === "failed")
  const time = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" })
  return (
    <div
      role="status"
      className="flex items-start justify-between gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-xs"
      data-testid="needs-me-gaps"
    >
      <div className="min-w-0 space-y-0.5">
        <p className="font-medium">{t("title")}</p>
        <ul className="text-muted-foreground">
          {gaps.map((gap) => (
            <li key={gap.source}>
              {gap.reason === "not-permitted"
                ? t("notPermitted", { source: t(`sources.${gap.source}`) })
                : gap.readAt === undefined
                  ? t("failed", { source: t(`sources.${gap.source}`) })
                  : t("failedSince", {
                      source: t(`sources.${gap.source}`),
                      time: time.format(gap.readAt),
                    })}
            </li>
          ))}
        </ul>
      </div>
      {failed ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-7 shrink-0 px-2.5 text-xs"
          disabled={retrying}
          onClick={() => {
            setRetrying(true)
            void onRetry().finally(() => setRetrying(false))
          }}
        >
          {t("retry")}
        </Button>
      ) : null}
    </div>
  )
}

/** Where the briefing a link named went, and where a paired Host keeps its own. */
function BriefingNotice({
  shown,
  reportId,
  list,
  remote,
  found,
}: {
  shown: boolean
  reportId: string | null
  list: ResponsibilityList
  remote: boolean
  found: boolean
}) {
  const t = useTranslations("inbox.needsMe.briefing")
  if (!shown) return null
  // Briefings stay on the machine that wrote them.
  if (remote) return <HostBriefings />
  const unread = list.loading || list.gaps.some((gap) => gap.source === "suggestions")
  if (reportId === null || found || unread) return null
  return <Note>{t("settled")}</Note>
}

function Note({ children }: { children: ReactNode }) {
  return (
    <p role="status" className="text-xs text-muted-foreground">
      {children}
    </p>
  )
}

/** Names the paired Host, so the person knows which machine to go to. */
function HostBriefings() {
  const t = useTranslations("inbox.needsMe.briefing")
  const host = usePairedHostName()
  return <Note>{host ? t("onHost", { host }) : t("onPairedHost")}</Note>
}

function NothingHere({
  list,
  filter,
  remote,
  onShowAll,
}: {
  list: ResponsibilityList
  filter: FilterKind
  remote: boolean
  onShowAll: () => void
}) {
  const t = useTranslations("inbox.needsMe")
  const elsewhere = list.items.length
  // The paired Host's briefings are not read here: the notice above says where.
  const unread = filter === "radar_suggestion" && remote
  const state = list.loading
    ? "checking"
    : list.gaps.length > 0 || unread
      ? "unsure"
      : elsewhere > 0
        ? "category"
        : "clear"
  return (
    <Empty className="flex-1 border-0" data-testid={`needs-me-empty-${state}`}>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          {state === "clear" ? <CheckCircle2Icon /> : <InboxIcon />}
        </EmptyMedia>
        <EmptyTitle>
          {state === "category"
            ? t("empty.category.title", { category: t(`filters.${filter}`) })
            : t(`empty.${state}.title`)}
        </EmptyTitle>
        <EmptyDescription>{t(`empty.${state}.description`)}</EmptyDescription>
      </EmptyHeader>
      {elsewhere > 0 ? (
        <Button type="button" size="sm" variant="outline" onClick={onShowAll}>
          {t("empty.showAll", { count: elsewhere })}
        </Button>
      ) : null}
    </Empty>
  )
}

/** Kept current by itself: the list only recomputes when something changes hands. */
function OverdueBy({ dueAt }: { dueAt: number }) {
  const t = useTranslations("inbox.needsMe")
  const minutes = Math.max(1, Math.round((useNowTicker() - dueAt) / 60_000))
  return <p className="text-xs text-destructive">{t("slaOverdueDetail", { minutes })}</p>
}

function safePlatform(conversationKey: string): PlatformKind | undefined {
  try {
    return parseConversationKey(conversationKey).platform as PlatformKind
  } catch {
    return undefined
  }
}

type ApprovalItem = Extract<PersonalResponsibilityItem, { kind: "hitl_approval" }>
type AnswerOutcome = "done" | "gone" | "refused"

/**
 * How an approval is answered right here, or null when it has to be opened.
 * The item says whose it is: a desktop driving a remote Host still answers its
 * own asks itself.
 */
function approvalAnswer(
  item: ApprovalItem
): ((decision: "approve" | "deny") => Promise<AnswerOutcome>) | null {
  const remote = item.origin === "remote"
  const { workflow } = item
  if (workflow?.kind === "form") return null
  if (workflow) {
    return async (answer) => {
      const decision = answer === "approve" ? "approved" : "rejected"
      const result = remote
        ? await transport.call<{ ok?: boolean } | null>("workflow_approval_respond", {
            approvalId: workflow.id,
            decision,
          })
        : await respondToApproval(workflow.id, { decision, respondedBy: "desktop-needs-me" })
      return result?.ok ? "done" : "gone"
    }
  }
  const { interrupt } = item.attention
  if (!interrupt || !isRunApprovalType(interrupt.type)) return null
  const interruptId = interrupt.id
  return async (decision) => {
    const result = remote
      ? await transport.call<RunApprovalRespondOutcome | null>("execution_run_approval_respond", {
          interruptId,
          decision,
        })
      : await respondRunApproval({
          interruptId,
          decision,
          callerDeviceId: "local-inbox-operator",
        })
    if (result?.ok) return "done"
    return result?.reason === "gone" ? "gone" : "refused"
  }
}

function ResponsibilityCard({
  item,
  route,
  refresh,
  busy,
  onRunAction,
  onAbandonRecovery,
  onOpenConversation,
  onOpenSession,
  onNavigate,
}: {
  item: PersonalResponsibilityItem
  route: InboxWriteRoute
  refresh: () => Promise<void>
  busy: boolean
  onRunAction: (fn: () => Promise<void>) => Promise<void>
  onAbandonRecovery: (job: InboundRecoveryJob) => void
  onOpenConversation: (conversationKey: string, sessionId?: string) => void
  onOpenSession: (sessionId: string) => void
  onNavigate: (href: string) => void
}) {
  const t = useTranslations("inbox.needsMe")
  const recoveryText = useTranslations("inbox.inboundRecovery")
  const { describe: describeRecovery } = useInboundRecoveryText()
  const goalStatus = useTranslations("goal.status")
  const locale = useLocale()
  const canSettle =
    useInboxWriteReadiness(INBOX_WRITE_COMMANDS.unfinished).availability.state === "available"

  if (item.kind === "radar_suggestion") {
    const { reportId, suggestionId, generatedAt, text, sources, state } = item.suggestion
    return (
      <div className="space-y-1" data-testid={`needs-me-item-${item.id}`}>
        <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <SparklesIcon className="size-3.5 shrink-0 text-primary" aria-hidden />
          {t("fromBriefing", {
            date: new Intl.DateTimeFormat(locale, {
              dateStyle: "medium",
              timeStyle: "short",
            }).format(generatedAt),
          })}
        </p>
        <RadarSuggestionCard
          reportId={reportId}
          suggestion={
            state === "pending"
              ? { id: suggestionId, status: "pending" }
              : { id: suggestionId, status: "accepted", dispatchError: state }
          }
          text={text}
          sources={sources}
        />
      </div>
    )
  }

  if (
    route === "remote" &&
    item.kind === "blocked_commitment" &&
    item.commitment.kind === "inbound_recovery"
  ) {
    return (
      <Surface
        radius="panel"
        className="space-y-2 border p-3"
        data-testid={`needs-me-item-${item.id}`}
      >
        <span className="block truncate text-xs font-medium">{item.title}</span>
        <InboundRecoveryNotice jobs={[item.commitment.job]} />
      </Surface>
    )
  }

  if (item.kind === "outbound_draft") {
    const platform = safePlatform(item.conversationKey)
    return (
      <Surface
        radius="panel"
        className="space-y-2 border p-3"
        data-testid={`needs-me-item-${item.id}`}
      >
        <div className="flex items-center gap-2 text-xs">
          <FileTextIcon className="size-3.5 shrink-0 text-primary" aria-hidden />
          <Badge variant="outline" className="text-[10px]">
            {t("kinds.outbound_draft")}
          </Badge>
          {platform ? <PlatformBadge platform={platform} /> : null}
          <span className="min-w-0 flex-1 truncate font-medium">{item.title}</span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 px-2 text-xs"
            onClick={() => onOpenConversation(item.conversationKey, item.sessionId)}
          >
            {t("actions.openConversation")}
          </Button>
        </div>
        <DraftEditor key={item.draft.id} draft={item.draft} />
      </Surface>
    )
  }

  if (item.kind === "delivery_unknown") {
    const platform = safePlatform(item.conversationKey)
    return (
      <Surface
        radius="panel"
        className="space-y-2 border p-3"
        data-testid={`needs-me-item-${item.id}`}
      >
        <div className="flex items-center gap-2 text-xs">
          <HelpCircleIcon className="size-3.5 shrink-0 text-amber-500" aria-hidden />
          <Badge variant="outline" className="text-[10px]">
            {t("kinds.delivery_unknown")}
          </Badge>
          {platform ? <PlatformBadge platform={platform} /> : null}
          <span className="min-w-0 flex-1 truncate font-medium">{item.title}</span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 px-2 text-xs"
            onClick={() => onOpenConversation(item.conversationKey)}
          >
            {t("actions.openConversation")}
          </Button>
        </div>
        {item.subtitle ? (
          <p className="line-clamp-3 text-sm break-words whitespace-pre-wrap">{item.subtitle}</p>
        ) : null}
        <UnknownDeliveryNote job={item.job} />
        <UnknownDeliveryActions job={item.job} />
      </Surface>
    )
  }

  const answer = item.kind === "hitl_approval" ? approvalAnswer(item) : null
  const blocked = item.kind === "blocked_commitment" ? item.commitment : null
  const needsHost = route === "unavailable" ? t("hostUnavailable") : undefined

  const decide = (decision: "approve" | "deny") => {
    if (!answer || route === "unavailable") return
    void onRunAction(async () => {
      const outcome = await answer(decision)
      if (outcome === "done") {
        toast.success(t(decision === "approve" ? "toasts.approved" : "toasts.denied"))
      } else if (outcome === "gone") toast.info(t("toasts.gone"))
      else toast.error(t("toasts.refused"))
      // This device's own queues report their changes themselves.
      if (item.kind === "hitl_approval" && item.origin === "remote") await refresh()
    })
  }

  const subtitle =
    blocked?.kind === "goal"
      ? goalStatus(isAwaitingAcceptance(blocked.goal) ? "awaitingAcceptance" : blocked.goal.status)
      : blocked?.kind === "scheduled_task"
        ? blocked.needsApproval
          ? t("taskNeedsApproval")
          : t("taskFailed")
        : blocked?.kind === "draft_follow_up"
          ? t("followUpUnfinished")
          : blocked?.kind === "inbound_recovery"
            ? describeRecovery(blocked.job)
            : blocked?.kind === "agent_task"
              ? blocked.task.waitsFor
                ? t("waitsForCancelled", { title: blocked.task.waitsFor.title })
                : t("waitsForDeleted")
              : item.subtitle

  return (
    <Surface radius="panel" className="border p-3" data-testid={`needs-me-item-${item.id}`}>
      <ItemGroup>
        <Item size="sm" className="px-0 py-0">
          <ItemContent className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-1.5">
              {item.kind === "hitl_approval" && (
                <ShieldAlertIcon className="size-3.5 shrink-0 text-amber-500" aria-hidden />
              )}
              {item.kind === "sla_overdue" && (
                <ClockIcon className="size-3.5 shrink-0 text-destructive" aria-hidden />
              )}
              {item.kind === "blocked_commitment" && (
                <AlertTriangleIcon className="size-3.5 shrink-0 text-amber-500" aria-hidden />
              )}
              {item.kind === "result_verdict" && (
                <FileCheckIcon className="size-3.5 shrink-0 text-primary" aria-hidden />
              )}
              <Badge
                variant={item.priority === "urgent" ? "destructive" : "outline"}
                className="text-[10px]"
              >
                {t(`kinds.${item.kind}`)}
              </Badge>
              {item.kind === "hitl_approval" && item.risk ? (
                <Badge
                  variant={item.risk === "high" ? "destructive" : "outline"}
                  className="text-[10px]"
                >
                  {t(`risk.${item.risk}`)}
                </Badge>
              ) : null}
              <ItemTitle className="max-w-full truncate text-sm">{item.title}</ItemTitle>
            </div>
            {item.kind === "sla_overdue" ? (
              <OverdueBy dueAt={item.dueAt} />
            ) : subtitle ? (
              <p className="line-clamp-3 text-xs break-words text-muted-foreground">{subtitle}</p>
            ) : null}
            {blocked?.kind === "scheduled_task" && blocked.error ? (
              <p className="line-clamp-2 text-xs text-muted-foreground">{blocked.error}</p>
            ) : null}
            {blocked?.kind === "draft_follow_up" ? (
              <DraftFollowUpStatus
                draft={blocked.draft}
                busy={busy}
                disabledReason={canSettle ? undefined : (needsHost ?? t("settleOnHost"))}
                onRunAction={onRunAction}
              />
            ) : null}
            {item.kind === "hitl_approval" && item.detail !== undefined ? (
              <pre
                className="max-h-32 overflow-auto rounded bg-muted p-2 text-[11px] leading-snug"
                data-testid={`needs-me-approval-detail-${item.id}`}
              >
                {JSON.stringify(item.detail, null, 2)}
              </pre>
            ) : null}
            {item.kind === "hitl_approval" && item.detailTruncated ? (
              <p className="text-[11px] text-muted-foreground">{t("detailTruncated")}</p>
            ) : null}
            {item.kind === "hitl_approval" &&
            item.outbound &&
            item.outbound.recipients.length > 0 ? (
              <OutboundRecipients
                targets={item.outbound.recipients}
                fenceNotice={answer !== null}
                className="pt-1"
              />
            ) : null}
          </ItemContent>

          <ItemActions className="flex flex-wrap items-center gap-1.5">
            {item.kind === "hitl_approval" && (
              <>
                {answer && (
                  <>
                    <Button
                      type="button"
                      size="sm"
                      className="h-7 px-2.5 text-xs"
                      disabled={busy || route === "unavailable"}
                      title={needsHost}
                      data-testid={`needs-me-approve-${item.id}`}
                      onClick={() => decide("approve")}
                    >
                      {t("actions.approve")}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-7 px-2.5 text-xs"
                      disabled={busy || route === "unavailable"}
                      title={needsHost}
                      data-testid={`needs-me-deny-${item.id}`}
                      onClick={() => decide("deny")}
                    >
                      {t("actions.deny")}
                    </Button>
                  </>
                )}
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-7 gap-1 px-2 text-xs"
                  onClick={() => {
                    if (item.workflow?.kind === "form") {
                      onNavigate(workflowRequestHref("form", item.workflow.id))
                    } else if (item.workflow && item.attention.runId) {
                      onNavigate(workflowRunHref(item.workflow.workflowId, item.attention.runId))
                    } else if (item.attention.sessionId) {
                      onOpenSession(item.attention.sessionId)
                    } else if (item.attention.runId) {
                      onNavigate(`/agent-runs?run=${encodeURIComponent(item.attention.runId)}`)
                    } else if (item.attention.teamId) {
                      onNavigate(`/squads?id=${encodeURIComponent(item.attention.teamId)}`)
                    } else {
                      onNavigate("/agent-runs")
                    }
                  }}
                >
                  <ExternalLinkIcon className="size-3" aria-hidden />
                  {item.workflow?.kind === "form" ? t("actions.openForm") : t("actions.open")}
                </Button>
              </>
            )}

            {item.kind === "sla_overdue" && (
              <>
                <Button
                  type="button"
                  size="sm"
                  className="h-7 px-2.5 text-xs"
                  onClick={() => onOpenConversation(item.conversationKey, item.sessionId)}
                >
                  {t("actions.replyNow")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 px-2.5 text-xs"
                  disabled={busy || route === "unavailable"}
                  title={needsHost}
                  data-testid={`needs-me-resolve-sla-${item.id}`}
                  onClick={() => {
                    if (route === "unavailable") return
                    void onRunAction(async () => {
                      await mutateConversationOverride({
                        kind: "upsert",
                        input: {
                          conversationKey: item.conversationKey,
                          sessionId: item.sessionId,
                          status: "resolved",
                        },
                      })
                      toast.success(t("toasts.resolved"))
                    })
                  }}
                >
                  {t("actions.markResolved")}
                </Button>
              </>
            )}

            {blocked?.kind === "inbound_recovery" && (
              <>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 px-2.5 text-xs"
                  onClick={() => onOpenConversation(blocked.job.conversationKey)}
                >
                  {t("actions.openConversation")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-7 px-2 text-xs"
                  disabled={busy || route !== "local"}
                  title={needsHost}
                  data-testid={`needs-me-abandon-recovery-${item.id}`}
                  onClick={() => onAbandonRecovery(blocked.job)}
                >
                  {recoveryText(blocked.job.workflows ? "skipWorkflows" : "abandon")}
                </Button>
              </>
            )}
            {blocked?.kind === "draft_follow_up" && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 px-2.5 text-xs"
                onClick={() =>
                  onOpenConversation(blocked.draft.conversationKey, blocked.draft.sessionId)
                }
              >
                {t("actions.openConversation")}
              </Button>
            )}
            {blocked?.kind === "goal" && blocked.goal.sessionId && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 px-2.5 text-xs"
                onClick={() => onOpenSession(blocked.goal.sessionId)}
              >
                {t("actions.openGoal")}
              </Button>
            )}
            {blocked?.kind === "scheduled_task" && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 px-2.5 text-xs"
                onClick={() => {
                  // The task is on the paired Host, so the schedule must show that one.
                  if (route === "remote") setPreferredSchedulerHostTarget("paired")
                  onNavigate(`/scheduler?taskId=${encodeURIComponent(blocked.taskId)}`)
                }}
              >
                {t("actions.openTask")}
              </Button>
            )}
            {blocked?.kind === "agent_task" && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 px-2.5 text-xs"
                onClick={() =>
                  onNavigate(agentTaskBoardHref(blocked.task.agentId, blocked.task.id))
                }
              >
                {t("actions.openTask")}
              </Button>
            )}
            {item.kind === "result_verdict" && (
              <Button
                type="button"
                size="sm"
                className="h-7 px-2.5 text-xs"
                onClick={() =>
                  onNavigate(
                    item.result.kind === "issue"
                      ? issueHref(item.result.issueId)
                      : agentTaskBoardHref(item.result.agentId, item.result.taskId)
                  )
                }
              >
                {t("actions.reviewResult")}
              </Button>
            )}
          </ItemActions>
        </Item>
      </ItemGroup>
    </Surface>
  )
}
