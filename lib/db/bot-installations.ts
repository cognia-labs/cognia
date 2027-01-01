/**
 * Bot installations: "this Bot, here, as this identity, with these
 * credentials, under this ceiling".
 *
 * The row deliberately never stores a secret. A credential slot binds to an
 * integration account id and an auth session id, and the Integration action
 * broker resolves the actual credential at call time without the Bot, its
 * handler, or this table ever seeing it.
 */

import { nanoid } from "nanoid"

import { getDb } from "@/lib/db/schema"
import { recordTombstones } from "@/lib/db/tombstones"
import { assertRunsHere, isOwnedElsewhere } from "@/lib/placement/ownership"
import type { ItemOwner } from "@cognia/plugin-contract/types/placement/item-owner"
import type {
  BotCredentialBinding,
  BotDefinitionSource,
  BotExecutionRoute,
  BotInstallationRow,
  BotInstallationScope,
  BotInstallationStatus,
  BotTriggerRuntimeState,
} from "@/lib/db/bot-types"
import type {
  PluginBotCredentialSlot,
  PluginBotPolicyV1,
} from "@cognia/plugin-contract/types/plugin/plugin-bot"
import {
  validateOutboundRecipientGrants,
  type OutboundRecipientGrant,
} from "@cognia/agent-config-types/action-review"

export interface InstallBotInput {
  definitionId: string
  definitionSource: BotDefinitionSource
  pinnedVersion: string
  scope: BotInstallationScope
  id?: string
  config?: Record<string, unknown>
  credentialBindings?: Record<string, BotCredentialBinding>
  paused?: boolean
  triggerInputSlots?: Record<string, string>
  triggerOverrides?: Record<string, boolean>
  policyGrant?: PluginBotPolicyV1
  /** `disabled` installs it switched off. Default: enabled, if its slots allow. */
  requestedStatus?: "enabled" | "disabled"
  /** What the definition requires, so the initial status is honest. */
  requirements?: BotSetupRequirements
  now?: number
}

/**
 * Which required credential slots are still unbound.
 *
 * A binding counts only when it names something the broker can resolve. An
 * empty object under a slot id is what a half-finished setup wizard leaves
 * behind, and treating it as bound is how an installation arms itself into a
 * guaranteed failure at the first external call.
 */
export function unboundCredentialSlots(
  required: readonly PluginBotCredentialSlot[] | undefined,
  bindings: Record<string, BotCredentialBinding> | undefined
): string[] {
  if (!required || required.length === 0) return []
  return required
    .filter((slot) => {
      if (slot.optional) return false
      const binding = bindings?.[slot.id]
      return !binding?.integrationAccountId && !binding?.authSessionId && !binding?.adapterId
    })
    .map((slot) => slot.id)
}

/**
 * What an installation must have before it may run.
 *
 * The credential slots and the required settings travel together so no write
 * can re-derive the status from one and forget the other: binding the last
 * credential must not switch on a Bot whose required settings are still empty.
 * Build it with `botSetupRequirements` (`lib/bot/installed-bot.ts`).
 */
export interface BotSetupRequirements {
  /** The definition's credential slots. */
  credentials: readonly PluginBotCredentialSlot[]
  /**
   * The required settings a config leaves unset, after the definition's
   * defaults. A function because the schema rules live with the Bot module,
   * which this table sits below, and because the status is derived inside the
   * write's transaction, from the config of the row being written.
   */
  missingConfig: (config: Record<string, unknown>) => readonly string[]
}

/**
 * The status an installation should carry.
 *
 * `needs_setup` outranks a requested `enabled`: an installation missing a
 * credential or a required setting cannot run, and saying "enabled" would put
 * the failure at the first run instead of on the row the user is looking at.
 * A deliberate `disabled` outranks everything, because turning something off
 * is an answer, not a gap.
 */
