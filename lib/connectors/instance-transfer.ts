/**
 * Creating and configuring a connector instance on a paired host (ADR-0224).
 *
 * Until now a host's connectors could only be created at that host: a paired
 * device could change an existing instance's policy (`adapter_update_policy`)
 * and nothing else, so moving a Telegram bot to an always-on host meant
 * setting it up again by hand on a machine that may have no screen.
 *
 * `adapter_instance_mutate` is the host side of that move:
 *
 *   * `create` writes a whole instance under the id it had on the sending
 *     device. Keeping the id keeps every keychain entry addressable
 *     (`<id>:<credential>`), every Bot binding that names it, and every
 *     webhook path. Replaying the same operation answers the row it created;
 *     a different instance already under that id is refused, never replaced.
 *   * `configure` patches the portable fields of an instance this host runs,
 *     with the same audit breadcrumb a settings card leaves.
 *   * `remove` deletes an instance and its keychain entries: the host's half
 *     of taking a moved instance back. Removing one that is already gone is
 *     a success, so a retried take-back finishes.
 *
 * Secrets never travel here. The instance carries `credentialsRef` (names
 * only); the values go through `connectors_keyring_set`, into the host's own
 * keychain.
 *
 * What travels is decided once, field by field, below. A field nobody
 * classified fails the build, so a new column cannot leak runtime state to a
 * host, or silently stay behind.
 */

import { z } from "zod"

import {
  createAdapterInstance,
  deleteAdapterInstance,
  getAdapterInstance,
  setAdapterOutboundRecipients,
  turnOnAdapterInstance,
  updateAdapterConfigSection,
  updateAdapterInstance,
  type AdapterInstanceInput,
  type AdapterInstancePatch,
} from "@/lib/db/adapter-instances"
import type { AdapterInstanceRow } from "@/lib/db/connector-types"
import type { OutboundRecipientGrant } from "@cognia/agent-config-types/action-review"
import { getDb } from "@/lib/db/schema"
import { connectorsKeyringDelete } from "@/lib/connectors/tauri/commands"
import {
  connectorVendor,
  connectorVendors,
  type ConnectorVendorContribution,
  type ConnectorVendorInstanceMutationInput,
  type ConnectorVendorInstanceTransfer,
} from "@/lib/connectors/vendor-contribution"
import { outboundTuningSchema } from "@/lib/connectors/outbound-tuning"
import { assertRunsHere } from "@/lib/placement/ownership"
import { isPlatformKind } from "@cognia/plugin-contract/types/connectors/platform-kind"

/** Configuration that means the same thing on any host. */
export const PORTABLE_ADAPTER_FIELDS = [
  "displayName",
  "enabled",
  "transportMode",
  "settings",
  "credentialsRef",
  "trigger",
  "defaultCharacterId",
  "defaultMode",
  "webhookPath",
  "quietHours",
  "muted",
  "outboundTuning",
  "replyQuoting",
  "promptInjectionProtection",
  "a2uiEnabled",
  "failoverAdapterIds",
  "balanceAdapterIds",
  "atResponseStrategy",
  "inboundActivationPolicy",
  "activeRunDispatchMode",
  "activationTtlMs",
  "chatAllowlist",
  "chatBlocklist",
  "siblingBotPolicy",
  "botInterplayBudget",
  "welcomeCardEnabled",
  "helpTriggers",
  "welcomeText",
  "controlCommands",
  "defaultTeamId",
  "defaultWorkflowId",
  "defaultModel",
  "defaultProvider",
  "defaultReasoning",
  "defaultAutonomy",
  "defaultEngagement",
  "defaultAuthority",
  "builtInSkillCeiling",
  "hostCapabilityCeiling",
  "requireHitlForWrites",
  "dispatchRules",
  "presence",
  "plugin",
  "mediaModelPolicy",
  "defaultSlaResponseMinutes",
  "defaultEscalation",
  // A person's recipient list (ADR-0239). It travels with the bot it governs;
  // the host takes it only under the admin lease a person minted.
  "outboundRecipients",
] as const satisfies readonly (keyof AdapterInstanceRow)[]

/**
 * What stays behind, and why: identity and timestamps belong to the row; the
 * public URL is this machine's address; the rest is what a running adapter
 * learned about its platform, which the host's adapter learns afresh when it
 * starts, the two ownership fields describe this machine's copy, and the
 * credential lane is set by a person on the host itself.
 */
