"use client"

/**
 * Turn a picked record (`@memory:` / `@issue:` / `@plan:` / `@chat:` /
 * `@artifact:`) into a staged context-selection chip.
 *
 * The counterpart of `use-remote-doc-staging.ts`, and it makes the same choice
 * for the same reason: it does NOT invent a delivery path. Once the body is
 * text it becomes an ordinary `ContextSelectionRef`, rejoining the pipeline the
 * dock's "reference in chat", the browser's page selections and the desktop
 * selection capture all already use — one chip bar, one `Referenced context:`
 * block in `formatContextSelectionsForLLM`, one clear-on-send.
 *
 * Why a context chip and not an attachment (which is what a remote document
 * gets): an attachment is a FILE, and a memory is not a file. Staging a
 * three-line memory as `memory.md` would make the model reason about a document
 * that does not exist, and the user's own chip would name a filename they never
 * chose. The chip says what the thing is.
 */

import { useCallback } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { loggers } from "@cognia/logging"

import {
  captureEntitySnapshot,
  entitySelectionFrom,
  getEntityMentionSource,
  type EntityMentionCandidate,
} from "@/lib/chat/mentions/entity-sources"
import { useChatStore } from "@/stores/chat"
import { trackEvent } from "@/lib/telemetry/events/track-event"
import type { EntitySelectionRef } from "@cognia/plugin-contract/types/artifact/artifact"

export interface UseEntityMentionStagingOptions {
  /** Conversation the chip belongs to; `null` uses the focused projection. */
  sessionId: string | null
  /**
   * Which surface produced the pick — the composer's own `@` panel or the
   * `ComposerReferenceHost` that serves ⌘K and other out-of-tree requesters.
   * Reported on `chat.reference.staged`; defaults to `"composer"`.
   */
  via?: "composer" | "palette" | "surface"
}

export interface StageEntityOptions {
  /**
   * The draft the chip belongs to, fixed when the user confirmed the pick:
   * a conversation id, or `null` for the welcome composer. A requester that
   * confirmed earlier than this call (⌘K resolves the label first) passes what
   * it saw. Defaults to the hook's conversation, else the one active now.
   */
  target?: string | null
}

export function useEntityMentionStaging({
  sessionId,
  via = "composer",
}: UseEntityMentionStagingOptions) {
  const t = useTranslations("chat.composer.popover")

  return useCallback(
    async (
      candidate: EntityMentionCandidate,
      options: StageEntityOptions = {}
    ): Promise<EntitySelectionRef | null> => {
      // The destination is decided NOW, before the read. Writing to "the
      // focused composer" after it put the chip wherever the user had moved to
      // meanwhile — another conversation, or one opened from the welcome
      // screen — and left the one they picked it for without it.
      const target =
        options.target !== undefined
          ? options.target
          : (sessionId ?? useChatStore.getState().activeSessionId)
      const source = getEntityMentionSource(candidate.entityKind)
      if (!source) {
        // Only reachable if a dynamically registered source was removed between
        // the search and the pick. Silent would leave the user staring at a
        // composer that swallowed their pick.
        toast.error(t("entityUnavailable", { title: candidate.title }))
        return null
      }
      try {
        // Body and version in one capture, ordered so the version can never be
        // newer than the body (`captureEntitySnapshot`). A version that cannot
        // be read leaves the chip un-checkable, which the UI says — strictly
        // better than no chip at all.
        const { body, fingerprint } = await captureEntitySnapshot(source, candidate)
        // `null` means the record is gone (deleted in another window between
        // the pick and the read), and an empty body means there is nothing to
        // hand the model. Both must SAY so: an empty chip claiming to carry an
        // issue is worse than no chip, because the user would then believe the
        // model had read it.
        if (!body || !body.trim()) {
          toast.error(t("entityEmpty", { title: candidate.title }))
          return null
        }
        // Picked on the welcome composer, and a conversation has opened since:
        // the welcome draft is gone, and the conversation now showing is not
        // the one this was picked for.
        if (target === null && useChatStore.getState().activeSessionId !== null) {
          toast.error(t("entityTargetMoved", { title: candidate.title }))
          return null
        }
        const selection = entitySelectionFrom(candidate, body, { fingerprint })
        useChatStore.getState().addContextSelection(selection, target)
        void trackEvent("chat.reference.staged", {
          entityKind: candidate.entityKind,
          via,
        })
        toast.success(t("entityStaged", { title: candidate.title }))
        return selection
      } catch (err) {
        loggers.chat.warn("entity mention staging failed", {
          entityKind: candidate.entityKind,
          err: err instanceof Error ? err.message : String(err),
        })
        toast.error(
          t("entityFailed", {
            title: candidate.title,
            reason: err instanceof Error ? err.message : String(err),
          })
        )
        return null
      }
    },
    [sessionId, via, t]
  )
}
