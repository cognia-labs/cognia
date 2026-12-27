/**
 * Installing, configuring, binding and uninstalling: the writes that create
 * and shape an installation rather than drive one.
 *
 * Paired clients send these through the existing host control bridge. The
 * local entry points keep the host ownership gate and the same domain writes.
 *
 * Every one of them goes through the domain's own mutators, never Dexie. Those
 * mutators re-derive the installation status and reconcile the scheduler rows,
 * and a raw `botInstallations.put` here would leave a Bot with a cron trigger
 * armed and nothing scheduled to fire it.
 *
 * ## The status trap
 *
 * `updateBotInstallation` re-derives status whenever `credentialBindings`,
 * `config` or `status` is in the patch, and it does that against whatever
 * `requirements` it was handed. Handed nothing, it has no slots or settings to
 * check, and promotes a `needs_setup` installation to `enabled` while its slots
 * or its required settings are still empty.
 *
 * So every mutator below resolves the definition first and passes its setup
 * requirements through, and refuses outright when the definition is gone,
 * because there is no third answer that leaves the row honest. That is the
 * whole reason these are not one-line wrappers.
 *
 * ## Config: a gap is setup, a wrong value is an error
 *
 * A required setting that is absent leaves the installation `needs_setup`, the
 * way an unbound credential does, so an install that did not send a config
 * (a paired device's install panel does not) succeeds and the detail pane asks
 * for the rest. A value the schema rejects is refused at the write. Both rules
 * live here, in the functions the local path and the Host's admin mutation
 * both call, so the two cannot answer the same input differently.
 */

import { getDb } from "@/lib/db/schema"
import { getRegisteredIntegration } from "@/lib/integrations/registry"
import {
  botSetupRequirements,
  resolveInstalledBot,
  setupRequirementsOf,
  type ResolvedBotDefinition,
} from "@/lib/bot/installed-bot"
import {
  botInputStillMatches,
  botSlotFitsTrigger,
  botTriggerInputSource,
} from "@/lib/bot/events/input-binding"
import { defaultsFromConfigSchema } from "@/lib/bot/config/resolve-effective"
import { validateAgainstJsonSchema } from "@/lib/workflow/nodes/ai/schema-validate"
import {
  buildBotInstallationRow,
  getBotInstallation,
  persistBotInstallation,
  setBotInstallationExecutionRoute,
  setBotInstallationPaused,
  setBotInstallationOutboundRecipients,
  uninstallBot,
  updateBotInstallation,
  type BotSetupRequirements,
  type InstallBotInput,
} from "@/lib/db/bot-installations"
import { runBotLifecycleHook } from "./lifecycle-hooks"
import type {
  BotCredentialBinding,
  BotEventDeliveryRow,
  BotInstallationRow,
  BotInstallationScope,
} from "@/lib/db/bot-types"
import type { OperationAvailability } from "@/lib/runtime/operation-availability"
import type {
  PluginBotCredentialSlot,
  PluginBotTriggerDef,
} from "@cognia/plugin-contract/types/plugin/plugin-bot"
import { z } from "zod"
import type { OutboundRecipientGrant } from "@cognia/agent-config-types/action-review"
import { tightenedPermissionClasses } from "@cognia/agent-config-types/unattended-permission"

import type { BotCatalogEntry } from "@/lib/bot/console/catalog"
import {
  affectedBotWorkOf,
  BotWorkAffectedError,
  collectAffectedBotWork,
  hasStartedBotWork,
} from "./affected-work"
import { BotControlTargetMissingError } from "./local"
import {
  BOT_WRITE_COMMANDS,
  resolveBotWriteRoute,
  resolveBotLifecycleWriteAvailability,
} from "./route"
import { transport } from "@/lib/tauri"
import { withInteractiveApproval } from "@/lib/tauri/interactive-approval"
import type { BotLifecycleMutation } from "./lifecycle-host"

/**
 * What the installation's unattended turns may do without a person (ADR-0224
 * A7). Each class can only be lowered from the host's ceiling.
 */
export const botPermissionProfileSchema = z
  .object({
    workspace: z.enum(["sandbox", "ask", "deny"]).optional(),
    outbound: z.enum(["ask", "deny"]).optional(),
    secrets: z.enum(["ask", "deny"]).optional(),
    hostConfig: z.enum(["ask", "deny"]).optional(),
  })
  .strict()

/** User-selected authority, separate from plugin-controlled configuration. */
export const botPolicyGrantSchema = z
  .object({
    maxAuthority: z.enum(["acceptEdits", "bypassPermissions"]),
    maxAutonomy: z.enum(["confirm", "autopilot"]),
    requireApprovalForWrites: z.boolean(),
    permissionProfile: botPermissionProfileSchema.optional(),
  })
  .strict()
export type BotPolicyGrantInput = z.infer<typeof botPolicyGrantSchema>

const routeId = z.string().trim().min(1).max(256)
/**
 * How the installation's external agents reach a model. `null` clears it back
 * to the default (a gateway-capable agent then needs one chosen).
 */