export const LOCAL_ADAPTER_FIELDS = [
  "id",
  "type",
  "createdAt",
  "updatedAt",
  "publicUrl",
  "lastKnownCapabilities",
  "lastKnownSkillCapabilities",
  "implMetadata",
  "deliveryReadiness",
  "lastMissingScopes",
  "presenceState",
  "lastWhoamiAt",
  "lastWhoamiResult",
  "selfIdentity",
  "owner",
  "provenance",
  // Whose credentials its turns use (ADR-0243): a person sets it on the host
  // that runs the bot, where their authorizations live; it never travels.
  "credentialLane",
  // Which of this host's messages still wait from when it was off.
  "offPeriod",
] as const satisfies readonly (keyof AdapterInstanceRow)[]

type ClassifiedField =
  (typeof PORTABLE_ADAPTER_FIELDS)[number] | (typeof LOCAL_ADAPTER_FIELDS)[number]
// Fails to compile when `AdapterInstanceRow` gains a field neither list names.
const everyFieldClassified: Exclude<keyof AdapterInstanceRow, ClassifiedField> extends never
  ? true
  : never = true
void everyFieldClassified

export type PortableAdapterField = (typeof PORTABLE_ADAPTER_FIELDS)[number]
export type PortableAdapterInstance = Pick<AdapterInstanceRow, "type"> &
  Partial<Pick<AdapterInstanceRow, PortableAdapterField>>

/** The part of a row that may be sent to another host. */
export function portableAdapterInstance(row: AdapterInstanceRow): PortableAdapterInstance {
  const out: Record<string, unknown> = { type: row.type }
  for (const field of PORTABLE_ADAPTER_FIELDS) {
    if (row[field] !== undefined) out[field] = row[field]
  }
  return out as PortableAdapterInstance
}

/**
 * The fields `adapter_instance_mutate`'s `create` carries. Its wire contract
 * (`protocol/companion-request-schemas.json`) admits exactly these in
 * `instance` and refuses the request otherwise, so a create sends the core
 * and the rest of the portable configuration follows in a `configure`, whose
 * patch is open.
 */
export const CREATE_INSTANCE_FIELDS = [
  "displayName",
  "enabled",
  "transportMode",
  "settings",
  "credentialsRef",
  "trigger",
  "defaultMode",
] as const satisfies readonly PortableAdapterField[]

export interface InstanceCreatePayload {
  instance: Record<string, unknown>
  /** Every other portable field the row sets, or null when there is none. */
  remainder: Record<string, unknown> | null
}

/** Split a row into a `create` the wire contract admits and the `configure` that completes it. */
export function instanceCreatePayload(
  row: AdapterInstanceRow,
  overrides: { enabled?: boolean } = {}
): InstanceCreatePayload {
  const portable = { ...portableAdapterInstance(row), ...overrides } as Record<string, unknown>
  const instance: Record<string, unknown> = {
    type: row.type,
    settings: {},
    trigger: {},
  }
  for (const field of CREATE_INSTANCE_FIELDS) {
    if (portable[field] !== undefined) instance[field] = portable[field]
  }
  const remainder: Record<string, unknown> = {}
  for (const [field, value] of Object.entries(portable)) {
    if (field === "type" || (CREATE_INSTANCE_FIELDS as readonly string[]).includes(field)) continue
    remainder[field] = value
  }
  return { instance, remainder: Object.keys(remainder).length > 0 ? remainder : null }
}

function pickPortable(
  value: Record<string, unknown>
): Partial<Record<PortableAdapterField, unknown>> {
  const out: Partial<Record<PortableAdapterField, unknown>> = {}
  for (const field of PORTABLE_ADAPTER_FIELDS) {
    if (value[field] !== undefined) out[field] = value[field]
  }
  return out
}

const id = z.string().min(1).max(256)
const TRANSPORT_MODES = [
  "longpoll",
  "webhook",
  "reverse-ws",
  "forward-ws",
  "gateway",
  "imap-smtp",
] as const
const credentialsRef = z
  .object({ keyringService: z.string().min(1), accounts: z.array(z.string().min(1)) })
  .strict()

/**
 * The core every instance needs, checked, and the throttle, which could stop
 * every message; the other portable fields are structured settings the host's
 * own forms and runtime already validate, so they pass through by name only
 * (`pickPortable`).
 */
