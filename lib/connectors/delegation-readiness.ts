/**
 * Itemized readiness evaluation for unattended IM background delegation (`F9`).
 *
 * Previously the Delegation readiness strip collapsed `unknown` (zero audit /
 * heartbeat rows) and `starting` into "enabled and healthy", and only checked
 * host / adapter / recovery queue — never inspecting the bound execution
 * target, built-in skill credentials, or enabled MCP servers' trust, keyring
 * secrets, auth health, and discovered tool surface.
 *
 * Stays vendor-neutral (ADR-0250 §14): platform-specific built-in skill
 * credential checks are resolved via `connectorVendor(row.type)?.builtInSkills`.
 */

import type { McpCapabilityCacheRow, McpServer } from "@cognia/agent-config-types"

import type { KeyringStore } from "@/lib/credentials/keyring-store"
import type { AdapterInstanceRow } from "@/lib/db/connector-types"
import { getDb } from "@/lib/db/schema"
import {
  createMcpCredentialStore,
  hasMcpSecretRefs,
  resolveMcpSecrets,
} from "@/lib/mcp/credentials"
import type { McpAuditLogRow } from "@cognia/plugin-contract/types/external-bridge/index"

import { decidingModelLevel, type ImExecutionTarget } from "./effective-config"
import { DEFAULT_HEARTBEAT_STALE_MS, type HealthCellState } from "./health/derive-history"
import { connectorVendor } from "./vendor-contribution"

export type DelegationAdapterStatus =
  "missing" | "disabled" | "reauth_required" | "degraded" | "starting" | "unknown" | "ready"

export type DelegationCheckStatus =
  "ready" | "unverified" | "missing" | "reauth_required" | "disabled"

export type DelegationCheckKind = "target" | "skill" | "credential" | "mcp"

export type VendorSkillCredentialReason =
  | "vendor_auth_ready"
  | "vendor_auth_missing_credentials"
  | "vendor_auth_user_reauth"
  | "vendor_auth_disabled"
  | "vendor_auth_unconfigured"

export type DelegationCheckReason =
  | "target_direct_ready"
  | "target_direct_missing_model"
  | "target_team_ready"
  | "target_team_missing"
  | "target_workflow_ready"
  | "target_workflow_missing"
  | VendorSkillCredentialReason
  | "skills_whitelist_empty"
  | "skills_configured"
  | "mcp_ready"
  | "mcp_untrusted"
  | "mcp_secret_missing"
  | "mcp_reauth_required"
  | "mcp_error"
  | "mcp_unverified"
  | "mcp_cache_expired"

export interface DelegationCheckItem {
  id: string
  kind: DelegationCheckKind
  label: string
  status: DelegationCheckStatus
  reason: DelegationCheckReason
  params?: Record<string, string | number>
}

export interface DelegationReadinessReport {
  adapterStatus: DelegationAdapterStatus
  items: DelegationCheckItem[]
  ready: boolean
}

export interface EvaluateDelegationReadinessInput {
  adapterRow: AdapterInstanceRow | undefined
  adapterHealthState: HealthCellState
  /** Timestamp (ms) of the newest health heartbeat/event backing `adapterHealthState`. */
  adapterHealthAt?: number
  /** Optional heartbeat staleness TTL (defaults to `DEFAULT_HEARTBEAT_STALE_MS`). */
  maxHeartbeatAgeMs?: number
  reauthRequired: boolean
  recoveryJobCount?: number
  /** `false` while nobody could say how many jobs are stalled. */
  recoveryRead?: boolean
  targetKind: "inherit" | ImExecutionTarget["kind"]
  effectiveTargetKind?: ImExecutionTarget["kind"]
  teamId?: string
  workflowId?: string
  providerOverride?: string
  modelOverride?: string
  /** The provider a direct run would use has what it needs to answer. */
  directModelReady?: boolean
  availableTeams?: ReadonlyArray<{ id: string; name: string }>
  executableWorkflows?: ReadonlyArray<{ id: string; name: string }>
  skillMode: "inherit" | "all" | "whitelist"
  skillIds?: readonly string[]
  mcpServers?: readonly McpServer[]
  mcpCapabilities?: readonly McpCapabilityCacheRow[]
  mcpAuditRows?: readonly McpAuditLogRow[]
  now?: number
}

