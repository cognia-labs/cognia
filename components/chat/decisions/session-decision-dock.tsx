"use client"

/**
 * Session-scoped Fused Upper Deck for blocking conversation decisions:
 *   1. Tool call approvals (Chat & External Agent via `PendingDecisionSurface`)
 *   2. External-agent schema elicitations (`useExternalElicitationStore`)
 *   3. Built-in `ask_user` prompts bound to this session (`useAskUserStore`)
 *
 * Mounted inside `<Composer>`'s fused shell (`ComposerFusedShell`) so the
 * outer radius (`0px` on `sharp`, `10px` on `dense`, `16px` on `classic`,
 * `24px` on `airy`, `28px` on mobile) and typography follow the active composer
 * skin while keeping the transcript, floating `W1` PiP window, sidebar, split
 * panes, and the composer's own embedded toolbar / Steer input / Stop button
 * completely unobstructed.
 */

import {
  Activity,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react"
import { useTranslations } from "next-intl"
import {
  ChevronDownIcon,
  ChevronUpIcon,
  MessageCircleQuestion,
  ShieldAlertIcon,
} from "lucide-react"

import { Button } from "@/components/ui/button"
import { DecisionIconBadge, DecisionPill } from "@/components/shared/decision-dialog-shell"
import { PendingDecisionSurface } from "@/components/chat/decisions/pending-decision-surface"
import { parseToolDisplayMeta } from "@/components/chat/decisions/tool-decision-content"
import {
  ElicitationForm,
  initialElicitationValues,
  type ElicitationValues,
} from "@/components/chat/decisions/elicitation-form"
import { readAskUserAnswer, toAskUserElicitationRequest } from "@/components/chat/ask-user-dialog"
import { routeChatApprovalDecision } from "@/lib/chat/approval-routing"
import { approvalElicitationRequest } from "@/lib/mcp/elicitation"
import { useSessionDecisionInLine } from "@/hooks/chat/use-session-decision-in-line"
import { useChatStore, useSessionPendingApprovals } from "@/stores/chat"
import {
  useExternalElicitationStore,
  useSessionPendingElicitation,
  type PendingExternalElicitation,
} from "@/stores/agent/external-elicitation-store"
import { useAskUserStore } from "@/stores/agent/ask-user-store"
import type {
  ApprovalDecision,
  ApprovalResponseOptions,
  PendingApproval,
} from "@cognia/agent-config-types"
import type { AcpElicitationResponse } from "@cognia/plugin-contract/types/agent/external-agent"

export interface SessionDecisionDockProps {
  sessionId: string
  respondToApproval: (
    approval: PendingApproval,
    decision: ApprovalDecision,
    options?: ApprovalResponseOptions
  ) => Promise<void>
}

// The compact and full headers mount different buttons. Keep keyboard focus
// on the toggle across that swap without stealing it on a new request.
function useDockToggleFocus(request: string | null, collapsed: boolean) {
  const toggle = useRef<HTMLButtonElement>(null)
  const previous = useRef({ request, collapsed })
  useLayoutEffect(() => {
    if (previous.current.request === request && previous.current.collapsed !== collapsed) {
      toggle.current?.focus({ preventScroll: true })
    }
    previous.current = { request, collapsed }
  }, [request, collapsed])
  return toggle
}

function shouldCollapseOnEscape(event: KeyboardEvent<HTMLElement>): boolean {
  if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing) {
    return false
  }
  const target = event.target
  if (
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLInputElement ||
    target instanceof HTMLSelectElement
  ) {
    return false
  }
  if (target instanceof HTMLElement && target.isContentEditable) {
    return false
  }
  return true
}

function useSessionPendingAsk(sessionId: string | null | undefined) {
  return useAskUserStore((state) => {
    if (!sessionId) return null
    if (state.active?.sessionId === sessionId) return state.active
    return state.queue.find((item) => item.sessionId === sessionId) ?? null
  })
}

function useSessionAskCount(sessionId: string | null | undefined): number {
  return useAskUserStore((state) => {
    if (!sessionId) return 0
    let count = state.active?.sessionId === sessionId ? 1 : 0
    for (const item of state.queue) {
      if (item.sessionId === sessionId) count += 1
    }
    return count
  })
}

