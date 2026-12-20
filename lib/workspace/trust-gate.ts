import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import { allRootPaths } from "@/lib/workspace/roots"
import { getHostTrustStatus } from "@/lib/workspace/host-trust"

/**
 * Send-time Workspace Trust, as the Host decides it (ADR-0040, 2026-11-24
 * amendment, D07, D23, T01). A workspace is restricted iff the Host restricts
 * any of its roots. Every client asks the same Host: no client-side switch or
 * platform check can bypass it, and the Host's `enforce` setting is already in
 * each answer. The sidecar re-asks at every mutating tool call; this verdict
 * decides what a send declares and what the UI offers.
 */
export async function isWorkspaceRestricted(
  project: Pick<Project, "roots"> | null | undefined
): Promise<boolean> {
  return (await resolveWorkspaceTrustForSend(project)).restricted
}

export interface WorkspaceTrustForSend {
  restricted: boolean
  /** Present only when the Host lets every active root run. */
  trustedRoots: string[]
  /**
   * The roots the Host restricts, primary first. Non-empty exactly when
   * `restricted`. Lets a caller with nobody watching (a scheduled run) name
   * what the user has to trust instead of only saying that something is
   * untrusted.
   */
  untrustedRoots: string[]
}

export async function resolveWorkspaceTrustForSend(
  project: Pick<Project, "roots"> | null | undefined
): Promise<WorkspaceTrustForSend> {
  const paths = project ? allRootPaths(project) : []
  if (paths.length === 0) return { restricted: false, trustedRoots: [], untrustedRoots: [] }
  const verdicts = await Promise.all(paths.map((path) => getHostTrustStatus(path)))
  const untrustedRoots = paths.filter((_, index) => verdicts[index]!.restricted)
  const restricted = untrustedRoots.length > 0
  return { restricted, trustedRoots: restricted ? [] : paths, untrustedRoots }
}