export interface EvaluateDelegationReadinessDeps {
  checkVendorCredentials?: (row: AdapterInstanceRow) => Promise<{
    status: "ready" | "missing" | "reauth_required" | "disabled"
    reason: VendorSkillCredentialReason
  }>
  resolveMcpSecrets?: (
    config: Record<string, unknown>,
    store?: KeyringStore
  ) => Promise<Record<string, unknown>>
  credentialStore?: KeyringStore
}

const MCP_AUTH_ERROR_RE = /auth|unauth|401|403|forbidden|token|expired|credential|login|scope/i

/**
 * Derive honest adapter readiness. Only an explicit `"running"` health signal
 * (without pending reauth) qualifies as `"ready"`; missing history stays
 * `"unknown"` rather than masquerading as healthy.
 */
export function deriveAdapterReadinessStatus(input: {
  adapterRow: AdapterInstanceRow | undefined
  healthState: HealthCellState
  reauthRequired: boolean
  healthAt?: number
  now?: number
  maxHeartbeatAgeMs?: number
}): DelegationAdapterStatus {
  if (!input.adapterRow) return "missing"
  if (!input.adapterRow.enabled) return "disabled"
  if (input.reauthRequired) return "reauth_required"
  if (input.healthState === "down" || input.healthState === "degraded") return "degraded"
  const maxAgeMs = input.maxHeartbeatAgeMs ?? DEFAULT_HEARTBEAT_STALE_MS
  const stale =
    input.healthAt !== undefined && input.now !== undefined && input.now - input.healthAt > maxAgeMs
  if (stale && (input.healthState === "running" || input.healthState === "starting")) {
    return "unknown"
  }
  if (input.healthState === "starting") return "starting"
  if (input.healthState === "running") return "ready"
  return "unknown"
}

function resolveEffectiveTargetKind(
  input: EvaluateDelegationReadinessInput
): ImExecutionTarget["kind"] {
  if (input.targetKind !== "inherit") return input.targetKind
  if (input.effectiveTargetKind) return input.effectiveTargetKind
  if (input.adapterRow?.defaultTeamId) return "team"
  if (input.adapterRow?.defaultWorkflowId) return "workflow"
  return "direct"
}

function resolveEffectiveBuiltInSkills(
  input: EvaluateDelegationReadinessInput
): "all" | readonly string[] {
  if (input.skillMode === "whitelist") return input.skillIds ?? []
  if (input.skillMode === "all") return "all"
  return input.adapterRow?.builtInSkillCeiling ?? "all"
}

function matchesVendorSkills(
  effectiveSkills: "all" | readonly string[],
  families: readonly string[],
  platform: string
): boolean {
  if (effectiveSkills === "all") return true
  const prefixes = new Set<string>([platform.toLowerCase(), `${platform.toLowerCase()}.`])
  for (const family of families) {
    prefixes.add(family.toLowerCase())
    prefixes.add(`${family.toLowerCase()}.`)
  }
  return effectiveSkills.some((raw) => {
    const id = raw.trim().toLowerCase()
    if (!id) return false
    if (id === "*") return true
    for (const prefix of prefixes) {
      if (id === prefix || id.startsWith(prefix)) return true
    }
    return false
  })
}

function evaluateTargetCheck(input: EvaluateDelegationReadinessInput): DelegationCheckItem {
  const effectiveKind = resolveEffectiveTargetKind(input)
  if (effectiveKind === "team") {
    const resolvedTeamId =
      (input.targetKind === "team"
        ? input.teamId
        : input.teamId || input.adapterRow?.defaultTeamId
      )?.trim() || ""
    const team = resolvedTeamId
      ? input.availableTeams?.find((candidate) => candidate.id === resolvedTeamId)
      : undefined
    if (team) {
      return {
        id: "target",
        kind: "target",
        label: team.name,
        status: "ready",
        reason: "target_team_ready",
        params: { name: team.name },
      }
    }
    return {
      id: "target",
      kind: "target",
      label: resolvedTeamId || "team",
      status: "missing",
      reason: "target_team_missing",
    }
  }

  if (effectiveKind === "workflow") {
    const resolvedWorkflowId =
      (input.targetKind === "workflow"
        ? input.workflowId
        : input.workflowId || input.adapterRow?.defaultWorkflowId
      )?.trim() || ""
    const workflow = resolvedWorkflowId
      ? input.executableWorkflows?.find((candidate) => candidate.id === resolvedWorkflowId)
      : undefined
    if (workflow) {
      return {
        id: "target",
        kind: "target",
        label: workflow.name,
        status: "ready",
        reason: "target_workflow_ready",
        params: { name: workflow.name },
      }
    }
    return {
      id: "target",
      kind: "target",
      label: resolvedWorkflowId || "workflow",
      status: "missing",
      reason: "target_workflow_missing",
    }
  }

  if (!input.directModelReady) {
    return {
      id: "target",
      kind: "target",
      label: "direct",
      status: "missing",
      reason: "target_direct_missing_model",
    }
  }
  const level = decidingModelLevel([
    { provider: input.providerOverride, model: input.modelOverride },
    { provider: input.adapterRow?.defaultProvider, model: input.adapterRow?.defaultModel },
  ])
  if (level?.model?.trim()) {
    const provider = level.provider?.trim()
    const model = `${provider ? `${provider} · ` : ""}${level.model.trim()}`
    return {
      id: "target",
      kind: "target",
      label: model,
      status: "ready",
      reason: "target_direct_ready",
      params: { model },
    }
  }
  return {
    id: "target",
    kind: "target",
    label: "default",
    status: "ready",
    reason: "target_direct_ready",
    params: { model: "default" },
  }
}

