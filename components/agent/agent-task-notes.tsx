"use client"

/**
 * What people wrote on a board task, and the one box they write it in
 * (ADR-0288 §14). The person says who it is for: a note stays with the task and
 * no agent is sent it, a message reaches the agent working on it now, and an
 * instruction waits for the next attempt. Each one shows what became of it.
 */

import { useId, useState } from "react"
import { useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import type { AgentTaskGestureControls } from "@/hooks/agents/use-agent-task-gesture"
import type { AgentTask, AgentTaskComment } from "@/types/agent/agent-task"

const PURPOSES = ["note", "agent", "next"] as const
type Purpose = (typeof PURPOSES)[number]

/** What became of a message that was not a note. */
function stateOf(comment: AgentTaskComment) {
  if (!comment.sentTo) return undefined
  if (comment.sentTo === "agent") return "agent"
  return comment.attemptId ? "taken" : "waiting"
}

export function AgentTaskNotes({
  task,
  send,
}: {
  task: AgentTask
  send: AgentTaskGestureControls["send"]
}) {
  const t = useTranslations("agentTaskBoard")
  const hintId = useId()
  const [text, setText] = useState("")
  const [purpose, setPurpose] = useState<Purpose>("note")
  const [busy, setBusy] = useState(false)
  const open: Readonly<Record<Purpose, boolean>> = {
    note: true,
    // One that is stopping has nobody left to read it.
    agent: task.activeAttemptId !== undefined && task.pauseRequestedAt === undefined,
    next: task.status !== "cancelled",
  }
  // The attempt can end while a message is written. It is never sent as something else.
  const closed = !open[purpose]

  const add = async () => {
    const words = text.trim()
    if (!words || busy || closed) return
    setBusy(true)
    try {
      const outcome = await send(task, {
        kind: "comment",
        text: words,
        ...(purpose === "note" ? {} : { sendTo: purpose }),
      })
      // Kept when it was not written, so nobody types it twice.
      if (outcome.ok) setText("")
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-1.5" data-testid="agent-task-notes">
      {task.comments.map((entry) => {
        const state = stateOf(entry)
        const told = [
          ...(entry.author === "agent" ? [t("message.fromAssistant")] : []),
          ...(state ? [t(`message.state.${state}`)] : []),
        ]
        return (
          <p key={entry.id} className="rounded bg-muted px-2 py-1 text-xs break-words">
            {entry.text}
            {told.length > 0 ? (
              <span
                className="mt-0.5 block text-[11px] text-muted-foreground"
                data-testid={`agent-task-message-${state ?? "note"}`}
              >
                {told.join(" · ")}
              </span>
            ) : null}
          </p>
        )
      })}
      <form
        className="space-y-1"
        onSubmit={(event) => {
          event.preventDefault()
          void add()
        }}
      >
        <Select value={purpose} onValueChange={(value) => setPurpose(value as Purpose)}>
          <SelectTrigger size="sm" className="h-7 w-full text-xs" aria-label={t("message.to")}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {PURPOSES.map((value) => (
              <SelectItem key={value} value={value} disabled={!open[value]}>
                {t(`message.${value}.option`)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <div className="flex gap-1">
          <Input
            value={text}
            onChange={(event) => setText(event.target.value)}
            placeholder={t(`message.${purpose}.placeholder`)}
            aria-label={t(`message.${purpose}.option`)}
            aria-describedby={hintId}
            maxLength={4_000}
            disabled={busy}
            className="h-7 text-xs"
          />
          <Button
            type="submit"
            size="sm"
            variant="outline"
            className="h-7"
            disabled={busy || closed || !text.trim()}
          >
            {t(`message.${purpose}.submit`)}
          </Button>
        </div>
      </form>
      <p id={hintId} className="text-[11px] text-muted-foreground">
        {closed && purpose === "agent"
          ? t("refused.no-running-attempt")
          : t(`message.${purpose}.hint`)}
      </p>
    </div>
  )
}