/** True whenever `sessionId` has at least one pending approval, elicitation, or ask_user prompt. */
export function useSessionHasPendingDecision(sessionId: string | null | undefined): boolean {
  const hasApproval = useChatStore((state) =>
    Boolean(sessionId && (state.sessions?.[sessionId]?.pendingApprovals?.length ?? 0) > 0)
  )
  const elicitation = useSessionPendingElicitation(sessionId ?? null)
  const ask = useSessionPendingAsk(sessionId)
  return hasApproval || elicitation !== null || ask !== null
}

/**
 * Claims docked `ask_user` rendering for `sessionId` ahead of any arriving
 * prompt so the root fallback `<AskUserDialog>` never flashes for a single
 * render frame before `<SessionDecisionDock>` mounts.
 */
export function useClaimSessionAskDock(
  sessionId: string | null | undefined,
  enabled: boolean
): void {
  useEffect(() => {
    if (!sessionId || !enabled) return
    return useAskUserStore.getState().claimDock(sessionId)
  }, [sessionId, enabled])
}

export function SessionDecisionDock({ sessionId, respondToApproval }: SessionDecisionDockProps) {
  const t = useTranslations("chat.toolApproval")
  const approvals = useSessionPendingApprovals(sessionId)
  const { approval, elicitation, tap, linked } = useSessionDecisionInLine(sessionId)
  const elicitationCount = useExternalElicitationStore((s) => s.bySession[sessionId]?.length ?? 0)
  const ask = useSessionPendingAsk(sessionId)
  const askCount = useSessionAskCount(sessionId)

  // Claim docked rendering for this session's `ask_user` prompts so the root
  // fallback `<AskUserDialog>` stays quiet while this chat pane is mounted.
  useEffect(() => useAskUserStore.getState().claimDock(sessionId), [sessionId])

  const totalPending = approvals.length + elicitationCount + askCount

  const currentKey = approval
    ? `approval:${approval.requestId}`
    : elicitation
      ? `elicitation:${elicitation.request.id}`
      : ask
        ? `ask:${ask.id}`
        : null

  // Keyed to the active decision id so every newly arriving request opens
  // expanded automatically without an effect-driven state reset.
  const [collapsedForKey, setCollapsedForKey] = useState<string | null>(null)
  // Tapping a notification is asking to see its decision, folded or not.
  const [seenTap, setSeenTap] = useState(tap)
  if (seenTap !== tap) {
    setSeenTap(tap)
    setCollapsedForKey(null)
  }
  const collapsed = currentKey !== null && collapsedForKey === currentKey
  const toggle = useDockToggleFocus(currentKey, collapsed)

  const respondApproval = useCallback(
    async (decision: ApprovalDecision, options?: ApprovalResponseOptions) => {
      if (!approval) return
      await routeChatApprovalDecision(approval, decision, respondToApproval, options)
    },
    [approval, respondToApproval]
  )

  const handleDismissApproval = useCallback(() => {
    if (!approval) return
    useChatStore.getState().clearApproval(approval.requestId, sessionId)
  }, [approval, sessionId])

  const handleCancelRun = useCallback((runId: string) => {
    void import("@/lib/ai/agent/execution/delegation/cancel-subagent").then(
      ({ cancelSubagentRun }) => cancelSubagentRun(runId)
    )
  }, [])

  if (!currentKey) return null

  if (approval) {
    const meta = parseToolDisplayMeta(approval)
    const isDestructive = approval.toolAnnotations?.destructiveHint === true
    const interrupted = approval.status === "interrupted"
    const hasEmbeddedElicitation = Boolean(approvalElicitationRequest(approval))
    // Never offer a 1-click blind Allow on the collapsed strip when the call
    // requires filling an elicitation form, reviews enforced outbound
    // recipients, defaults to No, carries a destructive hint, or can only be
    // granted for good.
    const allowCollapsedQuickAllow =
      !interrupted &&
      !hasEmbeddedElicitation &&
      !approval.outbound?.enforced &&
      approval.defaultToNo !== true &&
      approval.standingAllowOnly !== true &&
      !isDestructive
    const allowCollapsedQuickDeny = !interrupted && !hasEmbeddedElicitation

    return (
      <div
        role="region"
        aria-label={t("dockRegionLabel")}
        data-testid="session-decision-dock"
        data-kind="tool-approval"
        data-tone={isDestructive ? "danger" : "warning"}
        data-collapsed={collapsed || undefined}
        className={
          collapsed
            ? "flex items-center justify-between gap-2 bg-warning/12 px-3.5 py-2 text-xs"
            : "flex min-w-0 flex-col bg-popover"
        }
        onKeyDown={(event) => {
          if (!collapsed && shouldCollapseOnEscape(event)) {
            event.preventDefault()
            setCollapsedForKey(currentKey)
          }
        }}
      >
        {collapsed ? (
          <>
            <div className="flex min-w-0 items-center gap-2">
              <DecisionPill tone={isDestructive ? "danger" : "warning"}>
                {totalPending > 1
                  ? t("queuedCount", { current: 1, total: totalPending })
                  : t("waitingForApproval")}
              </DecisionPill>
              <span className="min-w-0 truncate font-medium text-foreground">{meta.title}</span>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {allowCollapsedQuickDeny && (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  className="text-destructive hover:text-destructive"
                  onClick={() => void respondApproval("deny")}
                  data-testid="dock-quick-deny"
                >
                  {t("deny")}
                </Button>
              )}
              {allowCollapsedQuickAllow && (
                <Button
                  type="button"
                  size="xs"
                  onClick={() => void respondApproval("allow")}
                  data-testid="dock-quick-allow"
                >
                  {t("allowOnce")}
                </Button>
              )}
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => setCollapsedForKey(null)}
                ref={toggle}
                data-testid="dock-expand"
              >
                {t("expandDock")}
                <ChevronUpIcon className="size-3.5" aria-hidden="true" />
              </Button>
            </div>
          </>
        ) : (
          <div className="flex items-start gap-2.5 px-3.5 pt-3 pb-2">
            <DecisionIconBadge tone={isDestructive ? "danger" : "warning"} size="sm">
              <ShieldAlertIcon />
            </DecisionIconBadge>
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex items-start justify-between gap-2">
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <h3 className="text-[13.5px] leading-snug font-semibold text-foreground">
                    {meta.title || t("titleFallback", { tool: approval.toolName })}
                  </h3>
                  {isDestructive && (
                    <DecisionPill tone="danger" data-testid="approval-destructive-badge">
                      {t("destructiveHint")}
                    </DecisionPill>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  {totalPending > 1 && (
                    <DecisionPill data-testid="dock-queue-badge">
                      {t("queuedCount", { current: 1, total: totalPending })}
                    </DecisionPill>
                  )}
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => setCollapsedForKey(currentKey)}
                    ref={toggle}
                    data-testid="dock-collapse"
                  >
                    {t("collapseDock")}
                    <ChevronDownIcon className="size-3.5" aria-hidden="true" />
                  </Button>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {linked && (
                  <DecisionPill tone="info" data-testid="dock-linked-badge">
                    {t("fromNotification")}
                  </DecisionPill>
                )}
                {meta.sourceKind === "plugin-tools" && (
                  <DecisionPill>{t("sourcePluginTools")}</DecisionPill>
                )}
                {meta.sourceKind === "mcp" && meta.serverLabel && (
                  <DecisionPill>{t("sourceMcp", { server: meta.serverLabel })}</DecisionPill>
                )}
                {meta.showRawName && (
                  <DecisionPill mono title={meta.rawName}>
                    {meta.rawName}
                  </DecisionPill>
                )}
              </div>
            </div>
          </div>
        )}
        <Activity mode={collapsed ? "hidden" : "visible"}>
          <PendingDecisionSurface
            decision={{ kind: "tool-approval", approval }}
            status={interrupted ? "interrupted" : "pending"}
            layout="dock"
            onApprovalRespond={respondApproval}
            onDismiss={handleDismissApproval}
            onCancelRun={handleCancelRun}
          />
        </Activity>
      </div>
    )
  }

  if (elicitation) {
    return (
      <DockedExternalElicitation
        key={elicitation.request.id}
        sessionId={sessionId}
        pending={elicitation}
        totalPending={totalPending}
        linked={linked}
        collapsed={collapsed}
        onToggleCollapse={() => setCollapsedForKey(collapsed ? null : currentKey)}
      />
    )
  }

  if (ask) {
    return (
      <DockedAskUser
        ask={ask}
        totalPending={totalPending}
        collapsed={collapsed}
        onToggleCollapse={() => setCollapsedForKey(collapsed ? null : currentKey)}
      />
    )
  }

  return null
}

