/**
 * What the app does when a person trusts or stops trusting a folder (ADR-0040,
 * 2026-11-24 amendment, D07). The Host's trust file records the decision
 * (`./host-trust.ts`); withdrawing trust here also forgets this device's
 * approvals at the roots it names, since an untrusted workspace has none.
 * Approvals recorded anywhere else inside the folder (a subfolder root, a
 * worktree, another spelling) are void too: each is bound to the grant it was
 * made under (`./approvals.ts`), and a later grant of the folder is a new one.
 */
import { forgetWorkspaceApprovals } from "@/lib/workspace/approvals"

import {
  grantHostTrust,
  revokeHostTrust,
  type HostTrustRevocation,
  type HostTrustStatus,
} from "./host-trust"

/** Trust `path` on the Host; its repository root is what gets recorded. */
export function trustWorkspaceRoot(path: string): Promise<HostTrustStatus> {
  return grantHostTrust(path)
}

/**
 * Withdraw the Host's trust from `path`, then forget the approvals recorded
 * under it and under every entry the Host removed.
 */
export async function revokeWorkspaceRoot(path: string): Promise<HostTrustRevocation> {
  const revocation = await revokeHostTrust(path)
  const roots = new Set([path, revocation.status.root, ...revocation.removed])
  await Promise.all([...roots].map((root) => forgetWorkspaceApprovals(root)))
  return revocation
}
