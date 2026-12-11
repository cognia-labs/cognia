/**
 * Authoritative session-message loader for exports, PNG renders, shares, and
 * plugin export hooks (F1 / F25).
 *
 * On paired companion devices (`mobile-companion` / `cloud-companion`), local
 * Dexie only holds a bounded recent sync window (at most 500 messages globally)
 * while the Host owns full history. Reading local Dexie directly caused single
 * exports, PNGs, shares, and batch ZIPs to silently export partial or empty
 * transcripts. For Host-owned sessions this helper pulls the complete history
 * via `readCompleteSessionHistory` and fails explicitly when the Host is
 * unreachable instead of masquerading a partial cache as the full conversation.
 */

import type { ChatSession, StoredMessage } from "@cognia/agent-config-types"

import { historyReferencesLiveOnHost } from "@/lib/chat/mentions/host-references"
import { getDb, type CogniaDB } from "@/lib/db/schema"
import { getSettings } from "@/lib/db/settings"
import { getRuntimeSnapshot } from "@/lib/runtime/runtime-snapshot-store"
import { getMobileRuntimeMode } from "@/lib/runtime/standalone-mode"
import { getSessionHistoryMode, readCompleteSessionHistory } from "@/lib/sync/session-history"
import { transport as defaultTransport } from "@/lib/tauri/transport-instance"
import type { Transport } from "@/lib/tauri/transport-types"

export interface ResolvedExportSession {
  session: ChatSession
  messages: StoredMessage[]
  source: "host" | "local"
}

export interface ResolveExportMessagesOptions {
  /** Pinned Dexie database instance (prevents target-switch cross-reads, F25). */
  database?: CogniaDB
  /** Override transport (used in tests). */
  transport?: Transport
  /** Override paired-host detection (used in tests). */
  preferHost?: boolean
}

export async function resolveAuthoritativeSessionMessages(
  session: ChatSession,
  options: ResolveExportMessagesOptions = {}
): Promise<ResolvedExportSession> {
  const db = options.database ?? getDb()
  let remoteOwned =
    options.preferHost ??
    (historyReferencesLiveOnHost() && getSessionHistoryMode(session.id) !== "local")

  // Cold-boot standalone BYOK mobile before `useSettingsStore` finishes
  // hydrating: confirm persisted `mobileRuntimeMode` from Dexie before
  // assuming a paired Host owns history (#11).
  if (
    options.preferHost === undefined &&
    remoteOwned &&
    getRuntimeSnapshot().target === null &&
    getMobileRuntimeMode() === undefined
  ) {
    const persisted = await getSettings().catch(() => null)
    if (persisted?.mobileRuntimeMode === "standalone") {
      remoteOwned = false
    }
  }

  if (remoteOwned) {
    const activeTransport = options.transport ?? defaultTransport
    const complete = await readCompleteSessionHistory(activeTransport, session.id)
    if (complete) {
      return {
        session: { ...session, ...complete.session },
        messages: complete.messages,
        source: "host",
      }
    }
    // `null` means the Host has never seen this session — it is a browser-local
    // conversation, so reading the pinned local DB is authoritative.
  }

  const rows = await db.messages.where("sessionId").equals(session.id).sortBy("createdAt")
  return {
    session,
    messages: rows,
    source: "local",
  }
}
