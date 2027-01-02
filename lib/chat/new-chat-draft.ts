/**
 * The welcome's choices for the conversation it starts (ADR-0270 §7).
 *
 * Before a conversation exists the welcome composer still shows an engine,
 * a model, an effort, a mode and a permission. Picking one of them used to
 * write the app-wide default, so a choice meant for one conversation silently
 * changed every later one. They are now a draft (`useNewChatDraftStore`),
 * beside the permission draft the chat store already kept
 * (`ChatState.permissionMode` while no session is active): shown by the
 * controls in place of the defaults, written onto the conversation when the
 * first message creates it, and dropped when the welcome is left. The only
 * way the welcome writes a default is a control's explicit "Set as default".
 *
 * The fields mirror the session columns they end up in, so a reader can hand
 * the draft to the same resolvers it hands a session.
 */

import type { ChatSession } from "@cognia/agent-config-types"
import type { AgentRuntimeRef } from "@/lib/ai/agent/runtime-catalog/types"
import { thinkingLevelPatch, type ThinkingLevel } from "@/lib/ai/thinking-level"

export type NewChatDraft = Partial<
  Pick<
    ChatSession,
    | "model"
    | "providerOverride"
    | "externalAgentModels"
    | "runtimeRef"
    | "composition"
    | "characterId"
  >
> & {
  /** The effort tier; `thinkingLevelPatch` writes both of the row's halves. */
  thinkingLevel?: ThinkingLevel
  /**
   * The lane the draft character's default runtime (ADR-0220) resolved to
   * when it was picked, or nothing when it names none or its target is gone.
   * A preview, not a pick: it shows the welcome where the conversation will
   * run, and `startNewSession` applies the character's default itself when
   * the person picked no engine (`runtimeRef`). It leaves with the character.
   */
  characterRuntimeRef?: AgentRuntimeRef
}

export type NewChatDraftSeed = NewChatDraft &
  Pick<ChatSession, "permissionMode"> & {
    /** Applied to the first send only. These ids never belong on the session row. */
    ephemeralSkillIds?: string[]
  }

export const EMPTY_NEW_CHAT_DRAFT: NewChatDraft = Object.freeze({})

/**
 * The lane the draft starts its conversation on, when it decides one: the
 * person's engine pick, else the draft character's default runtime.
 */
export function newChatDraftLane(draft: NewChatDraft): AgentRuntimeRef | undefined {
  return draft.runtimeRef ?? draft.characterRuntimeRef
}

/**
 * The welcome owns the chat store's permission and skill picks only until a
 * conversation has focus. Capture them before activation replaces the draft.
 */
export function newChatDraftSeedOf(
  draft: NewChatDraft,
  chat: {
    activeSessionId: string | null
    permissionMode: ChatSession["permissionMode"] | null
    ephemeralSkillIds?: readonly string[]
  }
): NewChatDraftSeed {
  if (chat.activeSessionId != null) return { ...draft }
  return {
    ...draft,
    ...(chat.permissionMode && { permissionMode: chat.permissionMode }),
    ...(chat.ephemeralSkillIds?.length && { ephemeralSkillIds: [...chat.ephemeralSkillIds] }),
  }
}

/**
 * Merge `patch` into `draft`. A key given as `undefined` leaves the draft, so
 * a control can drop its pick (after "Set as default", or a pick that matches
 * the default again) with the same call it uses to make one.
 */
export function mergeNewChatDraft(draft: NewChatDraft, patch: Partial<NewChatDraft>): NewChatDraft {
  const next: Record<string, unknown> = { ...draft }
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete next[key]
    else next[key] = value
  }
  return Object.keys(next).length === 0 ? EMPTY_NEW_CHAT_DRAFT : (next as NewChatDraft)
}

/**
 * The row columns a new conversation takes from the draft after it is
 * created. Written after creation, not into it: a model or permission in the
 * create input would skip the default preset `createSession` applies to a
 * quick start (its prompt among it), which the welcome's picks only refine.
 * The lane, composition and character are seeded at creation instead
 * (`startNewSession`), since they decide how the row is made.
 *
 * Per-agent model picks merge over the ones the new row inherited, so a pick
 * for one agent does not drop the defaults of the others.
 */
export function newChatDraftRowPatch(
  draft: NewChatDraftSeed,
  created: Pick<ChatSession, "externalAgentModels">
): Partial<ChatSession> | null {
  const patch: Partial<ChatSession> = {}
  if (draft.model !== undefined) {
    patch.model = draft.model
    patch.providerOverride = draft.model === "auto" ? undefined : draft.providerOverride
  }
  if (draft.thinkingLevel !== undefined)
    Object.assign(patch, thinkingLevelPatch(draft.thinkingLevel))
  if (draft.permissionMode) patch.permissionMode = draft.permissionMode
  if (draft.externalAgentModels && Object.keys(draft.externalAgentModels).length > 0) {
    patch.externalAgentModels = { ...created.externalAgentModels, ...draft.externalAgentModels }
  }
  return Object.keys(patch).length > 0 ? patch : null
}

/**
 * Whether two draft values say the same thing — a pick equal to the default
 * is no pick. Plain data (selections, refs, choices): compared by their keys
 * and values, ignoring key order and keys set to `undefined`.
 */
export function sameDraftValue(a: unknown, b: unknown): boolean {
  return canonical(a) === canonical(b)
}

function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) =>
    inner && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(
          Object.entries(inner as Record<string, unknown>)
            .filter(([, v]) => v !== undefined)
            .sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))
        )
      : inner
  )
}
