/**
 * Conversation-override mutation contract (ADR-0131 cross-shell inbox relay).
 *
 * Every Inbox control that edits a `conversationOverrides` row (mode
 * switcher, assignee chip, provider/model switcher, computer-use toggle, the
 * override form, lifecycle chip, label picker, pin / archive / delete in
 * settings) expresses its edit as ONE serialisable {@link ConversationOverrideMutation}.
 * The same value is:
 *
 *  - applied locally on a connector host through
 *    {@link applyConversationOverrideMutation}, which dispatches to the
 *    existing `lib/db/conversation-overrides.ts` primitives so audit rows and
 *    the assignment trail keep their exact semantics; and
 *  - shipped verbatim as `conversation_overrides_update { mutation }` from a
 *    thin client (mobile / web companion / desktop driving a remote host),
 *    where the host runs the SAME function inside
 *    `lib/companion/desktop-write-source.ts`; the client meanwhile mirrors
 *    only the affected fields via {@link applyOptimisticOverrideMutation}
 *    (no audit, no trail — the host is authoritative and syncs back).
 *
 * `setPinned` / `setArchived` / `delete` address the row by
 * `conversationKey` here even though the legacy primitives take the row id:
 * a thin client only knows the key, and the key is the unique index.
 */

import { migrateLegacyConversationListState } from "@/lib/connectors/session-bindings"
import { abortConversationRunControllers } from "@/lib/connectors/live-steer"
import { parseConversationKey } from "@cognia/plugin-contract/types/connectors/event"
import type { ConversationOverrideRow } from "@/lib/db/connector-types"
import {
  ConversationStateConflictError,
  addLabel,
  assertShownWait,
  deleteByConversationKey,
  effectiveStatus,
  patchConversationOverride,
  readForResolution,
  removeLabel,
  setArchived,
  setAssignee,
  setPinned,
  setStatus,
  updateConversationConfigSection,
  upsertByConversationKey,
  type ConversationAssignee,
  type ConversationConfigSection,
  type ConversationConfigSource,
  type ConversationOverrideInput,
  type ConversationStatus,
  type ShownWait,
} from "@/lib/db/conversation-overrides"

export { ConversationStateConflictError }

type OverridePatch = Partial<Omit<ConversationOverrideRow, "id" | "conversationKey" | "createdAt">>

export type ConversationOverrideMutation =
  | { kind: "upsert"; input: ConversationOverrideInput }
  | { kind: "patch"; conversationKey: string; sessionId?: string; patch: OverridePatch }
  | {
      kind: "configSection"
      adapterId: string
      conversationKey: string
      sessionId?: string
      section: ConversationConfigSection
      patch: OverridePatch
      source?: ConversationConfigSource
    }
  | {
      kind: "setStatus"
      conversationKey: string
      status: ConversationStatus
      sessionId?: string
      snoozeUntil?: number
      expectedStatus?: ConversationStatus
      /** The triage operation this write is; stored as `statusOperationId`. */
      operationId?: string
      /** Apply only while the row's latest status change is this operation (F10 Undo). */
      expectedOperationId?: string
      /** Apply only while the unanswered message the person was shown still waits. */
      expectedWait?: ShownWait
    }
  | {
      kind: "setAssignee"
      conversationKey: string
      assignee: ConversationAssignee | null
      sessionId?: string
      via?: string
      adapterId?: string
    }
  | { kind: "addLabel"; conversationKey: string; labelId: string; sessionId?: string }
  | { kind: "removeLabel"; conversationKey: string; labelId: string; sessionId?: string }
  | { kind: "setPinned"; conversationKey: string; pinned: boolean; sessionId?: string }
  | { kind: "setArchived"; conversationKey: string; archived: boolean; sessionId?: string }
  | { kind: "delete"; conversationKey: string }

export type ConversationOverrideMutationKind = ConversationOverrideMutation["kind"]