export const botExecutionRouteSchema = z.discriminatedUnion("mode", [
  z
    .object({
      mode: z.literal("gateway"),
      providerId: routeId,
      modelId: routeId,
      accountId: routeId.nullable().optional(),
    })
    .strict(),
  z.object({ mode: z.literal("native") }).strict(),
])
export type BotExecutionRouteInput = z.infer<typeof botExecutionRouteSchema>

const recipientText = z.string().trim().min(1).max(512)
/**
 * The recipients an installation may deliver to with nobody watching
 * (ADR-0239). The wire shape of `OutboundRecipientGrant`; the writer
 * re-validates it with `validateOutboundRecipientGrants`.
 */
export const botOutboundRecipientsSchema = z
  .array(
    z
      .object({
        recipient: z
          .object({
            kind: z.enum(["conversation", "person", "mail", "repository", "site"]),
            channel: recipientText,
            recipient: recipientText,
          })
          .strict(),
        addedAt: z.number().finite(),
        addedBy: z.literal("local-user"),
      })
      .strict()
  )
  .max(500)

export class BotCredentialBindingError extends Error {
  readonly code = "bot_credential_binding_invalid"
  constructor(
    readonly reason:
      "missingSlot" | "invalidBinding" | "wrongAccount" | "wrongStrategy" | "invalidInput",
    message: string
  ) {
    // The desktop/companion bridge preserves only Error.message. Keep the
    // bounded reason in it so the caller can reconstruct a localized error.
    super(`[bot_credential_binding_invalid:${reason}] ${message}`)
  }
}

export class BotLifecycleUnavailableError extends Error {
  readonly code = "bot_lifecycle_unavailable"
  constructor(readonly availability: OperationAvailability) {
    super(
      `bot installation lifecycle is unavailable here (${availability.state}: ${availability.reason})`
    )
    this.name = "BotLifecycleUnavailableError"
  }
}

/**
 * The installation's definition is gone, so there is nothing to configure.
 *
 * Distinct from a missing installation because the remedy is different:
 * reinstall the plugin that owned the definition, or uninstall the row. It is
 * also the guard against a real trap in `updateBotInstallation`, which
 * re-derives status whenever `credentialBindings` changes and, handed no
 * requirement list, concludes nothing is unbound. Writing a binding onto an
 * orphan would therefore flip it from `needs_setup` to `enabled` while it
 * still cannot run at all.
 */
export class BotDefinitionMissingError extends Error {
  readonly code = "bot_definition_missing"
  constructor(
    readonly installationId: string,
    readonly definitionId: string
  ) {
    super(`bot definition "${definitionId}" is gone, so installation "${installationId}" is inert`)
    this.name = "BotDefinitionMissingError"
  }
}

/** Refuses a definition that could never produce a runnable Bot. */
export class BotNotInstallableError extends Error {
  readonly code = "bot_not_installable"
  constructor(readonly definitionId: string) {
    super(`bot definition "${definitionId}" cannot be installed: its handler did not resolve`)
    this.name = "BotNotInstallableError"
  }
}

function assertAvailable(): void {
  if (resolveBotWriteRoute(BOT_WRITE_COMMANDS.mutateInstallation) !== "local") {
    throw new BotLifecycleUnavailableError({ state: "unsupported", reason: "requires-companion" })
  }
  const availability = resolveBotLifecycleWriteAvailability()
  if (availability.state !== "available") throw new BotLifecycleUnavailableError(availability)
}

/**
 * What this installation's definition requires: its slots and its settings.
 *
 * Throws for an orphan rather than answering `[]` or `undefined`. Neither is
 * safe: `[]` says "this Bot needs no credentials" and would promote the row to
 * `enabled`, and omitting the argument does not help either, because
 * `updateBotInstallation` re-derives status whenever `credentialBindings` or
 * `status` is in the patch regardless of whether a requirement list came with
 * it. Refusing is the only answer that leaves the row telling the truth.
 */
async function setupRequirementsFor(
  installation: BotInstallationRow
): Promise<BotSetupRequirements> {
  const resolved = await resolveInstalledBot(installation)
  if (!resolved) {
    throw new BotDefinitionMissingError(installation.id, installation.definitionId)
  }
  return setupRequirementsOf(resolved.definition)
}

export class BotConfigInvalidError extends Error {
  readonly code = "bot_config_invalid"
  constructor(readonly errors: readonly string[]) {
    super(`Invalid Bot configuration: ${errors.join("; ")}`)
  }
}

/**
 * Refuse a config the definition's schema rejects. An absent required setting
 * is not checked here: it is a setup gap, which the status reports.
 */
function assertBotConfigValues(
  schema: Record<string, unknown> | undefined,
  config: Record<string, unknown>
): void {
  if (!schema) return
  const shape = { ...schema }
  delete shape.required
  const result = validateAgainstJsonSchema(shape, {
    ...defaultsFromConfigSchema(schema),
    ...config,
  })
  if (!result.ok) throw new BotConfigInvalidError(result.errors)
}