export function resolveInstallationStatus(input: {
  requested: BotInstallationStatus
  requirements?: BotSetupRequirements
  credentialBindings?: Record<string, BotCredentialBinding>
  config?: Record<string, unknown>
}): BotInstallationStatus {
  if (input.requested === "disabled") return "disabled"
  // Runtime readiness may fail independently of the setup requirements (for
  // example an old host without the isolated agent launcher). Preserve that
  // diagnosis until the caller explicitly re-evaluates setup or enables it.
  if (input.requested === "needs_setup" && input.requirements === undefined) return "needs_setup"
  if (!input.requirements) return "enabled"
  const { credentials, missingConfig } = input.requirements
  return unboundCredentialSlots(credentials, input.credentialBindings).length > 0 ||
    missingConfig(input.config ?? {}).length > 0
    ? "needs_setup"
    : "enabled"
}

/**
 * Bring this installation's scheduler rows in line with its armed triggers.
 *
 * Lazy and best-effort, both deliberately. Lazy keeps `lib/db` free of the
 * scheduler's module graph, which is the same trick `bot-executor.ts` uses in
 * the other direction. Best-effort because a schedule that could not be written
 * must not fail the install that asked for it: the boot sweep
 * (`reconcileAllBotSchedules`) repairs it on the next start.
 */
async function syncSchedules(row: BotInstallationRow): Promise<void> {
  try {
    const [{ resolveInstalledBot }, { syncBotTriggerSchedules }] = await Promise.all([
      import("@/lib/bot/installed-bot"),
      import("@/lib/bot/schedule/reconcile-timed-triggers"),
    ])
    const resolved = await resolveInstalledBot(row)
    if (resolved) await syncBotTriggerSchedules(resolved)
  } catch {
    // See above: the boot sweep is the backstop.
  }
}

/**
 * The row `installBot` would write, without writing it.
 *
 * Split out so `onInstall` can veto against the exact row the installation
 * will carry — same generated id, same derived status — instead of a
 * hand-rolled approximation that drifts from this shape.
 */
export function buildBotInstallationRow(input: InstallBotInput): BotInstallationRow {
  const now = input.now ?? Date.now()
  const credentialBindings = input.credentialBindings ?? {}
  return {
    id: input.id ?? `boti_${nanoid(12)}`,
    definitionId: input.definitionId,
    definitionSource: input.definitionSource,
    pinnedVersion: input.pinnedVersion,
    scope: input.scope,
    status: resolveInstallationStatus({
      requested: input.requestedStatus ?? "enabled",
      requirements: input.requirements,
      credentialBindings,
      config: input.config ?? {},
    }),
    config: input.config ?? {},
    credentialBindings,
    createdAt: now,
    updatedAt: now,
    ...(input.scope.workspaceId ? { workspaceId: input.scope.workspaceId } : {}),
    ...(input.scope.projectId ? { projectId: input.scope.projectId } : {}),
    ...(input.triggerInputSlots ? { triggerInputSlots: input.triggerInputSlots } : {}),
    ...(input.paused !== undefined ? { paused: input.paused } : {}),
    ...(input.triggerOverrides ? { triggerOverrides: input.triggerOverrides } : {}),
    ...(input.policyGrant ? { policyGrant: input.policyGrant } : {}),
  }
}

/**
 * Write a prepared row and arm its schedules. Exported alongside
 * {@link buildBotInstallationRow} so a lifecycle hook can run between
 * construction and persistence without duplicating either half.
 */
export async function persistBotInstallation(row: BotInstallationRow): Promise<void> {
  await getDb().botInstallations.add(row)
  await syncSchedules(row)
}

export async function installBot(input: InstallBotInput): Promise<BotInstallationRow> {
  const row = buildBotInstallationRow(input)
  await persistBotInstallation(row)
  return row
}

export type BotInstallationPatch = Partial<
  Omit<
    BotInstallationRow,
    // `owner`, `executionRoute` and `outboundRecipients` have their own
    // writers; `humanRevision` moves only with `humanEdit`, so a plugin's patch
    // cannot claim to be a person.
    | "id"
    | "createdAt"
    | "updatedAt"
    | "workspaceId"
    | "projectId"
    | "owner"
    | "executionRoute"
    | "humanRevision"
    | "outboundRecipients"
  >
> & {
  /** Re-evaluated against the merged row when bindings, config or status change. */
  requirements?: BotSetupRequirements
  now?: number
}

