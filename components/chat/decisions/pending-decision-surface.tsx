"use client"

/**
 * One open decision — body and actions — with no container of its own.
 *
 * Three surfaces ask the user the same questions and used to answer them three
 * different ways: the desktop tool dialog, the external-agent elicitation
 * dialog, and the remote session queue. Only the first two agreed on anything.
 * This is the single place that decides, for a given **kind** and **status**,
 * what may be shown and what may be pressed; the caller supplies the modal, the
 * card, or the drawer row around it.
 *
 * Two rules it exists to hold:
 *
 * 1. **A terminal decision offers no answer.** `interrupted`, `resolved` and
 *    `expired` all mean the runtime is no longer waiting, so Allow and Deny
 *    would be lies. Only Dismiss remains.
 * 2. **The allow direction can be wrapped, never bypassed.** Mobile puts the
 *    biometric guard on it. `confirmAllow` is the seam; deny is not wrapped,
 *    because refusing is the safe direction and making it harder than allowing
 *    inverts the incentive.
 *
 * An outbound ask the policy enforces (ADR-0239, `PendingApproval.outbound`)
 * names its recipients, offers "allow for this request" in place of "allow
 * always" when every recipient can be named, and says a deny fences them. In
 * shadow mode it renders exactly as before. An observer sees no recipients:
 * they come from the arguments it is not shown.
 *
 * `locked-computer-use` renders like a tool approval with the same actions,
 * because that is what it is — a permission decision the Host raised while the
 * screen was locked. It is **not produced yet**: host computer-use consent runs
 * through the automation ConsentBroker on a different plane, so nothing
 * currently constructs a decision with this kind. Kept because the HostState
 * vocabulary names it and the refusal path is live; pinned by a test.
 */