export interface InstallBotFromCatalogInput {
  entry: BotCatalogEntry
  /** Host operation receipt, persisted with the initial row before hooks settle. */
  installOperationFingerprint?: string
  scope: BotInstallationScope
  config?: Record<string, unknown>
  credentialBindings?: Record<string, BotCredentialBinding>
  /** Install switched off. Absent means on (still `needs_setup` when a slot is unbound). */
  enabled?: boolean
  /** Which triggers are armed, when not each definition default. */
  paused?: boolean
  triggerInputSlots?: Record<string, string>
  triggerOverrides?: Record<string, boolean>
  policyGrant?: BotPolicyGrantInput
}

/**
 * Install one catalogue entry.
 *
 * The version is pinned from the entry rather than looked up again, so what a
 * user saw in the picker is what the installation records. A plugin that
 * updates underneath produces `version_drift`, which the detail pane reports,
 * rather than a silent change to an armed Bot.
 */
export async function installBotFromCatalogLocally(
  input: InstallBotFromCatalogInput,
  id?: string
): Promise<BotInstallationRow> {
  assertAvailable()
  if (input.entry.unresolvedHandler) throw new BotNotInstallableError(input.entry.definitionId)
  assertBotConfigValues(input.entry.configSchema, input.config ?? {})
  for (const [slotId, binding] of Object.entries(input.credentialBindings ?? {}))
    await validateBotCredentialBinding(
      input.entry.slots.find((slot) => slot.id === slotId),
      binding
    )
  for (const [triggerId, slotId] of Object.entries(input.triggerInputSlots ?? {})) {
    const trigger = input.entry.triggers.find((candidate) => candidate.id === triggerId)
    if (!trigger) throw new BotCredentialBindingError("invalidInput", "Bot trigger is not declared")
    await assertInputSlotFits(input.entry.slots, input.credentialBindings ?? {}, trigger, slotId)
  }
  const installInput: InstallBotInput = {
    ...(id ? { id } : {}),
    definitionId: input.entry.definitionId,
    definitionSource: input.entry.source,
    pinnedVersion: input.entry.version,
    scope: input.scope,
    requirements: botSetupRequirements(input.entry.slots, input.entry.configSchema),
    ...(input.config ? { config: input.config } : {}),
    ...(input.credentialBindings ? { credentialBindings: input.credentialBindings } : {}),
    ...(input.enabled === false ? { requestedStatus: "disabled" as const } : {}),
    ...(input.triggerInputSlots ? { triggerInputSlots: input.triggerInputSlots } : {}),
    ...(input.paused !== undefined ? { paused: input.paused } : {}),
    ...(input.triggerOverrides ? { triggerOverrides: input.triggerOverrides } : {}),
    ...(input.policyGrant ? { policyGrant: botPolicyGrantSchema.parse(input.policyGrant) } : {}),
  }
  // The hook sees the exact row about to be written — a hand-rolled
  // approximation would drift from `installBot`'s shape. Its throw lands
  // before `persistBotInstallation`, so a vetoed install leaves no row.
  const provisional = {
    ...buildBotInstallationRow(installInput),
    ...(input.installOperationFingerprint
      ? { installOperationFingerprint: input.installOperationFingerprint }
      : {}),
  }
  const resolved = await resolveInstalledBot(provisional)
  if (resolved) {
    await runBotLifecycleHook({
      installation: provisional,
      definition: resolved.definition,
      phase: "onInstall",
    })
  }
  await persistBotInstallation(provisional)
  return provisional
}

/**
 * The policy after a person's authority choice: the grant replaces the whole
 * authority selection, and the policy's other limits (run duration, cost,
 * concurrency) stay. A grant without `permissionProfile` means every class is
 * back at its default, so the stored profile goes; merging it in would keep the
 * last exception for good once the form had nothing left to send.
 */
function withAuthorityGrant(
  current: BotInstallationRow["policyGrant"],
  grant: BotPolicyGrantInput
): NonNullable<BotInstallationRow["policyGrant"]> {
  const { permissionProfile: _replaced, ...limits } = current ?? {}
  return { ...limits, ...grant }
}

/**
 * Replace an installation's configuration blob.
 *
 * Replace rather than merge. The form submits every field it rendered, and a
 * merge would make a cleared value indistinguishable from an untouched one, so
 * a user could never unset anything.
 */
