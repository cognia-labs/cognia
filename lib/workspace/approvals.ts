// What the user approved on this device for a workspace root (ADR-0040,
// 2026-11-24 amendment, D07): a repository's `.cognia/workspace.json`, the
// declarations it seeded, its runtime environment. Folder trust is not stored
// here: the Host's trust file decides it (`lib/workspace/host-trust.ts`).
//
// Each approval is a grant inside a trusted folder, so writing one needs the
// Host to trust the folder now, and reading one returns nothing while it does
// not — an untrusted workspace has no approved configuration, whichever runner
// revoked it. Writes merge into the row: one approval never drops another (T02).
//
// A row is bound to the Host's grant it was made under (`trustGrant`, the
// covering trust entry's grant id). Withdrawing trust and granting it again
// mints a new id, so approvals recorded before the revocation — under a
// subfolder, a worktree or any other spelling of the folder, revoked here or by
// the CLI or another device — stay void and are replaced, never merged into.

import { isValidImageDigest } from "@/lib/project-environment/image-reference"
import type { WorkspaceRepositoryConfigV1 } from "@/lib/project-environment/workspace-config"
import { getDb } from "@/lib/db/schema"

import { getHostTrustStatus } from "./host-trust"
import type {
  ApprovedEnvironmentDeclaration,
  WorkspaceApproval,
} from "@cognia/plugin-contract/lib/db/workspace-approvals"
export type {
  ApprovedEnvironmentDeclaration,
  WorkspaceApproval,
} from "@cognia/plugin-contract/lib/db/workspace-approvals"

/**
 * The row key for a root. Trailing separators collapse; nothing else is
 * canonicalised here (the renderer has no filesystem), so a root is approved
 * under the spelling its workspace uses.
 */
export function approvalKey(path: string): string {
  let p = path.trim()
  while (p.length > 1 && (p.endsWith("/") || p.endsWith("\\"))) p = p.slice(0, -1)
  return p
}

/** A row as stored: the approvals and the trust grant they were made under. */
type StoredApproval = WorkspaceApproval & {
  /** The covering trust entry's grant id when the row was written. */
  trustGrant?: string
}

/** Where the Host stands on a folder: `null` while it does not trust it. */
interface TrustStanding {
  /** The covering entry's grant id; absent with enforcement off and no entry. */
  grant: string | undefined
}

async function trustStanding(path: string): Promise<TrustStanding | null> {
  const status = await getHostTrustStatus(path)
  return status.restricted ? null : { grant: status.grant }
}

/** Whether `row` was recorded under the grant that trusts the folder now. */
function underGrant(row: StoredApproval, standing: TrustStanding): boolean {
  return row.trustGrant === standing.grant
}

/**
 * The approvals for a root, or undefined when none exist, the Host does not
 * trust it, or they were recorded under a grant that has since been revoked.
 */
export async function getWorkspaceApproval(path: string): Promise<WorkspaceApproval | undefined> {
  if (!path.trim()) return undefined
  const row = (await getDb().workspaceApprovals.get(approvalKey(path))) as
    StoredApproval | undefined
  if (!row) return undefined
  const standing = await trustStanding(path)
  return standing && underGrant(row, standing) ? row : undefined
}

/**
 * Merge `change` into the root's row when the Host trusts the folder, binding
 * the row to the grant that trusts it now. Returns whether it was written: an
 * approval inside an untrusted checkout would be a grant the trust gate never
 * sanctioned. A row recorded under an earlier grant is replaced, not merged:
 * its approvals died with that grant. `change` returning `null` writes nothing.
 * The Host is asked before the transaction opens, which an await on anything
 * but IndexedDB would commit early.
 */
export async function updateWorkspaceApproval<T extends WorkspaceApproval = WorkspaceApproval>(
  path: string,
  change: (row: T) => T | null
): Promise<boolean> {
  if (!path.trim()) return false
  const standing = await trustStanding(path)
  if (!standing) return false
  const key = approvalKey(path)
  const db = getDb()
  return db.transaction("rw", db.workspaceApprovals, async () => {
    const stored = (await db.workspaceApprovals.get(key)) as StoredApproval | undefined
    const current = (stored && underGrant(stored, standing) ? stored : { path: key }) as T
    const next = change(current)
    if (!next) return false
    const { trustGrant: _previous, ...approvals } = next as T & StoredApproval
    const row: StoredApproval = {
      ...approvals,
      path: key,
      ...(standing.grant ? { trustGrant: standing.grant } : {}),
    }
    await db.workspaceApprovals.put(row)
    return true
  })
}

