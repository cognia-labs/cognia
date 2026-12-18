/**
 * TypeScript contract & projection helpers for ADR-0272 multi-user Host and
 * cloud desktop isolation (W2/W4/W5/W7/W8).
 *
 * Mirrors `protocol/collab-capabilities-v2.json` and
 * `protocol/multi-user-desktop-command-policy.json` (pinned in tests).
 * UI affordance only — authoritative enforcement lives in Rust (`cognia-tenant-auth`,
 * `cognia-collab-server`, `cognia-companion`, `cognia-sandbox-pool`, `cognia-automation`).
 */

export const ADR_0272_DEFAULTS = {
  q1RunAuthLeaseSeconds: 30,
  q1RunAuthRenewSeconds: 10,
  q1AssistanceMaxSeconds: 900,
  q2OffboardingQuarantineDays: 30,
  q2AutoPermanentDeleteBeforeConfirmation: false,
  q3MaxDesktopsPerMember: 1,
  q3MaxBackgroundTasksPerMember: 2,
  minIsolationVersionFloor: "0.20.0",
  transferSingleFileMaxBytes: 8 * 1024 * 1024,
  transferPerConnectionMaxBytes: 32 * 1024 * 1024,
  clipboardTextMaxBytes: 1024 * 1024,
  transferDesktopCumulativeMaxBytes: 256 * 1024 * 1024,
} as const

export const PRIVATE_GOVERNANCE_ACTIONS = [
  "quota.read",
  "quota.write",
  "compute.pause",
  "compute.reclaim",
] as const
export type PrivateGovernanceAction = (typeof PRIVATE_GOVERNANCE_ACTIONS)[number]

export const PRIVATE_CONTENT_ACTIONS = [
  "private.content.read",
  "private.run.input",
  "private.run.stop",
  "private.run.retry_collab",
  "private.run.approve",
  "private.result.export",
  "desktop.screen.observe",
  "desktop.screen.input",
  "desktop.clipboard.write",
  "desktop.clipboard.read",
  "desktop.file.upload",
  "desktop.file.download",
  "desktop.screen.record",
  "grant.issue",
  "grant.revoke",
  "credential.use",
  "data.purge",
  "backup.restore",
  "provider.credential.manage",
] as const
export type PrivateContentAction = (typeof PRIVATE_CONTENT_ACTIONS)[number]

export type PrivateResourceRole =
  | "owner_of_resource"
  | "org_member_other"
  | "org_admin_default"
  | "org_owner_not_resource_owner"
  | "explicit_grantee"
  | "platform_ops"

export interface PrivateRunProjection {
  resourceRef: string
  ownerLabel: string
  hostId: string
  status: "running" | "queued" | "stop_pending" | "paused" | "completed"
  canViewPrivateContent: boolean
  canViewSafeEventProjection: boolean
  canPauseOrReclaim: boolean
  canAdjustQuota: boolean
  canSendInput: boolean
}

export function resolvePrivateRunProjection(
  role: PrivateResourceRole,
  input: {
    resourceRef: string
    ownerLabel: string
    hostId: string
    status: PrivateRunProjection["status"]
    grantedActions?: readonly string[]
  }
): PrivateRunProjection {
  if (role === "owner_of_resource") {
    return {
      ...input,
      canViewPrivateContent: true,
      canViewSafeEventProjection: true,
      canPauseOrReclaim: true,
      canAdjustQuota: false,
      canSendInput: true,
    }
  }
  if (role === "org_admin_default" || role === "org_owner_not_resource_owner") {
    return {
      ...input,
      canViewPrivateContent: false,
      canViewSafeEventProjection: false,
      canPauseOrReclaim: true,
      canAdjustQuota: true,
      canSendInput: false,
    }
  }
  if (role === "explicit_grantee") {
    const set = new Set(input.grantedActions ?? [])
    return {
      ...input,
      canViewPrivateContent: false,
      canViewSafeEventProjection: set.has("private.content.read"),
      canPauseOrReclaim: set.has("private.run.stop"),
      canAdjustQuota: false,
      canSendInput: false,
    }
  }
  return {
    ...input,
    canViewPrivateContent: false,
    canViewSafeEventProjection: false,
    canPauseOrReclaim: false,
    canAdjustQuota: false,
    canSendInput: false,
  }
}

export type F14CapabilityPath =
  "processReady" | "personalExecution" | "workspaceExecution" | "memberDesktop" | "assistance"

export interface F14CapabilityProofSummary {
  path: F14CapabilityPath
  status: "verified" | "drifted" | "expired" | "unconfigured"
  provider: string
  proofDigest: string
  remainingSeconds: number
  refusalCode?: string
}

export interface FourDimPoolSnapshot {
  totalCpuMillis: number
  systemReserveCpuMillis: number
  interactiveReserveCpuMillis: number
  derivedUsedCpuMillis: number
  interactiveUsedCpuMillis: number
  storageUsedMib: number
  storageLimitMib: number
  inodesUsed: number
  inodesLimit: number
  nodeFreeDiskPercent: number
  nodeLowWatermarkPercent: number
}

export function evaluateFourDimPoolHealth(snapshot: FourDimPoolSnapshot): {
  derivedSaturated: boolean
  interactiveLaneAvailable: boolean
  storageReadOnlyTriggered: boolean
} {
  const derivedCeiling = Math.max(
    0,
    snapshot.totalCpuMillis - snapshot.systemReserveCpuMillis - snapshot.interactiveReserveCpuMillis
  )
  const interactiveCeiling = Math.max(0, snapshot.totalCpuMillis - snapshot.systemReserveCpuMillis)
  const derivedSaturated = snapshot.derivedUsedCpuMillis >= derivedCeiling
  const interactiveLaneAvailable =
    snapshot.derivedUsedCpuMillis + snapshot.interactiveUsedCpuMillis < interactiveCeiling
  const storageReadOnlyTriggered =
    snapshot.nodeFreeDiskPercent <= snapshot.nodeLowWatermarkPercent ||
    snapshot.storageUsedMib >= snapshot.storageLimitMib ||
    snapshot.inodesUsed >= snapshot.inodesLimit
  return { derivedSaturated, interactiveLaneAvailable, storageReadOnlyTriggered }
}

export type ManagedDesktopLifecycleStage =
  | "quoted"
  | "reserved"
  | "provisioning"
  | "verified"
  | "active"
  | "paused"
  | "destroying"
  | "pending_reconcile"
  | "settled"
  | "quarantined"

export interface AssistanceChannelsState {
  observe: boolean
  input: boolean
  fileUpload: boolean
  fileDownload: boolean
  clipboardWrite: boolean
  clipboardRead: boolean
}

export function defaultAssistanceChannels(): AssistanceChannelsState {
  return {
    observe: false,
    input: false,
    fileUpload: false,
    fileDownload: false,
    clipboardWrite: false,
    clipboardRead: false,
  }
}