export interface BotInstallationWriteOptions {
  /** A person's change through the control plane: advances `humanRevision`. */
  humanEdit?: boolean
  /**
   * Checked in the write's own transaction, which also covers the
   * installation's deliveries. A throw leaves the row as it was.
   */
  beforeWrite?: (next: BotInstallationRow, previous: BotInstallationRow) => Promise<void>
}

function nextHumanRevision(
  existing: BotInstallationRow,
  options: BotInstallationWriteOptions
): Pick<BotInstallationRow, "humanRevision"> {
  return options.humanEdit ? { humanRevision: (existing.humanRevision ?? 0) + 1 } : {}
}

/**
 * Read the LATEST row, derive the next one from it, and write it, in one
 * transaction. Every whole-row writer of this table goes through here.
 *
 * A whole-row `put` built from a row read earlier is a lost update waiting for
 * a second writer: two control writes that both return success, and the row
 * keeps only the second (a saved config overwritten by a concurrent disable,
 * one trigger's switch reverted by another trigger's). IndexedDB serialises
 * read-write transactions on a store, so a derivation made in here always
 * starts from what the previous writer committed.
 */
async function mutateBotInstallationRow(
  id: string,
  derive: (existing: BotInstallationRow) => BotInstallationRow,
  beforeWrite?: BotInstallationWriteOptions["beforeWrite"]
): Promise<BotInstallationRow | undefined> {
  const db = getDb()
  const tables = [db.botInstallations, ...(beforeWrite ? [db.botEventDeliveries] : [])]
  return db.transaction("rw", tables, async () => {
    const existing = await db.botInstallations.get(id)
    if (!existing) return undefined
    const next = derive(existing)
    await beforeWrite?.(next, existing)
    await db.botInstallations.put(next)
    return next
  })
}

/**
 * A patch, or a function deriving one from the latest row. The function form
 * is for a write that changes one key of a map (`triggerOverrides`,
 * `triggerInputSlots`, `credentialBindings`): spreading a map read before the
 * write would drop whatever another writer put there in between.
 */
export type BotInstallationPatchInput =
  BotInstallationPatch | ((latest: BotInstallationRow) => BotInstallationPatch)

export async function updateBotInstallation(
  id: string,
  patch: BotInstallationPatchInput,
  options: BotInstallationWriteOptions = {}
): Promise<BotInstallationRow | undefined> {
  let switchedOff = false
  const merged = await mutateBotInstallationRow(
    id,
    (existing) => {
      // A placeholder records where the installation went (ADR-0224). An edit
      // here would not reach the host, and enabling it would run the Bot twice.
      assertRunsHere("bot-installation", existing.owner)

      const { now, requirements, ...fields } = typeof patch === "function" ? patch(existing) : patch
      // The type keeps the recipient list out of a patch; a caller that casts
      // past it is not a person either (ADR-0239).
      delete (fields as { outboundRecipients?: unknown }).outboundRecipients
      const next: BotInstallationRow = {
        ...existing,
        ...fields,
        ...nextHumanRevision(existing, options),
        updatedAt: now ?? Date.now(),
      }
      if (fields.scope) {
        // The denormalized copies exist only so the index can answer
        // per-workspace queries. Letting them drift from `scope` would hide an
        // installation from the workspace that owns it.
        delete next.workspaceId
        delete next.projectId
        if (fields.scope.workspaceId) next.workspaceId = fields.scope.workspaceId
        if (fields.scope.projectId) next.projectId = fields.scope.projectId
      }
      if (requirements || fields.credentialBindings || fields.config || fields.status) {
        next.status = resolveInstallationStatus({
          requested: next.status,
          requirements,
          credentialBindings: next.credentialBindings,
          config: next.config,
        })
      }
      switchedOff = existing.status === "enabled" && next.status !== "enabled"
      return next
    },
    options.beforeWrite
  )
  if (!merged) return undefined
  // Only when it goes off: an installation that already was has no work left to
  // drop, and an edit to it must not take what a person still has to look at.
  if (switchedOff) {
    const { cancelUndeliveredBotWork } = await import("@/lib/bot/runtime/run")
    await cancelUndeliveredBotWork(id)
  }
  await syncSchedules(merged)
  return merged
}