async function evaluateVendorCredentialCheck(
  adapterRow: AdapterInstanceRow,
  effectiveSkills: "all" | readonly string[],
  reauthRequired: boolean,
  deps: EvaluateDelegationReadinessDeps
): Promise<DelegationCheckItem | undefined> {
  const vendor = connectorVendor(adapterRow.type)
  const check = deps.checkVendorCredentials ?? vendor?.builtInSkills?.checkCredentials
  if (!check) return undefined
  const families = vendor?.builtInSkills?.families ?? []
  if (!matchesVendorSkills(effectiveSkills, families, adapterRow.type)) {
    return undefined
  }
  const name = adapterRow.displayName?.trim() || adapterRow.type
  const id = `credential:${adapterRow.type}`
  if (reauthRequired) {
    return {
      id,
      kind: "credential",
      label: name,
      status: "reauth_required",
      reason: "vendor_auth_user_reauth",
      params: { name },
    }
  }
  try {
    const result = await check(adapterRow)
    return {
      id,
      kind: "credential",
      label: name,
      status: result.status,
      reason: result.reason,
      params: { name },
    }
  } catch {
    return {
      id,
      kind: "credential",
      label: name,
      status: "reauth_required",
      reason: "vendor_auth_user_reauth",
      params: { name },
    }
  }
}

async function evaluateMcpChecks(
  input: EvaluateDelegationReadinessInput,
  deps: EvaluateDelegationReadinessDeps,
  now: number
): Promise<DelegationCheckItem[]> {
  const servers = input.mcpServers ?? []
  const relevant = servers
    .filter((server) => server.enabled || server.trust?.state === "pending")
    .slice()
    .sort((left, right) =>
      (left.displayName ?? left.name).localeCompare(right.displayName ?? right.name)
    )

  if (relevant.length === 0) return []

  const capabilitiesByServer = new Map<string, McpCapabilityCacheRow>()
  for (const row of input.mcpCapabilities ?? []) {
    const existing = capabilitiesByServer.get(row.serverId)
    if (!existing || row.updatedAt > existing.updatedAt) {
      capabilitiesByServer.set(row.serverId, row)
    }
  }

  const latestAuditByServer = new Map<string, McpAuditLogRow>()
  for (const row of input.mcpAuditRows ?? []) {
    if (row.direction !== "outbound" || !row.serverId || row.phase === "close") continue
    const existing = latestAuditByServer.get(row.serverId)
    if (!existing || row.ts > existing.ts) {
      latestAuditByServer.set(row.serverId, row)
    }
  }

  const resolveSecrets = deps.resolveMcpSecrets ?? resolveMcpSecrets
  let cachedStore: KeyringStore | undefined = deps.credentialStore
  const getStore = () => {
    if (!cachedStore) cachedStore = createMcpCredentialStore()
    return cachedStore
  }

  const items: DelegationCheckItem[] = []
  for (const server of relevant) {
    const name = server.displayName?.trim() || server.name
    const id = `mcp:${server.id}`
    const trustState = server.trust?.state
    if (trustState && trustState !== "trusted" && trustState !== "legacy") {
      items.push({
        id,
        kind: "mcp",
        label: name,
        status: "disabled",
        reason: "mcp_untrusted",
        params: { name },
      })
      continue
    }

    if (hasMcpSecretRefs(server.config)) {
      try {
        await resolveSecrets(server.config as Record<string, unknown>, getStore())
      } catch {
        items.push({
          id,
          kind: "mcp",
          label: name,
          status: "missing",
          reason: "mcp_secret_missing",
          params: { name },
        })
        continue
      }
    }

    const cap = capabilitiesByServer.get(server.id)
    const lastAudit = latestAuditByServer.get(server.id)
    if (lastAudit?.errorCode && (!cap || lastAudit.ts >= cap.updatedAt)) {
      if (MCP_AUTH_ERROR_RE.test(lastAudit.errorCode)) {
        items.push({
          id,
          kind: "mcp",
          label: name,
          status: "reauth_required",
          reason: "mcp_reauth_required",
          params: { name },
        })
      } else {
        items.push({
          id,
          kind: "mcp",
          label: name,
          status: "unverified",
          reason: "mcp_error",
          params: { name, code: lastAudit.errorCode },
        })
      }
      continue
    }

    if (!cap) {
      items.push({
        id,
        kind: "mcp",
        label: name,
        status: "unverified",
        reason: "mcp_unverified",
        params: { name },
      })
      continue
    }

    if (cap.expiresAt > 0 && cap.expiresAt < now) {
      items.push({
        id,
        kind: "mcp",
        label: name,
        status: "unverified",
        reason: "mcp_cache_expired",
        params: { name },
      })
      continue
    }

    items.push({
      id,
      kind: "mcp",
      label: name,
      status: "ready",
      reason: "mcp_ready",
      params: { name, count: cap.tools.length },
    })
  }

  return items
}

