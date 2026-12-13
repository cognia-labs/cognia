// ── Topics the notifications kernel publishes (ADR-0250 §14) ─────────────────
// Read with `useTopic` / `readTopic` / `subscribeTopic` (`lib/runtime/topics.ts`).
// A reader imports only these types, never the notifications code; `undefined`
// means no account database has been activated and no scope primed yet.

/**
 * `notifications.identity`: the notification scope identity, exactly as the
 * identity cache (`lib/notifications/identity-cache.ts`) holds it. Account
 * database activation primes it synchronously (`lib/db/schema.ts`), and the
 * full scope prime fills in the authority host, so a layer below
 * notifications (the storage cleanup's target binding,
 * `lib/storage/cleanup-target.ts`) reads the active namespace and its account
 * without importing the cache.
 */
export interface NotificationIdentityTopic {
  /** The live account database's name: the namespace boundary. */
  namespaceId: string
  /** The local account that owns it. */
  accountId: string
  /** This device's id, `"unknown"` until the full prime resolves it. */
  authorityHostId: string
}

declare module "@/lib/runtime/topics" {
  interface TopicMap {
    "notifications.identity": NotificationIdentityTopic
  }
}
