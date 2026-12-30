"use client"

/**
 * Where this item lives and who put it there (ADR-0179 §1).
 *
 * `createdBy`, `createdAt` and `updatedAt` existed on every app task and no
 * pane rendered them. A user who finds an unfamiliar row needs to tell "I
 * set this up and forgot" from "something set this up on my behalf".
 */

import { useState } from "react"
import { useTranslations } from "next-intl"
import { ArrowUpRightIcon, MessagesSquareIcon, UserCheckIcon } from "lucide-react"
import { toast } from "sonner"
import Link from "next/link"
import { useRouter } from "next/navigation"

import { Button } from "@/components/ui/button"
import { FactList, FactRow } from "@/components/surface/fact-list"
import type { ScheduledTask } from "@/types/scheduler"
import type { UnifiedScheduledItem } from "@/types/scheduler/unified"

import { focusSessionInItsWorkspace } from "@/lib/chat/focus-session"
import { taskActionTarget } from "@/lib/scheduler/task-revision"
import { useExternalAgentStore } from "@/stores/agent/external-agent-store"
import { useSchedulerStore } from "@/stores/scheduler/scheduler-store"

export interface OriginSectionProps {
  item: UnifiedScheduledItem
  task?: ScheduledTask
}

/**
 * Whether a local agent's runs use the person's sign-in (ADR-0243). The button
 * is the confirmation itself: an edit that changes nothing, made by the person.
 */
function AgentSignIn({ task }: { task: ScheduledTask }) {
  const t = useTranslations("scheduler.detail")
  const updateTask = useSchedulerStore((s) => s.updateTask)
  const [busy, setBusy] = useState(false)
  if (task.authorizedBy) return null

  async function confirm() {
    setBusy(true)
    try {
      const updated = await updateTask(task.id, {}, { ...taskActionTarget(task), source: "user" })
      if (updated) toast.success(t("agentSignInConfirmed"))
      else toast.error(t("agentSignInFailed"))
    } catch (error) {
      toast.error(t("agentSignInFailed"), {
        description: error instanceof Error ? error.message : String(error),
      })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-2" data-testid="origin-agent-sign-in">
      <p className="text-xs text-muted-foreground">{t("agentSignInHint")}</p>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="h-7 text-xs"
        disabled={busy}
        onClick={() => void confirm()}
      >
        <UserCheckIcon className="mr-1.5 size-3.5" aria-hidden="true" />
        {t("agentSignInConfirm")}
      </Button>
    </div>
  )
}

export function OriginSection({ item, task }: OriginSectionProps) {
  const t = useTranslations("scheduler")
  const tDetail = useTranslations("scheduler.detail")
  const router = useRouter()
  const createdBy = item.createdBySource ?? task?.createdBy?.kind
  // A network agent signs in at its own end and is never isolated here.
  const agentId = task?.type === "external-agent" ? task.payload?.agentId : undefined
  const networkAgent = useExternalAgentStore((s) => {
    const agent = typeof agentId === "string" ? s.agents[agentId] : undefined
    return !!agent && !agent.process?.command
  })
  const localAgentTask = task?.type === "external-agent" && !networkAgent ? task : undefined
  // An agent that scheduled this recorded the conversation it was in; that is
  // where the user can ask why, or ask for it to be changed.
  const authoringSessionId =
    task?.createdBy?.kind === "agent" ? task.createdBy.sessionId : undefined
  // A link back to the page itself is not an "open elsewhere".
  const externalLink = !item.origin.deepLinkHref.startsWith("/scheduler")

  return (
    <div className="space-y-3">
      <FactList>
        <FactRow label={t("taskType")}>{t(`kindFilter.${item.kind}`)}</FactRow>
        {item.origin.tableName ? (
          <FactRow label={tDetail("storage")} mono>
            {item.origin.tableName}
          </FactRow>
        ) : null}
        {createdBy ? (
          <FactRow label={tDetail("createdBy")}>
            {createdBy === "user" ? tDetail("createdByUser") : t(`authoredBy.${createdBy}`)}
          </FactRow>
        ) : null}
        {localAgentTask ? (
          <FactRow label={tDetail("agentSignIn")}>
            {tDetail(localAgentTask.authorizedBy ? "agentSignInOwn" : "agentSignInNone")}
          </FactRow>
        ) : null}
        {task?.createdAt ? (
          <FactRow label={t("createdAt")}>{new Date(task.createdAt).toLocaleString()}</FactRow>
        ) : null}
        {task?.updatedAt ? (
          <FactRow label={tDetail("updatedAt")}>
            {new Date(task.updatedAt).toLocaleString()}
          </FactRow>
        ) : null}
        <FactRow label={tDetail("identifier")} mono>
          {item.sourceId}
        </FactRow>
      </FactList>
      {localAgentTask ? <AgentSignIn task={localAgentTask} /> : null}
      {authoringSessionId ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-7 text-xs"
          onClick={() =>
            void focusSessionInItsWorkspace(authoringSessionId).then((opened) => {
              if (opened) router.push("/")
            })
          }
          data-testid="origin-open-conversation"
        >
          <MessagesSquareIcon className="mr-1.5 size-3.5" aria-hidden="true" />
          {tDetail("openAuthoringConversation")}
        </Button>
      ) : null}
      {externalLink ? (
        <Button
          asChild
          size="sm"
          variant="outline"
          className="h-7 text-xs"
          data-testid="origin-open-source"
        >
          <Link href={item.origin.deepLinkHref}>
            <ArrowUpRightIcon className="mr-1.5 size-3.5" aria-hidden="true" />
            {item.kind === "workflow"
              ? t("openInWorkflowEditor")
              : item.kind === "plugin"
                ? t("openInPluginSettings")
                : t("openInSourceEditor")}
          </Link>
        </Button>
      ) : null}
    </div>
  )
}
