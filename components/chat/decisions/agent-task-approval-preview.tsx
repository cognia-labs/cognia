"use client"

/**
 * What an assistant wants to do to a board task, for the person who decides
 * whether it may (ADR-0288 §13). The request itself only carries ids, so this
 * names the task as it is now, says what would happen, and why the assistant
 * asks at all.
 */

import { useLiveQuery } from "dexie-react-hooks"
import { useTranslations } from "next-intl"
import { CodeBlock } from "@/components/ai-elements/code-block"
import { Surface } from "@/components/surface/surface"
import { Skeleton } from "@/components/ui/skeleton"
import {
  getAgentTask,
  listAgentTaskAttempts,
  UNATTENDED_REWORK_LIMIT,
  unattendedReworks,
} from "@/lib/db/agent-tasks"
import { CHAT_CODE_BLOCK_THEMES } from "@/lib/shiki/chat-code-themes"
import { agentTaskWriteVerb } from "@/lib/skills/built-in/_shared/agent-task-tools"

/** The argument that carries the assistant's words, for the tools that have one. */
const TEXT_ARGUMENT = { steer: "message", retry: "note", rework: "reason" } as const

export function isAgentTaskApprovalTool(toolName: string | undefined): boolean {
  return agentTaskWriteVerb(toolName) !== undefined
}

export function AgentTaskApprovalPreview({
  toolName,
  input,
}: {
  toolName: string
  input: Record<string, unknown>
}) {
  const t = useTranslations("agentTaskBoard")
  const verb = agentTaskWriteVerb(toolName) ?? "stop"
  const taskId = typeof input.taskId === "string" ? input.taskId.trim() : ""
  // `null`: looked for, and not there.
  const task = useLiveQuery(async () => (await getAgentTask(taskId)) ?? null, [taskId])
  const reworks = useLiveQuery(
    async () => (verb === "rework" ? unattendedReworks(await listAgentTaskAttempts(taskId)) : 0),
    [taskId, verb]
  )
  const action = verb === "stop" && input.giveUp === true ? "giveUp" : verb
  const effect = verb === "steer" && input.when === "next" ? "steerNext" : action
  const text = verb === "stop" ? undefined : input[TEXT_ARGUMENT[verb]]

  return (
    <Surface
      className="space-y-2.5 rounded-lg border border-transparent bg-muted/20 p-3 text-sm"
      data-testid="agent-task-approval-preview"
    >
      <p className="text-xs font-medium text-muted-foreground">
        {t(`assistantRequest.verb.${action}`)}
      </p>
      {task === undefined ? (
        <Skeleton className="h-9 rounded-md bg-muted/60" aria-hidden="true" />
      ) : task === null ? (
        <p className="text-xs text-warning-ink">{t("assistantRequest.gone")}</p>
      ) : (
        <div>
          <p className="font-medium break-words">{task.title}</p>
          <p className="text-xs text-muted-foreground">
            {task.latestAttemptNo > 0
              ? t("attempt", {
                  number: task.latestAttemptNo,
                  status: t(`status.${task.status}`),
                })
              : t(`status.${task.status}`)}
          </p>
        </div>
      )}
      {verb !== "stop" && typeof text === "string" && text.trim() ? (
        <div className="text-xs">
          <p className="text-muted-foreground">{t(`assistantRequest.text.${verb}`)}</p>
          <p className="max-h-48 overflow-y-auto break-words whitespace-pre-wrap">{text}</p>
        </div>
      ) : null}
      {verb === "rework" && task?.resultPreview ? (
        <div className="text-xs">
          <p className="text-muted-foreground">{t("assistantRequest.result")}</p>
          <p className="break-words">{task.resultPreview}</p>
        </div>
      ) : null}
      <p className="text-xs text-muted-foreground">
        {t(`assistantRequest.effect.${effect}`)}
        <span className="block">
          {reworks !== undefined && reworks >= UNATTENDED_REWORK_LIMIT
            ? t("assistantRequest.why.limit", { count: reworks })
            : t("assistantRequest.why.elsewhere")}
        </span>
      </p>
      <details className="text-xs">
        <summary className="cursor-pointer text-muted-foreground select-none hover:text-foreground">
          {t("assistantRequest.arguments")}
        </summary>
        <div className="mt-2">
          <CodeBlock
            code={JSON.stringify(input, null, 2)}
            language="json"
            themes={CHAT_CODE_BLOCK_THEMES}
          />
        </div>
      </details>
    </Surface>
  )
}