export const CONVERSATION_OVERRIDE_MUTATION_KINDS: readonly ConversationOverrideMutationKind[] = [
  "upsert",
  "patch",
  "configSection",
  "setStatus",
  "setAssignee",
  "addLabel",
  "removeLabel",
  "setPinned",
  "setArchived",
  "delete",
]

/** The conversation a mutation targets. */
export function conversationKeyOfMutation(mutation: unknown): string | undefined {
  if (!mutation || typeof mutation !== "object") return undefined
  const value = mutation as { kind?: unknown; conversationKey?: unknown; input?: unknown }
  if (value.kind === "upsert") {
    const input = value.input as { conversationKey?: unknown } | undefined
    return typeof input?.conversationKey === "string" ? input.conversationKey : undefined
  }
  return typeof value.conversationKey === "string" ? value.conversationKey : undefined
}

/**
 * Whether `mutation` only applies while the row is still in a state the
 * operator saw (F10 Undo). A relayed precondition is checked on the mirror and
 * queued in one transaction, so a refused or unqueueable write leaves no
 * optimistic trace.
 */
export function hasOverridePrecondition(mutation: ConversationOverrideMutation): boolean {
  return (
    mutation.kind === "setStatus" &&
    (mutation.expectedStatus !== undefined ||
      mutation.expectedOperationId !== undefined ||
      mutation.expectedWait !== undefined)
  )
}

/**
 * The record-valued members whose keys are override COLUMNS. Only these carry
 * `undefined`-as-clear; `setAssignee.assignee` and friends sit at the mutation
 * level and use `null` as a real value, so they must not be touched.
 */
function patchRecordOf(
  mutation: ConversationOverrideMutation
): Record<string, unknown> | undefined {
  if (mutation.kind === "upsert") return mutation.input as unknown as Record<string, unknown>
  if (mutation.kind === "patch" || mutation.kind === "configSection") {
    return mutation.patch as Record<string, unknown>
  }
  return undefined
}

/**
 * Wire-encode a mutation's clears.
 *
 * `undefined` is how every override editor says "drop this field" — the mode
 * switcher clearing the composition axes, the override form clearing `trigger`
 * or `a2uiEnabled`. `JSON.stringify` DELETES such keys, so a mutation relayed
 * from a thin client reached the host with the clear missing entirely and
 * `{...existing, ...patch}` kept the stale value: the operator's edit was
 * silently swallowed on exactly the shells that cannot write locally.
 *
 * `null` is the one absence JSON preserves, and no override column uses it as
 * a value, so it is free to mean "clear" on the wire. {@link decodeOverrideMutationClears}
 * turns it back before anything touches Dexie.
 */
export function encodeOverrideMutationClears(
  mutation: ConversationOverrideMutation
): ConversationOverrideMutation {
  if (
    mutation.kind !== "upsert" &&
    mutation.kind !== "patch" &&
    mutation.kind !== "configSection"
  ) {
    return mutation
  }
  const record = patchRecordOf(mutation)
  if (!record) return mutation
  const encoded: Record<string, unknown> = {}
  let sawClear = false
  for (const key of Object.keys(record)) {
    if (record[key] === undefined) {
      encoded[key] = null
      sawClear = true
    } else {
      encoded[key] = record[key]
    }
  }
  if (!sawClear) return mutation
  return mutation.kind === "upsert"
    ? { ...mutation, input: encoded as unknown as ConversationOverrideInput }
    : { ...mutation, patch: encoded as OverridePatch }
}

/** Inverse of {@link encodeOverrideMutationClears}; a no-op on a local mutation. */
export function decodeOverrideMutationClears(
  mutation: ConversationOverrideMutation
): ConversationOverrideMutation {
  if (
    mutation.kind !== "upsert" &&
    mutation.kind !== "patch" &&
    mutation.kind !== "configSection"
  ) {
    return mutation
  }
  const record = patchRecordOf(mutation)
  if (!record) return mutation
  const decoded: Record<string, unknown> = {}
  let sawNull = false
  for (const key of Object.keys(record)) {
    if (record[key] === null) {
      decoded[key] = undefined
      sawNull = true
    } else {
      decoded[key] = record[key]
    }
  }
  if (!sawNull) return mutation
  return mutation.kind === "upsert"
    ? { ...mutation, input: decoded as unknown as ConversationOverrideInput }
    : { ...mutation, patch: decoded as OverridePatch }
}

