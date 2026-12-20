// ── Topics the pet publishes (ADR-0250 §14, ADR-0273) ───────────────────────
// Read with `useTopic` / `readTopic` (`lib/runtime/topics.ts`). A reader
// imports only these types, never the pet's code; `undefined` means the pet's
// publisher is not running in this window.

/** `pet.status`: whether the pet is on, whether its figure shows, and do not disturb. */
export interface PetStatusTopic {
  /** `PetSettings.enabled`. */
  enabled: boolean
  /** The pet figure window is open (`PetSettings.desktopPet.enabled` while the pet is on). */
  figureVisible: boolean
  /**
   * When the running do not disturb ends (epoch ms), or `null` when it is off.
   * The publisher publishes again the moment it ends, with `null`, so a
   * subscriber hears the end too and never needs its own clock.
   */
  dndUntil: number | null
}

/**
 * `pet.conversation`: which conversation is the pet's (ADR-0273 §2). The
 * conversation lists read it to pin that row first with the pet's badge, and
 * the list write gate (`hooks/chat/use-session-write.ts`) refuses to delete,
 * archive, unpin or move it: the pet conversation is only ever cleared.
 * `conversationId` is null while there is no pet conversation to protect: no
 * pet picked yet, or the pet turned off, which leaves its conversation an
 * ordinary one.
 */
export interface PetConversationTopic {
  conversationId: string | null
}

declare module "@/lib/runtime/topics" {
  interface TopicMap {
    "pet.status": PetStatusTopic
    "pet.conversation": PetConversationTopic
  }
}