/**
 * Evaluate full delegation readiness: adapter health, bound target,
 * built-in skills & vendor credentials, and each enabled MCP server.
 */
export async function evaluateDelegationReadiness(
  input: EvaluateDelegationReadinessInput,
  deps: EvaluateDelegationReadinessDeps = {}
): Promise<DelegationReadinessReport> {
  const now = input.now ?? Date.now()
  const adapterStatus = deriveAdapterReadinessStatus({
    adapterRow: input.adapterRow,
    healthState: input.adapterHealthState,
    healthAt: input.adapterHealthAt,
    now,
    maxHeartbeatAgeMs: input.maxHeartbeatAgeMs,
    reauthRequired: input.reauthRequired,
  })

  const items: DelegationCheckItem[] = []
  items.push(evaluateTargetCheck(input))

  const effectiveSkills = resolveEffectiveBuiltInSkills(input)
  if (Array.isArray(effectiveSkills)) {
    if (effectiveSkills.length === 0) {
      items.push({
        id: "skills",
        kind: "skill",
        label: "built-in-skills",
        status: "disabled",
        reason: "skills_whitelist_empty",
      })
    } else {
      items.push({
        id: "skills",
        kind: "skill",
        label: effectiveSkills.join(", "),
        status: "ready",
        reason: "skills_configured",
        params: { count: effectiveSkills.length },
      })
    }
  }

  if (input.adapterRow) {
    const vendorCred = await evaluateVendorCredentialCheck(
      input.adapterRow,
      effectiveSkills,
      input.reauthRequired,
      deps
    )
    if (vendorCred) items.push(vendorCred)
  }

  const mcpItems = await evaluateMcpChecks(input, deps, now)
  items.push(...mcpItems)

  const recoveryJobCount = input.recoveryJobCount ?? 0
  const ready =
    adapterStatus === "ready" &&
    recoveryJobCount === 0 &&
    input.recoveryRead !== false &&
    items.every((item) => item.status === "ready")

  return { adapterStatus, items, ready }
}

/**
 * Load durable MCP tables once from Dexie for `evaluateDelegationReadiness`.
 * Call inside `useLiveQuery` before any non-Dexie async checks so Dexie
 * tracks subscriptions on all three tables.
 */
export async function loadDelegationMcpTables(): Promise<{
  mcpServers: McpServer[]
  mcpCapabilities: McpCapabilityCacheRow[]
  mcpAuditRows: McpAuditLogRow[]
}> {
  const db = getDb()
  const [mcpServers, mcpCapabilities, mcpAuditRows] = await Promise.all([
    db.mcpServers.toArray(),
    db.mcpCapabilityCache.toArray(),
    db.mcpAuditLog.filter((row) => row.direction === "outbound").toArray(),
  ])
  return { mcpServers, mcpCapabilities, mcpAuditRows }
}
