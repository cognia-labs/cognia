"use client"

/**
 * "Open what this run produced."
 *
 * A scheduled `agent` task that runs overnight writes a whole conversation.
 * The run row recorded which session it was from the beginning, and the detail
 * sheet rendered the executor output as a JSON blob, so the only way to reach
 * that conversation was to read an id out of the dump and go hunting. This is
 * the link that was missing.
 *
 * Derivation lives in `lib/scheduler/run-artifact-link.ts` and is pure. This
 * component only knows how to navigate.
 *
 * An external agent keeps its conversation itself. Opening one asks the agent
 * for it first, so it can fail, and the reason is said here.
 */

import { useState } from "react"
import { useRouter } from "next/navigation"
import { useTranslations } from "next-intl"
import { ArrowUpRight } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { focusSessionInItsWorkspace } from "@/lib/chat/focus-session"
import { buildSessionHref } from "@/lib/chat/message-permalink"
import { openRunAgentSession } from "@/lib/scheduler/open-run-agent-session"
import {
  runArtifactLinks,
  type RunAgentSession,
  type RunArtifactLink,
} from "@/lib/scheduler/run-artifact-link"

export interface RunArtifactLinksProps {
  /** The run's recorded executor output. */
  output: unknown
  /** What ran. Names the conversation an agent session opens as. */
  title?: string
  /** Injected in tests, so the suite does not need a chat store. */
  onOpenSession?: (sessionId: string) => void
}

export function RunArtifactLinks({ output, title, onOpenSession }: RunArtifactLinksProps) {
  const t = useTranslations("scheduler")
  const router = useRouter()
  const [reopening, setReopening] = useState(false)
  const links = runArtifactLinks(output)
  if (links.length === 0) return null

  const reopen = async (session: RunAgentSession) => {
    setReopening(true)
    const result = await openRunAgentSession(session, title)
    setReopening(false)
    if (result.ok) {
      router.push(`/${buildSessionHref(result.chatSessionId)}`)
      return
    }
    toast.error(
      result.reason === "failed"
        ? t("runArtifacts.reopenFailed", { reason: result.detail })
        : t(
            result.reason === "agent-missing"
              ? "runArtifacts.agentMissing"
              : "runArtifacts.resumeUnsupported"
          )
    )
  }

  const open = (link: RunArtifactLink) => {
    if (link.agentSession) {
      void reopen(link.agentSession)
      return
    }
    if (link.kind === "session") {
      // The chat pane is the root route, so focusing the session IS the
      // navigation. Push after, not before: routing first would render the
      // pane against whatever session was previously active.
      if (onOpenSession) {
        onOpenSession(link.id)
        router.push("/")
      } else {
        void focusSessionInItsWorkspace(link.id).then((opened) => {
          if (opened) router.push("/")
        })
      }
      return
    }
    if (link.href) router.push(link.href)
  }

  return (
    <section data-testid="run-artifact-links">
      <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground mb-2">
        {t("runArtifacts.title")}
      </h3>
      <div className="flex flex-wrap gap-1.5">
        {links.map((link) => (
          <Button
            key={`${link.kind}:${link.id}`}
            type="button"
            variant={link.agentSession?.waiting ? "default" : "outline"}
            size="xs"
            className="gap-1"
            disabled={link.agentSession !== undefined && reopening}
            onClick={() => open(link)}
            data-testid={`run-artifact-${link.kind}`}
          >
            {t(link.agentSession?.waiting ? "runArtifacts.answer" : `runArtifacts.${link.kind}`)}
            <ArrowUpRight className="h-3 w-3" />
          </Button>
        ))}
      </div>
    </section>
  )
}