/**
 * Structural validation for a value that arrived over the wire
 * (`conversation_overrides_update { mutation }`). Checks the discriminator,
 * the conversation key, and the per-kind required fields — deep field
 * validation of `patch` / `input` is left to the Dexie primitives, which
 * only accept known override columns.
 */
export function isConversationOverrideMutation(
  value: unknown
): value is ConversationOverrideMutation {
  if (!value || typeof value !== "object") return false
  const m = value as Record<string, unknown>
  if (!CONVERSATION_OVERRIDE_MUTATION_KINDS.includes(m.kind as ConversationOverrideMutationKind)) {
    return false
  }
  const key = conversationKeyOfMutation(value)
  if (!key) return false
  const isObject = (v: unknown): boolean => !!v && typeof v === "object" && !Array.isArray(v)
  const optionalString = (v: unknown): boolean => v === undefined || typeof v === "string"
  const isExpectedWait = (v: unknown): boolean => {
    if (!isObject(v)) return false
    const wait = v as { nextResponseDueAt?: unknown; slaInboundMessageId?: unknown }
    return typeof wait.nextResponseDueAt === "number" && optionalString(wait.slaInboundMessageId)
  }
  switch (m.kind as ConversationOverrideMutationKind) {
    case "upsert":
      return isObject(m.input) && typeof (m.input as { sessionId?: unknown }).sessionId === "string"
    case "patch":
      return isObject(m.patch) && optionalString(m.sessionId)
    case "configSection":
      return (
        typeof m.adapterId === "string" &&
        isObject(m.patch) &&
        ["behavior", "responder", "permissions", "delivery"].includes(m.section as string) &&
        optionalString(m.sessionId) &&
        optionalString(m.source)
      )
    case "setStatus":
      return (
        ["open", "pending", "snoozed", "resolved"].includes(m.status as string) &&
        optionalString(m.sessionId) &&
        (m.snoozeUntil === undefined || typeof m.snoozeUntil === "number") &&
        (m.expectedStatus === undefined ||
          ["open", "pending", "snoozed", "resolved"].includes(m.expectedStatus as string)) &&
        optionalString(m.operationId) &&
        optionalString(m.expectedOperationId) &&
        (m.expectedWait === undefined || isExpectedWait(m.expectedWait))
      )
    case "setAssignee": {
      const assignee = m.assignee
      // Single-operator human takeover carries no person id (`{ kind: "human" }`),
      // whereas character / team targets must name a non-empty target id.
      const validAssignee =
        assignee === null ||
        (isObject(assignee) &&
          (((assignee as { kind?: unknown }).kind === "human" &&
            optionalString((assignee as { id?: unknown }).id) &&
            optionalString((assignee as { label?: unknown }).label)) ||
            (((assignee as { kind?: unknown }).kind === "character" ||
              (assignee as { kind?: unknown }).kind === "team") &&
              typeof (assignee as { id?: unknown }).id === "string" &&
              (assignee as { id: string }).id.trim().length > 0 &&
              optionalString((assignee as { label?: unknown }).label))))
      return (
        validAssignee &&
        optionalString(m.sessionId) &&
        optionalString(m.via) &&
        optionalString(m.adapterId)
      )
    }
    case "addLabel":
    case "removeLabel":
      return typeof m.labelId === "string" && optionalString(m.sessionId)
    case "setPinned":
      return typeof m.pinned === "boolean" && optionalString(m.sessionId)
    case "setArchived":
      return typeof m.archived === "boolean" && optionalString(m.sessionId)
    case "delete":
      return true
  }
}

export interface ApplyOverrideMutationOptions {
  /**
   * The paired device the change came from, as the Host authenticated it.
   * Recorded beside what the mutation itself says (`via`, `source`), never in
   * place of it: "assigned by hand" and "on which device" are two facts.
   */
  deviceId?: string
}