const instanceSchema = z
  .object({
    type: z.string().min(1).max(128),
    displayName: z.string().min(1).max(200),
    enabled: z.boolean(),
    transportMode: z.enum(TRANSPORT_MODES),
    settings: z.record(z.string(), z.unknown()),
    credentialsRef,
    trigger: z.record(z.string(), z.unknown()),
    defaultMode: z.string().min(1),
    outboundTuning: outboundTuningSchema.optional(),
  })
  .passthrough()

const patchSchema = z
  .object({
    displayName: z.string().min(1).max(200).optional(),
    enabled: z.boolean().optional(),
    transportMode: z.enum(TRANSPORT_MODES).optional(),
    settings: z.record(z.string(), z.unknown()).optional(),
    credentialsRef: credentialsRef.optional(),
    outboundTuning: outboundTuningSchema.optional(),
    /** The person's decision on what waits from when it was off; not a field of the row. */
    backlog: z.enum(["continue", "record"]).optional(),
  })
  .passthrough()

const CORE_OPERATIONS = new Set(["create", "configure", "remove"])

const createMutationSchema = z
  .object({
    operation: z.literal("create"),
    operationId: z.string().uuid(),
    id,
    instance: instanceSchema,
    sourceLabel: z.string().min(1).max(200).optional(),
  })
  .strict()

const configureMutationSchema = z
  .object({
    operation: z.literal("configure"),
    operationId: z.string().uuid(),
    id,
    patch: patchSchema,
  })
  .strict()

const removeMutationSchema = z
  .object({
    operation: z.literal("remove"),
    operationId: z.string().uuid(),
    id,
  })
  .strict()

type CoreAdapterInstanceMutation =
  | z.infer<typeof createMutationSchema>
  | z.infer<typeof configureMutationSchema>
  | z.infer<typeof removeMutationSchema>

type VendorOperationEntry = {
  vendor: ConnectorVendorContribution
  handleOperation: NonNullable<ConnectorVendorInstanceTransfer["handleOperation"]>
}

type VendorOperationSchema = z.ZodObject<{
  operation: z.ZodLiteral<string>
  operationId: z.ZodString
  id: z.ZodString
}>

function collectVendorOperations(): {
  byName: Map<string, VendorOperationEntry>
  schemas: VendorOperationSchema[]
} {
  const byName = new Map<string, VendorOperationEntry>()
  const schemas: VendorOperationSchema[] = []
  for (const vendor of connectorVendors()) {
    const transfer = vendor.instanceTransfer
    if (!transfer?.operations?.length || !transfer.handleOperation) continue
    for (const op of transfer.operations) {
      if (CORE_OPERATIONS.has(op.name) || byName.has(op.name)) continue
      byName.set(op.name, { vendor, handleOperation: transfer.handleOperation })
      schemas.push(
        z
          .object({
            operation: z.literal(op.name),
            operationId: z.string().uuid(),
            id,
            ...(op.extraShape ? op.extraShape(z) : {}),
          })
          .strict() as unknown as VendorOperationSchema
      )
    }
  }
  return { byName, schemas }
}

const vendorOperations = collectVendorOperations()

export const adapterInstanceMutationSchema = z.discriminatedUnion("operation", [
  createMutationSchema,
  configureMutationSchema,
  removeMutationSchema,
  ...vendorOperations.schemas,
])
export type AdapterInstanceMutation = z.infer<typeof adapterInstanceMutationSchema>