export async function updateBotConfigLocally(
  installationId: string,
  config: Record<string, unknown>,
  policyGrant?: BotPolicyGrantInput
): Promise<BotInstallationRow> {
  assertAvailable()
  const installation = await getBotInstallation(installationId)
  if (!installation) throw new BotControlTargetMissingError("installation", installationId)
  if (installation.syncedFromHost)
    throw new BotLifecycleUnavailableError({ state: "unsupported", reason: "requires-companion" })
  const resolved = await resolveInstalledBot(installation)
  if (!resolved) {
    throw new BotDefinitionMissingError(installation.id, installation.definitionId)
  }
  assertBotConfigValues(resolved.definition.configSchema, config)
  const requirements = setupRequirementsOf(resolved.definition)
  const grant = policyGrant === undefined ? undefined : botPolicyGrantSchema.parse(policyGrant)
  // The snapshot reflects the NEW config — that is the state the hook is
  // being asked to accept — while `previousConfig` is what it replaces.
  await runBotLifecycleHook({
    installation: { ...installation, config },
    definition: resolved.definition,
    phase: "onConfigure",
    previousConfig: installation.config,
  })
  const updated = await updateBotInstallation(
    installationId,
    (latest) => ({
      config,
      requirements,
      ...(grant ? { policyGrant: withAuthorityGrant(latest.policyGrant, grant) } : {}),
    }),
    { humanEdit: true }
  )
  if (!updated) throw new BotControlTargetMissingError("installation", installationId)
  if (
    grant &&
    ((installation.policyGrant?.maxAuthority === "bypassPermissions" &&
      grant.maxAuthority !== "bypassPermissions") ||
      (installation.policyGrant?.maxAutonomy === "autopilot" &&
        grant.maxAutonomy !== "autopilot") ||
      (installation.policyGrant?.requireApprovalForWrites === false &&
        grant.requireApprovalForWrites) ||
      // A stricter profile must not let a turn already running keep the
      // looser one it started under.
      tightenedPermissionClasses(
        installation.policyGrant?.permissionProfile,
        grant.permissionProfile
      ).length > 0)
  ) {
    const { cancelLiveBotInstallation } = await import("@/lib/bot/runtime/live-runs")
    cancelLiveBotInstallation(installationId)
  }
  return updated
}

function sameExecutionRoute(
  current: BotInstallationRow["executionRoute"],
  next: BotInstallationRow["executionRoute"]
): boolean {
  if (current?.mode !== "gateway" || next?.mode !== "gateway") return current?.mode === next?.mode
  return (
    current.providerId === next.providerId &&
    current.modelId === next.modelId &&
    current.accountId === next.accountId
  )
}

/**
 * Choose the model lane of an installation's external agents.
 *
 * Its own operation, not part of `config`: the route decides whether model
 * traffic passes the gateway's PII gate and how hard the cost ceiling is, and
 * a plugin-shaped config blob is exactly what the plugin itself can influence.
 * A changed route ends the runs that started under the old one, and clears
 * the setup error the missing route left behind.
 */
export async function setBotExecutionRouteLocally(
  installationId: string,
  route: BotExecutionRouteInput | null
): Promise<BotInstallationRow> {
  assertAvailable()
  const installation = await getBotInstallation(installationId)
  if (!installation) throw new BotControlTargetMissingError("installation", installationId)
  if (installation.syncedFromHost)
    throw new BotLifecycleUnavailableError({ state: "unsupported", reason: "requires-companion" })
  const parsed = route === null ? undefined : botExecutionRouteSchema.parse(route)
  let updated: BotInstallationRow | undefined = installation
  // Saving the route it already has ends no run.
  if (!sameExecutionRoute(installation.executionRoute, parsed)) {
    updated = await setBotInstallationExecutionRoute(installationId, parsed, Date.now(), {
      humanEdit: true,
    })
    if (!updated) throw new BotControlTargetMissingError("installation", installationId)
    const { cancelLiveBotInstallation } = await import("@/lib/bot/runtime/live-runs")
    cancelLiveBotInstallation(installationId)
  }
  if (updated.monitor?.lastError) {
    const cleared = await updateBotInstallation(installationId, (latest) => ({
      monitor: { ...latest.monitor, lastError: null },
    }))
    if (cleared) return cleared
  }
  return updated
}

/**
 * Replace the recipients an installation may deliver to unattended
 * (ADR-0239), from a person's edit in the Bot console.
 *
 * Its own operation, not part of `config` or `policyGrant`: a plugin can shape
 * its config, and a recipient list is exactly what the plugin must not be able
 * to widen. Advances `humanRevision`, so the Bot's runs start a new
 * instruction epoch.
 */
export async function setBotOutboundRecipientsLocally(
  installationId: string,
  recipients: readonly OutboundRecipientGrant[]
): Promise<BotInstallationRow> {
  assertAvailable()
  const installation = await getBotInstallation(installationId)
  if (!installation) throw new BotControlTargetMissingError("installation", installationId)
  if (installation.syncedFromHost)
    throw new BotLifecycleUnavailableError({ state: "unsupported", reason: "requires-companion" })
  const parsed = botOutboundRecipientsSchema.parse(recipients)
  const updated = await setBotInstallationOutboundRecipients(installationId, parsed)
  if (!updated) throw new BotControlTargetMissingError("installation", installationId)
  return updated
}

/** What a person agreed to when they confirmed a settings change. */
export interface BotSettingChangeOptions {
  /**
   * Drop the accepted work the change makes invalid. Without it such a change
   * is refused with a `BotWorkAffectedError` that says how much there is.
   */
  cancelAffectedWork?: boolean
}

/** Does the slot already hold this account? */
function sameCredential(
  current: BotCredentialBinding | undefined,
  next: Pick<BotCredentialBinding, "integrationAccountId" | "adapterId"> | null
): boolean {
  return (
    (current?.integrationAccountId || undefined) === (next?.integrationAccountId || undefined) &&
    (current?.adapterId || undefined) === (next?.adapterId || undefined)
  )
}