/**
 * Apply a mutation with FULL semantics (audit + assignment trail) on the
 * host that owns the `conversationOverrides` table. Returns the resulting
 * row when the primitive yields one, `undefined` for trail-only / delete.
 */
async function applyOverrideMutation(
  relayed: ConversationOverrideMutation,
  options: ApplyOverrideMutationOptions = {}
): Promise<ConversationOverrideRow | undefined> {
  // A relayed mutation spells its clears `null` (see
  // {@link encodeOverrideMutationClears}); a local one already has `undefined`
  // and passes through untouched. Decoded here rather than in the host arm so
  // every caller of this function gets it.
  const mutation = decodeOverrideMutationClears(relayed)
  switch (mutation.kind) {
    case "upsert":
      return upsertByConversationKey(mutation.input)
    case "patch":
      return patchConversationOverride(mutation.conversationKey, mutation.patch, mutation.sessionId)
    case "configSection": {
      // The operator taking routing over by hand is expressed by spreading
      // `ASSIGNMENT_ROUTING_MARKER_CLEAR` into `patch` at the call site
      // (`components/inbox/overrides/conversation-override-form.tsx`), so the
      // clear lands in the SAME write — and therefore also in the mutation a
      // thin client relays, with no second round trip.
      return updateConversationConfigSection({
        adapterId: mutation.adapterId,
        conversationKey: mutation.conversationKey,
        sessionId: mutation.sessionId,
        section: mutation.section,
        patch: mutation.patch,
        source: mutation.source ?? (options.deviceId ? "mobile" : undefined),
        deviceId: options.deviceId,
      })
    }
    case "setStatus":
      await setStatus(mutation.conversationKey, mutation.status, {
        sessionId: mutation.sessionId,
        snoozeUntil: mutation.snoozeUntil,
        expectedStatus: mutation.expectedStatus,
        operationId: mutation.operationId,
        expectedOperationId: mutation.expectedOperationId,
        expectedWait: mutation.expectedWait,
      })
      return readForResolution(mutation.conversationKey)
    case "setAssignee":
      await setAssignee(mutation.conversationKey, mutation.assignee, {
        sessionId: mutation.sessionId,
        via: mutation.via,
        deviceId: options.deviceId,
        adapterId: mutation.adapterId,
      })
      return readForResolution(mutation.conversationKey)
    case "addLabel":
      await addLabel(mutation.conversationKey, mutation.labelId, mutation.sessionId)
      return readForResolution(mutation.conversationKey)
    case "removeLabel":
      await removeLabel(mutation.conversationKey, mutation.labelId, mutation.sessionId)
      return readForResolution(mutation.conversationKey)
    case "setPinned": {
      const row = await readForResolution(mutation.conversationKey)
      if (row) {
        await setPinned(row.id, mutation.pinned)
        return { ...row, pinned: mutation.pinned }
      }
      return patchConversationOverride(
        mutation.conversationKey,
        { pinned: mutation.pinned },
        mutation.sessionId
      )
    }
    case "setArchived": {
      const row = await readForResolution(mutation.conversationKey)
      if (row) {
        await setArchived(row.id, mutation.archived)
        return { ...row, archived: mutation.archived }
      }
      return patchConversationOverride(
        mutation.conversationKey,
        { archived: mutation.archived },
        mutation.sessionId
      )
    }
    case "delete":
      await deleteByConversationKey(mutation.conversationKey)
      return undefined
  }
}

/**
 * Optimistic mirror for a thin client: write ONLY the fields the mutation
 * names into the local `conversationOverrides` mirror so the UI reflects the
 * change immediately. No audit rows, no assignment-trail entries, no
 * assignment ↔ routing sync — all of that happens once on the host, whose
 * row then replaces this one through companion sync. Rows that do not exist
 * locally yet are created when the mutation carries a `sessionId`; otherwise
 * the optimistic step is skipped (the sync will materialise the row).
 */