/** The row as a paired device sees it: never a secret, never this host's runtime state. */
export function projectAdapterInstanceForDevice(row: AdapterInstanceRow) {
  return {
    id: row.id,
    ...portableAdapterInstance(row),
    ...(row.owner ? { owner: row.owner } : {}),
    ...(row.provenance ? { provenance: row.provenance } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

/**
 * Can this host build an adapter of this type? A built-in always; a
 * plugin-contributed one only when that plugin is installed here, or the row
 * would be stored to fail at every start.
 */
async function assertTypeAvailable(instance: PortableAdapterInstance): Promise<void> {
  if (isPlatformKind(instance.type)) return
  const pluginId = instance.plugin?.pluginId
  if (!pluginId) {
    throw new Error(
      `adapter_type_unavailable: "${instance.type}" is not a connector this host knows`
    )
  }
  const plugin = await getDb().plugins.get(pluginId)
  if (!plugin) {
    throw new Error(
      `adapter_type_unavailable: "${instance.type}" comes from the plugin ${pluginId}, which is not installed on this host`
    )
  }
}

/** Fields the bridge adds to every interactive request; not part of this one. */
function withoutTransportFields(raw: unknown): unknown {
  if (!raw || typeof raw !== "object") return raw
  const { adminLease: _lease, admin_lease: _leaseSnake, ...rest } = raw as Record<string, unknown>
  return rest
}

export async function mutateAdapterInstanceOnHost(raw: unknown) {
  const input = adapterInstanceMutationSchema.parse(withoutTransportFields(raw))
  const vendorOp = vendorOperations.byName.get(input.operation)
  if (vendorOp) {
    const existing = await getAdapterInstance(input.id)
    if (!existing) throw new Error(`adapter_instance_missing: no connector with id ${input.id}`)
    if (existing.type !== vendorOp.vendor.platform) {
      throw new Error(
        `adapter_type_mismatch: connector ${input.id} is not a ${vendorOp.vendor.platform} adapter`
      )
    }
    assertRunsHere("connector-instance", existing.owner)
    return vendorOp.handleOperation(
      input as unknown as ConnectorVendorInstanceMutationInput,
      existing
    )
  }

  const core = input as CoreAdapterInstanceMutation
  if (core.operation === "create") {
    const instance = {
      ...pickPortable(core.instance),
      type: core.instance.type,
    } as PortableAdapterInstance
    const existing = await getAdapterInstance(core.id)
    if (existing) {
      if (existing.provenance?.operationId === core.operationId) {
        return projectAdapterInstanceForDevice(existing)
      }
      throw new Error(
        `adapter_instance_exists: this host already has a connector with id ${core.id}`
      )
    }
    await assertTypeAvailable(instance)
    const created = await createAdapterInstance(
      {
        ...(instance as AdapterInstanceInput),
        provenance: {
          kind: "migration",
          at: Date.now(),
          operationId: core.operationId,
          ...(core.sourceLabel ? { sourceLabel: core.sourceLabel } : {}),
        },
      },
      { id: core.id }
    )
    return projectAdapterInstanceForDevice(created)
  }

  if (core.operation === "remove") {
    const existing = await getAdapterInstance(core.id)
    if (!existing) return { id: core.id, removed: true }
    assertRunsHere("connector-instance", existing.owner)
    // Disabled first, so the live runtime stops the adapter before its row
    // and secrets disappear underneath it.
    await updateAdapterInstance(core.id, { enabled: false })
    await deleteAdapterInstance(core.id)
    for (const credential of existing.credentialsRef?.accounts ?? []) {
      await connectorsKeyringDelete(core.id, credential)
    }
    return { id: core.id, removed: true }
  }

  const existing = await getAdapterInstance(core.id)
  if (!existing) throw new Error(`adapter_instance_missing: no connector with id ${core.id}`)
  // `null` is how a cleared field crosses the wire (`host-instance-writer`).
  const { outboundRecipients, ...patch } = Object.fromEntries(
    Object.entries(pickPortable(core.patch)).map(([field, value]) => [field, value ?? undefined])
  ) as AdapterInstancePatch & { outboundRecipients?: unknown }
  // `updateAdapterConfigSection` refuses a placeholder and writes the audit
  // breadcrumb a settings card writes, so a change from a paired device is as
  // visible as one made at the host.
  if (Object.keys(patch).length > 0)
    await updateAdapterConfigSection(core.id, "connection", patch, "paired-device")
  if (core.patch.backlog) await turnOnAdapterInstance(core.id, core.patch.backlog)
  // The recipient list (ADR-0239) through its own validated writer.
  if (outboundRecipients !== undefined)
    await setAdapterOutboundRecipients(
      core.id,
      outboundRecipients as OutboundRecipientGrant[],
      "paired-device"
    )
  const updated = await getAdapterInstance(core.id)
  if (!updated) throw new Error(`adapter_instance_missing: no connector with id ${core.id}`)
  await connectorVendor(updated.type)?.instanceTransfer?.afterConfigure?.({
    previous: existing,
    updated,
    patch,
  })
  const finalRow = (await getAdapterInstance(core.id)) ?? updated
  return projectAdapterInstanceForDevice(finalRow)
}
