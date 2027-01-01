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
  /**
   * Every link in full, each with its key from the system keychain. To show a
   * list, page `listSummaries` and read the link being used with `getByCode`.
   */
  list(opts?: { includeRevoked?: boolean }): Promise<SharedLinkRow[]>
  /** Look up one mirrored link by code. */
  getByCode(code: string): Promise<SharedLinkRow | null>
  /** Owner-only live stats (view count / expiry / revoked); `null` if gone. */
  getStats(code: string): Promise<ShareStats | null>
  /**
   * Remove the record of a link that is over: revoked, expired, or gone from the
   * server. Refused while the link may still work, because the record holds the
   * only key that can revoke it. `revoke` the link first, or call `forgetLocal`.
   */
  delete(code: string): Promise<void>
  /**
   * Give up managing a link without revoking it. This device drops its key and
   * the credentials to revoke it. `mayStillWork` says whether readers may still
   * open it, which then only its expiry or view limit can end.
   */
  forgetLocal(code: string): Promise<{ mayStillWork: boolean }>
}
