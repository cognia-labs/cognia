"use client"

/**
 * The notes on a board task. A note stays with the task for people to read. It
 * is not sent to the Agent, and the box says so (ADR-0288 §10).
 */

import { useId, useState } from "react"
import { useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import type { AgentTaskGestureControls } from "@/hooks/agents/use-agent-task-gesture"
import type { AgentTask } from "@/types/agent/agent-task"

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
  const [busy, setBusy] = useState(false)

  const add = async () => {
    const note = text.trim()
    if (!note || busy) return
    setBusy(true)
    try {
      const outcome = await send(task, { kind: "comment", text: note })
      // Kept when it was not written, so nobody types it twice.
      if (outcome.ok) setText("")
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-1.5" data-testid="agent-task-notes">
      {task.comments.map((entry) => (
        <p key={entry.id} className="rounded bg-muted px-2 py-1 text-xs break-words">
          {entry.text}
        </p>
      ))}
      <form
        className="flex gap-1"
        onSubmit={(event) => {
          event.preventDefault()
          void add()
        }}
      >
        <Input
          value={text}
          onChange={(event) => setText(event.target.value)}
          placeholder={t("notePlaceholder")}
          aria-label={t("noteLabel")}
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
          disabled={busy || !text.trim()}
        >
          {t("addNote")}
        </Button>
      </form>
      <p id={hintId} className="text-[11px] text-muted-foreground">
        {t("noteHint")}
      </p>
    </div>
  )
}