/** Record the user's approval of the repository configuration currently at this root. */
export async function approveWorkspaceConfig(
  path: string,
  digest: string,
  config?: WorkspaceRepositoryConfigV1
): Promise<boolean> {
  if (!digest) return false
  return updateWorkspaceApproval(path, (row) => {
    // Without the content, drop any older copy rather than keep one that no
    // longer matches the digest beside it: a stale "previous version" would
    // show a change against something the user never approved.
    const { approvedConfig: _stale, ...rest } = row
    return {
      ...rest,
      approvedConfigDigest: digest,
      approvedConfigAt: Date.now(),
      ...(config ? { approvedConfig: config } : {}),
    }
  })
}

/** Take back an approval whose workspace changes could not be saved, returning to `previous`. */
export async function withdrawWorkspaceConfigApproval(
  path: string,
  previous?: { digest: string; config?: WorkspaceRepositoryConfigV1 }
): Promise<boolean> {
  return withdrawWorkspaceApproval(path, (row) => {
    const {
      approvedConfigDigest: _digest,
      approvedConfigAt: _at,
      approvedConfig: _config,
      ...rest
    } = row
    if (!previous) return rest
    return {
      ...rest,
      approvedConfigDigest: previous.digest,
      ...(previous.config ? { approvedConfig: previous.config } : {}),
    }
  })
}

/** The configuration approved for this root, when it was recorded with its content. */
export async function getApprovedWorkspaceConfig(
  path: string
): Promise<WorkspaceRepositoryConfigV1 | undefined> {
  return (await getWorkspaceApproval(path))?.approvedConfig
}

/**
 * Record the user's approval of a runtime-environment declaration at this root.
 * Refused for an approval that does not pin its image to a digest: storing a
 * tag would approve whatever the registry serves under it later.
 */
export async function approveEnvironmentDeclaration(
  path: string,
  approval: Omit<ApprovedEnvironmentDeclaration, "approvedAt">
): Promise<boolean> {
  if (!/^[0-9a-f]{64}$/.test(approval.declarationDigest)) return false
  if (!approval.path || !isValidImageDigest(approval.resolvedImage.digest)) return false
  return updateWorkspaceApproval(path, (row) => ({
    ...row,
    approvedEnvironment: {
      declarationDigest: approval.declarationDigest,
      file: approval.file,
      path: approval.path,
      resolvedImage: {
        registry: approval.resolvedImage.registry,
        repository: approval.resolvedImage.repository,
        digest: approval.resolvedImage.digest,
      },
      approvedAt: Date.now(),
    },
  }))
}

/**
 * Narrow an existing row, whatever the folder's trust: withdrawing a grant never
 * needs one. `change` returning `null` writes nothing; no row, nothing to do.
 */
export async function withdrawWorkspaceApproval<T extends WorkspaceApproval = WorkspaceApproval>(
  path: string,
  change: (row: T) => T | null
): Promise<boolean> {
  if (!path.trim()) return false
  const key = approvalKey(path)
  const db = getDb()
  return db.transaction("rw", db.workspaceApprovals, async () => {
    const row = (await db.workspaceApprovals.get(key)) as T | undefined
    if (!row) return false
    const next = change(row)
    if (!next) return false
    await db.workspaceApprovals.put({ ...next, path: key })
    return true
  })
}

/** Withdraw the runtime-environment approval at this root, keeping the others. */
export async function revokeEnvironmentApproval(path: string): Promise<boolean> {
  return withdrawWorkspaceApproval(path, (row) => {
    if (!row.approvedEnvironment) return null
    const { approvedEnvironment: _removed, ...rest } = row
    return rest
  })
}

/**
 * Record the declarations an approval seeded. One write with the approval's
 * row, because they are one decision: persisting the seed record without what
 * it seeded loses the suggestion permanently, and the reverse re-offers it on
 * every pull.
 */
export async function recordSeededDeclarations(
  path: string,
  seeded: readonly string[]
): Promise<boolean> {
  return updateWorkspaceApproval(path, (row) => ({ ...row, seededDeclarations: [...seeded] }))
}

/** Forget every approval at this root: trust in it was withdrawn here. */
export async function forgetWorkspaceApprovals(path: string): Promise<void> {
  if (!path.trim()) return
  await getDb().workspaceApprovals.delete(approvalKey(path))
}
