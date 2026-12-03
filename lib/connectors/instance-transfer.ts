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
  updateAdapterConfigSection,
  updateAdapterInstance,
  type AdapterInstanceInput,
  type AdapterInstancePatch,
} from "@/lib/db/adapter-instances"
import type { AdapterInstanceRow } from "@/lib/db/connector-types"
import type { OutboundRecipientGrant } from "@cognia/agent-config-types/action-review"
import { getDb } from "@/lib/db/schema"
import { connectorsKeyringDelete } from "@/lib/connectors/tauri/commands"
import { assertRunsHere } from "@/lib/placement/ownership"
import { isPlatformKind } from "@/types/connectors/platform-kind"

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
 * The core every instance needs, checked; the other portable fields are
 * structured settings the host's own forms and runtime already validate, so
 * they pass through by name only (`pickPortable`).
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
  })
  .passthrough()

const patchSchema = z
  .object({
    displayName: z.string().min(1).max(200).optional(),
    enabled: z.boolean().optional(),
    transportMode: z.enum(TRANSPORT_MODES).optional(),
    settings: z.record(z.string(), z.unknown()).optional(),
    credentialsRef: credentialsRef.optional(),
  })
  .passthrough()

export const adapterInstanceMutationSchema = z.discriminatedUnion("operation", [
  z
    .object({
      operation: z.literal("create"),
      operationId: z.string().uuid(),
      id,
      instance: instanceSchema,
      sourceLabel: z.string().min(1).max(200).optional(),
    })
    .strict(),
  z
    .object({
      operation: z.literal("configure"),
      operationId: z.string().uuid(),
      id,
      patch: patchSchema,
    })
    .strict(),
  z.object({ operation: z.literal("remove"), operationId: z.string().uuid(), id }).strict(),
  z
    .object({
      operation: z.literal("lark_surfaces_list"),
      operationId: z.string().uuid(),
      id,
    })
    .strict(),
  z
    .object({
      operation: z.literal("lark_surfaces_resync"),
      operationId: z.string().uuid(),
      id,
    })
    .strict(),
  z
    .object({
      operation: z.literal("lark_web_sessions_list"),
      operationId: z.string().uuid(),
      id,
    })
    .strict(),
  z
    .object({
      operation: z.literal("lark_web_sessions_prune"),
      operationId: z.string().uuid(),
      id,
    })
    .strict(),
  z
    .object({
      operation: z.literal("lark_web_sessions_revoke"),
      operationId: z.string().uuid(),
      id,
      sessionId: z.string().min(1).max(256),
    })
    .strict(),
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
  if (input.operation === "create") {
    const instance = {
      ...pickPortable(input.instance),
      type: input.instance.type,
    } as PortableAdapterInstance
    const existing = await getAdapterInstance(input.id)
    if (existing) {
      if (existing.provenance?.operationId === input.operationId) {
        return projectAdapterInstanceForDevice(existing)
      }
      throw new Error(
        `adapter_instance_exists: this host already has a connector with id ${input.id}`
      )
    }
    await assertTypeAvailable(instance)
    const created = await createAdapterInstance(
      {
        ...(instance as AdapterInstanceInput),
        provenance: {
          kind: "migration",
          at: Date.now(),
          operationId: input.operationId,
          ...(input.sourceLabel ? { sourceLabel: input.sourceLabel } : {}),
        },
      },
      { id: input.id }
    )
    return projectAdapterInstanceForDevice(created)
  }

  if (input.operation === "remove") {
    const existing = await getAdapterInstance(input.id)
    if (!existing) return { id: input.id, removed: true }
    assertRunsHere("connector-instance", existing.owner)
    // Disabled first, so the live runtime stops the adapter before its row
    // and secrets disappear underneath it.
    await updateAdapterInstance(input.id, { enabled: false })
    await deleteAdapterInstance(input.id)
    for (const credential of existing.credentialsRef?.accounts ?? []) {
      await connectorsKeyringDelete(input.id, credential)
    }
    return { id: input.id, removed: true }
  }

  if (input.operation === "lark_surfaces_list" || input.operation === "lark_surfaces_resync") {
    const existing = await getAdapterInstance(input.id)
    if (!existing) throw new Error(`adapter_instance_missing: no connector with id ${input.id}`)
    if (existing.type !== "lark") {
      throw new Error(`adapter_type_mismatch: connector ${input.id} is not a lark adapter`)
    }
    assertRunsHere("connector-instance", existing.owner)
    const { listChatSurfaces } = await import("@/lib/db/lark-chat-surfaces")
    if (input.operation === "lark_surfaces_list") {
      const surfaces = await listChatSurfaces(existing.id)
      return { id: existing.id, surfaces }
    }
    const { connectorsKeyringGet } = await import("@/lib/connectors/tauri/commands")
    const { resyncLarkChatSurfaces } = await import("@/lib/connectors/adapters/lark/surface-sweep")
    const counts = await resyncLarkChatSurfaces({
      adapterId: existing.id,
      resolveCreds: async () => {
        const [appId, appSecret] = await Promise.all([
          connectorsKeyringGet(existing.id, "appId"),
          connectorsKeyringGet(existing.id, "appSecret"),
        ])
        return { appId: appId ?? "", appSecret: appSecret ?? "" }
      },
    })
    const surfaces = await listChatSurfaces(existing.id)
    return { id: existing.id, counts, surfaces }
  }

  if (
    input.operation === "lark_web_sessions_list" ||
    input.operation === "lark_web_sessions_prune" ||
    input.operation === "lark_web_sessions_revoke"
  ) {
    const existing = await getAdapterInstance(input.id)
    if (!existing) throw new Error(`adapter_instance_missing: no connector with id ${input.id}`)
    if (existing.type !== "lark") {
      throw new Error(`adapter_type_mismatch: connector ${input.id} is not a lark adapter`)
    }
    assertRunsHere("connector-instance", existing.owner)
    const { getWebSession, listWebSessions, pruneExpiredWebSessions, revokeWebSession } =
      await import("@/lib/db/lark-entry")
    if (input.operation === "lark_web_sessions_list") {
      const sessions = await listWebSessions(existing.id)
      return { id: existing.id, sessions }
    }
    if (input.operation === "lark_web_sessions_prune") {
      const pruned = await pruneExpiredWebSessions()
      const sessions = await listWebSessions(existing.id)
      return { id: existing.id, pruned, sessions }
    }
    const target = await getWebSession(input.sessionId)
    if (target && target.adapterId === existing.id) {
      await revokeWebSession(target.id)
    }
    const sessions = await listWebSessions(existing.id)
    return {
      id: existing.id,
      revoked: Boolean(target && target.adapterId === existing.id),
      sessions,
    }
  }

  const existing = await getAdapterInstance(input.id)
  if (!existing) throw new Error(`adapter_instance_missing: no connector with id ${input.id}`)
  const { outboundRecipients, ...patch } = pickPortable(input.patch) as AdapterInstancePatch & {
    outboundRecipients?: unknown
  }
  // `updateAdapterConfigSection` refuses a placeholder and writes the audit
  // breadcrumb a settings card writes, so a change from a paired device is as
  // visible as one made at the host.
  if (Object.keys(patch).length > 0)
    await updateAdapterConfigSection(input.id, "connection", patch, "paired-device")
  // The recipient list (ADR-0239) through its own validated writer.
  if (outboundRecipients !== undefined)
    await setAdapterOutboundRecipients(
      input.id,
      outboundRecipients as OutboundRecipientGrant[],
      "paired-device"
    )
  const updated = await getAdapterInstance(input.id)
  if (!updated) throw new Error(`adapter_instance_missing: no connector with id ${input.id}`)
  // When a paired client turns Lark chat tabs, group menus, or native `/`
  // commands off (enabled → disabled transition, or pending slash revoke),
  // execute platform withdrawal on the Host immediately (F09/F13).
  if (updated.type === "lark" && patch.settings && typeof patch.settings === "object") {
    const { isLarkFeatureEnabled } = await import("@/lib/connectors/feature-flags")
    const tabTurnedOff =
      isLarkFeatureEnabled("larkChatTab", existing) && !isLarkFeatureEnabled("larkChatTab", updated)
    const menuTurnedOff =
      isLarkFeatureEnabled("larkGroupMenu", existing) &&
      !isLarkFeatureEnabled("larkGroupMenu", updated)
    const surfaceTurnedOff = tabTurnedOff || menuTurnedOff
    const slashTurnedOff =
      (isLarkFeatureEnabled("larkNativeSlash", existing) &&
        !isLarkFeatureEnabled("larkNativeSlash", updated)) ||
      (!isLarkFeatureEnabled("larkNativeSlash", updated) &&
        updated.settings?.larkSlashRevokePending === true)
    if (surfaceTurnedOff || slashTurnedOff) {
      const { connectorsKeyringGet } = await import("@/lib/connectors/tauri/commands")
      const resolveCreds = async () => {
        const [appId, appSecret] = await Promise.all([
          connectorsKeyringGet(updated.id, "appId"),
          connectorsKeyringGet(updated.id, "appSecret"),
        ])
        return { appId: appId ?? "", appSecret: appSecret ?? "" }
      }
      if (surfaceTurnedOff) {
        const { removeDisabledLarkSurfaces } =
          await import("@/lib/connectors/adapters/lark/surface-removal")
        await removeDisabledLarkSurfaces({ adapterId: updated.id, resolveCreds }).catch(
          () => undefined
        )
      }
      if (slashTurnedOff) {
        const { removeLarkSlashCommands } =
          await import("@/lib/connectors/adapters/lark/slash-commands")
        const { larkTenantRequest } = await import("@/lib/connectors/adapters/lark/http")
        const creds = await resolveCreds().catch(() => ({ appId: "", appSecret: "" }))
        if (creds.appId && creds.appSecret) {
          const prevManaged = Array.isArray(updated.settings?.larkManagedSlashCommands)
            ? (updated.settings.larkManagedSlashCommands as unknown[]).filter(
                (v): v is string => typeof v === "string"
              )
            : undefined
          const removed = await removeLarkSlashCommands(
            (method, path, body) => larkTenantRequest(creds, method, path, body, "adapter-admin"),
            { managedNames: prevManaged }
          ).catch(() => null)
          if (removed && removed.failed.length === 0) {
            const { patchAdapterInstanceSettings } = await import("@/lib/db/adapter-instances")
            await patchAdapterInstanceSettings(updated.id, {
              larkManagedSlashCommands: [],
              larkSlashRevokePending: false,
            }).catch(() => undefined)
          }
        }
      }
    }
  }
  const finalRow = (await getAdapterInstance(input.id)) ?? updated
  return projectAdapterInstanceForDevice(finalRow)
}