/**
 * Flip one trigger's override on a MIRRORED row: the optimistic half of a
 * switch relayed to the Host that owns the installation.
 *
 * A mirror write and nothing else. No status re-derivation (the mirror holds
 * no credential bindings to derive one from), no cancellation of accepted
 * work and no schedule reconcile: all of that belongs to the owning Host and
 * happens there when the queued command lands. Running them here is what made
 * a switch on a `disabled` or `needs_setup` mirror throw an ownership error
 * after the command had already been queued. Returns undefined for a row that
 * is missing or not a mirror.
 */
export async function setMirroredBotTriggerOverride(
  id: string,
  triggerId: string,
  armed: boolean
): Promise<BotInstallationRow | undefined> {
  const db = getDb()
  return db.transaction("rw", db.botInstallations, async () => {
    const existing = await db.botInstallations.get(id)
    if (!existing || existing.syncedFromHost !== true) return undefined
    const next: BotInstallationRow = {
      ...existing,
      triggerOverrides: { ...(existing.triggerOverrides ?? {}), [triggerId]: armed },
    }
    await db.botInstallations.put(next)
    return next
  })
}

/**
 * Hold an installation at `needs_setup` for a reason a run ran into (an engine
 * that cannot run privately here, a host that cannot acquire its workspace).
 *
 * Derived from the row as it is now, not as the run read it when it started:
 * the run may have recorded its monitor since (a cursor, a success), and a
 * monitor spread from that earlier read would put the old one back. The error
 * is stamped with the host's time, as `ctx.bots.recordMonitor` stamps one, so
 * a success observed before it cannot clear it.
 */
export async function holdBotInstallationForSetup(
  id: string,
  reason: string,
  now = Date.now()
): Promise<BotInstallationRow | undefined> {
  return updateBotInstallation(id, (latest) => ({
    status: "needs_setup",
    monitor: { ...latest.monitor, lastError: reason, lastErrorAt: now },
    now,
  }))
}

/** Pause preserves accepted work and lets active attempts finish. */
export async function setBotInstallationPaused(
  id: string,
  paused: boolean
): Promise<BotInstallationRow | undefined> {
  const db = getDb()
  const row = await db.transaction("rw", db.botInstallations, db.botEventDeliveries, async () => {
    const existing = await db.botInstallations.get(id)
    if (!existing) return undefined
    assertRunsHere("bot-installation", existing.owner)
    if (existing.syncedFromHost) throw new Error("Bot pause must execute on its owning host")
    const next = {
      ...existing,
      paused,
      updatedAt: Date.now(),
      humanRevision: (existing.humanRevision ?? 0) + 1,
    }
    if (existing.paused && !paused) {
      const accepted = await db.botEventDeliveries.where("installationId").equals(id).toArray()
      for (const delivery of accepted)
        if (
          !delivery.syncedFromHost &&
          ["pending", "parked", "leased", "running", "failed"].includes(delivery.status)
        )
          await db.botEventDeliveries.update(delivery.id, { retentionExtendedAt: Date.now() })
    }
    await db.botInstallations.put(next)
    return next
  })
  if (row) await syncSchedules(row)
  return row
}

/**
 * Put an installation in another workspace, as the removal of its own does, and
 * bring its schedules along. `pause` stops it in the same write, so there is no
 * moment in which it runs in the new one unpaused.
 */
export async function moveBotInstallation(
  id: string,
  workspaceId: string,
  pause: boolean
): Promise<BotInstallationRow | undefined> {
  const row = await mutateBotInstallationRow(id, (existing) => {
    assertRunsHere("bot-installation", existing.owner)
    if (existing.syncedFromHost) throw new Error("A mirrored Bot moves on its owning host")
    const named = existing.projectId ? { projectId: workspaceId } : { workspaceId }
    const { workspaceId: _workspace, projectId: _project, ...rest } = existing
    return {
      ...rest,
      ...named,
      scope: { kind: existing.scope.kind, ...named },
      ...(pause && existing.status === "enabled" ? { paused: true } : {}),
      ...nextHumanRevision(existing, { humanEdit: true }),
      updatedAt: Date.now(),
    }
  })
  if (row) await syncSchedules(row)
  return row
}

