/**
 * What the composer assembles for one turn and every host forwards to its
 * send path unchanged.
 *
 * The hosts (the desktop workspace, the mobile shell, the workbench chat
 * panel, the workflow copilot) used to spread each field of the metadata into
 * their send options by hand, so a field added here had a place to be
 * forgotten in at every one of their send sites. They now all call
 * {@link turnMetadataSendOptions}.
 *
 * Pure: no store, no React.
 */

import type { MessageReplyTo, SendOptions } from "@cognia/agent-config-types"
import type { DesktopElementPin } from "@/lib/chat/desktop-element-selection"
import type { ContextRef } from "@/lib/chat/mentions/types"
import type { FollowUpIntent } from "@/lib/chat/steer"
import type { PromptPreambleSummary } from "@/lib/chat/prompt-preamble"
import type { TurnRoute } from "@/lib/chat/turn-route/types"
import type { TeamFileRunInput } from "@/types/team-files"

/** Metadata assembled before dispatch that must travel with this exact turn. */
export interface ComposerTurnMetadata {
  /** A new instruction continuing this interrupted user turn, preserving its runtime. */
  continuationOf?: string
  webSearchContext?: SendOptions["webSearchContext"]
  /** The message this turn answers (ADR-0177 batch 2). */
  replyTo?: MessageReplyTo
  /**
   * The room members the user picked to answer this turn (ADR-0177 batch
   * 3), in pick order. Only a team room's composer sets it; a direct chat's
   * send path ignores it.
   */
  targetMemberIds?: readonly string[]
  /**
   * What the context envelope in front of the typed text carries — sections and
   * reference names, never bodies. Persisted as `metadata.promptPreamble` so the
   * bubble can name what was attached (`lib/chat/prompt-preamble.ts`).
   */
  promptPreamble?: PromptPreambleSummary
  /**
   * Every record this turn cites: the chips it actually sent plus token-less
   * picks such as a staged document.
   *
   * Carried with the turn rather than read from the store by the send path,
   * because the store is keyed by conversation and a first message from the
   * new-chat composer is staged under NO conversation — reading the destination
   * conversation's slice after it was created found nothing, so the first turn
   * of a conversation started from a reference was never cited.
   */
  citations?: readonly ContextRef[]
  /**
   * The runtime this turn is addressed to by its leading `@claude` / `@codex` /
   * `@<Squad member>` (`lib/chat/turn-route/`). Set only by a direct chat or
   * the new-chat composer, and only once the composer has checked the lane
   * can run; the send path re-checks it before anything is written.
   */
  route?: TurnRoute
  /**
   * Team file versions the person picked for this turn (ADR-0262 S6). The
   * Host that runs it fetches them into the working directory before the
   * agent starts (`lib/chat/team-file-inputs.ts`).
   */
  teamFileInputs?: readonly TeamFileRunInput[]
  /**
   * Desktop controls the person pinned with the region picker for this turn:
   * its `desktopElement` chips and those of a put-back draft it re-sends.
   * Kept on the user message as `metadata.desktopElements`, where the
   * automation module finds them when the agent next reads that
   * application's state (`lib/chat/desktop-element-pins.ts`).
   */
  desktopElements?: readonly DesktopElementPin[]
  /**
   * What the person picked for a message sent while a turn runs (audit F05):
   * `steer` joins the running turn, `queue` waits as its own next turn. Set
   * only by a submit made during a live turn; a send that finds the
   * conversation idle starts its turn either way
   * (`lib/chat/follow-up-intent.ts`).
   */
  followUpIntent?: FollowUpIntent
  /**
   * True when this turn was dispatched from an isolated immediate-send intent
   * (tray delegate / plugin / voice) so send-side draft state (review receipts,
   * ephemeral skill chips, referenced paths, pending command overrides) is
   * neither attached nor cleared (#03).
   */
  isolated?: boolean
}

/** The send options a turn's metadata maps to, absent keys omitted. */
export type TurnMetadataSendOptions = Pick<
  ComposerTurnMetadata,
  | "webSearchContext"
  | "replyTo"
  | "targetMemberIds"
  | "promptPreamble"
  | "citations"
  | "continuationOf"
  | "teamFileInputs"
  | "desktopElements"
  | "followUpIntent"
  | "isolated"
> & {
  /** `route`, under the name the send path's call options use. */
  turnRoute?: TurnRoute
}

/** The send-option fields a turn's metadata carries, absent keys omitted. */
export function turnMetadataSendOptions(
  turnMetadata: ComposerTurnMetadata | undefined
): TurnMetadataSendOptions {
  return {
    ...(turnMetadata?.continuationOf ? { continuationOf: turnMetadata.continuationOf } : {}),
    ...(turnMetadata?.webSearchContext ? { webSearchContext: turnMetadata.webSearchContext } : {}),
    ...(turnMetadata?.replyTo ? { replyTo: turnMetadata.replyTo } : {}),
    ...(turnMetadata?.targetMemberIds && turnMetadata.targetMemberIds.length > 0
      ? { targetMemberIds: turnMetadata.targetMemberIds }
      : {}),
    ...(turnMetadata?.promptPreamble ? { promptPreamble: turnMetadata.promptPreamble } : {}),
    ...(turnMetadata?.citations && turnMetadata.citations.length > 0
      ? { citations: turnMetadata.citations }
      : {}),
    ...(turnMetadata?.route ? { turnRoute: turnMetadata.route } : {}),
    ...(turnMetadata?.teamFileInputs && turnMetadata.teamFileInputs.length > 0
      ? { teamFileInputs: turnMetadata.teamFileInputs }
      : {}),
    ...(turnMetadata?.desktopElements && turnMetadata.desktopElements.length > 0
      ? { desktopElements: turnMetadata.desktopElements }
      : {}),
    ...(turnMetadata?.followUpIntent ? { followUpIntent: turnMetadata.followUpIntent } : {}),
    ...(turnMetadata?.isolated ? { isolated: true } : {}),
  }
}