import { approvalElicitationRequest } from "@/lib/mcp/elicitation"
import { useState } from "react"
import { useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import { outboundGrantableForRequest } from "@/lib/policy/action-review/policy"
import { cn } from "@/lib/utils"
import { OutboundRecipients } from "./outbound-recipients"
import { ToolDecisionContent } from "./tool-decision-content"
import {
  coerceElicitationValues,
  ElicitationForm,
  initialElicitationValues,
  isElicitationComplete,
  type ElicitationValues,
} from "./elicitation-form"
import type {
  ApprovalDecision,
  ApprovalResponseOptions,
  PendingApproval,
} from "@cognia/agent-config-types"
import type {
  AcpElicitationRequest,
  AcpElicitationResponse,
} from "@cognia/plugin-contract/types/agent/external-agent"

/** Mirrors `HostStateDecisionKind` — kept structural so this file stays UI-only. */
export type PendingDecisionKind = "tool-approval" | "elicitation" | "locked-computer-use"

/** Mirrors `HostStateDecisionStatus`. */
export type PendingDecisionStatus =
  "pending" | "responding" | "resolved" | "expired" | "interrupted"

/** Statuses in which the runtime is no longer waiting for an answer. */
const TERMINAL_STATUSES: readonly PendingDecisionStatus[] = ["resolved", "expired", "interrupted"]

export type PendingDecision =
  | { kind: "tool-approval" | "locked-computer-use"; approval: PendingApproval }
  | { kind: "elicitation"; request: AcpElicitationRequest }

export interface PendingDecisionSurfaceProps {
  decision: PendingDecision
  status?: PendingDecisionStatus
  /**
   * `observe` renders the question but no way to answer it, and redacts the
   * arguments. A watcher without control cannot resolve the decision, and the
   * arguments are the part carrying file contents, commands and credentials.
   */
  mode?: "control" | "observe"
  /**
   * `options.message` is set only on a deny the user explained ("not that —
   * back it up instead"); the runtime hands it to the model with the refusal.
   */
  onApprovalRespond?: (
    decision: ApprovalDecision,
    options?: ApprovalResponseOptions
  ) => void | Promise<void>
  onElicitationRespond?: (response: AcpElicitationResponse) => void | Promise<void>
  /** Clear a terminal decision. Required for the honest-notice card. */
  onDismiss?: () => void
  /** Abort the whole subagent run behind a subagent-origin approval. */
  onCancelRun?: (runId: string) => void
  /**
   * Wrap the allow direction — the mobile biometric guard. Receives the action;
   * must call it to let the approval through. Absent means no extra gate.
   */
  confirmAllow?: (run: () => Promise<void>) => Promise<void>
  /**
   * Presentation layout:
   * - `inline` (default): unframed body + action group (mobile cards & embeds).
   * - `dock`: bounded scrollable body + compact tonal footer bar for the
   *   composer's fused upper deck (`SessionDecisionDock`).
   * - `modal`: 3-zone dialog body + tonal footer bar (`ToolApprovalDialog`).
   */
  layout?: "inline" | "dock" | "modal"
}

export function PendingDecisionSurface({
  decision,
  status = "pending",
  mode = "control",
  onApprovalRespond,
  onElicitationRespond,
  onDismiss,
  onCancelRun,
  confirmAllow,
  layout = "inline",
}: PendingDecisionSurfaceProps) {
  const terminal = TERMINAL_STATUSES.includes(status)
  const actionable = mode === "control" && !terminal
  const approvalElicitation =
    decision.kind === "tool-approval" ? approvalElicitationRequest(decision.approval) : undefined
  const framed = layout !== "inline"

  return (
    <div
      className={cn("min-w-0", framed ? "flex min-h-0 flex-1 flex-col" : "space-y-3")}
      data-testid="pending-decision-surface"
      data-status={status}
      data-layout={layout}
    >
      {decision.kind === "tool-approval" && approvalElicitation ? (
        <ElicitationDecision
          request={approvalElicitation}
          actionable={actionable}
          responding={status === "responding"}
          layout={layout}
          onRespond={async (response) => {
            const run = async () => {
              await onApprovalRespond?.(
                response.action === "accept" ? "allow" : "deny",
                response.action === "accept"
                  ? {
                      updatedInput: { ...decision.approval.input, content: response.content ?? {} },
                    }
                  : undefined
              )
            }
            if (response.action === "accept" && confirmAllow) await confirmAllow(run)
            else await run()
          }}
          onDismiss={terminal ? onDismiss : undefined}
        />
      ) : decision.kind === "elicitation" ? (
        <ElicitationDecision
          request={decision.request}
          actionable={actionable}
          responding={status === "responding"}
          layout={layout}
          onRespond={onElicitationRespond}
          onDismiss={terminal ? onDismiss : undefined}
        />
      ) : (
        <ApprovalDecisionBody
          approval={decision.approval}
          mode={mode}
          actionable={actionable}
          responding={status === "responding"}
          layout={layout}
          onRespond={onApprovalRespond}
          onDismiss={terminal ? onDismiss : undefined}
          onCancelRun={onCancelRun}
          confirmAllow={confirmAllow}
        />
      )}
    </div>
  )
}

function ApprovalDecisionBody({
  approval,
  mode,
  actionable,
  responding,
  layout,
  onRespond,
  onDismiss,
  onCancelRun,
  confirmAllow,
}: {
  approval: PendingApproval
  mode: "control" | "observe"
  actionable: boolean
  responding: boolean
  layout: "inline" | "dock" | "modal"
  onRespond?: (
    decision: ApprovalDecision,
    options?: ApprovalResponseOptions
  ) => void | Promise<void>
  onDismiss?: () => void
  onCancelRun?: (runId: string) => void
  confirmAllow?: (run: () => Promise<void>) => Promise<void>
}) {
  const t = useTranslations("chat.toolApproval")
  const outbound = mode === "control" && approval.outbound?.enforced ? approval.outbound : undefined
  // Keyed to the request id so a half-written note never carries over to the next ask.
  const [reasonState, setReasonState] = useState<{
    requestId: string
    open: boolean
    text: string
  }>({ requestId: approval.requestId, open: false, text: "" })
  const reasonOpen = reasonState.requestId === approval.requestId && reasonState.open
  const reasonText = reasonState.requestId === approval.requestId ? reasonState.text : ""
  const setReasonOpen = (open: boolean) =>
    setReasonState({ requestId: approval.requestId, open, text: open ? reasonText : "" })
  const setReasonText = (text: string) =>
    setReasonState({ requestId: approval.requestId, open: true, text })

  const respond = async (decision: ApprovalDecision, options?: ApprovalResponseOptions) => {
    if (!onRespond) return
    const answer = () => (options ? onRespond(decision, options) : onRespond(decision))
    // Deny is never wrapped: refusing is the safe direction, and putting a
    // biometric prompt in front of it would make the cautious answer the
    // expensive one.
    if (decision === "deny" || !confirmAllow) {
      await answer()
      return
    }
    await confirmAllow(async () => {
      await answer()
    })
  }

  const framed = layout !== "inline"
  const bodyContent = (
    <>
      <ToolDecisionContent approval={approval} mode={mode} hideToolHeader={framed} />
      {outbound ? <OutboundRecipients targets={outbound.targets} fenceNotice={actionable} /> : null}
      {actionable && approval.standingAllowOnly ? (
        <p className="text-xs text-muted-foreground" data-testid="decision-standing-only">
          {t("standingAllowOnly")}
        </p>
      ) : null}
      {framed && actionable && reasonOpen ? (
        <DenyWithReasonForm
          reason={reasonText}
          responding={responding}
          onChange={setReasonText}
          onCancel={() => setReasonOpen(false)}
          onSubmit={(message) => void respond("deny", { message })}
        />
      ) : null}
    </>
  )

  if (!framed) {
    return (
      <>
        {bodyContent}
        {onDismiss ? (
          <div className="flex justify-end">
            <Button variant="secondary" size="sm" onClick={onDismiss}>
              {t("dismiss")}
            </Button>
          </div>
        ) : actionable ? (
          <>
            <ApprovalActions
              approval={approval}
              responding={responding}
              onAllowOnce={() => void respond("allow")}
              onAllowAlways={() => void respond("allow_always")}
              onAllowForRequest={
                outbound && outboundGrantableForRequest(outbound)
                  ? () => void respond("allow", { forRequest: true })
                  : undefined
              }
              onDeny={() => void respond("deny")}
              onCancelRun={onCancelRun}
            />
            {reasonOpen ? (
              <DenyWithReasonForm
                reason={reasonText}
                responding={responding}
                onChange={setReasonText}
                onCancel={() => setReasonOpen(false)}
                onSubmit={(message) => void respond("deny", { message })}
              />
            ) : (
              <div className="flex justify-end">
                <Button
                  type="button"
                  variant="link"
                  size="sm"
                  disabled={responding}
                  onClick={() => setReasonOpen(true)}
                  data-testid="decision-deny-with-reason"
                  className="h-auto px-0 text-xs text-muted-foreground hover:text-foreground"
                >
                  {t("denyWithReason")}
                </Button>
              </div>
            )}
          </>
        ) : null}
      </>
    )
  }

  const cancellableRunId =
    approval.origin === "subagent" && onCancelRun ? approval.subagentRunId : undefined

  return (
    <>
      <div
        className={cn(
          "min-h-0 flex-1 space-y-2.5 overflow-y-auto",
          layout === "dock" ? "max-h-[34vh] px-3.5 pb-3" : "px-5 pb-4"
        )}
      >
        {bodyContent}
      </div>
      {onDismiss ? (
        <div
          className={cn(
            "flex shrink-0 justify-end bg-muted/65",
            layout === "dock" ? "px-3.5 py-2" : "px-5 py-3"
          )}
        >
          <Button variant="secondary" size="sm" onClick={onDismiss}>
            {t("dismiss")}
          </Button>
        </div>
      ) : actionable ? (
        <div
          className={cn(
            "flex shrink-0 flex-col-reverse gap-2 bg-muted/65 sm:flex-row sm:items-center sm:justify-between",
            layout === "dock" ? "px-3.5 py-2" : "px-5 py-3"
          )}
        >
          <div className="flex flex-wrap items-center gap-1.5">
            {cancellableRunId && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => onCancelRun?.(cancellableRunId)}
                data-testid="decision-cancel-run"
                className="text-destructive hover:text-destructive"
              >
                {t("cancelRun")}
              </Button>
            )}
            {!reasonOpen && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={responding}
                onClick={() => setReasonOpen(true)}
                data-testid="decision-deny-with-reason"
                className="text-xs text-muted-foreground hover:text-foreground"
              >
                {t("denyWithReason")}
              </Button>
            )}
          </div>
          <ApprovalActions
            approval={approval}
            responding={responding}
            onAllowOnce={() => void respond("allow")}
            onAllowAlways={() => void respond("allow_always")}
            onAllowForRequest={
              outbound && outboundGrantableForRequest(outbound)
                ? () => void respond("allow", { forRequest: true })
                : undefined
            }
            onDeny={() => void respond("deny")}
            compact={layout === "dock"}
          />
        </div>
      ) : null}
    </>
  )
}

