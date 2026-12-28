/**
 * Connector instances written on the Host a phone or paired browser drives
 * (ADR-0224). Installed into `lib/db/adapter-instances` by
 * `ConnectorHostWritesInitializer`.
 *
 * Such a shell runs no connector runtime, and its keychain is already the
 * Host's (`connectorCommandsNeedTransport`). Until this, its connection forms
 * wrote the instance row into a local mirror the Host never reads, while the
 * secrets went to the Host: a bot that could never start. Each write now goes
 * through the Host's `adapter_instance_mutate`, the same command a desktop
 * uses to move an instance there, under the one admin lease that also covers
 * the keychain writes, so a form asks for consent once.
 *
 * A new instance is created stopped and started by
 * {@link HostAdapterInstanceWriter.completeCreate} once its credentials are
 * stored: the Host's runtime starts whatever is enabled, and would otherwise
 * try before the form has written the secrets.
 */

import type { AdapterInstanceRemoteWriter } from "@/lib/db/adapter-instance-remote-writer"
import type { AdapterInstancePatch } from "@/lib/db/adapter-instances"
import type {
  AdapterInstanceRow,
  LarkChatSurfaceRow,
  LarkWebSessionRow,
} from "@/lib/db/connector-types"
import { getDb } from "@/lib/db/schema"
import {
  credentialConsentCode,
  ensureCredentialLease,
  type CredentialLeaseState,
} from "@/lib/connectors/credential-lease"
import { connectorCommandsNeedTransport, connectorDeviceLease } from "@/lib/connectors/device-plane"
import {
  CREATE_INSTANCE_FIELDS,
  PORTABLE_ADAPTER_FIELDS,
  instanceCreatePayload,
} from "@/lib/connectors/instance-transfer"

/** The Host command every write travels as. */
export const ADAPTER_INSTANCE_MUTATE = "adapter_instance_mutate"

/** The Host refused, or is waiting for someone to approve this device's lease. */
export class HostConnectorWriteRefusedError extends Error {
  constructor(readonly consentCode: string | null) {
    super(
      consentCode
        ? `The Host is waiting for approval of this device (code ${consentCode}). Approve it, then save again.`
        : "The Host did not allow this device to change its connections."
    )
    this.name = "HostConnectorWriteRefusedError"
  }
}

export interface HostAdapterInstanceWriterDeps {
  applies: () => boolean
  call: <T>(command: string, args: Record<string, unknown>) => Promise<T>
  ensureLease: () => Promise<CredentialLeaseState>
  leaseToken: () => string | null
  consentCode: () => string | null
  newOperationId: () => string
  /** Mark the mirror's copy started once the Host has started it. */
  markStarted: (id: string) => Promise<void>
}

export interface HostAdapterInstanceWriter extends AdapterInstanceRemoteWriter {
  /** Ids created stopped and not yet started. */
  pendingStarts(): ReadonlySet<string>
}

const PORTABLE = new Set<string>(PORTABLE_ADAPTER_FIELDS)
/** Every instance has these, so an absent one is "unchanged", never "cleared". */
const REQUIRED = new Set<string>(CREATE_INSTANCE_FIELDS)

/**
 * The patch as the Host reads it. A key present as `undefined` clears that
 * field here (Dexie), and JSON would drop it, so it travels as `null`: a
 * cleared default the Host never heard of goes on governing its bot.
 */
function portablePatch(patch: AdapterInstancePatch): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(patch)) {
    if (!PORTABLE.has(key)) continue
    if (value !== undefined) out[key] = value
    else if (!REQUIRED.has(key)) out[key] = null
  }
  return out
}

async function defaultCall<T>(command: string, args: Record<string, unknown>): Promise<T> {
  const { transport } = await import("@/lib/tauri")
  return transport.call<T>(command, args)
}

const defaultDeps: HostAdapterInstanceWriterDeps = {
  applies: () => connectorCommandsNeedTransport(),
  call: defaultCall,
  ensureLease: ensureCredentialLease,
  leaseToken: connectorDeviceLease,
  consentCode: credentialConsentCode,
  newOperationId: () => crypto.randomUUID(),
  markStarted: async (id) => {
    await getDb().adapterInstances.update(id, { enabled: true, updatedAt: Date.now() })
  },
}

export function createHostAdapterInstanceWriter(
  overrides: Partial<HostAdapterInstanceWriterDeps> = {}
): HostAdapterInstanceWriter {
  const deps = { ...defaultDeps, ...overrides }
  const pending = new Set<string>()

  const lease = async (): Promise<string> => {
    const state = await deps.ensureLease()
    const token = deps.leaseToken()
    if (state !== "held" || !token) throw new HostConnectorWriteRefusedError(deps.consentCode())
    return token
  }

  const mutate = async <T>(args: Record<string, unknown>): Promise<T> =>
    deps.call<T>(ADAPTER_INSTANCE_MUTATE, {
      ...args,
      operationId: deps.newOperationId(),
      adminLease: await lease(),
    })

  return {
    applies: () => deps.applies(),

    async create(row: AdapterInstanceRow) {
      const { instance, remainder } = instanceCreatePayload(row, { enabled: false })
      const stored = await mutate<Partial<AdapterInstanceRow>>({
        operation: "create",
        id: row.id,
        instance,
      })
      // The create's contract admits only the core; the rest follows here.
      if (remainder) await mutate({ operation: "configure", id: row.id, patch: remainder })
      if (row.enabled) pending.add(row.id)
      return { ...stored, id: row.id, enabled: false }
    },

    async configure(id, patch) {
      const portable = portablePatch(patch)
      if (Object.keys(portable).length === 0) return
      // Starting it is the form's to decide only after its credentials land.
      if (pending.has(id) && portable.enabled === true) delete portable.enabled
      if (Object.keys(portable).length === 0) return
      await mutate({ operation: "configure", id, patch: portable })
    },

    async turnOn(id, backlog) {
      await mutate({ operation: "configure", id, patch: { enabled: true, backlog } })
    },

    async remove(id) {
      pending.delete(id)
      await mutate({ operation: "remove", id })
    },

    async completeCreate(id) {
      if (!pending.has(id)) return
      await mutate({ operation: "configure", id, patch: { enabled: true } })
      pending.delete(id)
      await deps.markStarted(id)
    },

    pendingStarts: () => pending,
  }
}

