/**
 * The plugin contract's share of `lib/plugin/api/share-api.ts`, which re-exports these.
 */
import type { CreateShareInput, CreatedShare } from "../../share/client"
import type { ShareKind, SharePayload, ShareStats } from "../../share/types"
import type { SharedLinkRow, SharedLinkSummary } from "../../db/shared-links"

export const PLUGIN_SHARE_KINDS = [
  "workflow-png",
  "usage-card",
  "backup",
  "a2ui",
  "discover-item",
  "template-definition",
  "chat-template",
  "file-bundle",
] as const satisfies readonly ShareKind[]

export type PluginCreateShareInput = Omit<
  CreateShareInput,
  "payload" | "ownerScope" | "sessionId" | "sessionIds"
> & {
  payload: Omit<SharePayload, "kind" | "files"> & {
    kind: (typeof PLUGIN_SHARE_KINDS)[number]
    files?: never
  }
}

type Cursor = Pick<SharedLinkSummary, "createdAt" | "id">

export interface PluginShareAPI {
  /** Create an encrypted public share link. Returns code + full URL (with key fragment). */
  create(input: PluginCreateShareInput): Promise<CreatedShare>
  /** Revoke a link on the worker + flag the local mirror. */
  revoke(code: string): Promise<void>
  /** Extend from now. An unchanged or unbounded expiry returns undefined. */
  renew(code: string, ttlSeconds: number): Promise<number | undefined>
  /** Newest first, including pending operations. No owner tokens or key fragments. */
  listSummaries(opts?: {
    includeRevoked?: boolean
    limit?: number
    before?: Cursor
  }): Promise<{ links: SharedLinkSummary[]; nextCursor?: Cursor }>
  /** List locally-mirrored share links (excludes revoked unless asked). */
  list(opts?: { includeRevoked?: boolean }): Promise<SharedLinkRow[]>
  /** Look up one mirrored link by code. */
  getByCode(code: string): Promise<SharedLinkRow | null>
  /** Owner-only live stats (view count / expiry / revoked); `null` if gone. */
  getStats(code: string): Promise<ShareStats | null>
  /** Remove the local mirror row (does not touch the worker — use `revoke` for that). */
  delete(code: string, options?: { confirmForgetActive: true }): Promise<void>
}
