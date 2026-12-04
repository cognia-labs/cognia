/**
 * Conversation → paired browser bindings — Dexie table `browserAgentBindings`
 * (v271, ADR-0228 §6).
 *
 * One row per conversation started with "Act in this browser": the browser
 * that runs its browser operations, and the tab it started on. Kept apart from
 * the submission history (`lib/db/browser-submissions.ts`) because that history
 * is capped, aged out and cleared by the person, and a binding read back from
 * it vanished with its row (B09). A row goes when its conversation does
 * (`deleteBrowserAgentBindings`, called by the Host's reconcile in
 * `lib/browser-companion/host-dispatch.ts`).
 *
 * Mechanical module — no network, no gating.
 */
import type { BrowserAgentBindingRow } from "./browser-submissions-types"
import { getDb } from "./schema"

export interface BrowserAgentBindingInput {
  sessionId: string
  deviceId: string
  tabId?: number
}

/**
 * Record (or remake) a conversation's binding. A conversation started again
 * from another browser is rebound to it; `createdAt` stays the first binding's.
 */
export async function putBrowserAgentBinding(
  input: BrowserAgentBindingInput,
  now: number = Date.now()
): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.browserAgentBindings, async () => {
    const existing = await db.browserAgentBindings.get(input.sessionId)
    await db.browserAgentBindings.put({
      sessionId: input.sessionId,
      deviceId: input.deviceId,
      ...(input.tabId !== undefined ? { tabId: input.tabId } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    })
  })
}

/** Every binding, most recently made first. */
export async function listBrowserAgentBindings(): Promise<BrowserAgentBindingRow[]> {
  const rows = await getDb().browserAgentBindings.toArray()
  return rows.sort(
    (left, right) =>
      right.updatedAt - left.updatedAt || left.sessionId.localeCompare(right.sessionId)
  )
}

/** Forget the bindings of these conversations; answers how many went. */
export async function deleteBrowserAgentBindings(sessionIds: readonly string[]): Promise<number> {
  if (sessionIds.length === 0) return 0
  const db = getDb()
  return db.transaction("rw", db.browserAgentBindings, async () => {
    const present = (await db.browserAgentBindings.bulkGet([...sessionIds])).filter(
      (row): row is BrowserAgentBindingRow => row !== undefined
    )
    await db.browserAgentBindings.bulkDelete(present.map((row) => row.sessionId))
    return present.length
  })
}