/**
 * Bind one credential slot, or clear it with `null`.
 *
 * Only an integration account or a connector adapter, never an auth session on
 * its own. A session is a property of an account, and a binding naming a
 * session with no account is a pair the broker cannot resolve. The session is
 * deliberately not copied off the account either: it rotates, and a copy would
 * go stale while continuing to look bound.
 *
 * Binding the account the slot already holds changes nothing. A different one
 * drops the work that came in on the old account, and every run in progress:
 * a run reads its slots as it goes, so it would carry on under two accounts.
 */
export async function bindBotCredentialLocally(
  installationId: string,
  slotId: string,
  binding: Pick<BotCredentialBinding, "integrationAccountId" | "adapterId"> | null,
  options: BotSettingChangeOptions = {}
): Promise<BotInstallationRow> {
  assertAvailable()
  const installation = await getBotInstallation(installationId)
  if (!installation) throw new BotControlTargetMissingError("installation", installationId)
  if (installation.syncedFromHost)
    throw new BotLifecycleUnavailableError({ state: "unsupported", reason: "requires-companion" })

  const resolved = await resolveInstalledBot(installation)
  if (!resolved) {
    throw new BotDefinitionMissingError(installation.id, installation.definitionId)
  }
  const requirements = setupRequirementsOf(resolved.definition)
  await validateBotCredentialBinding(
    requirements.credentials.find((slot) => slot.id === slotId),
    binding
  )
  if (sameCredential(installation.credentialBindings[slotId], binding)) return installation
  let affected: string[] = []
  const updated = await updateBotInstallation(
    installationId,
    (latest) => {
      // From the latest row, so binding one slot cannot undo a concurrent
      // binding of another.
      const next = { ...latest.credentialBindings }
      if (binding && (binding.integrationAccountId || binding.adapterId)) {
        next[slotId] = {
          ...(binding.integrationAccountId
            ? { integrationAccountId: binding.integrationAccountId }
            : {}),
          ...(binding.adapterId ? { adapterId: binding.adapterId } : {}),
        }
      } else {
        // Deleted rather than set to `{}`. An empty object under a slot id is
        // what `unboundCredentialSlots` had to be written to see through, and
        // leaving one behind makes the row lie about what a reader can find.
        delete next[slotId]
      }
      return { credentialBindings: next, requirements }
    },
    {
      humanEdit: true,
      beforeWrite: async (next, previous) => {
        const held = previous.credentialBindings[slotId]
        const wasBound = Boolean(held?.integrationAccountId || held?.adapterId)
        const switchedOff = previous.status === "enabled" && next.status !== "enabled"
        affected = await collectAffectedBotWork(
          installationId,
          (row) =>
            switchedOff ||
            (wasBound && hasStartedBotWork(row)) ||
            losesItsInput(previous, next, resolved.definition, row),
          options.cancelAffectedWork === true
        )
      },
    }
  )
  if (!updated) throw new BotControlTargetMissingError("installation", installationId)
  await cancelWork(installationId, affected)
  return updated
}

/** Did the event come in on an account its trigger listened on before the change, and not after? */
function losesItsInput(
  previous: BotInstallationRow,
  next: BotInstallationRow,
  definition: ResolvedBotDefinition,
  row: BotEventDeliveryRow
): boolean {
  return (
    botInputStillMatches(previous, definition, row.envelope) &&
    !botInputStillMatches(next, definition, row.envelope)
  )
}

async function cancelWork(installationId: string, deliveryIds: readonly string[]): Promise<void> {
  if (deliveryIds.length === 0) return
  const { cancelUndeliveredBotWork } = await import("@/lib/bot/runtime/run")
  await cancelUndeliveredBotWork(installationId, deliveryIds)
}

/**
 * Enable or disable an installation by hand.
 *
 * `enabled` is a REQUEST, not a result: `resolveInstallationStatus` answers
 * `needs_setup` instead when a required slot or setting is still empty, so
 * this can never switch a half-configured Bot on.
 */
export async function setBotInstallationEnabledLocally(
  installationId: string,
  enabled: boolean
): Promise<BotInstallationRow> {
  assertAvailable()
  const installation = await getBotInstallation(installationId)
  if (!installation) throw new BotControlTargetMissingError("installation", installationId)
  if (installation.syncedFromHost)
    throw new BotLifecycleUnavailableError({ state: "unsupported", reason: "requires-companion" })
  const requirements = await setupRequirementsFor(installation)
  const updated = await updateBotInstallation(
    installationId,
    { status: enabled ? "enabled" : "disabled", requirements },
    { humanEdit: true }
  )
  if (!updated) throw new BotControlTargetMissingError("installation", installationId)
  return updated
}

/**
 * Remove an installation and everything it had armed.
 *
 * An orphan is removable. It is the one state where removal is the ONLY thing
 * left to do, and gating it on a definition that no longer exists would strand
 * the row along with whatever scheduler tasks it still owns.
 */