/**
 * Record which machine runs an installation (ADR-0224) and bring its
 * schedules in line. The one writer of `owner`; `updateBotInstallation`
 * refuses a placeholder, so this is also the only way out of one.
 *
 * Moving it to a paired host fences the local row: `disabled`, live runs
 * cancelled, timed-trigger schedules removed. The host runs it now. Clearing
 * the owner or pinning it here (take-back, manual pin) restores
 * `options.status`, re-checked against the setup requirements like any enable.
 */
export async function setBotInstallationOwner(
  id: string,
  owner: ItemOwner | undefined,
  options: {
    status?: BotInstallationStatus
    requirements?: BotSetupRequirements
    now?: number
  } = {}
): Promise<BotInstallationRow | undefined> {
  const now = options.now ?? Date.now()
  const next = await mutateBotInstallationRow(id, (existing) => {
    if (
      isOwnedElsewhere(owner) &&
      isOwnedElsewhere(existing.owner) &&
      existing.owner.operationId !== owner.operationId
    ) {
      throw new Error(
        `ownership_conflict: Bot installation ${id} is already owned by ${existing.owner.hostLabel} (${existing.owner.operationId})`
      )
    }
    const derived: BotInstallationRow = { ...existing, updatedAt: now }
    if (owner) derived.owner = owner
    else delete derived.owner
    derived.status = isOwnedElsewhere(owner)
      ? "disabled"
      : resolveInstallationStatus({
          requested: options.status ?? existing.status,
          requirements: options.requirements,
          credentialBindings: existing.credentialBindings,
          config: existing.config,
        })
    return derived
  })
  if (!next) return undefined
  if (next.status !== "enabled") {
    const { cancelLiveBotInstallation } = await import("@/lib/bot/runtime/live-runs")
    cancelLiveBotInstallation(id)
  }
  await syncSchedules(next)
  return next
}

/**
 * Set or clear the model lane of an installation's external agents. The one
 * writer of `executionRoute`: a route decides whether model traffic passes the
 * gateway's PII gate and how hard the cost ceiling is, so it is a deliberate
 * user choice, never a side effect of an ordinary edit.
 */
export async function setBotInstallationExecutionRoute(
  id: string,
  route: BotExecutionRoute | undefined,
  now = Date.now(),
  options: BotInstallationWriteOptions = {}
): Promise<BotInstallationRow | undefined> {
  if (route?.mode === "gateway" && (!route.providerId.trim() || !route.modelId.trim()))
    throw new Error("A gateway route names a provider and a model")
  return mutateBotInstallationRow(id, (existing) => {
    assertRunsHere("bot-installation", existing.owner)
    const next: BotInstallationRow = {
      ...existing,
      ...nextHumanRevision(existing, options),
      updatedAt: now,
    }
    if (route) next.executionRoute = route
    else delete next.executionRoute
    return next
  })
}

/**
 * Replace the recipients an installation may deliver to unattended
 * (ADR-0239). The one writer of `outboundRecipients`, called only from a
 * person's edit (`setBotOutboundRecipientsLocally`), so it always advances
 * `humanRevision`. An empty list clears it.
 */
export async function setBotInstallationOutboundRecipients(
  id: string,
  recipients: readonly OutboundRecipientGrant[],
  now = Date.now()
): Promise<BotInstallationRow | undefined> {
  const errors = validateOutboundRecipientGrants(recipients)
  if (errors.length > 0) throw new Error(`Invalid outbound recipients: ${errors.join("; ")}`)
  return mutateBotInstallationRow(id, (existing) => {
    assertRunsHere("bot-installation", existing.owner)
    const next: BotInstallationRow = {
      ...existing,
      ...nextHumanRevision(existing, { humanEdit: true }),
      updatedAt: now,
    }
    if (recipients.length > 0) next.outboundRecipients = recipients.map((grant) => ({ ...grant }))
    else delete next.outboundRecipients
    return next
  })
}