/**
 * Inline expandable form for "Deny, and here is what to do instead".
 *
 * Plain Deny stays a single click — the reason is optional, never a toll on the
 * safe direction. Submitting denies the call and hands the note to the model
 * with the refusal.
 */
function DenyWithReasonForm({
  reason,
  responding,
  onChange,
  onCancel,
  onSubmit,
}: {
  reason: string
  responding: boolean
  onChange: (next: string) => void
  onCancel: () => void
  onSubmit: (message: string) => void
}) {
  const t = useTranslations("chat.toolApproval")
  const trimmed = reason.trim()

  const submit = () => {
    if (!trimmed || responding) return
    onSubmit(trimmed)
  }

  return (
    <div className="space-y-2 rounded-lg bg-muted/70 p-2.5" data-testid="decision-deny-reason-form">
      <label className="block text-xs text-muted-foreground" htmlFor="decision-deny-reason">
        {t("denyReasonLabel")}
      </label>
      <Textarea
        id="decision-deny-reason"
        autoFocus
        rows={2}
        value={reason}
        disabled={responding}
        placeholder={t("denyReasonPlaceholder")}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          // Enter answers, Shift+Enter is a newline, Escape folds the note
          // back without answering — the decision is still open.
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault()
            submit()
          } else if (event.key === "Escape") {
            event.preventDefault()
            event.stopPropagation()
            onCancel()
          }
        }}
        className="min-h-14 resize-none bg-popover text-sm"
        data-testid="decision-deny-reason"
      />
      <div className="flex justify-end gap-2">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onCancel}
          data-testid="decision-deny-reason-cancel"
        >
          {t("denyReasonCancel")}
        </Button>
        <Button
          type="button"
          variant="destructive"
          size="sm"
          disabled={!trimmed || responding}
          onClick={submit}
          data-testid="decision-deny-reason-submit"
        >
          {t("denyReasonSubmit")}
        </Button>
      </div>
    </div>
  )
}

