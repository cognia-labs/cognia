/**
 * What a send stages beside its text, captured the moment the user pressed
 * send, and settled against that capture once the send is confirmed.
 *
 * A submit waits on attachment preparation, link reads, freshness checks and
 * the over-length confirmation before it calls `onSend`. The reply target,
 * staged chips and citations used to be read from the store at the END of that
 * wait, so a reply target picked meanwhile rode the older text; and the
 * success path cleared each list wholesale, so a chip added for the next
 * message while this one was being delivered vanished with it. Both now
 * go through one capture: the turn sends what was staged when it was
 * submitted, and success removes exactly that, one for one.
 */

import { contextSelectionVersion } from "@/lib/chat/mentions/selection-identity"
import type { ContextRef } from "@/lib/chat/mentions/types"
import type { CarriedPromptPreamble } from "@/lib/chat/prompt-preamble"
import type { FollowUpIntent } from "@/lib/chat/steer"
import {
  composerReadSlice,
  selectComposerCarriedPreambles,
  selectComposerCitedRefs,
  selectComposerContextSelections,
  selectComposerReplyTo,
  selectComposerWebSearchOn,
  useChatStore,
  type FileReference,
} from "@/stores/chat"
import {
  composerTeamInputsOf,
  useComposerTeamInputsStore,
} from "@/stores/chat/composer-team-inputs-store"
import type { ContextSelectionRef } from "@cognia/plugin-contract/types/artifact/artifact"
import type { TeamFileRunInput } from "@/types/team-files"
import type { MessageReplyTo } from "@cognia/agent-config-types"

export interface ComposerSubmission {
  replyTo: MessageReplyTo | null
  contextSelections: readonly ContextSelectionRef[]
  citedRefs: readonly ContextRef[]
  carriedPreambles: readonly CarriedPromptPreamble[]
  teamFileInputs: readonly TeamFileRunInput[]
  referencedPaths: readonly FileReference[]
  webSearchOn: boolean
  /**
   * What the person picked when they submitted during a running turn: Enter
   * or the main button sends the default, ⌥/Alt+Enter or the menu the other.
   * Absent for a submit made while the conversation was idle.
   */
  followUpIntent?: FollowUpIntent
  /**
   * True when this submission was built from an isolated immediate-send intent
   * rather than the live composer draft; `settleComposerSubmission` must not
   * unstage anything from `useChatStore` so the user's draft stays untouched (#03).
   */
  isolated?: boolean
}

/** Read everything staged beside the text for `sessionId`'s next send. Synchronous. */
export function captureComposerSubmission(sessionId: string | null): ComposerSubmission {
  const state = useChatStore.getState()
  return {
    replyTo: selectComposerReplyTo(state, sessionId),
    contextSelections: [...selectComposerContextSelections(state, sessionId)],
    citedRefs: [...selectComposerCitedRefs(state, sessionId)],
    carriedPreambles: [...selectComposerCarriedPreambles(state, sessionId)],
    teamFileInputs: [...composerTeamInputsOf(sessionId)],
    referencedPaths: [...composerReadSlice(state, sessionId).referencedPaths],
    webSearchOn: selectComposerWebSearchOn(state, sessionId),
  }
}

/**
 * After a confirmed send: unstage what this submission carried and nothing
 * staged since. Each list is matched one for one, so a chip staged twice and
 * sent once leaves one behind, and a chip re-picked meanwhile (same reference,
 * newer snapshot) stays for the next message.
 */
export function settleComposerSubmission(
  sessionId: string | null,
  submission: ComposerSubmission
): void {
  if (submission.isolated) return
  const chat = useChatStore.getState()

  if (submission.replyTo && selectComposerReplyTo(chat, sessionId) === submission.replyTo) {
    chat.setReplyTo(null, sessionId)
  }

  // By VERSION, not identity: re-picking a reference while this one was being
  // delivered replaces its chip in place with a newer snapshot, and that newer
  // one was not sent — it is the next message's.
  const sentSelections = submission.contextSelections.map(contextSelectionVersion)
  if (sentSelections.length > 0) {
    const current = selectComposerContextSelections(useChatStore.getState(), sessionId)
    const remaining = [...sentSelections]
    const doomed: number[] = []
    current.forEach((selection, index) => {
      const at = remaining.indexOf(contextSelectionVersion(selection))
      if (at < 0) return
      remaining.splice(at, 1)
      doomed.push(index)
    })
    // Highest index first, so the earlier indices stay valid.
    for (const index of doomed.reverse()) {
      useChatStore.getState().removeContextSelection(index, sessionId)
    }
  }

  for (const ref of submission.citedRefs) {
    useChatStore.getState().removeCitedRef(ref.id, sessionId)
  }

  for (const path of submission.referencedPaths) {
    useChatStore.getState().removeReferencedPath(path.absolute, sessionId)
  }

  if (submission.carriedPreambles.length > 0) {
    const sent = submission.carriedPreambles.map((carried) => carried.preamble)
    const current = selectComposerCarriedPreambles(useChatStore.getState(), sessionId)
    const doomed: number[] = []
    current.forEach((carried, index) => {
      const at = sent.indexOf(carried.preamble)
      if (at < 0) return
      sent.splice(at, 1)
      doomed.push(index)
    })
    for (const index of doomed.reverse()) {
      useChatStore.getState().removeCarriedPreamble(index, sessionId)
    }
  }

  for (const input of submission.teamFileInputs) {
    useComposerTeamInputsStore.getState().remove(sessionId, input.workspaceId, input.path)
  }
}
