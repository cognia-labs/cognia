"use client"

import { useEffect, useRef, useState, useSyncExternalStore } from "react"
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
  desktopWorkflowChoices,
  selectDesktopWorkflow,
} from "@/lib/task-workspace/workflow-desktop"
import {
  selectWorkflowWorkspace,
  subscribeWorkflowChoices,
  workflowChoiceRevision,
  workflowChoices,
  workflowSelection,
} from "@/lib/task-workspace/workflow-selection"

async function readDesktopSquads() {
  const { useAgentTeamStore } = await import("@/stores/squads/agent-team-store/store")
  return useAgentTeamStore.getState()
}

export function WorkflowWorkspacePicker({
  sessionId,
  createSession,
  squads,
  squadId,
  disabled,
}: {
  sessionId?: string
  createSession?: (squadId?: string) => Promise<string>
  squads?: readonly { id: string; name: string; memberCount: number }[]
  squadId?: string | null
  disabled: boolean
}) {
  const t = useTranslations("worktreeWorkflow")
  const [desktop, setDesktop] = useState<Awaited<ReturnType<typeof desktopWorkflowChoices>>>([])
  const [trust, setTrust] = useState<{
    profile: (typeof desktop)[number]
    requestedTeam?: string
  }>()
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let live = true
    void desktopWorkflowChoices().then(
      (rows) => {
        if (live && rows.length) setDesktop(rows)
      },
      () => {
        if (live) setFailed(true)
      }
    )
    return () => {
      live = false
    }
  }, [sessionId, squadId])
  const [opening, setOpening] = useState(false)
  const reviewButton = useRef<HTMLButtonElement>(null)
  const status = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    if (sessionId) attachInheritedWorkflowRenderer({ sessionId, squadId: squadId ?? undefined })
  }, [sessionId, squadId])
  useSyncExternalStore(subscribeWorkflowChoices, workflowChoiceRevision, () => 0)
  useSyncExternalStore(subscribeWorkflowRenderer, rendererRevision, () => 0)
  const client = sessionId ? workflowRenderer(sessionId) : undefined
  const v = client?.view
  const reconnect =
    v?.state === "unavailable" && v.squadId === (squadId ?? undefined) && desktop.length > 0
  const choices = reconnect
    ? desktop
    : (v?.choices ?? (desktop.length ? desktop : sessionId ? workflowChoices() : []))
  const selection = v
    ? v.state === "available"
      ? undefined
      : { id: v.selected ?? "", state: v.state, squadId: v.squadId }
    : sessionId
      ? workflowSelection(sessionId)
      : undefined
  const r = v?.review
  const permission = v?.permission
  const toolText = useTranslations("chat.toolApproval")
  const reviewText = useTranslations("worktreeWorkflow.workflowReview")
  if (failed || (!choices.length && !selection))
    return failed ? <span role="alert">{t("workflowUnavailable")}</span> : null
  const team = squadId ?? undefined
  if (!reconnect && selection && (selection.state === "unavailable" || selection.squadId !== team))
    return (
      <span role="alert" className="text-destructive text-xs">
        {v?.result && ["invalid", "conflict", "occupied", "unconfirmed"].includes(v.result)
          ? reviewText(v.result)
          : t("workflowUnavailable")}
      </span>
    )
  const connect = (profile: (typeof desktop)[number], requestedTeam?: string) => {
    if (opening || disabled || (!sessionId && !createSession)) return
    setOpening(true)
    const targetTeam = sessionId ? team : requestedTeam
    void (sessionId ? Promise.resolve(sessionId) : createSession!(targetTeam))
      .then((id) =>
        selectDesktopWorkflow({ sessionId: id, squadId: targetTeam }, profile, readDesktopSquads)
      )
      .catch(() => setFailed(true))
      .finally(() => setOpening(false))
  }
  return (
    <>
      {trust && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setTrust(undefined)
          }}
        >
          <DialogContent>
            <DialogHeader>
              <DialogTitle>
                {t("pluginTrustTitle", { plugin: trust.profile.providerId })}
              </DialogTitle>
              <DialogDescription>
                {t("pluginTrustBody", { workspace: trust.profile.label })}
              </DialogDescription>
            </DialogHeader>
            <code className="break-all text-xs">
              {t("pluginPackageDigest")} {trust.profile.packageSha256}
            </code>
            <DialogFooter>
              <Button variant="outline" onClick={() => setTrust(undefined)}>
                {t("pluginCancel")}
              </Button>
              <Button
                onClick={() => {
                  setTrust(undefined)
                  connect(trust.profile, trust.requestedTeam)
                }}
              >
                {t("pluginConnect")}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
      {reconnect && (
        <span role="alert" className="text-destructive text-xs">
          {t("workflowUnavailable")}
        </span>
      )}
      <select
        className="max-w-44 truncate rounded-md border bg-background px-2 py-1 text-xs"
        aria-label={team ? t("squadGraph") : t("chatGraph")}
        disabled={disabled || opening || (!!selection && !reconnect)}
        value={selection?.id ?? ""}
        onChange={(event) => {
          if (client && !reconnect) {
            client.select(event.currentTarget.value)
            return
          }
          const selected = event.currentTarget.selectedOptions[0]
          const id = selected?.dataset.workspace ?? event.currentTarget.value
          const requestedTeam = selected?.dataset.squad
          const profile = desktop.find((c) => c.id === id)
          if (profile) {
            if (profile.packageSha256) setTrust({ profile, requestedTeam })
            else connect(profile, requestedTeam)
            return
          }
          if (!sessionId) return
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
        {!sessionId &&
          squads
            ?.filter((s) => s.memberCount > 1)
            .map((s) => (
              <optgroup key={s.id} label={t("squadGraph") + " · " + s.name}>
                {desktop.map((choice) => (
                  <option
                    key={choice.id}
                    value={JSON.stringify([s.id, choice.id])}
                    data-squad={s.id}
                    data-workspace={choice.id}
                  >
                    {s.name} · {choice.label} · {t("graphRead")}
                  </option>
                ))}
              </optgroup>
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
