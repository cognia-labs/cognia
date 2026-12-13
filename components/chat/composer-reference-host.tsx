"use client"

/**
 * Turns a "reference this" request from anywhere in the app into a staged
 * context chip on the focused composer.
 *
 * Mounted once at the root, next to `ReportProblemHost` and `GateModalsHost`,
 * for the reason those are: the requester (⌘K) is not inside any composer's
 * tree, several composers can be mounted at once (the chat pane plus every
 * aside), and exactly ONE of them should receive the chip.
 *
 * The request names the draft it is for — the conversation focused when the
 * user confirmed it in ⌘K — and the chip lands there even if the user moves on
 * while the record is read. A per-composer subscription would stage the same
 * reference into every open pane.
 *
 * Renders nothing.
 */

import { useEffect } from "react"

import { useEntityMentionStaging } from "@/hooks/chat/use-entity-mention-staging"
import { onComposerReferenceRequest } from "@/lib/chat/composer-reference-request"

export function ComposerReferenceHost() {
  // The focused composer, not a named one — see the docblock.
  const stage = useEntityMentionStaging({ sessionId: null, via: "palette" })

  useEffect(
    () =>
      onComposerReferenceRequest((candidate, target) => {
        // `stageEntity` already reports its own failures (record deleted
        // between the search and the pick, an unreadable body) as toasts, and
        // resolves to null rather than throwing. The target is the draft the
        // user confirmed the reference for, not whichever one is focused once
        // the read lands.
        void stage(candidate, { target })
      }),
    [stage]
  )

  return null
}
