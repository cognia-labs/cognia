/**
 * What a message list supplies to every `MessageRenderer` it draws, and to the
 * renderers nested inside a message: the characters a reply may speak
 * as, the row actions, which rows may change, the project root links resolve
 * against, the resolved display settings, and whether the host opens a
 * long-press action sheet.
 *
 * List shells keep owning scroll, virtualization and their data source; this
 * carries only what every row reads the same way. A prop passed to one
 * `MessageRenderer` still overrides the context for that row.
 *
 * Pure types and merge rules; the React context lives in
 * `components/chat/message-render-context.tsx`.
 */

import type { ComponentType } from "react"
import type { UIMessage } from "ai"
import type { Character } from "@cognia/agent-config-types"

import type { RewindFilesResult } from "@/lib/ai/agent/execution/sidecar-client"
import type { MessageActionCommandId } from "@/lib/chat/message-action-commands"
import type { PetCompanionPort } from "@/types/modules/ports/pet-companion"
import type { ResolvedMessageDisplayOptions } from "@/lib/chat/message-display"
import type { RegenerateOptions } from "@/hooks/chat/agent-chat-edit-regenerate"
import type { MessageMotion } from "@cognia/plugin-contract/types/appearance/index"

/**
 * What a shell's long-press sheet is drawn with. The surface decides which
 * actions the pressed row allows; the shell's component draws them.
 */
export interface MessageActionSheetHostProps {
  /** The pressed row, or null while the sheet is closed. */
  message: UIMessage | null
  onOpenChange: (open: boolean) => void
  /** The character that spoke (the read-aloud voice). */
  character?: Character | null
  messageMotion?: MessageMotion
  onRegenerate?: (options?: RegenerateOptions) => void | Promise<void>
  onEditResend?: (message: UIMessage, newText: string) => void | Promise<void>
  /** See {@link MessageRenderContextValue.allowedCommands}. */
  allowedCommands?: ReadonlySet<MessageActionCommandId>
  /** What the pressed row cannot do (`withheldMessageCommands`). */
  withheldCommands?: ReadonlySet<MessageActionCommandId>
}

/**
 * A change to a row that writes the transcript. `row` is every command that
 * works on this device's own copy of it: star it, branch, restore or delete
 * from it.
 */
export type MessageMutationKind = "edit" | "regenerate" | "row"

export interface MessageRenderContextValue {
  /** senderId → character, for team and room messages. */
  characterById?: Map<string, Character>
  /** The session's character in a 1:1 chat (the read-aloud voice). */
  directCharacter?: Character | null
  onCopy?: () => void
  onRegenerate?: (options?: RegenerateOptions) => void | Promise<void>
  onEditResend?: (messageId: string, newText: string) => void | Promise<void>
  onRewindFiles?: (
    sessionId: string,
    checkpointId: string,
    dryRun: boolean
  ) => Promise<RewindFilesResult>
  /**
   * Whether this row may be changed here: a transcript drawn from a
   * Host window lets only its writable rows change. Absent means every row
   * may. Nested providers narrow it: each level must allow.
   */
  canMutate?: (messageId: string, kind: MessageMutationKind) => boolean
  /**
   * The row commands this surface can carry out, when it supports only some
   * (the phone's view of a Host session has no local transcript to branch,
   * truncate or reply into). Absent means all. Nested providers intersect.
   */
  allowedCommands?: ReadonlySet<MessageActionCommandId>
  /** Root used to resolve project-relative links in a message. */
  projectRoot?: string | null
  /** The display settings resolved for this transcript (session override included). */
  messageDisplay?: ResolvedMessageDisplayOptions
  /**
   * The shell's long-press action sheet (phone shells), which carries every
   * action the inline bar does. Supplied by the shell, so the surfaces that
   * open it do not import it; present means rows are long-pressable.
   */
  actionSheet?: ComponentType<MessageActionSheetHostProps>
  /**
   * Open a Host turn's detail: a folded turn's reply draws its fold row
   * from the turn's activity summary, and the row asks for the turn here.
   * Supplied by the transcript timeline.
   */
  expandTurn?: (turnKey: string, revision: number, detailRevision: number) => void
  /**
   * The window drawing these rows has no local store (the pet card, ADR-0273
   * §5: the account database is only unlocked in the main window). A part
   * that reads or writes the store draws its compact row instead, and the
   * row's own store reads (avatars, memories, branch markers, turn changes)
   * are skipped. Nested providers cannot turn it off.
   */
  storeless?: boolean
  /** Open the conversation in the main window: what a store-less compact row offers. */
  openInMain?: () => void
  /**
   * What the rows of the pet's own messages can do (ADR-0273 §9). The pet card
   * supplies it over its bridge; elsewhere the rows ask the pet's port.
   */
  petCompanion?: PetCompanionPort
}