function DockedExternalElicitation({
  sessionId,
  pending,
  totalPending,
  linked,
  collapsed,
  onToggleCollapse,
}: {
  sessionId: string
  pending: PendingExternalElicitation
  totalPending: number
  linked: boolean
  collapsed: boolean
  onToggleCollapse: () => void
}) {
  const t = useTranslations("externalAgent.elicitation")
  const tApproval = useTranslations("chat.toolApproval")
  const [submitting, setSubmitting] = useState(false)
  const [failed, setFailed] = useState(false)
  const inFlight = useRef(false)

  const title = pending.request.requestedSchema?.title || t("title")
  const toggle = useDockToggleFocus(pending.request.id, collapsed)
  const hostUnsupported = pending.hostAnswersUnsupported === true

  const respond = async (response: AcpElicitationResponse) => {
    if (inFlight.current) return
    inFlight.current = true
    setSubmitting(true)
    setFailed(false)
    try {
      const { deliverExternalElicitation } =
        await import("@/lib/ai/agent/external/session/chat-decision-bridge")
      await deliverExternalElicitation(pending, response, { strict: true })
      useExternalElicitationStore.getState().remove(sessionId, pending.request.id)
    } catch {
      inFlight.current = false
      setSubmitting(false)
      setFailed(true)
    }
  }

  return (
    <div
      role="region"
      aria-label={tApproval("dockRegionLabel")}
      data-testid="session-decision-dock"
      data-kind="elicitation"
      data-tone="info"
      data-collapsed={collapsed || undefined}
      className={
        collapsed
          ? "flex items-center justify-between gap-2 bg-info/10 px-3.5 py-2 text-xs"
          : "flex min-w-0 flex-col bg-popover"
      }
      onKeyDown={(event) => {
        if (!collapsed && shouldCollapseOnEscape(event)) {
          event.preventDefault()
          onToggleCollapse()
        }
      }}
    >
      {collapsed ? (
        <>
          <div className="flex min-w-0 items-center gap-2">
            <DecisionPill tone="info">{title}</DecisionPill>
            <span className="min-w-0 truncate text-foreground">{pending.request.message}</span>
          </div>
          <Button type="button" ref={toggle} size="xs" variant="ghost" onClick={onToggleCollapse}>
            {tApproval("expandDock")}
            <ChevronUpIcon className="size-3.5" aria-hidden="true" />
          </Button>
        </>
      ) : (
        <div className="flex items-start gap-2.5 px-3.5 pt-3 pb-2">
          <DecisionIconBadge tone="info" size="sm">
            <MessageCircleQuestion />
          </DecisionIconBadge>
          <div className="min-w-0 flex-1">
            <div className="flex items-start justify-between gap-2">
              <h3 className="text-[13.5px] leading-snug font-semibold text-foreground">{title}</h3>
              <div className="flex shrink-0 items-center gap-1">
                {totalPending > 1 && (
                  <DecisionPill>
                    {tApproval("queuedCount", { current: 1, total: totalPending })}
                  </DecisionPill>
                )}
                <Button
                  type="button"
                  ref={toggle}
                  size="xs"
                  variant="ghost"
                  onClick={onToggleCollapse}
                >
                  {tApproval("collapseDock")}
                  <ChevronDownIcon className="size-3.5" aria-hidden="true" />
                </Button>
              </div>
            </div>
            {linked && (
              <DecisionPill tone="info" data-testid="dock-linked-badge">
                {tApproval("fromNotification")}
              </DecisionPill>
            )}
            {hostUnsupported && (
              <p
                role="alert"
                className="mt-1 text-xs text-destructive"
                data-testid="elicitation-host-unsupported"
              >
                {t("hostAnswersUnsupported")}
              </p>
            )}
            {failed && (
              <p role="alert" className="mt-1 text-xs text-destructive">
                {t("responseFailed")}
              </p>
            )}
          </div>
        </div>
      )}
      <Activity mode={collapsed ? "hidden" : "visible"}>
        <PendingDecisionSurface
          decision={{ kind: "elicitation", request: pending.request }}
          status={submitting ? "responding" : "pending"}
          mode={hostUnsupported ? "observe" : "control"}
          layout="dock"
          onElicitationRespond={respond}
        />
      </Activity>
    </div>
  )
}

