/**
 * Cross-layer effective workspace access explanation (F07).
 *
 * A workspace's actual standing is the intersection of four independent layers:
 *   1. Collaboration standing (org/workspace role, stale/refused refresh)
 *   2. Workspace lifecycle (`archived` / `retired` stops new runs & writes)
 *   3. Host folder trust (untrusted roots restrict project code & tools)
 *   4. Client host mode (paired clients read a synced mirror; some edits live on the Host)
 *
 * Keeping the composition pure here lets `WorkspaceAccessSummary` and tests
 * explain exactly WHICH layer restricts access and how to unblock it.
 */

export type EffectiveAccessLayer = "collab" | "lifecycle" | "trust" | "device"

export type EffectiveAccessLimitCode =
  | "collab_stale"
  | "collab_no_actions"
  | "collab_hidden"
  | "collab_error"
  | "workspace_archived"
  | "workspace_retired"
  | "folder_untrusted"
  | "paired_client_host_managed"

export type EffectiveAccessSeverity = "blocking" | "warning" | "info"

export interface EffectiveAccessLimit {
  layer: EffectiveAccessLayer
  code: EffectiveAccessLimitCode
  severity: EffectiveAccessSeverity
}

export type EffectiveAccessVerdict = "full" | "limited" | "blocked"

export interface EffectiveWorkspaceAccessInput {
  collabStatus: "loading" | "ready" | "hidden" | "unavailable" | "error"
  collabRefreshError?: string | null
  collabActionCount?: number
  workspaceArchived?: boolean
  /** Shared-workspace lifecycle state from the collaboration mirror (F01/F07). */
  sharedWorkspaceState?: "active" | "archived" | "retired"
  folderTrust: "trusted" | "restricted" | "no-folders" | "unknown"
  pairedClient?: boolean
}

export interface EffectiveWorkspaceAccessExplanation {
  verdict: EffectiveAccessVerdict
  limits: EffectiveAccessLimit[]
}

/** Combine every active authorization layer into one ordered list of active limits. */
export function resolveEffectiveWorkspaceAccess(
  input: EffectiveWorkspaceAccessInput
): EffectiveWorkspaceAccessExplanation {
  const limits: EffectiveAccessLimit[] = []

  if (input.sharedWorkspaceState === "retired") {
    limits.push({
      layer: "lifecycle",
      code: "workspace_retired",
      severity: "blocking",
    })
  } else if (input.workspaceArchived || input.sharedWorkspaceState === "archived") {
    limits.push({
      layer: "lifecycle",
      code: "workspace_archived",
      severity: "blocking",
    })
  }

  if (input.folderTrust === "restricted") {
    limits.push({
      layer: "trust",
      code: "folder_untrusted",
      severity: "blocking",
    })
  }

  if (input.collabStatus === "hidden") {
    limits.push({
      layer: "collab",
      code: "collab_hidden",
      severity: "blocking",
    })
  } else if (input.collabStatus === "error") {
    limits.push({
      layer: "collab",
      code: "collab_error",
      severity: "warning",
    })
  } else if (input.collabStatus === "ready") {
    if (input.collabRefreshError) {
      limits.push({
        layer: "collab",
        code: "collab_stale",
        severity: "warning",
      })
    }
    if ((input.collabActionCount ?? 0) === 0) {
      limits.push({
        layer: "collab",
        code: "collab_no_actions",
        severity: "blocking",
      })
    }
  }

  if (input.pairedClient) {
    limits.push({
      layer: "device",
      code: "paired_client_host_managed",
      severity: "info",
    })
  }

  const verdict: EffectiveAccessVerdict = limits.some((limit) => limit.severity === "blocking")
    ? "blocked"
    : limits.length > 0
      ? "limited"
      : "full"

  return { verdict, limits }
}
