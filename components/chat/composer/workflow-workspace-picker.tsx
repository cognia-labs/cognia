"use client"

import { useEffect, useRef, useSyncExternalStore } from "react"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  attachInheritedWorkflowRenderer,
  workflowRenderer,
  rendererRevision,
  subscribeWorkflowRenderer,
} from "@/lib/task-workspace/workflow-channel"
import { useTranslations } from "next-intl"
import {
  selectWorkflowWorkspace,
  subscribeWorkflowChoices,
  workflowChoiceRevision,
  workflowChoices,
  workflowSelection,
} from "@/lib/task-workspace/workflow-selection"

export function WorkflowWorkspacePicker({
  sessionId,
  squadId,
  disabled,
}: {
  sessionId: string
  squadId?: string | null
  disabled: boolean
}) {
  const t = useTranslations("worktreeWorkflow")
  const reviewButton = useRef<HTMLButtonElement>(null)
  const status = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    attachInheritedWorkflowRenderer({ sessionId, squadId: squadId ?? undefined })
  }, [sessionId, squadId])
  useSyncExternalStore(subscribeWorkflowChoices, workflowChoiceRevision, () => 0)
  useSyncExternalStore(subscribeWorkflowRenderer, rendererRevision, () => 0)
  const client = workflowRenderer(sessionId)
  const v = client?.view
  const choices = v?.choices ?? workflowChoices()
  const selection = v
    ? v.state === "available"
      ? undefined
      : { id: v.selected ?? "", state: v.state, squadId: v.squadId }
    : workflowSelection(sessionId)
  const r = v?.review
  const permission = v?.permission
  const toolText = useTranslations("chat.toolApproval")
  const reviewText = useTranslations("worktreeWorkflow.workflowReview")
  if (!choices.length && !selection) return null
  const team = squadId ?? undefined
  if (selection && (selection.state === "unavailable" || selection.squadId !== team))
    return (
      <span role="alert" className="text-destructive text-xs">
        {v?.result && ["invalid", "conflict", "occupied", "unconfirmed"].includes(v.result)
          ? reviewText(v.result)
          : t("workflowUnavailable")}
      </span>
    )
  return (
    <>
      <select
        className="max-w-44 truncate rounded-md border bg-background px-2 py-1 text-xs"
        aria-label={team ? t("squadGraph") : t("chatGraph")}
        disabled={disabled || !!selection}
        value={selection?.id ?? ""}
        onChange={(event) => {
          if (client) {
            client.select(event.currentTarget.value)
            return
          }
          void selectWorkflowWorkspace(event.currentTarget.value, {
            sessionId,
            squadId: team,
          }).catch(() => {
            /* The catalog publishes the failure to this session. */
          })
        }}
      >
        <option value="" disabled>
          {team ? t("squadGraph") : t("chatGraph")}
        </option>
        {choices.map((choice) => (
          <option key={choice.id} value={choice.id}>
            {choice.label} · {choice.providerId} ·{" "}
            {team || !choice.propose ? t("graphRead") : t("graphPropose")}
          </option>
        ))}
      </select>
      {client && (
        <span ref={status} tabIndex={-1} role="status" className="text-xs">
          {v?.result && reviewText(v.result)}
        </span>
      )}
      {client && permission && (
        <Dialog
          open
          key={permission.id}
          onOpenChange={(open) => {
            if (!open) client.permit(permission.id, false)
          }}
        >
          <DialogContent
            className="max-h-[85dvh] overflow-auto"
            onCloseAutoFocus={(event) => {
              event.preventDefault()
              status.current?.focus()
            }}
          >
            <DialogHeader>
              <DialogTitle>{toolText("titleFallback", { tool: permission.tool })}</DialogTitle>
              <DialogDescription className="break-all">
                {team ? t("squadGraph") : t("chatGraph")} · {permission.workflowId}
              </DialogDescription>
            </DialogHeader>
            <pre
              tabIndex={0}
              aria-label={toolText("inputLabel")}
              className="max-h-52 overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted p-2 text-xs"
            >
              {JSON.stringify(permission.input, null, 2)}
            </pre>
            <DialogFooter>
              <Button
                variant="outline"
                type="button"
                onClick={() => client.permit(permission.id, false)}
              >
                {toolText("deny")}
              </Button>
              <Button type="button" onClick={() => client.permit(permission.id, true)}>
                {toolText("allowOnce")}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
      {client && !permission && v?.next && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          ref={reviewButton}
          disabled={disabled}
          onClick={() => {
            if (v.next) client.review(v.next)
          }}
        >
          {reviewText(
            v.next === "rollback"
              ? "rollbackAction"
              : v.next === "recover"
                ? "recoverAction"
                : "reviewAction"
          )}
        </Button>
      )}
      {client && !permission && r && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) client.decide(r.reviewId, false)
          }}
        >
          <DialogContent
            className="max-h-[85dvh] overflow-auto"
            onCloseAutoFocus={(event) => {
              event.preventDefault()
              const target = reviewButton.current
              if (target && !target.disabled) target.focus()
              else status.current?.focus()
            }}
          >
            <DialogHeader>
              <DialogTitle>
                {reviewText(r.action === "rollback" ? "rollbackAction" : "reviewAction")}
              </DialogTitle>
              <DialogDescription className="break-all">
                {reviewText("reviewScope", {
                  space: r.spaceId,
                  run: r.runId,
                  workflow: r.workflowId,
                  path: r.path,
                })}
                <br />
                {r.headOid}
              </DialogDescription>
            </DialogHeader>
            {(
              [
                ["previousGraph", r.before, r.beforeSha256],
                ["proposedGraph", r.after, r.afterSha256],
              ] as const
            ).map(([label, body, hash]) => (
              <section key={label} className="min-w-0">
                <h3 className="font-medium">{reviewText(label)}</h3>
                <code className="break-all text-xs">{hash}</code>
                <pre
                  tabIndex={0}
                  aria-label={reviewText(label)}
                  className="max-h-44 overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted p-2 text-xs"
                >
                  {body}
                </pre>
              </section>
            ))}
            <DialogFooter>
              <Button
                variant="outline"
                type="button"
                onClick={() => client.decide(r.reviewId, false)}
              >
                {reviewText("denyAction")}
              </Button>
              <Button type="button" onClick={() => client.decide(r.reviewId, true)}>
                {reviewText(r.action === "rollback" ? "approveRollback" : "approveApply")}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </>
  )
}
