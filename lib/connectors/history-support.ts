/**
 * What becomes of the messages a connection missed, which differs per platform:
 * some send them once the bot is back, some let them be read back, some do neither.
 */

import type { PlatformAdapter } from "@cognia/plugin-contract/types/connectors/adapter"
import type { PlatformKind } from "@cognia/plugin-contract/types/connectors/platform-kind"
import type { AdapterInstanceRow } from "@/lib/db/connector-types"
import { effectiveCapabilitiesForRow, hasEffectiveCapability } from "./effective-capabilities"

export type MissedMessages =
  /** The platform keeps them and sends them once the bot is back. */
  | "resent"
  /** This Host reads them back by itself and handles them like new ones. */
  | "caught_up"
  /** They can be read back, to look at, when somebody asks. */
  | "readable"
  /** Nothing here can get them. */
  | "lost"

/**
 * How long a platform keeps what the bot did not pick up. Telegram's `getUpdates`
 * keeps updates for 24 hours; Matrix and personal WeChat answer from a stored
 * position, whatever its age.
 */
const RESENT_FOR_MS: Partial<Record<PlatformKind, number>> = {
  telegram: 24 * 60 * 60 * 1_000,
  matrix: Number.POSITIVE_INFINITY,
  "wechat-personal": Number.POSITIVE_INFINITY,
}

export function resentForMs(platform: PlatformKind): number {
  return RESENT_FOR_MS[platform] ?? 0
}

/** The platform or the server behind it has no way to read earlier messages. */
export class HistoryUnsupportedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "HistoryUnsupportedError"
  }
}

export function canReadHistory(
  row: AdapterInstanceRow,
  adapter: Pick<PlatformAdapter, "fetchHistory" | "fetchHistoryPage" | "meta"> | undefined
): boolean {
  if (adapter && !adapter.fetchHistoryPage && !adapter.fetchHistory) return false
  return hasEffectiveCapability(
    effectiveCapabilitiesForRow(row, adapter ? { declared: adapter.meta.capabilities } : undefined),
    "history.fetch"
  )
}

export function missedMessagesOf(
  row: AdapterInstanceRow,
  adapter: Pick<PlatformAdapter, "fetchHistory" | "fetchHistoryPage" | "meta"> | undefined
): MissedMessages {
  if (canReadHistory(row, adapter)) return adapter?.fetchHistoryPage ? "caught_up" : "readable"
  return resentForMs(row.type) > 0 ? "resent" : "lost"
}