/**
 * `child` inside `parent`: every key the child sets wins, except
 * {@link MessageRenderContextValue.canMutate} and
 * {@link MessageRenderContextValue.allowedCommands}, where both must allow,
 * and {@link MessageRenderContextValue.storeless}, which stays on once set.
 */
export function mergeMessageRenderContext(
  parent: MessageRenderContextValue,
  child: MessageRenderContextValue
): MessageRenderContextValue {
  const merged: MessageRenderContextValue = { ...parent }
  for (const key of Object.keys(child) as Array<keyof MessageRenderContextValue>) {
    if (child[key] !== undefined) (merged as Record<string, unknown>)[key] = child[key]
  }
  if (parent.canMutate && child.canMutate) {
    const outer = parent.canMutate
    const inner = child.canMutate
    merged.canMutate = (messageId, kind) => outer(messageId, kind) && inner(messageId, kind)
  }
  if (parent.storeless) merged.storeless = true
  if (parent.allowedCommands && child.allowedCommands) {
    const outer = parent.allowedCommands
    merged.allowedCommands = new Set([...child.allowedCommands].filter((id) => outer.has(id)))
  }
  return merged
}

/** The props one row is drawn with: what it was handed, else the context's. */
export interface MessageRenderProps {
  message: { id: string }
  characterById?: Map<string, Character>
  directCharacter?: Character | null
  onCopy?: () => void
  onRegenerate?: (options?: RegenerateOptions) => void | Promise<void>
  onEditResend?: (messageId: string, newText: string) => void | Promise<void>
  onRewindFiles?: MessageRenderContextValue["onRewindFiles"]
  projectRoot?: string | null
  messageDisplay?: ResolvedMessageDisplayOptions
  actionSheetHost?: boolean
}

/**
 * Fill a row's unset props from the context. A mutation the context supplies
 * is offered only where its `canMutate` allows; one passed to the row itself
 * is the caller's decision and is kept.
 */
export function resolveMessageRenderProps<P extends MessageRenderProps>(
  props: P,
  context: MessageRenderContextValue
): P & MessageRenderProps {
  const allows = (kind: MessageMutationKind) =>
    context.canMutate ? context.canMutate(props.message.id, kind) : true
  const pick = <K extends keyof P>(key: K, fallback: P[K]): P[K] =>
    props[key] !== undefined ? props[key] : fallback
  return {
    ...props,
    characterById: pick("characterById", context.characterById as P["characterById"]),
    directCharacter: pick("directCharacter", context.directCharacter as P["directCharacter"]),
    onCopy: pick("onCopy", context.onCopy as P["onCopy"]),
    onRegenerate: pick(
      "onRegenerate",
      (allows("regenerate") ? context.onRegenerate : undefined) as P["onRegenerate"]
    ),
    onEditResend: pick(
      "onEditResend",
      (allows("edit") ? context.onEditResend : undefined) as P["onEditResend"]
    ),
    onRewindFiles: pick("onRewindFiles", context.onRewindFiles as P["onRewindFiles"]),
    projectRoot: pick("projectRoot", context.projectRoot as P["projectRoot"]),
    messageDisplay: pick("messageDisplay", context.messageDisplay as P["messageDisplay"]),
    actionSheetHost: pick(
      "actionSheetHost",
      (context.actionSheet ? true : undefined) as P["actionSheetHost"]
    ),
  }
}