async function applyOptimisticMutation(relayed: ConversationOverrideMutation): Promise<void> {
  // Same decode as the authoritative path, so the local mirror and the host
  // agree about which fields the operator cleared.
  const mutation = decodeOverrideMutationClears(relayed)
  const patchLocal = async (
    conversationKey: string,
    patch: OverridePatch,
    sessionId?: string
  ): Promise<void> => {
    const existing = await readForResolution(conversationKey)
    if (!existing && !sessionId) return
    await patchConversationOverride(conversationKey, patch, sessionId)
  }
  switch (mutation.kind) {
    case "upsert":
      await upsertByConversationKey(mutation.input)
      return
    case "patch":
      await patchLocal(mutation.conversationKey, mutation.patch, mutation.sessionId)
      return
    case "configSection":
      await patchLocal(mutation.conversationKey, mutation.patch, mutation.sessionId)
      return
    case "setStatus": {
      const statusPatch = {
        status: mutation.status,
        snoozeUntil: mutation.status === "snoozed" ? mutation.snoozeUntil : undefined,
        statusOperationId: mutation.operationId,
      }
      if (!hasOverridePrecondition(mutation)) {
        await patchLocal(mutation.conversationKey, statusPatch, mutation.sessionId)
        return
      }
      // A fenced write (F10 Undo) checks the mirror the operator is looking
      // at; the Host re-checks its own row. It only ever patches a row this
      // client already holds: the relay runs it inside the queue transaction,
      // which cannot reach the settings a new row's workspace lookup reads,
      // and the Host's row materialises the missing mirror through sync.
      const existing = await readForResolution(mutation.conversationKey)
      const currentStatus = effectiveStatus(existing)
      if (mutation.expectedStatus !== undefined && currentStatus !== mutation.expectedStatus) {
        throw new ConversationStateConflictError(
          mutation.conversationKey,
          mutation.expectedStatus,
          currentStatus
        )
      }
      if (
        mutation.expectedOperationId !== undefined &&
        existing?.statusOperationId !== mutation.expectedOperationId
      ) {
        throw new ConversationStateConflictError(
          mutation.conversationKey,
          `${mutation.expectedStatus ?? currentStatus}@${mutation.expectedOperationId}`,
          `${currentStatus}@${existing?.statusOperationId ?? "none"}`
        )
      }
      if (mutation.expectedWait) {
        assertShownWait(mutation.conversationKey, existing, mutation.expectedWait)
      }
      if (existing) await patchConversationOverride(mutation.conversationKey, statusPatch)
      return
    }
    case "setAssignee":
      await patchLocal(
        mutation.conversationKey,
        {
          assignee: mutation.assignee ?? undefined,
          assigneeKind: mutation.assignee?.kind,
        },
        mutation.sessionId
      )
      return
    case "addLabel": {
      const row = await readForResolution(mutation.conversationKey)
      const current = row?.labelIds ?? []
      if (current.includes(mutation.labelId)) return
      await patchLocal(
        mutation.conversationKey,
        { labelIds: [...current, mutation.labelId] },
        mutation.sessionId
      )
      return
    }
    case "removeLabel": {
      const row = await readForResolution(mutation.conversationKey)
      const current = row?.labelIds ?? []
      if (!current.includes(mutation.labelId)) return
      await patchLocal(
        mutation.conversationKey,
        { labelIds: current.filter((id) => id !== mutation.labelId) },
        mutation.sessionId
      )
      return
    }
    case "setPinned":
      await patchLocal(mutation.conversationKey, { pinned: mutation.pinned }, mutation.sessionId)
      return
    case "setArchived":
      await patchLocal(
        mutation.conversationKey,
        { archived: mutation.archived },
        mutation.sessionId
      )
      return
    case "delete":
      await deleteByConversationKey(mutation.conversationKey)
      return
  }
}