export async function getBotInstallation(id: string): Promise<BotInstallationRow | undefined> {
  return getDb().botInstallations.get(id)
}

/**
 * The workspace an installation belongs to, or undefined for an account-wide
 * one. A workspace IS a project row, so both scope kinds name the same thing
 * and every reader asks here instead of choosing a field.
 */
export function botInstallationWorkspaceId(
  installation: Pick<BotInstallationRow, "workspaceId" | "projectId">
): string | undefined {
  return installation.projectId ?? installation.workspaceId
}

export interface ListBotInstallationsQuery {
  definitionId?: string
  status?: BotInstallationStatus
}

/** Installations matching a query, newest first. */
export async function listBotInstallations(
  query: ListBotInstallationsQuery = {}
): Promise<BotInstallationRow[]> {
  const rows = await getDb().botInstallations.toArray()
  return rows
    .filter((row) => {
      if (query.definitionId && row.definitionId !== query.definitionId) return false
      if (query.status && row.status !== query.status) return false
      return true
    })
    .sort((a, b) => b.updatedAt - a.updatedAt)
}

export async function uninstallBot(id: string, now = Date.now()): Promise<void> {
  const db = getDb()
  // The tombstone commits with the delete: a paired client learns of a removal
  // only through it, and a delta read after an untombstoned delete returned no
  // row and no deleted id, so its mirror kept the installation.
  await db.transaction("rw", db.botInstallations, db.syncTombstones, async () => {
    await recordTombstones("botInstallations", [id], now)
    await db.botInstallations.delete(id)
  })
  // Before the row is gone the reconciler could still resolve it; after, only
  // the id is left, so removal is by tag prefix rather than by diffing.
  try {
    const { removeBotTriggerSchedules } =
      await import("@/lib/bot/schedule/reconcile-timed-triggers")
    await removeBotTriggerSchedules(id)
  } catch {
    // The boot sweep drops rows whose installation no longer resolves.
  }
}

/**
 * Is this trigger armed for this installation?
 *
 * The override wins when present. Otherwise the definition's own default
 * applies, and a definition that says nothing means armed: a trigger that
 * writes to the outside world is expected to ship `enabledByDefault: false`
 * rather than relying on the reader to be cautious.
 */
export function isBotTriggerArmed(
  installation: Pick<BotInstallationRow, "triggerOverrides">,
  trigger: { id: string; enabledByDefault?: boolean }
): boolean {
  const override = installation.triggerOverrides?.[trigger.id]
  if (typeof override === "boolean") return override
  return trigger.enabledByDefault !== false
}

/**
 * Merge one trigger's runtime state.
 *
 * Read-modify-write inside a transaction: a poll cursor and a debounce window
 * are written from different callers, and a whole-row put outside a
 * transaction is how one of them silently reverts the other.
 */
export async function writeBotTriggerState(
  installationId: string,
  triggerId: string,
  patch: Partial<BotTriggerRuntimeState>,
  now = Date.now()
): Promise<BotTriggerRuntimeState | undefined> {
  const db = getDb()
  return db.transaction("rw", db.botInstallations, async () => {
    const row = await db.botInstallations.get(installationId)
    if (!row) return undefined
    const next: BotTriggerRuntimeState = { ...(row.triggerState?.[triggerId] ?? {}) }
    // A key explicitly patched to `undefined` is a delete, not a stored
    // `undefined`: `configFallback` is cleared this way when the config value
    // becomes valid again.
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) delete next[key as keyof BotTriggerRuntimeState]
      else next[key as keyof BotTriggerRuntimeState] = value as never
    }
    await db.botInstallations.put({
      ...row,
      triggerState: { ...(row.triggerState ?? {}), [triggerId]: next },
      updatedAt: now,
    })
    return next
  })
}

export async function readBotTriggerState(
  installationId: string,
  triggerId: string
): Promise<BotTriggerRuntimeState | undefined> {
  const row = await getDb().botInstallations.get(installationId)
  return row?.triggerState?.[triggerId]
}
