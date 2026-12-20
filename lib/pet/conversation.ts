// The pet and its one conversation (ADR-0273 §1, §2). The pet is a Character
// (`petState.characterId`); its conversation is an ordinary chat session bound
// to that Character, pinned, and marked as the pet's by `petState.conversationId`
// (plan Q2: a pointer, not a session kind). Every writer of those two fields is
// here:
//
// - `ensurePetConversation` makes sure the pet has its conversation: it creates
//   one when there is none (or it was deleted elsewhere), and puts a pinned,
//   unarchived row back if something unpinned or archived it.
// - `choosePet` changes pets. The old pet's conversation becomes an ordinary
//   one (unpinned, deletable); the new pet gets a fresh conversation.
// - `createPetFromTemplate` creates a Character from the built-in template and
//   makes it the pet.
// - `clearPetConversation` is the pet conversation's delete: it empties the
//   conversation by replacing it with a fresh one and deleting the old one.
// - `releasePetCharacter` drops a pet whose Character was deleted.
//
// The writes route through the chat's own writers, so a desktop paired to a
// Host hands them to the Host like any other conversation write. Main window
// only: it holds the account database.

import type { Character, ChatSession } from "@cognia/agent-config-types"
import { createLogger } from "@cognia/logging"
import type { PetState } from "@cognia/plugin-contract/types/pet/index"
import { isOverlayCharacterId } from "@cognia/plugin-contract/types/plugin/plugin-character-pack"
import type { CharacterDraft } from "@/lib/db/characters"
import { buildPetTemplateDraft, type PetTemplateCopy } from "./template"

const log = createLogger("pet")

export type EnsurePetConversationResult =
  | { status: "no-pet" }
  | {
      status: "ready"
      characterId: string
      conversationId: string
      /** A new conversation was created for this call. */
      created: boolean
    }

export type PetConversationReady = Extract<EnsurePetConversationResult, { status: "ready" }>

/** Everything the lifecycle reads and writes, injectable for tests. */
export interface PetConversationDeps {
  getState(): Promise<PetState>
  updateState(change: (current: PetState) => PetState): Promise<PetState>
  /** The Character's effective profile, or undefined when it cannot be resolved. */
  resolveCharacter(id: string): Promise<Character | undefined>
  /**
   * Whether the id names a Character this device stores (not a plugin pack's,
   * which only resolves once its plugin has loaded). Only a stored Character
   * that no longer resolves is known to be deleted.
   */
  isStoredCharacterId(id: string): boolean
  createCharacter(draft: CharacterDraft): Promise<Character>
  getSession(id: string): Promise<ChatSession | undefined>
  /** Start the conversation without moving the UI to it. */
  startSession(input: { characterId: string; title: string }): Promise<ChatSession>
  /** A person's rename: keeps machine titles off the pet conversation. */
  renameSession(id: string, title: string): Promise<void>
  setPinned(ids: readonly string[], pinned: boolean): Promise<void>
  setArchived(ids: readonly string[], archived: boolean): Promise<void>
  deleteSessions(ids: readonly string[]): Promise<void>
}

/**
 * The live wiring. Each module loads on first use, so a window that only
 * imports this file for its types (the figure, the card) never loads the chat
 * runtime.
 */
export const livePetConversationDeps: PetConversationDeps = {
  getState: async () => (await import("@/lib/db/pet")).getPetState(),
  updateState: async (change) => (await import("@/lib/db/pet")).updatePetState(change),
  resolveCharacter: async (id) => (await import("@/lib/db/characters")).resolveCharacterById(id),
  isStoredCharacterId: (id) => !isOverlayCharacterId(id),
  createCharacter: async (draft) => (await import("@/lib/db/characters")).createCharacter(draft),
  getSession: async (id) => (await import("@/lib/db/sessions")).getSession(id),
  startSession: async ({ characterId, title }) =>
    (await import("@/lib/chat/start-session")).startNewSession({
      characterId,
      title,
      activate: false,
      rememberChoice: false,
      programmaticCreator: "pet",
    }),
  renameSession: async (id, title) =>
    (await import("@/lib/chat/session-title-writes")).renameSession(id, title),
  setPinned: async (ids, pinned) =>
    (await import("@/lib/chat/session-archive-writes")).setSessionsPinned(ids, pinned),
  setArchived: async (ids, archived) =>
    (await import("@/lib/chat/session-archive-writes")).setSessionsArchived(ids, archived),
  deleteSessions: async (ids) =>
    (await import("@/lib/chat/session-archive-writes")).deleteSessionsRouted(ids),
}

// One ensure at a time: a double click, the figure and Settings asking at once,
// or a pet change racing an open must not mint two conversations.
let inFlight: Promise<EnsurePetConversationResult> | null = null

/** @internal Forget a pending ensure between tests. */
export function __resetPetConversationForTesting(): void {
  inFlight = null
}

/**
 * The pet's conversation, created or repaired as needed, or `no-pet` when there
 * is no pet to talk to (none picked, or its Character is gone).
 */
export function ensurePetConversation(
  deps: PetConversationDeps = livePetConversationDeps
): Promise<EnsurePetConversationResult> {
  if (inFlight) return inFlight
  const run = ensureOnce(deps, 0).finally(() => {
    if (inFlight === run) inFlight = null
  })
  inFlight = run
  return run
}

/** How many times a lost race re-reads the state before giving up. */
const MAX_ENSURE_ATTEMPTS = 3

