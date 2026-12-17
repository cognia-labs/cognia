"use client"

/**
 * Fallback modal wrapper around the shared decision surface.
 *
 * Interactive chat panes now render pending tool approvals inside the
 * skin-aware Fused Upper Deck (`SessionDecisionDock`) so the transcript,
 * floating PiP windows, and sidebar remain visible. This modal stays as the
 * non-composer fallback (read-only/subagent panes or standalone callers) and
 * uses the unified 3-zone `DecisionDialogShell`.
 */

import { useTranslations } from "next-intl"
import { ShieldAlertIcon } from "lucide-react"

import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { PendingDecisionSurface } from "@/components/chat/decisions/pending-decision-surface"
import { parseToolDisplayMeta } from "@/components/chat/decisions/tool-decision-content"
import {
  DECISION_DIALOG_CONTENT_CLASS,
  DecisionDialogHeader,
  DecisionPill,
} from "@/components/shared/decision-dialog-shell"
import { cn } from "@/lib/utils"
import type {
  ApprovalDecision,
  ApprovalResponseOptions,
  PendingApproval,
} from "@cognia/agent-config-types"

interface Props {
  approval: PendingApproval | null
  onRespond: (decision: ApprovalDecision, options?: ApprovalResponseOptions) => void | Promise<void>
  /** Dismiss an `interrupted` approval (the waiter is gone — there is nothing
   * to answer). Required to clear the honest-notice card. */
  onDismiss?: () => void
  /** Cancel the whole subagent run behind a subagent-origin approval (deny-one
   * denies a single tool call; this aborts the run). Optional. */
  onCancelRun?: (runId: string) => void
}

export function ToolApprovalDialog({ approval, onRespond, onDismiss, onCancelRun }: Props) {
  const t = useTranslations("chat.toolApproval")
  const meta = approval ? parseToolDisplayMeta(approval) : null
  const isDestructive = approval?.toolAnnotations?.destructiveHint === true

  return (
    <Dialog open={!!approval}>
      <DialogContent
        // The Claude side blocks until we respond — preventing close avoids
        // an "X" button that would orphan the pending Promise.
        showCloseButton={false}
        aria-describedby={undefined}
        className={cn(DECISION_DIALOG_CONTENT_CLASS, "sm:max-w-xl")}
      >
        {approval && meta ? (
          <>
            <DecisionDialogHeader
              tone={isDestructive ? "danger" : "warning"}
              icon={<ShieldAlertIcon />}
              badge={
                isDestructive ? (
                  <DecisionPill tone="danger" data-testid="approval-destructive-badge">
                    {t("destructiveHint")}
                  </DecisionPill>
                ) : null
              }
              meta={
                <>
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
                </>
              }
            >
              <DialogTitle className="text-[15px] leading-snug font-semibold">
                {meta.title || t("titleFallback", { tool: approval.toolName })}
              </DialogTitle>
            </DecisionDialogHeader>

            <PendingDecisionSurface
              decision={{ kind: "tool-approval", approval }}
              status={approval.status === "interrupted" ? "interrupted" : "pending"}
              layout="modal"
              onApprovalRespond={onRespond}
              onDismiss={onDismiss}
              onCancelRun={onCancelRun}
            />
          </>
        ) : null}
      </DialogContent>
    </Dialog>
  )
}