function DockedAskUser({
  ask,
  totalPending,
  collapsed,
  onToggleCollapse,
}: {
  ask: NonNullable<ReturnType<typeof useSessionPendingAsk>>
  totalPending: number
  collapsed: boolean
  onToggleCollapse: () => void
}) {
  const t = useTranslations("chat.askUser")
  const toggle = useDockToggleFocus(ask.id, collapsed)
  const tApproval = useTranslations("chat.toolApproval")
  const resolveRequest = useAskUserStore((s) => s.resolveRequest)
  const textLabel = t("textPlaceholder")
  const elicitation = useMemo(
    () => toAskUserElicitationRequest(ask.id, ask.request, textLabel),
    [ask.id, ask.request, textLabel]
  )
  const [values, setValues] = useState<ElicitationValues>(() =>
    initialElicitationValues(elicitation.requestedSchema?.properties ?? {})
  )
  const [prevId, setPrevId] = useState(ask.id)
  if (ask.id !== prevId) {
    setPrevId(ask.id)
    setValues(initialElicitationValues(elicitation.requestedSchema?.properties ?? {}))
  }

  const { selected, text } = readAskUserAnswer(values)
  const canSubmit = selected.length > 0 || (ask.request.allowText && text.trim().length > 0)

  const submit = () => {
    if (!canSubmit) return
    resolveRequest(ask.id, { selected, text, cancelled: false })
  }

  const dismiss = () => resolveRequest(ask.id, { selected: [], text: "", cancelled: true })

  if (collapsed) {
    return (
      <div
        role="region"
        aria-label={tApproval("dockRegionLabel")}
        data-testid="session-decision-dock"
        data-collapsed="true"
        data-tone="info"
        className="flex items-center justify-between gap-2 bg-info/10 px-3.5 py-2 text-xs"
      >
        <div className="flex min-w-0 items-center gap-2">
          <DecisionPill tone="info">{t("title")}</DecisionPill>
          <span className="min-w-0 truncate text-foreground">{ask.request.question}</span>
        </div>
        <Button type="button" ref={toggle} size="xs" variant="ghost" onClick={onToggleCollapse}>
          {tApproval("expandDock")}
          <ChevronUpIcon className="size-3.5" aria-hidden="true" />
        </Button>
      </div>
    )
  }

  return (
    <div
      role="region"
      aria-label={tApproval("dockRegionLabel")}
      data-testid="session-decision-dock"
      data-kind="ask-user"
      data-tone="info"
      className="flex min-w-0 flex-col bg-popover"
      onKeyDown={(e) => {
        if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
          e.preventDefault()
          submit()
        } else if (shouldCollapseOnEscape(e)) {
          e.preventDefault()
          onToggleCollapse()
        }
      }}
    >
      <div className="flex items-start gap-2.5 px-3.5 pt-3 pb-2">
        <DecisionIconBadge tone="info" size="sm">
          <MessageCircleQuestion />
        </DecisionIconBadge>
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex items-start justify-between gap-2">
            <h3 className="text-[13.5px] leading-snug font-semibold text-foreground">
              {t("title")}
            </h3>
            <div className="flex shrink-0 items-center gap-1">
              {totalPending > 1 && (
                <DecisionPill>
                  {tApproval("queuedCount", { current: 1, total: totalPending })}
                </DecisionPill>
              )}
              <Button
                type="button"
                ref={toggle}
                size="xs"
                variant="ghost"
                onClick={onToggleCollapse}
              >
                {tApproval("collapseDock")}
                <ChevronDownIcon className="size-3.5" aria-hidden="true" />
              </Button>
            </div>
          </div>
          <p className="whitespace-pre-wrap text-xs leading-relaxed text-muted-foreground">
            {ask.request.question}
          </p>
        </div>
      </div>

      <div className="max-h-[32vh] min-h-0 flex-1 space-y-2 overflow-y-auto px-3.5 pb-3">
        {ask.request.multiSelect && (
          <p className="text-xs text-muted-foreground">{t("multiHint")}</p>
        )}
        <ElicitationForm request={elicitation} values={values} onValuesChange={setValues} />
      </div>

      <div className="flex shrink-0 items-center justify-between gap-2 bg-muted/65 px-3.5 py-2">
        <span className="text-xs text-muted-foreground">{t("submitHint")}</span>
        <div className="flex items-center gap-2">
          <Button type="button" size="sm" variant="ghost" onClick={dismiss}>
            {t("dismiss")}
          </Button>
          <Button type="button" size="sm" onClick={submit} disabled={!canSubmit}>
            {t("submit")}
          </Button>
        </div>
      </div>
    </div>
  )
}