async function ensureOnce(
  deps: PetConversationDeps,
  attempt: number
): Promise<EnsurePetConversationResult> {
  const state = await deps.getState()
  const characterId = state.characterId
  if (!characterId) return { status: "no-pet" }
  const character = await deps.resolveCharacter(characterId)
  if (!character) {
    if (deps.isStoredCharacterId(characterId)) {
      log.info("pet character is gone; releasing the pet", { reason: "character-deleted" })
      await releasePetCharacter(characterId, deps)
    }
    return { status: "no-pet" }
  }

  const existing = state.conversationId ? await deps.getSession(state.conversationId) : undefined
  if (existing) {
    if (existing.archivedAt != null) await deps.setArchived([existing.id], false)
    if (!existing.pinned) await deps.setPinned([existing.id], true)
    return { status: "ready", characterId, conversationId: existing.id, created: false }
  }

  const session = await deps.startSession({ characterId, title: character.name })
  await deps.renameSession(session.id, character.name)
  await deps.setPinned([session.id], true)
  const next = await deps.updateState((current) =>
    current.characterId === characterId && current.conversationId === state.conversationId
      ? { ...current, conversationId: session.id }
      : current
  )
  if (next.conversationId === session.id) {
    log.info("pet conversation created", { reason: state.conversationId ? "missing" : "new" })
    return { status: "ready", characterId, conversationId: session.id, created: true }
  }
  // The pet changed while the conversation was being made: it belongs to no
  // one, so it goes, and the current pet is ensured instead.
  await deps.deleteSessions([session.id])
  if (attempt + 1 >= MAX_ENSURE_ATTEMPTS) {
    throw new Error("The pet changed while its conversation was being created")
  }
  return ensureOnce(deps, attempt + 1)
}

/**
 * Make `characterId` the pet. Picking the current pet only ensures its
 * conversation. Picking another leaves the old conversation an ordinary one
 * (unpinned; it keeps its history and can be deleted or archived) and starts a
 * new pet conversation.
 */
export async function choosePet(
  characterId: string,
  deps: PetConversationDeps = livePetConversationDeps
): Promise<PetConversationReady> {
  const before = await deps.getState()
  if (before.characterId !== characterId) {
    if (!(await deps.resolveCharacter(characterId))) {
      throw new Error("The agent picked as the pet no longer exists")
    }
    const changed = await deps.updateState((current) =>
      current.characterId === characterId
        ? current
        : { ...current, characterId, conversationId: null }
    )
    if (before.conversationId && changed.conversationId !== before.conversationId) {
      await unpinQuietly(before.conversationId, deps)
    }
    log.info("pet changed", { reason: before.characterId ? "switch" : "first-pick" })
  }
  const result = await ensurePetConversation(deps)
  if (result.status !== "ready") throw new Error("The pet has no conversation")
  return result
}

/** Create a Character from the built-in pet template and make it the pet. */
export async function createPetFromTemplate(
  name: string,
  copy: PetTemplateCopy,
  deps: PetConversationDeps = livePetConversationDeps
): Promise<PetConversationReady> {
  const draft = await buildPetTemplateDraft(name, copy)
  const character = await deps.createCharacter(draft)
  return choosePet(character.id, deps)
}

export type ClearPetConversationResult = PetConversationReady & {
  /** The conversation that was cleared, when there was one. */
  previousConversationId: string | null
  /**
   * The old conversation's delete was refused or failed after the fresh one
   * took its place: the pet's conversation is empty all the same, and the old
   * one stays behind as an ordinary conversation, unpinned.
   */
  previousConversationKept: boolean
}

/**
 * The pet conversation's *Clear conversation* (ADR-0273 §2): a fresh, empty
 * conversation takes its place, then the old one is deleted. The old one is
 * unpinned first, so a refused delete (a conversation handed off to another
 * device) leaves an ordinary conversation behind rather than a second pin, and
 * the clear still answers with the fresh conversation: the pet's has been
 * replaced either way, and the caller says the old one stayed.
 */
export async function clearPetConversation(
  deps: PetConversationDeps = livePetConversationDeps
): Promise<ClearPetConversationResult> {
  const state = await deps.getState()
  if (!state.characterId) throw new Error("There is no pet conversation to clear")
  const previous = state.conversationId
  await deps.updateState((current) =>
    current.conversationId === previous && current.characterId === state.characterId
      ? { ...current, conversationId: null }
      : current
  )
  const result = await ensurePetConversation(deps)
  if (result.status !== "ready") throw new Error("The pet has no conversation")
  let previousConversationKept = false
  if (previous && previous !== result.conversationId) {
    await deps.setPinned([previous], false)
    try {
      await deps.deleteSessions([previous])
      log.info("pet conversation cleared", { reason: "clear" })
    } catch (error) {
      previousConversationKept = true
      log.warn("pet conversation cleared; the old one could not be deleted", {
        reason: "delete-failed",
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return { ...result, previousConversationId: previous, previousConversationKept }
}

/**
 * Drop the pet whose Character was deleted: no pet, and its conversation an
 * ordinary one. A pet changed meanwhile is left alone.
 */
export async function releasePetCharacter(
  characterId: string,
  deps: PetConversationDeps = livePetConversationDeps
): Promise<void> {
  const before = await deps.getState()
  if (before.characterId !== characterId) return
  const after = await deps.updateState((current) =>
    current.characterId === characterId
      ? { ...current, characterId: null, conversationId: null }
      : current
  )
  if (after.characterId === characterId) return
  if (before.conversationId) await unpinQuietly(before.conversationId, deps)
}

/** Unpin a conversation that stops being the pet's; a refusal is logged, not thrown. */
async function unpinQuietly(conversationId: string, deps: PetConversationDeps): Promise<void> {
  try {
    await deps.setPinned([conversationId], false)
  } catch (error) {
    log.warn("could not unpin the previous pet conversation", {
      reason: error instanceof Error ? error.message : String(error),
    })
  }
}