/**
 * Allow once / Allow always (or, on an outbound ask, Allow for this request) /
 * Deny as one action group.
 *
 * These used to be three `ConfirmationAction`s in a single non-wrapping row
 * with three different variants (ghost / secondary / default) and a caller
 * `className` that replaced the shared height. On a ~376 px phone the
 * translated labels did not fit and "始终允许" drew over "拒绝".
 *
 * Narrow widths stack: the primary answer full width, then the two secondary
 * answers side by side in equal columns. From `sm` up it is one right-aligned
 * row — Deny, Allow always, Allow once — with Cancel run pushed to the left.
 * Every button shares the default height and radius; the hierarchy is carried
 * by the variant alone: `default` for the primary answer, `outline` for both
 * secondary ones, with Deny in the destructive tone.
 *
 * DOM order is primary-first (and that is the tab order); the visual order on
 * wide screens comes from `flex-row-reverse`.
 */
function ApprovalActions({
  approval,
  responding,
  onAllowOnce,
  onAllowAlways,
  onAllowForRequest,
  onDeny,
  onCancelRun,
  compact = false,
}: {
  approval: PendingApproval
  responding: boolean
  onAllowOnce: () => void
  onAllowAlways: () => void
  /** Offered on an outbound ask whose recipients can all be named (ADR-0239). */
  onAllowForRequest?: () => void
  onDeny: () => void
  onCancelRun?: (runId: string) => void
  compact?: boolean
}) {
  const t = useTranslations("chat.toolApproval")
  // A per-call tool (ADR-0201) or a withheld grant never offers a standing rule.
  const offerAlways = !approval.suppressAlwaysAllowRule && !approval.requiresPerCallApproval
  // An agent whose only approval is one it remembers: that is the primary answer,
  // under its own name, and nothing here says "once".
  const standingOnly = offerAlways && approval.standingAllowOnly === true
  // An outbound ask is never always-allowed; its widest grant is the request.
  const offerRequest = !offerAlways && onAllowForRequest !== undefined
  const cancellableRunId =
    approval.origin === "subagent" && onCancelRun ? approval.subagentRunId : undefined
  const buttonSize = compact ? "sm" : "default"

  return (
    <div
      role="group"
      aria-label={t("actionsTitle")}
      data-testid="decision-actions"
      className="flex flex-col gap-2 sm:flex-row-reverse sm:flex-wrap sm:items-center"
    >
      <Button
        size={buttonSize}
        disabled={responding}
        onClick={standingOnly ? onAllowAlways : onAllowOnce}
        data-testid={standingOnly ? "decision-allow-always" : "decision-allow"}
        className="w-full sm:w-auto"
      >
        {t(standingOnly ? "allowAlways" : "allowOnce")}
      </Button>
      <div
        data-testid="decision-secondary-actions"
        className={cn(
          "grid gap-2 sm:flex sm:flex-row-reverse",
          (offerAlways && !standingOnly) || offerRequest ? "grid-cols-2" : "grid-cols-1"
        )}
      >
        {offerRequest && (
          <Button
            size={buttonSize}
            variant="outline"
            disabled={responding}
            onClick={onAllowForRequest}
            data-testid="decision-allow-for-request"
            className="min-w-0 sm:w-auto"
          >
            <span className="min-w-0 truncate">{t("allowForRequest")}</span>
          </Button>
        )}
        {offerAlways && !standingOnly && (
          <Button
            size={buttonSize}
            variant="outline"
            disabled={responding}
            onClick={onAllowAlways}
            data-testid="decision-allow-always"
            className="min-w-0 sm:w-auto"
          >
            <span className="min-w-0 truncate">{t("allowAlways")}</span>
          </Button>
        )}
        {/* Deny only this tool call; the subagent run remains alive. */}
        <Button
          size={buttonSize}
          variant="outline"
          disabled={responding}
          onClick={onDeny}
          autoFocus={approval.defaultToNo === true}
          data-testid="decision-deny"
          className="min-w-0 text-destructive hover:text-destructive sm:w-auto"
        >
          <span className="min-w-0 truncate">{t("deny")}</span>
        </Button>
      </div>
      {cancellableRunId && (
        <Button
          size={buttonSize}
          variant="ghost"
          onClick={() => onCancelRun?.(cancellableRunId)}
          data-testid="decision-cancel-run"
          className="w-full text-destructive hover:text-destructive sm:mr-auto sm:w-auto"
        >
          {t("cancelRun")}
        </Button>
      )}
    </div>
  )
}