async function reconcileListMutation(mutation: ConversationOverrideMutation): Promise<void> {
  if (mutation.kind !== "setPinned" && mutation.kind !== "setArchived") {
    const patch =
      mutation.kind === "upsert"
        ? mutation.input
        : mutation.kind === "patch" || mutation.kind === "configSection"
          ? mutation.patch
          : undefined
    if (
      !patch ||
      !(
        Object.prototype.hasOwnProperty.call(patch, "pinned") ||
        Object.prototype.hasOwnProperty.call(patch, "archived")
      )
    )
      return
  }
  const conversationKey = conversationKeyOfMutation(mutation)
  if (!conversationKey) return
  const sessionId =
    mutation.kind === "upsert"
      ? mutation.input.sessionId
      : "sessionId" in mutation
        ? mutation.sessionId
        : undefined
  await migrateLegacyConversationListState({ conversationKey, sessionId, overwrite: true })
}

function shouldAbortActiveConversationRuns(mutation: ConversationOverrideMutation): boolean {
  if (mutation.kind === "setAssignee") {
    return mutation.assignee?.kind === "human"
  }
  const patch =
    mutation.kind === "upsert"
      ? mutation.input
      : mutation.kind === "patch" || mutation.kind === "configSection"
        ? mutation.patch
        : undefined
  if (!patch) return false
  return (
    patch.mode === "manual" ||
    patch.mode === "draft" ||
    patch.autonomy === "observe" ||
    patch.autonomy === "suggest" ||
    patch.engagement === "human" ||
    patch.muted === true ||
    patch.inboundActivationPolicy === "off"
  )
}

export async function applyConversationOverrideMutation(
  mutation: ConversationOverrideMutation,
  options: ApplyOverrideMutationOptions = {}
): Promise<ConversationOverrideRow | undefined> {
  mutation = normalizeListClears(mutation)
  const conversationKey = conversationKeyOfMutation(mutation)
  const patch = patchRecordOf(mutation) as OverridePatch | undefined
  if (conversationKey && patch?.automationPaused === false) {
    const { retainConversationAutomationsOnResume } = await import("../automation-control")
    await retainConversationAutomationsOnResume(conversationKey).catch(() => undefined)
  }
  const result = await applyOverrideMutation(mutation, options)
  if (conversationKey && shouldAbortActiveConversationRuns(mutation)) {
    abortConversationRunControllers(conversationKey, "conversation_override_tightened")
  }
  if (conversationKey && patch?.automationPaused === false) {
    const { getBus } = await import("../bus")
    await getBus()
      .resumeAutomationFanOuts()
      .catch(() => undefined)
  }
  if (conversationKey && typeof patch?.automationCancelledBefore === "number") {
    const adapterId =
      mutation.kind === "configSection"
        ? mutation.adapterId
        : parseConversationKey(conversationKey).adapterId
    if (adapterId) {
      const { cancelConversationAutomations } = await import("../automation-control")
      await cancelConversationAutomations(
        adapterId,
        conversationKey,
        patch.automationCancelledBefore
      ).catch(() => undefined)
    }
  }
  await reconcileListMutation(mutation)
  return result
}

export async function applyOptimisticOverrideMutation(
  mutation: ConversationOverrideMutation
): Promise<void> {
  mutation = normalizeListClears(mutation)
  await applyOptimisticMutation(mutation)
  await reconcileListMutation(mutation)
}

function normalizeListClears(mutation: ConversationOverrideMutation): ConversationOverrideMutation {
  const decoded = decodeOverrideMutationClears(mutation)
  const normalize = <T extends object>(patch: T): T => {
    const result = { ...patch } as T & { pinned?: boolean; archived?: boolean }
    for (const field of ["pinned", "archived"] as const) {
      if (Object.prototype.hasOwnProperty.call(result, field))
        result[field] = result[field] === true
    }
    return result
  }
  if (decoded.kind === "upsert") return { ...decoded, input: normalize(decoded.input) }
  if (decoded.kind === "patch" || decoded.kind === "configSection")
    return { ...decoded, patch: normalize(decoded.patch) }
  return decoded
}