/**
 * Read Lark Chat Tab / group-menu surface rows directly from the paired Host's
 * Dexie via `adapter_instance_mutate`.
 */
export async function listHostLarkChatSurfaces(
  adapterId: string,
  overrides: Partial<HostAdapterInstanceWriterDeps> = {}
): Promise<LarkChatSurfaceRow[]> {
  const deps = { ...defaultDeps, ...overrides }
  const state = await deps.ensureLease()
  const token = deps.leaseToken()
  if (state !== "held" || !token) throw new HostConnectorWriteRefusedError(deps.consentCode())
  const result = await deps.call<{ surfaces?: LarkChatSurfaceRow[] }>(ADAPTER_INSTANCE_MUTATE, {
    operation: "lark_surfaces_list",
    id: adapterId,
    operationId: deps.newOperationId(),
    adminLease: token,
  })
  return Array.isArray(result?.surfaces) ? result.surfaces : []
}

/**
 * Trigger a full Lark chat-surface resync on the paired Host so Host keyring,
 * internal `lark_entry_issue`, and Host HTTP execute in the right process.
 */
export async function resyncHostLarkChatSurfaces(
  adapterId: string,
  overrides: Partial<HostAdapterInstanceWriterDeps> = {}
): Promise<{
  counts: { synced: number; errors: number; skipped: number }
  surfaces: LarkChatSurfaceRow[]
}> {
  const deps = { ...defaultDeps, ...overrides }
  const state = await deps.ensureLease()
  const token = deps.leaseToken()
  if (state !== "held" || !token) throw new HostConnectorWriteRefusedError(deps.consentCode())
  const result = await deps.call<{
    counts?: { synced: number; errors: number; skipped: number }
    surfaces?: LarkChatSurfaceRow[]
  }>(ADAPTER_INSTANCE_MUTATE, {
    operation: "lark_surfaces_resync",
    id: adapterId,
    operationId: deps.newOperationId(),
    adminLease: token,
  })
  return {
    counts: result?.counts ?? { synced: 0, errors: 0, skipped: 0 },
    surfaces: Array.isArray(result?.surfaces) ? result.surfaces : [],
  }
}

/**
 * Read Lark H5 web-session rows directly from the paired Host's Dexie via
 * `adapter_instance_mutate` (IM12).
 */
export async function listHostLarkWebSessions(
  adapterId: string,
  overrides: Partial<HostAdapterInstanceWriterDeps> = {}
): Promise<LarkWebSessionRow[]> {
  const deps = { ...defaultDeps, ...overrides }
  const state = await deps.ensureLease()
  const token = deps.leaseToken()
  if (state !== "held" || !token) throw new HostConnectorWriteRefusedError(deps.consentCode())
  const result = await deps.call<{ sessions?: LarkWebSessionRow[] }>(ADAPTER_INSTANCE_MUTATE, {
    operation: "lark_web_sessions_list",
    id: adapterId,
    operationId: deps.newOperationId(),
    adminLease: token,
  })
  return Array.isArray(result?.sessions) ? result.sessions : []
}

/** Prune expired Lark web-session ledger rows on the paired Host (IM12). */
export async function pruneHostLarkWebSessions(
  adapterId: string,
  overrides: Partial<HostAdapterInstanceWriterDeps> = {}
): Promise<{ pruned: number; sessions: LarkWebSessionRow[] }> {
  const deps = { ...defaultDeps, ...overrides }
  const state = await deps.ensureLease()
  const token = deps.leaseToken()
  if (state !== "held" || !token) throw new HostConnectorWriteRefusedError(deps.consentCode())
  const result = await deps.call<{ pruned?: number; sessions?: LarkWebSessionRow[] }>(
    ADAPTER_INSTANCE_MUTATE,
    {
      operation: "lark_web_sessions_prune",
      id: adapterId,
      operationId: deps.newOperationId(),
      adminLease: token,
    }
  )
  return {
    pruned: typeof result?.pruned === "number" ? result.pruned : 0,
    sessions: Array.isArray(result?.sessions) ? result.sessions : [],
  }
}

/** Revoke one Lark web-session row on the paired Host so future intents fail closed (IM12). */
export async function revokeHostLarkWebSession(
  adapterId: string,
  sessionId: string,
  overrides: Partial<HostAdapterInstanceWriterDeps> = {}
): Promise<{ revoked: boolean; sessions: LarkWebSessionRow[] }> {
  const deps = { ...defaultDeps, ...overrides }
  const state = await deps.ensureLease()
  const token = deps.leaseToken()
  if (state !== "held" || !token) throw new HostConnectorWriteRefusedError(deps.consentCode())
  const result = await deps.call<{ revoked?: boolean; sessions?: LarkWebSessionRow[] }>(
    ADAPTER_INSTANCE_MUTATE,
    {
      operation: "lark_web_sessions_revoke",
      id: adapterId,
      sessionId,
      operationId: deps.newOperationId(),
      adminLease: token,
    }
  )
  return {
    revoked: result?.revoked === true,
    sessions: Array.isArray(result?.sessions) ? result.sessions : [],
  }
}