export async function uninstallBotInstallationLocally(installationId: string): Promise<void> {
  assertAvailable()
  const installation = await getBotInstallation(installationId)
  if (!installation) throw new BotControlTargetMissingError("installation", installationId)
  if (installation.syncedFromHost)
    throw new BotLifecycleUnavailableError({ state: "unsupported", reason: "requires-companion" })
  const resolved = await resolveInstalledBot(installation)
  // Stop accepting work FIRST, durably. Switching the installation off is
  // what every intake path (events, timed triggers, a manual run, a retry)
  // and every run's completion re-check, and the write itself cancels the
  // work already accepted. Cancelling the backlog while the row still read
  // `enabled` left the wait for `onUninstall` open to new work that then ran,
  // and committed success, against an installation already gone.
  const fenced =
    installation.status === "disabled"
      ? installation
      : await updateBotInstallation(installationId, { status: "disabled" })
  if (!fenced) throw new BotControlTargetMissingError("installation", installationId)
  const { cancelAcceptedBotDeliveries } = await import("@/lib/bot/runtime/run")
  await cancelAcceptedBotDeliveries(installationId)
  // Schedules come down before the hook runs — `onUninstall` must never see
  // a still-armed Bot — and its failure is advisory, so removal proceeds
  // either way. An orphan (`resolved` null) is removable too: there is no
  // hook to run when there is no definition.
  try {
    const { removeBotTriggerSchedules } =
      await import("@/lib/bot/schedule/reconcile-timed-triggers")
    await removeBotTriggerSchedules(installationId)
  } catch {
    // The boot sweep drops rows whose installation no longer resolves.
  }
  if (resolved) {
    await runBotLifecycleHook({
      installation: fenced,
      definition: resolved.definition,
      phase: "onUninstall",
    })
  }
  await uninstallBot(installationId)
}

/**
 * The host is authoritative; do not optimistically install into the companion
 * mirror. The mutation is `approval: interactive` on the host (ADR-0224),
 * so it carries an admin lease minted by the gesture that sent it; a host
 * waiting on a person throws `HostConsentRequiredError` with the code.
 */
async function relayLifecycle(input: BotLifecycleMutation): Promise<BotInstallationRow> {
  const availability = resolveBotLifecycleWriteAvailability()
  if (availability.state !== "available") throw new BotLifecycleUnavailableError(availability)
  const command = BOT_WRITE_COMMANDS.mutateInstallation
  try {
    return await transport.call<BotInstallationRow>(
      command,
      await withInteractiveApproval(command, input as Record<string, unknown>),
      { idempotencyKey: input.operationId }
    )
  } catch (error) {
    const message = error instanceof Error ? error.message : typeof error === "string" ? error : ""
    const match =
      /\[bot_credential_binding_invalid:(missingSlot|invalidBinding|wrongAccount|wrongStrategy|invalidInput)\]/.exec(
        message
      )
    if (match)
      throw new BotCredentialBindingError(
        match[1] as BotCredentialBindingError["reason"],
        message.replace(match[0], "").trim()
      )
    const work = affectedBotWorkOf(error)
    if (work) throw new BotWorkAffectedError(work)
    throw error
  }
}

/**
 * The `bot_installation_mutate` install a host receives for this input.
 *
 * One builder for both senders: a paired client installing on its host, and
 * the ADR-0224 migration moving a whole installation in one operation. The
 * host keys the installation on `operationId`, so resending it is a no-op.
 */
export function botInstallMutation(
  input: InstallBotFromCatalogInput,
  operationId: string
): Extract<BotLifecycleMutation, { operation: "install" }> {
  return {
    operation: "install",
    operationId,
    definitionId: input.entry.definitionId,
    version: input.entry.version,
    scope: input.scope,
    config: input.config,
    credentialBindings: input.credentialBindings
      ? Object.fromEntries(
          Object.entries(input.credentialBindings).map(([slot, binding]) => {
            if (binding.integrationAccountId && !binding.adapterId)
              return [slot, { integrationAccountId: binding.integrationAccountId }]
            if (binding.adapterId && !binding.integrationAccountId)
              return [slot, { adapterId: binding.adapterId }]
            throw new BotCredentialBindingError(
              "invalidBinding",
              "Bot credential binding must identify one account or adapter"
            )
          })
        )
      : undefined,
    ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
    ...(input.triggerInputSlots ? { triggerInputSlots: input.triggerInputSlots } : {}),
    ...(input.paused !== undefined ? { paused: input.paused } : {}),
    ...(input.triggerOverrides ? { triggerOverrides: input.triggerOverrides } : {}),
    ...(input.policyGrant ? { policyGrant: botPolicyGrantSchema.parse(input.policyGrant) } : {}),
  }
}

