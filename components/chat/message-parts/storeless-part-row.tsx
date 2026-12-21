"use client"

// What a message part draws in a window with no local store (the pet card,
// ADR-0273 §5). The parts that read or write the account database (a
// subagent's run, a Squad run, a spawned task, a project thread, a generated
// video's job) cannot draw themselves there: the database is unlocked only in
// the main window. They draw this row instead, naming what is there and
// opening the conversation in the main window, where the part draws in full.

import { useTranslations } from "next-intl"
import { ExternalLinkIcon } from "lucide-react"
import { useMessageRenderContext } from "@/components/chat/message-render-context"

export type StorelessPartKind =
  "subagent" | "squadRun" | "spawnTask" | "projectThread" | "suggestedThreads" | "videoJob"

export interface StorelessPartRowProps {
  kind: StorelessPartKind
  /** What the part is about (a task's title, a thread's name), when it carries one. */
  detail?: string
}

export function StorelessPartRow({ kind, detail }: StorelessPartRowProps) {
  const t = useTranslations("chat.storeless")
  const { openInMain } = useMessageRenderContext()
  const label = t(`kinds.${kind}`)
  return (
    <div
      className="my-1 flex items-center gap-2 rounded-md border border-border/60 bg-muted/30 px-2.5 py-1.5 text-xs"
      data-testid={`storeless-part-${kind}`}
    >
      <span className="min-w-0 flex-1 truncate">
        <span className="font-medium">{label}</span>
        {detail ? <span className="text-muted-foreground"> · {detail}</span> : null}
      </span>
      {openInMain ? (
        <button
          type="button"
          className="inline-flex shrink-0 items-center gap-1 text-primary hover:underline"
          onClick={openInMain}
          data-testid="storeless-part-open"
        >
          <ExternalLinkIcon className="size-3" aria-hidden />
          {t("openInMain")}
        </button>
      ) : null}
    </div>
  )
}