function ElicitationDecision({
  request,
  actionable,
  responding,
  layout,
  onRespond,
  onDismiss,
}: {
  request: AcpElicitationRequest
  actionable: boolean
  responding: boolean
  layout: "inline" | "dock" | "modal"
  onRespond?: (response: AcpElicitationResponse) => void | Promise<void>
  onDismiss?: () => void
}) {
  const t = useTranslations("externalAgent.elicitation")
  const properties = request.requestedSchema?.properties ?? {}
  const required = request.requestedSchema?.required ?? []
  const [values, setValues] = useState<ElicitationValues>(() =>
    initialElicitationValues(properties)
  )
  // Render-phase reset (the documented React idiom for derived-from-props
  // state): no effect, so the new request never paints with the old answers.
  const [valuesForRequest, setValuesForRequest] = useState(request.id)
  if (valuesForRequest !== request.id) {
    setValuesForRequest(request.id)
    setValues(initialElicitationValues(properties))
  }
  const complete = isElicitationComplete(properties, required, values, request)
  const framed = layout !== "inline"

  const respond = (action: AcpElicitationResponse["action"]) =>
    void onRespond?.({
      requestId: request.id,
      action,
      content: action === "accept" ? coerceElicitationValues(properties, values) : undefined,
    })

  const formContent = (
    <>
      <p className="text-sm">{request.message}</p>
      <ElicitationForm
        request={request}
        values={values}
        onValuesChange={setValues}
        disabled={!actionable}
      />
    </>
  )

  const footerContent = onDismiss ? (
    <div className="flex justify-end">
      <Button variant="secondary" size="sm" onClick={onDismiss}>
        {t("dismiss")}
      </Button>
    </div>
  ) : actionable ? (
    <div className="flex justify-end gap-2">
      <Button variant="ghost" size="sm" disabled={responding} onClick={() => respond("decline")}>
        {t("decline")}
      </Button>
      <Button
        size="sm"
        disabled={!complete || responding}
        onClick={() => respond("accept")}
        data-testid="decision-submit"
      >
        {t("submit")}
      </Button>
    </div>
  ) : null

  if (!framed) {
    return (
      <>
        {formContent}
        {footerContent}
      </>
    )
  }

  return (
    <>
      <div
        className={cn(
          "min-h-0 flex-1 space-y-2.5 overflow-y-auto",
          layout === "dock" ? "max-h-[34vh] px-3.5 pb-3" : "px-5 pb-4"
        )}
      >
        {formContent}
      </div>
      {footerContent ? (
        <div
          className={cn("shrink-0 bg-muted/65", layout === "dock" ? "px-3.5 py-2" : "px-5 py-3")}
        >
          {footerContent}
        </div>
      ) : null}
    </>
  )
}