export async function installBotFromCatalog(
  input: InstallBotFromCatalogInput
): Promise<BotInstallationRow> {
  if (resolveBotWriteRoute(BOT_WRITE_COMMANDS.mutateInstallation) === "local")
    return installBotFromCatalogLocally(input)
  if (input.paused !== undefined || input.triggerInputSlots !== undefined) {
    const { resolveBotAutomationAvailability } = await import("./route")
    const availability = resolveBotAutomationAvailability()
    if (availability.state !== "available") throw new BotLifecycleUnavailableError(availability)
  }
  return relayLifecycle(botInstallMutation(input, crypto.randomUUID()))
}
export async function updateBotConfig(
  installationId: string,
  config: Record<string, unknown>,
  policyGrant?: BotPolicyGrantInput
): Promise<BotInstallationRow> {
  if (resolveBotWriteRoute(BOT_WRITE_COMMANDS.mutateInstallation) === "local")
    return updateBotConfigLocally(installationId, config, policyGrant)
  return relayLifecycle({
    operation: "config",
    operationId: crypto.randomUUID(),
    installationId,
    config,
    ...(policyGrant ? { policyGrant: botPolicyGrantSchema.parse(policyGrant) } : {}),
  })
}
export async function setBotExecutionRoute(
  installationId: string,
  route: BotExecutionRouteInput | null
): Promise<BotInstallationRow> {
  if (resolveBotWriteRoute(BOT_WRITE_COMMANDS.mutateInstallation) === "local")
    return setBotExecutionRouteLocally(installationId, route)
  return relayLifecycle({
    operation: "execution_route",
    operationId: crypto.randomUUID(),
    installationId,
    route: route === null ? null : botExecutionRouteSchema.parse(route),
  })
}
export async function bindBotCredential(
  installationId: string,
  slotId: string,
  binding: Pick<BotCredentialBinding, "integrationAccountId" | "adapterId"> | null,
  options: BotSettingChangeOptions = {}
): Promise<BotInstallationRow> {
  if (resolveBotWriteRoute(BOT_WRITE_COMMANDS.mutateInstallation) === "local")
    return bindBotCredentialLocally(installationId, slotId, binding, options)
  if (binding?.integrationAccountId && binding.adapterId)
    throw new BotCredentialBindingError(
      "invalidBinding",
      "Bot credential binding must identify one account or adapter"
    )
  return relayLifecycle({
    operation: "bind",
    operationId: crypto.randomUUID(),
    installationId,
    slotId,
    binding: binding?.integrationAccountId
      ? { integrationAccountId: binding.integrationAccountId }
      : binding?.adapterId
        ? { adapterId: binding.adapterId }
        : null,
    ...(options.cancelAffectedWork ? { cancelAffectedWork: true } : {}),
  })
}
export async function setBotInstallationEnabled(
  installationId: string,
  enabled: boolean
): Promise<BotInstallationRow> {
  if (resolveBotWriteRoute(BOT_WRITE_COMMANDS.mutateInstallation) === "local")
    return setBotInstallationEnabledLocally(installationId, enabled)
  return relayLifecycle({
    operation: "set_enabled",
    operationId: crypto.randomUUID(),
    installationId,
    enabled,
  })
}
export async function setBotOutboundRecipients(
  installationId: string,
  recipients: readonly OutboundRecipientGrant[]
): Promise<BotInstallationRow> {
  if (resolveBotWriteRoute(BOT_WRITE_COMMANDS.mutateInstallation) === "local")
    return setBotOutboundRecipientsLocally(installationId, recipients)
  return relayLifecycle({
    operation: "outbound_recipients",
    operationId: crypto.randomUUID(),
    installationId,
    recipients: botOutboundRecipientsSchema.parse(recipients),
  })
}
export async function uninstallBotInstallation(installationId: string): Promise<void> {
  if (resolveBotWriteRoute(BOT_WRITE_COMMANDS.mutateInstallation) === "local")
    return uninstallBotInstallationLocally(installationId)
  await relayLifecycle({ operation: "uninstall", operationId: crypto.randomUUID(), installationId })
}

/** These operations require a distinct feature advertisement on older paired hosts. */
export async function controlBotAutomationLocally(
  installationId: string,
  action: "pause" | "resume" | "cancel",
  deliveryId?: string,
  operationId: string = crypto.randomUUID()
): Promise<BotInstallationRow> {
  assertAvailable()
  const installation = await getBotInstallation(installationId)
  if (!installation || installation.syncedFromHost)
    throw new BotControlTargetMissingError("installation", installationId)
  if (action === "cancel") {
    const { cancelAcceptedBotDeliveries } = await import("@/lib/bot/runtime/run")
    await cancelAcceptedBotDeliveries(installationId, deliveryId, operationId)
    return installation
  }
  const row = await setBotInstallationPaused(installationId, action === "pause")
  if (!row) throw new BotControlTargetMissingError("installation", installationId)
  return row
}

export async function controlBotAutomation(
  installationId: string,
  action: "pause" | "resume" | "cancel",
  deliveryId?: string
): Promise<BotInstallationRow> {
  if (resolveBotWriteRoute(BOT_WRITE_COMMANDS.mutateInstallation) === "local")
    return controlBotAutomationLocally(installationId, action, deliveryId)
  const { resolveBotAutomationAvailability } = await import("./route")
  const availability = resolveBotAutomationAvailability()
  if (availability.state !== "available") throw new BotLifecycleUnavailableError(availability)
  return relayLifecycle({
    operation: "automation",
    operationId: crypto.randomUUID(),
    installationId,
    action,
    ...(deliveryId ? { deliveryId } : {}),
  })
}

