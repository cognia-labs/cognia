// ── Topics the account store publishes (ADR-0250 §14) ────────────────────────
// Read with `useTopic` / `readTopic` / `subscribeTopic` (`lib/runtime/topics.ts`).
// A reader imports only these types, never the account store; `undefined`
// means the account store has not loaded in this window.

/**
 * `account.locked`: whether the active local account is locked, exactly as the
 * account store's `locked` holds it. The store publishes its initial value
 * when it loads and every change after, so a layer below the account (the
 * hosting predicate in `hooks/platform/use-hosting-state.ts`) reads the lock
 * without importing the store.
 */
export type AccountLockedTopic = boolean

declare module "@/lib/runtime/topics" {
  interface TopicMap {
    "account.locked": AccountLockedTopic
  }
}