export async function validateBotCredentialBinding(
  slot: PluginBotCredentialSlot | undefined,
  value: Pick<BotCredentialBinding, "integrationAccountId" | "adapterId"> | null
) {
  if (!slot)
    throw new BotCredentialBindingError("missingSlot", "Bot credential slot is not declared")
  if (!value || (!value.integrationAccountId && !value.adapterId)) return
  if (Boolean(value.integrationAccountId) === Boolean(value.adapterId))
    throw new BotCredentialBindingError(
      "invalidBinding",
      "Bot credential binding must identify one account or adapter"
    )
  if (value.integrationAccountId) {
    const account = await getDb().integrationAccounts.get(value.integrationAccountId)
    if (
      !account ||
      (slot.integration && ![account.pluginId, account.integrationId].includes(slot.integration))
    )
      throw new BotCredentialBindingError(
        "wrongAccount",
        "Bot credential account does not match its slot"
      )
    const integration = getRegisteredIntegration(
      account.pluginId,
      account.integrationId
    )?.definition
    if (
      !integration ||
      (slot.strategy &&
        !integration.authStrategies.some(
          (strategy) => strategy.id === slot.strategy && strategy.providerId === account.providerId
        ))
    )
      throw new BotCredentialBindingError(
        "wrongStrategy",
        "Bot credential strategy does not match its slot"
      )
  } else {
    const adapter = await getDb().adapterInstances.get(value.adapterId!)
    if (!adapter || (slot.integration && adapter.type !== slot.integration))
      throw new BotCredentialBindingError(
        "wrongAccount",
        "Bot credential adapter does not match its slot"
      )
  }
}

/**
 * Refuse a slot that cannot be the trigger's input. The picker offers what the
 * same rule allows, so this only answers a write that did not come from it.
 */
async function assertInputSlotFits(
  slots: readonly PluginBotCredentialSlot[],
  bindings: Record<string, BotCredentialBinding>,
  trigger: PluginBotTriggerDef,
  slotId: string
): Promise<void> {
  const slot = slots.find((candidate) => candidate.id === slotId)
  if (!slot) throw new BotCredentialBindingError("invalidInput", "Bot input slot is not declared")
  const adapterTypes = (await getDb().adapterInstances.toArray()).map((adapter) => adapter.type)
  if (!botSlotFitsTrigger(slot, bindings[slotId], trigger, adapterTypes))
    throw new BotCredentialBindingError(
      "invalidInput",
      "Bot input slot holds an account this trigger cannot listen on"
    )
}

/**
 * Choose which slot a trigger listens on, or go back to the definition's own
 * with `null`.
 *
 * Choosing the slot it already listens on changes nothing. Another one drops
 * the trigger's undelivered work that came in on the old account; the other
 * triggers' work, dead letters, and work accepted after the change stay.
 */
export async function setBotInputSlotLocally(
  installationId: string,
  triggerId: string,
  slotId: string | null,
  options: BotSettingChangeOptions = {}
): Promise<BotInstallationRow> {
  assertAvailable()
  const installation = await getBotInstallation(installationId)
  if (!installation || installation.syncedFromHost)
    throw new BotControlTargetMissingError("installation", installationId)
  const resolved = await resolveInstalledBot(installation)
  const trigger = resolved?.definition.triggers.find((item) => item.id === triggerId)
  if (!resolved || !trigger || !botTriggerInputSource(trigger))
    throw new BotControlTargetMissingError("trigger", triggerId)
  if ((installation.triggerInputSlots?.[triggerId] ?? null) === slotId) return installation
  if (slotId)
    await assertInputSlotFits(
      resolved.definition.requires?.credentials ?? [],
      installation.credentialBindings,
      trigger,
      slotId
    )
  let affected: string[] = []
  const row = await updateBotInstallation(
    installationId,
    (latest) => {
      const triggerInputSlots = { ...latest.triggerInputSlots }
      if (slotId) triggerInputSlots[triggerId] = slotId
      else delete triggerInputSlots[triggerId]
      return { triggerInputSlots }
    },
    {
      humanEdit: true,
      beforeWrite: async (next, previous) => {
        affected = await collectAffectedBotWork(
          installationId,
          (work) =>
            work.triggerId === triggerId &&
            losesItsInput(previous, next, resolved.definition, work),
          options.cancelAffectedWork === true
        )
      },
    }
  )
  if (!row) throw new BotControlTargetMissingError("installation", installationId)
  await cancelWork(installationId, affected)
  return row
}

export async function setBotInputSlot(
  installationId: string,
  triggerId: string,
  slotId: string | null,
  options: BotSettingChangeOptions = {}
): Promise<BotInstallationRow> {
  if (resolveBotWriteRoute(BOT_WRITE_COMMANDS.mutateInstallation) === "local")
    return setBotInputSlotLocally(installationId, triggerId, slotId, options)
  const { resolveBotAutomationAvailability } = await import("./route")
  const availability = resolveBotAutomationAvailability()
  if (availability.state !== "available") throw new BotLifecycleUnavailableError(availability)
  return relayLifecycle({
    operation: "input_slot",
    operationId: crypto.randomUUID(),
    installationId,
    triggerId,
    slotId,
    ...(options.cancelAffectedWork ? { cancelAffectedWork: true } : {}),
  })
}
