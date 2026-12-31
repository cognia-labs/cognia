/**
 * Bus-level in-chat control-command dispatch (control-plane completion).
 *
 * Invoked by `ConnectorBus.dispatchInboundFull` at Step 9.5, right before the
 * help short-circuit. When the inbound message is a `/command`, it applies the
 * control action (switch model / mode / reasoning / character / team, manage
 * multi-session, or report status) and replies with a confirmation via
 * `enqueueOutbound`, returning `true` so the bus skips the AI turn AND the
 * workflow fan-out — the command text never becomes a stored user message.
 *
 * Permission model (`AdapterInstanceRow.controlCommands`): read-only commands
 * (`/help` `/status` `/sessions` `/dir`) are always allowed; state-changing
 * commands are gated by `mode` (everyone | private-only | allowlist). All Dexie
 * / enqueue dependencies are injectable for tests.
 */

import * as personalSinkHost from "@/lib/execution/personal-sink"
import type { NormalizedInboundEvent } from "@cognia/plugin-contract/types/connectors/event"
import type { MessageSegment } from "@cognia/plugin-contract/types/connectors/segment"
import type { AdapterInstanceRow, ConversationOverrideRow } from "@/lib/db/connector-types"
import type { ConnectorMode } from "@cognia/plugin-contract/types/connectors/policy"
import type { ResolvedBinding } from "./../policy-resolve"
import type { ChatSession } from "@cognia/agent-config-types"
import { enqueueGoverned as enqueueOutbound } from "@/lib/connectors/delivery-gateway"
import { appendAudit } from "@/lib/connectors/audit"
import { newIdempotencyKey } from "@cognia/plugin-contract/types/connectors/outbound"
import {
  ASSIGNMENT_ROUTING_MARKER_CLEAR,
  patchConversationOverride,
  updateConversationConfigSection,
} from "@/lib/db/conversation-overrides"
import {
  listSessionsByConversationKey,
  listSessionsByConversationChat,
  findActiveSessionForConversation,
  createPlatformSession,
  refreshPlatformSessionBinding,
  listCrossChannelContinuableSessions,
  rebindConversationToSession,
} from "@/lib/connectors/session-bindings"
import { SshWorkspaceChannelRefusal } from "@/lib/connectors/ssh-workspace-channel"
import { isVerifiedHostOwnerPlatformUser } from "@/lib/db/platform-identities"
import {
  hasUnmovedContinuity,
  migrateSessionContinuityToPrivateDm,
  type CrossChannelContinuityMigrationResult,
} from "@/lib/connectors/cross-channel-continuity"
import { redeemHostOwnerBindCode } from "@/lib/connectors/identity-bind-code"
import { getCharacter, listCharacters } from "@/lib/db/characters"
import { resolveTeamByNameOrId } from "@/lib/connectors/team-dispatch"
import { resolveWorkflowByNameOrId } from "@/lib/workflow/library/lookup"
import { resolveWorkflowDeployment } from "@/lib/db/workflow-deployments"
import { matchDispatchRule } from "@/lib/connectors/dispatch-rules"
import { resolveImEffectiveConfig } from "@/lib/connectors/effective-config"
import { authorityFromApprovalMode } from "@/lib/connectors/composition/mode-projection"
import { isBuiltInProviderId } from "@cognia/provider-types/built-in-provider-catalog"
import { getProviderDefinition } from "@cognia/provider-core/providers/provider-loader"
import { clearSessionBypass } from "@/lib/ai/agent/execution/hitl/approval-registry"
import {
  closeConnectorConversation,
  getConnectorConversationState,
} from "@/lib/db/connector-conversation-state"
import {
  conversationInboundJobs,
  countPendingConnectorInboundJobs,
} from "@/lib/db/connector-inbound-jobs"
import { updateAdapterInstance } from "@/lib/db/adapter-instances"
import { getSettings } from "@/lib/db/settings"
import { isRoutingPlaceholderModel } from "@cognia/provider-routing/alias-resolver"
import { findProviderOffering } from "@cognia/provider-routing/provider-model-catalog"
import { getDb } from "@/lib/db/schema"
import { getTeam } from "@/lib/db/teams"
import {
  resolveDeliveryReadiness,
  resolveInboundActivationPolicy,
} from "@/lib/connectors/conversation-admission"
import {
  imModePresetFor,
  imModePresetPatch,
  imModePresetUnavailableReason,
  IM_MODE_CUSTOM,
  IM_MODE_PRESET_IDS,
  type ImModePresetId,
} from "@/lib/connectors/composition/im-mode-presets"
import { abortConversationRunControllers } from "@/lib/connectors/live-steer"
import { parseControlCommand, isReadonlyCommand } from "./parse"
import { handleGoalCommand } from "./goal"
import { handleDelegateCommand } from "./delegate"
import { handleAuthCommand } from "./auth"
import { handleHandoffCommand } from "./handoff"
import { handleScheduleCommand, type ScheduleCommandScheduler } from "./schedule"
import * as R from "./render"
import { connectorVendor } from "../vendor-contribution"

/**
 * Legacy spellings, kept as aliases onto the named presets.
 *
 * This is what end users have been typing into a group chat for as long as the
 * command has existed, so it is a wire format and cannot be retired
 * unilaterally. `auto` is `assistant` rather than `delegate` because the
 * mirror has always meant "the bot answers here", and `manual` is `silent`
 * because it has always meant "a person answers".
 */
const LEGACY_MODE_ALIASES: Readonly<Record<ConnectorMode, ImModePresetId>> = {
  auto: "assistant",
  manual: "silent",
  draft: "draft",
}
const REASONING_LEVELS: ReadonlySet<string> = new Set(["low", "medium", "high", "xhigh", "max"])

interface CrossChannelSessionSnapshot {
  capturedAt: number
  items: Array<{
    sessionId: string
    originKind: "desktop" | "im"
    originLabel: string
    continuityState?: string
  }>
}

const CROSS_CHANNEL_SNAPSHOT_TTL_MS = 15 * 60_000
const crossChannelSnapshots = new Map<string, CrossChannelSessionSnapshot>()

function crossChannelSnapshotKey(event: NormalizedInboundEvent): string {
  const actor = event.sender.remoteUserId || event.sender.id || "unknown"
  return `${event.conversationKey}::${actor}`
}

/** Clear cached `/sessions all` numbered snapshots — tests only. */
export function __resetCrossChannelSessionSnapshotsForTesting(): void {
  crossChannelSnapshots.clear()
}

export interface ControlCommandDeps {
  inboundJobId?: string
  cancelAutomations?: (adapterId: string, conversationKey: string, cutoff: number) => Promise<void>
  retainAutomations?: (conversationKey: string) => Promise<void>
  resumeAutomations?: () => Promise<void>
  enqueue?: typeof enqueueOutbound
  audit?: typeof appendAudit
  now?: () => number
  patchOverride?: typeof patchConversationOverride
  listSessions?: typeof listSessionsByConversationKey
  listChatSessions?: typeof listSessionsByConversationChat
  findActiveSession?: typeof findActiveSessionForConversation
  createSession?: typeof createPlatformSession
  refreshSession?: typeof refreshPlatformSessionBinding
  getCharacterById?: typeof getCharacter
  listAllCharacters?: typeof listCharacters
  resolveTeam?: typeof resolveTeamByNameOrId
  resolveWorkflow?: typeof resolveWorkflowByNameOrId
  isWorkflowExecutable?: (workflowId: string) => Promise<boolean>
  /** Settings that name the custom providers `/model` accepts. */
  loadAppSettings?: typeof getSettings
  /** Injectable `/goal` handler (defaults to the real connector goal router). */
  handleGoal?: typeof handleGoalCommand
  /** Injectable `/handoff` handler (defaults to the real delegation handoff). */
  handleHandoff?: typeof handleHandoffCommand
  /** Injectable `/delegate` handler (defaults to the real promotion path). */
  handleDelegate?: typeof handleDelegateCommand
  scheduler?: ScheduleCommandScheduler
  getAgentTopicStatus?: (conversationKey: string) => Promise<
    R.AgentTopicStatusView & {
      activatedBy?: string
    }
  >
  closeAgentTopic?: typeof closeConnectorConversation
  updateAdapter?: typeof updateAdapterInstance
  isVerifiedHostOwner?: (event: NormalizedInboundEvent) => Promise<boolean>
  redeemBindCode?: typeof redeemHostOwnerBindCode
  listContinuableSessions?: typeof listCrossChannelContinuableSessions
  rebindCrossChannelSession?: typeof rebindConversationToSession
  migrateCrossChannelContinuity?: (
    event: NormalizedInboundEvent,
    session: ChatSession
  ) => Promise<CrossChannelContinuityMigrationResult>
  hasUnmovedContinuity?: typeof hasUnmovedContinuity
}

async function loadAgentTopicStatus(
  conversationKey: string,
  adapterRow: AdapterInstanceRow,
  override: ConversationOverrideRow | undefined,
  at: number
): Promise<R.AgentTopicStatusView & { activatedBy?: string }> {
  const db = getDb()
  const state = await getConnectorConversationState(conversationKey)
  const [queueDepth, bindings, recoveryCount] = await Promise.all([
    countPendingConnectorInboundJobs(conversationKey),
    db.executionRunBindings.where("conversationKey").equals(conversationKey).toArray(),
    conversationInboundJobs(conversationKey, "recovery_required").count(),
  ])
  const activeBinding = bindings.find(
    (binding) => binding.status === "active" || binding.status === "degraded"
  )
  return {
    policy: resolveInboundActivationPolicy(adapterRow, override),
    active:
      state?.activationStatus === "active" &&
      (state.expiresAt === undefined || state.expiresAt > at),
    activatedBy: state?.activatedBy,
    expiresAt: state?.expiresAt,
    queueDepth,
    activeRunId: activeBinding?.runId,
    dispatchMode:
      state?.dispatchMode ??
      override?.activeRunDispatchMode ??
      adapterRow.activeRunDispatchMode ??
      "queue",
    readiness: resolveDeliveryReadiness(state?.deliveryReadiness, adapterRow.deliveryReadiness),
    recoveryCount,
  }
}

function idPrefix(id: string): string {
  return id.slice(0, 8)
}

/** Private beyond `channel.kind`, where the platform's vendor says so (a topic in a DM). */
function isVendorPrivateConversation(event: NormalizedInboundEvent): boolean {
  return connectorVendor(event.platform)?.conversations?.isPrivate?.(event) === true
}

/**
 * Decide whether `sender` may run a state-changing command in this channel,
 * per the adapter's `controlCommands` policy. Read-only commands never reach
 * this check.
 */
export function isCommandAllowed(
  event: NormalizedInboundEvent,
  policy: AdapterInstanceRow["controlCommands"] | undefined
): boolean {
  const mode = policy?.mode ?? "private-only"
  if (mode === "everyone") return true
  const allow = policy?.allowedUserIds ?? []
  const inAllowlist = allow.includes(event.sender.id) || allow.includes(event.sender.remoteUserId)
  if (mode === "allowlist") return inAllowlist
  // private-only: allow in 1:1 DMs, else require the allowlist.
  return event.channel.kind === "private" || isVendorPrivateConversation(event) || inAllowlist
}

/** Strict allowlist membership used by high-impact control-plane writes. */
export function isSenderInCommandAllowlist(
  event: NormalizedInboundEvent,
  policy: AdapterInstanceRow["controlCommands"] | undefined
): boolean {
  const allow = policy?.allowedUserIds ?? []
  return allow.includes(event.sender.id) || allow.includes(event.sender.remoteUserId)
}

/**
 * Handle an inbound control command. Returns `true` when the message was a
 * command (handled — bus skips AI + fan-out), `false` when it should flow on
 * as a normal message.
 */
export async function maybeHandleControlCommand(
  event: NormalizedInboundEvent,
  adapterRow: AdapterInstanceRow,
  override: ConversationOverrideRow | undefined,
  resolved: ResolvedBinding,
  deps: ControlCommandDeps = {}
): Promise<boolean> {
  // Only fresh user messages can be a command (mirrors the help dispatcher).
  if (event.kind && event.kind !== "create") return false

  const policy = adapterRow.controlCommands
  if (policy?.enabled === false) return false

  const parsed = parseControlCommand(event.plainText)
  if (parsed.kind === "not-a-command") return false

  const enqueue = deps.enqueue ?? enqueueOutbound
  const audit = deps.audit ?? appendAudit
  const at = (deps.now ?? Date.now)()
  const patchOverride = deps.patchOverride ?? patchConversationOverride
  const vendor = connectorVendor(event.platform)
  const privateThread =
    isVendorPrivateConversation(event) && event.conversationRef.replyInThread === true
  const isPrivateDm = event.channel.kind === "private" || isVendorPrivateConversation(event)
  const chatSessions = vendor?.conversations?.chatScopedSessions?.(event) === true
  const listSessions = chatSessions
    ? (deps.listChatSessions ?? listSessionsByConversationChat)
    : (deps.listSessions ?? listSessionsByConversationKey)
  const findActiveSession = deps.findActiveSession ?? findActiveSessionForConversation
  const createSession = deps.createSession ?? createPlatformSession
  const refreshSession = deps.refreshSession ?? refreshPlatformSessionBinding
  const listContinuableSessions =
    deps.listContinuableSessions ?? listCrossChannelContinuableSessions
  const rebindCrossChannelSession = deps.rebindCrossChannelSession ?? rebindConversationToSession
  const redeemBindCode = deps.redeemBindCode ?? redeemHostOwnerBindCode
  const verifyHostOwner =
    deps.isVerifiedHostOwner ??
    (async (inbound: NormalizedInboundEvent) => {
      const connectedUser = adapterRow.settings?.connectedUser as { openId?: unknown } | undefined
      const connectedTeam = adapterRow.settings?.connectedTeam as
        { authedUserId?: unknown } | undefined
      if (
        (typeof connectedUser?.openId === "string" &&
          connectedUser.openId === inbound.sender.remoteUserId) ||
        (typeof connectedTeam?.authedUserId === "string" &&
          connectedTeam.authedUserId === inbound.sender.remoteUserId)
      ) {
        return true
      }
      return isVerifiedHostOwnerPlatformUser(inbound.platform, inbound.sender.remoteUserId)
    })
  const getCharacterById = deps.getCharacterById ?? getCharacter
  const listAllCharacters = deps.listAllCharacters ?? listCharacters
  const resolveTeam = deps.resolveTeam ?? resolveTeamByNameOrId
  const resolveWorkflow = deps.resolveWorkflow ?? resolveWorkflowByNameOrId
  const isWorkflowExecutable =
    deps.isWorkflowExecutable ??
    (async (workflowId: string) => Boolean(await resolveWorkflowDeployment(workflowId)))

  let replyIndex = 0
  const reply = async (
    content: string | MessageSegment[],
    kind: "applied" | "denied" | "unknown",
    extraFields?: Record<string, unknown>,
    // Default replies contain command arguments/configuration, never execution output.
    personalContext: personalSinkHost.PersonalSinkContext = personalSinkHost.explicitHostPersonalSinkContext(
      "background-service"
    )
  ): Promise<void> => {
    await enqueue({
      personalContext,
      adapterId: event.adapterId,
      conversationKey: event.conversationKey,
      request: {
        conversationRef: event.conversationRef,
        segments:
          typeof content === "string"
            ? vendor?.commands?.renderReply
              ? [await vendor.commands.renderReply(parsed.name, content, kind)]
              : [{ type: "text", text: content }]
            : content,
        metadata: {
          idempotencyKey: deps.inboundJobId
            ? `command:${deps.inboundJobId}:${replyIndex++}`
            : newIdempotencyKey(),
        },
      },
      source: "ai-run",
      authorization: { kind: "system-notice", inboundConversationKey: event.conversationKey },
    })
    await audit({
      adapterId: event.adapterId,
      kind: `command.${kind}`,
      at,
      conversationKey: event.conversationKey,
      fields: {
        command: parsed.name,
        ...(deps.inboundJobId ? { inboundJobId: deps.inboundJobId } : {}),
        ...(extraFields ?? {}),
      },
    })
  }

  // These call sites render product copy only; retained titles and run outputs
  // use `reply` and must keep their producer provenance or remain withheld.
  const replyFixed = (
    content: string | MessageSegment[],
    kind: "applied" | "denied" | "unknown",
    extraFields?: Record<string, unknown>
  ) =>
    reply(
      content,
      kind,
      extraFields,
      personalSinkHost.explicitHostPersonalSinkContext("fixed-notice")
    )

  if (parsed.kind === "unknown") {
    await replyFixed(R.renderUnknown(parsed.name), "unknown")
    return true
  }

  const { name, arg } = parsed

  // ── Permission gate for state-changing commands ──
  // Scheduler writes always require explicit allowlist membership, even when
  // the adapter's general command mode is `everyone` or `private-only`.
  if (name === "schedule" && !isSenderInCommandAllowlist(event, policy)) {
    await replyFixed(R.renderDenied(), "denied", { reason: "schedule_allowlist_required" })
    return true
  }
  if (name !== "agent" && !isReadonlyCommand(name) && !isCommandAllowed(event, policy)) {
    const allowedViaHostOwnerResume =
      name === "resume" && isPrivateDm && (await verifyHostOwner(event))
    if (!allowedViaHostOwnerResume) {
      await replyFixed(R.renderDenied(), "denied")
      return true
    }
  }

  // Lazily resolve / create the active session — state-changing commands need
  // an override row, which requires a sessionId when none exists yet.
  let active = await findActiveSession(event.conversationKey, override)
  const ensureSession = async (): Promise<ChatSession> => {
    if (!active) active = await createSession(event, resolved.characterId)
    return active
  }
  const persist = async (
    patch: Partial<Omit<ConversationOverrideRow, "id" | "conversationKey" | "createdAt">>
  ): Promise<void> => {
    const s = await ensureSession()
    if (deps.patchOverride) {
      await patchOverride(event.conversationKey, patch, s.id)
      return
    }
    await updateConversationConfigSection({
      adapterId: event.adapterId,
      conversationKey: event.conversationKey,
      sessionId: s.id,
      section: "responder",
      patch,
      source: `command.${name}`,
    })
  }

  switch (name) {
    case "automation": {
      if (!["pause", "resume", "cancel", "status"].includes(arg)) {
        await replyFixed(R.renderUsage("automation"), "applied")
        return true
      }
      if (arg === "status") {
        await replyFixed(
          R.renderAutomation("status", override?.automationPaused === true),
          "applied"
        )
        return true
      }
      if (arg === "cancel") {
        const cutoff = (deps.now ?? Date.now)()
        await persist({ automationCancelledBefore: cutoff })
        const { cancelConversationAutomations } = await import("../automation-control")
        await (deps.cancelAutomations ?? cancelConversationAutomations)(
          event.adapterId,
          event.conversationKey,
          cutoff
        )
      } else {
        if (arg === "resume") {
          const { retainConversationAutomationsOnResume } = await import("../automation-control")
          await (deps.retainAutomations ?? retainConversationAutomationsOnResume)(
            event.conversationKey
          )
        }
        await persist({ automationPaused: arg === "pause" })
        if (arg === "resume") {
          const { getBus } = await import("../bus")
          if (deps.resumeAutomations) await deps.resumeAutomations()
          else await getBus().resumeAutomationFanOuts()
        }
      }
      await replyFixed(
        R.renderAutomation(
          arg as "pause" | "resume" | "cancel",
          arg === "pause" || (arg === "cancel" && override?.automationPaused === true)
        ),
        "applied"
      )
      return true
    }

    case "help":
      // `/help` belongs to the existing rich help-card dispatcher. Return
      // false (un-handled) so the bus falls through to `maybeHandleHelpCommand`
      // — no regression to the quick-commands / skills onboarding card.
      return false

    case "commands":
      await replyFixed(R.renderHelp(), "applied")
      return true

    case "bind": {
      if (!isPrivateDm) {
        await replyFixed(R.denyBindRequiresPrivate(), "denied", { reason: "not_private" })
        return true
      }
      if (!arg.trim()) {
        await replyFixed(R.denyBindInvalid("missing_code"), "applied")
        return true
      }
      const outcome = await redeemBindCode({
        code: arg,
        platform: event.platform,
        adapterId: event.adapterId,
        remoteUserId: event.sender.remoteUserId,
        displayName: event.sender.displayName,
        isPrivateChannel: isPrivateDm,
        now: at,
      })
      if (!outcome.ok) {
        await replyFixed(R.denyBindInvalid(outcome.reason, outcome.attemptsRemaining), "denied", {
          reason: outcome.reason,
        })
        return true
      }
      await audit({
        adapterId: event.adapterId,
        kind: "identity.host_owner_bound",
        at,
        conversationKey: event.conversationKey,
        fields: {
          identityId: outcome.identity.id,
          remoteUserId: event.sender.remoteUserId,
          via: "bind_code",
        },
      })
      await replyFixed(R.confirmHostOwnerBound(event.sender.remoteUserId), "applied", {
        identityId: outcome.identity.id,
      })
      return true
    }

    case "status": {
      const ruleHit = matchDispatchRule(adapterRow.dispatchRules, event)
      const effectiveConfig = resolveImEffectiveConfig({
        adapter: adapterRow,
        override: override ?? null,
        rule: ruleHit,
        system: resolved,
        scope: event.channel.kind,
        autoIsOff: (await (deps.loadAppSettings ?? getSettings)()).autoRouting?.enabled !== true,
      })
      const routing = effectiveConfig.routing
      const charId = override?.characterDisabled
        ? undefined
        : (routing.characterId ?? resolved.characterId)
      const character = charId ? await getCharacterById(charId).catch(() => undefined) : undefined
      const characterTeamName = routing.characterTeamId
        ? (await getTeam(routing.characterTeamId).catch(() => undefined))?.name
        : undefined
      // Effective values: per-conversation override first, then the BOT-level
      // instance default (annotated so the reader can tell them apart), then
      // the literal "default"/"none" fallback. Same resolver the runtime
      // dispatch uses, so `/status` can't drift from actual routing.
      // The effective target, not the raw routing: a group's character team
      // answers directly even with a Squad or workflow bound.
      const target = effectiveConfig.target.effective
      const roomTeamAnswers =
        routing.characterTeamId !== undefined && event.channel.kind !== "private"
      const targetManaged =
        target.kind === "team"
          ? "由 Agent Team 管理 / managed by Agent Team"
          : target.kind === "workflow"
            ? "由 Workflow 管理 / managed by Workflow"
            : undefined
      const botDefault = (v: string | undefined): string | undefined =>
        v?.trim() ? R.withBotDefault(v.trim()) : undefined
      const modelBinding = (value: string | undefined, source: string): string => {
        if (!value?.trim()) return "默认 / default"
        if (source === "adapter-default") return R.withBotDefault(value.trim())
        return R.withSource(value.trim(), source)
      }
      const routeSource = roomTeamAnswers
        ? routing.characterTeamSource
        : routing.squadId
          ? routing.squadSource
          : routing.workflowId
            ? routing.workflowSource
            : routing.characterId
              ? routing.characterSource
              : routing.respondViaAdapterId
                ? routing.respondViaSource
                : effectiveConfig.target.source
      const behaviourPreset = imModePresetFor({
        autonomy: effectiveConfig.autonomy.effective,
        engagement: effectiveConfig.engagement.effective,
      })
      const enabledRules = (adapterRow.dispatchRules ?? [])
        .filter((rule) => rule.enabled !== false)
        .map((rule, index) => R.renderDispatchRuleSummary(rule, index + 1))
      const statusView: R.StatusView = {
        // The named preset the resolved axes add up to. A `delegate`
        // conversation mirrors to `mode: "auto"`, so reporting the mirror
        // alone told the operator the bot answers in the thread when it
        // actually runs in the background. When the axes match no preset
        // (a `confirm` or `autopilot` autonomy), name them instead of
        // printing a bare "custom" nobody can act on.
        behaviour:
          behaviourPreset === IM_MODE_CUSTOM
            ? `${IM_MODE_CUSTOM} (${effectiveConfig.autonomy.effective} / ${effectiveConfig.engagement.effective})`
            : behaviourPreset,
        mode: override?.mode ?? resolved.mode,
        model:
          targetManaged ??
          modelBinding(effectiveConfig.model.effective, effectiveConfig.model.source),
        provider:
          targetManaged ??
          modelBinding(effectiveConfig.provider.effective, effectiveConfig.provider.source),
        character: override?.characterDisabled
          ? "已关闭 / none"
          : character?.name
            ? R.withSource(character.name, routing.characterSource)
            : "默认 / default",
        reasoning:
          override?.reasoningOverride ??
          botDefault(adapterRow.defaultReasoning) ??
          "默认 / default",
        approvalMode: override?.approvalMode ?? "prompt",
        team: routing.squadId
          ? routing.squadSource === "instance-default"
            ? R.withBotDefault(routing.squadId)
            : routing.squadSource === "rule" || routing.squadSource === "assignment"
              ? R.withSource(routing.squadId, routing.squadSource)
              : routing.squadId
          : override?.squadDisabled
            ? "已关闭 / off"
            : "无 / none",
        characterTeam: routing.characterTeamId
          ? roomTeamAnswers
            ? R.withSource(characterTeamName ?? routing.characterTeamId, "override")
            : `${characterTeamName ?? routing.characterTeamId}（一对一聊天不适用 / not in a one-to-one chat）`
          : "无 / none",
        workflow: routing.workflowId
          ? R.withSource(routing.workflowId, routing.workflowSource)
          : override?.workflowDisabled
            ? "已关闭 / off"
            : "无 / none",
        routeSource: R.sourceLabel(routeSource),
        matchedRule: ruleHit
          ? ruleHit.rule.name?.trim()
            ? `${ruleHit.rule.name.trim()} (${ruleHit.rule.id})`
            : ruleHit.rule.id
          : "无 / none",
        responseAdapter: routing.respondViaAdapterId
          ? R.withSource(routing.respondViaAdapterId, routing.respondViaSource)
          : `${event.adapterId}（接收 Adapter / receiving adapter）`,
        enabledRules,
        sessionTitle: active?.title ?? "无 / none",
        sessionIdPrefix: active ? idPrefix(active.id) : "—",
        assignee: R.renderAssignee(override?.assignee),
      }
      const sessionContext = active
        ? personalSinkHost.sessionPersonalSinkContext(active.id)
        : personalSinkHost.explicitHostPersonalSinkContext("background-service")
      // Character, team and rule names are Host configuration labels, not run output
      // (ADR-0243 2C-1 residual: a name a marked run wrote into configuration).
      const statusContext = sessionContext
      // A vendor may draw the view natively; elsewhere it is the bilingual text.
      await reply(
        vendor?.commands?.renderStatus
          ? [await vendor.commands.renderStatus(statusView)]
          : R.renderStatus(statusView),
        "applied",
        undefined,
        statusContext
      )
      return true
    }

    case "sessions": {
      if (arg.trim().toLowerCase() === "all") {
        if (!isPrivateDm) {
          await replyFixed(R.denyCrossChannelRequiresPrivate(), "denied", {
            reason: "not_private",
          })
          return true
        }
        if (!(await verifyHostOwner(event))) {
          await replyFixed(R.denyCrossChannelRequiresHostOwner(), "denied", {
            reason: "host_owner_required",
          })
          return true
        }
        const entries = await listContinuableSessions(10)
        crossChannelSnapshots.set(crossChannelSnapshotKey(event), {
          capturedAt: at,
          items: entries.map((entry) => ({
            sessionId: entry.session.id,
            originKind: entry.originKind,
            originLabel: entry.originLabel,
            ...(entry.continuityState ? { continuityState: entry.continuityState } : {}),
          })),
        })
        const activeId = active?.id
        await reply(
          R.renderCrossChannelSessions(
            entries.map((entry) => ({
              title: entry.session.title,
              idPrefix: idPrefix(entry.session.id),
              originLabel: entry.originLabel,
              continuityState: entry.continuityState,
              active: entry.session.id === activeId,
            }))
          ),
          "applied",
          { scope: "all", count: entries.length },
          entries.reduce<personalSinkHost.PersonalSinkContext>(
            (context, entry) =>
              personalSinkHost.mergePersonalSinkContexts(
                context,
                personalSinkHost.sessionPersonalSinkContext(entry.session.id)
              ),
            personalSinkHost.explicitHostPersonalSinkContext("fixed-notice")
          )
        )
        return true
      }
      const sessions = await listSessions(event.conversationKey)
      const activeId = active?.id
      await reply(
        R.renderSessions(
          sessions.map((s) => ({
            title: s.title,
            idPrefix: idPrefix(s.id),
            active: s.id === activeId,
          })),
          chatSessions ? "chat" : "conversation"
        ),
        "applied",
        undefined,
        sessions.reduce<personalSinkHost.PersonalSinkContext>(
          (context, session) =>
            personalSinkHost.mergePersonalSinkContexts(
              context,
              personalSinkHost.sessionPersonalSinkContext(session.id)
            ),
          personalSinkHost.explicitHostPersonalSinkContext("fixed-notice")
        )
      )
      return true
    }

    case "dir": {
      const summary = active?.workingDir
        ? active.workingDir
        : "此会话未绑定本机目录 / no host directory bound to this conversation"
      await reply(
        R.renderDir(summary),
        "applied",
        undefined,
        active
          ? personalSinkHost.sessionPersonalSinkContext(active.id)
          : personalSinkHost.explicitHostPersonalSinkContext("fixed-notice")
      )
      return true
    }

    case "new": {
      // A top-level /new is itself a thread root, so create its session just
      // like an in-thread /new. The next top-level message gets its own key;
      // only replies inside this command's thread continue the new session.
      const prior = active
      const created = await createSession(event, resolved.characterId)
      active = created
      await patchOverride(event.conversationKey, { activeSessionId: created.id }, created.id)
      // The conversation's session rotated — drop any "allow for session" tool
      // bypasses granted on the session we rotated away from, per the
      // approval-registry contract (a grant must not outlive its rotation).
      if (prior && prior.id !== created.id) clearSessionBypass(prior.id)
      await reply(
        R.confirmNewSession(created.title, idPrefix(created.id), privateThread),
        "applied",
        { sessionId: created.id },
        personalSinkHost.sessionPersonalSinkContext(created.id)
      )
      return true
    }

    case "switch": {
      if (!arg) {
        await replyFixed(R.renderUsage("switch"), "applied")
        return true
      }
      const sessions = await listSessions(event.conversationKey)
      const target =
        sessions.find((s) => s.id === arg || s.id.startsWith(arg)) ??
        sessions.find((s) => s.title.toLowerCase().includes(arg.toLowerCase()))
      if (!target) {
        await replyFixed(R.renderUsage("switch"), "applied")
        return true
      }
      // Preserve the session's origin key while refreshing its delivery and
      // private-chat metadata. The current thread's override selects it on
      // subsequent turns, including sessions created under the legacy base key.
      if (chatSessions) await refreshSession(target, event)
      await patchOverride(event.conversationKey, { activeSessionId: target.id }, target.id)
      // Session rotation — same bypass-drop contract as `/new` above.
      if (active && active.id !== target.id) clearSessionBypass(active.id)
      active = target
      await reply(
        R.confirmSwitched(target.title, idPrefix(target.id), privateThread),
        "applied",
        undefined,
        personalSinkHost.sessionPersonalSinkContext(target.id)
      )
      return true
    }

    case "resume": {
      if (!arg) {
        await replyFixed(R.renderUsage("resume"), "applied")
        return true
      }
      const explicitIndexMatch = /^#(\d+)$/.exec(arg.trim())
      // Moved here by an earlier try that left something behind elsewhere.
      let unfinished: ChatSession | undefined
      if (!explicitIndexMatch) {
        const sessions = await listSessions(event.conversationKey)
        const sameChatTarget =
          sessions.find((s) => s.id === arg || s.id.startsWith(arg)) ??
          sessions.find((s) => s.title.toLowerCase().includes(arg.toLowerCase()))
        if (
          sameChatTarget &&
          isPrivateDm &&
          (await verifyHostOwner(event)) &&
          (await (deps.hasUnmovedContinuity ?? hasUnmovedContinuity)(event, sameChatTarget))
        )
          unfinished = sameChatTarget
        if (sameChatTarget && !unfinished) {
          if (chatSessions) await refreshSession(sameChatTarget, event)
          await patchOverride(
            event.conversationKey,
            { activeSessionId: sameChatTarget.id },
            sameChatTarget.id
          )
          if (active && active.id !== sameChatTarget.id) clearSessionBypass(active.id)
          active = sameChatTarget
          await reply(
            R.confirmSwitched(sameChatTarget.title, idPrefix(sameChatTarget.id), privateThread),
            "applied",
            undefined,
            personalSinkHost.sessionPersonalSinkContext(sameChatTarget.id)
          )
          return true
        }
      }

      // Cross-channel continuation (`/resume #1` or cross-channel/Desktop session id).
      if (!isPrivateDm) {
        await replyFixed(R.denyCrossChannelRequiresPrivate(), "denied", {
          reason: "not_private",
        })
        return true
      }
      if (!(await verifyHostOwner(event))) {
        await replyFixed(R.denyCrossChannelRequiresHostOwner(), "denied", {
          reason: "host_owner_required",
        })
        return true
      }

      const entries = await listContinuableSessions(20)
      const numericMatch = /^#?(\d+)$/.exec(arg.trim())
      let matchedEntry: (typeof entries)[number] | undefined
      if (unfinished) {
        const { id } = unfinished
        matchedEntry = entries.find((e) => e.session.id === id) ?? {
          session: unfinished,
          originKind: "im",
          originLabel: event.platform,
        }
      } else if (numericMatch) {
        const index = Number(numericMatch[1]) - 1
        const snapKey = crossChannelSnapshotKey(event)
        const snap = crossChannelSnapshots.get(snapKey)
        if (!snap || at - snap.capturedAt > CROSS_CHANNEL_SNAPSHOT_TTL_MS) {
          // W05: Never resolve a numeric index against a live reordered list
          // once the `/sessions all` snapshot has expired or is absent.
          if (snap) crossChannelSnapshots.delete(snapKey)
          await replyFixed(R.renderResumeSnapshotExpired(arg.trim()), "denied", {
            reason: "snapshot_expired",
          })
          return true
        }
        // Pin `#N` to the exact sessionId shown by `/sessions all` even if
        // other sessions received activity and reordered the live list.
        const slot = snap.items[index]
        if (slot) {
          matchedEntry = entries.find((e) => e.session.id === slot.sessionId)
          if (!matchedEntry) {
            const stored = await getDb()
              .sessions.get(slot.sessionId)
              .catch(() => undefined)
            if (stored && !stored.agentTurnOwner && stored.archivedAt == null) {
              matchedEntry = {
                session: stored,
                originKind: slot.originKind,
                originLabel: slot.originLabel,
                ...(slot.continuityState ? { continuityState: slot.continuityState } : {}),
              }
            }
          }
        }
      } else {
        matchedEntry =
          entries.find((e) => e.session.id === arg || e.session.id.startsWith(arg)) ??
          entries.find((e) => e.session.title.toLowerCase().includes(arg.toLowerCase()))
      }
      if (!matchedEntry) {
        await replyFixed(R.renderResumeNotFound(arg), "applied")
        return true
      }

      let rebound: ChatSession
      try {
        rebound = await rebindCrossChannelSession(event, matchedEntry.session)
      } catch (err) {
        // A conversation in a lightweight SSH workspace stays on the desktop
        // that holds its connection; a channel needs Cognia Host on that machine.
        if (!(err instanceof SshWorkspaceChannelRefusal)) throw err
        await replyFixed(R.denyResumeSshWorkspace(matchedEntry.session.title), "denied", {
          reason: err.code,
          sessionId: matchedEntry.session.id,
        })
        return true
      }
      const migrateContinuity =
        deps.migrateCrossChannelContinuity ??
        ((ev: NormalizedInboundEvent, sess: ChatSession) =>
          migrateSessionContinuityToPrivateDm(ev, sess, { enqueue }))
      let continuity: CrossChannelContinuityMigrationResult = {
        migratedRunIds: [],
        retargetedGoalDriverCount: 0,
        migratedApprovalCount: 0,
        failedApprovalCount: 0,
      }
      let continuityError: string | undefined
      try {
        continuity = await migrateContinuity(event, rebound)
      } catch (err) {
        continuityError = err instanceof Error ? err.message : String(err)
        await audit({
          adapterId: event.adapterId,
          kind: "adapter.error",
          at,
          conversationKey: event.conversationKey,
          reason: "cross_channel_continuity_migration_failed",
          message: continuityError,
          fields: { sessionId: rebound.id },
        })
      }
      await patchOverride(event.conversationKey, { activeSessionId: rebound.id }, rebound.id)
      if (active && active.id !== rebound.id) clearSessionBypass(active.id)
      active = rebound
      const failedApprovalCount = continuity.failedApprovalCount ?? 0
      const continuityDegraded = Boolean(continuityError) || failedApprovalCount > 0
      await audit({
        adapterId: event.adapterId,
        kind: "session.cross_channel_resumed",
        at,
        conversationKey: event.conversationKey,
        fields: {
          sessionId: rebound.id,
          originLabel: matchedEntry.originLabel,
          migratedRunCount: continuity.migratedRunIds.length,
          retargetedGoalDriverCount: continuity.retargetedGoalDriverCount,
          migratedApprovalCount: continuity.migratedApprovalCount,
          ...(failedApprovalCount > 0 ? { failedApprovalCount } : {}),
          ...(continuityDegraded ? { continuityDegraded: true } : {}),
        },
      })
      const continuityWarning = continuityError
        ? "部分运行状态或审批卡迁移失败，请重新发送 /resume 重试或在桌面端查看 / Active run or approval card migration partially failed; re-run /resume or check Desktop."
        : failedApprovalCount > 0
          ? `有 ${failedApprovalCount} 张待审批卡片未能补发到此私聊，请重新发送 /resume 重试或在桌面端处理 / ${failedApprovalCount} pending approval card(s) failed to re-send here; re-run /resume or review on Desktop.`
          : undefined
      await reply(
        R.confirmCrossChannelResumed(
          rebound.title,
          idPrefix(rebound.id),
          matchedEntry.originLabel,
          matchedEntry.continuityState,
          continuityWarning
        ),
        "applied",
        {
          sessionId: rebound.id,
          originLabel: matchedEntry.originLabel,
          ...(continuityDegraded ? { continuityDegraded: true } : {}),
        },
        personalSinkHost.sessionPersonalSinkContext(rebound.id)
      )
      return true
    }

    case "model": {
      if (!arg) {
        await replyFixed(R.renderUsage("model"), "applied")
        return true
      }
      // Accept `provider/model` or a bare model id. The MODEL is trusted —
      // the catalog's model list is a quick-add subset, not exhaustive, and
      // custom/self-hosted model ids are common.
      //
      // The provider check runs BEFORE deciding to split, not after. Splitting
      // first and validating the prefix afterwards is what made
      // `/model anthropic/claude-sonnet-4` on an OpenRouter-bound channel
      // silently repoint the whole channel at a different provider: `anthropic`
      // passes the known-provider check, so no error surfaced. Gateway-style
      // ids are exactly this shape, and on a connector channel a silent
      // misroute costs money in a currency nobody notices for a week.
      const settings = await (deps.loadAppSettings ?? getSettings)()
      const isKnown = (provider: string) =>
        isBuiltInProviderId(provider) ||
        settings.customProviders?.some((custom) => custom.id === provider) === true ||
        getProviderDefinition(provider) !== undefined
      const current = override?.providerOverride ?? adapterRow.defaultProvider
      const isRouted = isRoutingPlaceholderModel(arg, settings.modelMappings)
      // The channel's provider if it offers the model, else another that does.
      const offering = isRouted
        ? undefined
        : findProviderOffering(arg, [current, settings.defaultProvider], settings)
      // Both halves are written: a provider set earlier belongs to the earlier model.
      const setModel = async (model: string, provider: string | undefined) => {
        await persist({ providerOverride: provider, modelOverride: model })
        await reply(R.confirmModel(model, provider), "applied")
        return true
      }
      const slash = arg.indexOf("/")
      const prefix = slash > 0 ? arg.slice(0, slash) : undefined
      const prefixIsProvider = prefix !== undefined && isKnown(prefix)
      // `provider:model` is the unambiguous form, the one the ambiguity message
      // below recommends: gateway ids are `vendor/model`, never `vendor:model`.
      // A plugin's provider id holds a colon itself (`<plugin>:<provider>`), and
      // a model id may (`llama3:8b`), so the first known prefix is the provider.
      const colons = [...arg.matchAll(/:/g)].map((match) => match.index).filter((at) => at > 0)
      const knownColon = colons.find((at) => isKnown(arg.slice(0, at)))
      if (!prefixIsProvider && knownColon === undefined && offering) return setModel(arg, offering)
      if (colons.length > 0 && !prefixIsProvider) {
        const colon = knownColon ?? colons[0]
        const explicitProvider = arg.slice(0, colon)
        const explicitModel = arg.slice(colon + 1)
        if (!explicitModel) {
          await replyFixed(R.renderUsage("model"), "applied")
          return true
        }
        if (!isKnown(explicitProvider)) {
          await reply(R.denyUnknownProvider(explicitProvider), "denied", {
            reason: "unknown_provider",
            provider: explicitProvider,
          })
          return true
        }
        return setModel(explicitModel, explicitProvider)
      }

      // An unknown prefix is not a provider — the whole argument is a model id
      // (`openai/gpt-oss-120b` on an OpenRouter channel). Unchanged behaviour.
      const provider = prefixIsProvider ? prefix : undefined
      const model = prefixIsProvider ? arg.slice(slash + 1) : arg

      if (prefix && !prefixIsProvider && slash > 0) {
        // Historical shape: `<unknown>/<rest>` was rejected as an unknown
        // provider. Keep that, so a genuine typo still surfaces rather than
        // silently persisting as a model id.
        await reply(R.denyUnknownProvider(prefix), "denied", {
          reason: "unknown_provider",
          provider: prefix,
        })
        return true
      }

      if (provider) {
        if (current && current !== provider) {
          // Two readings, both plausible, and guessing wrong is expensive.
          await reply(R.denyAmbiguousModelArg(arg, provider, model, current), "denied", {
            reason: "ambiguous_model_arg",
            provider,
            currentProvider: current,
          })
          return true
        }
      }
      if (!model) {
        await replyFixed(R.renderUsage("model"), "applied")
        return true
      }
      // An id nobody lists stays on the channel's provider, which the reply names.
      return setModel(model, provider ?? (isRouted ? undefined : override?.providerOverride))
    }

    case "mode": {
      const v = arg.toLowerCase()
      if (v === "yolo" || v === "prompt") {
        // `approvalMode` was a second permission model saying what the
        // Authority axis already says. Write the axis and mirror the legacy
        // field, so a client that predates the axis keeps reading the same
        // answer and the two cannot drift while both exist.
        await persist({ authority: authorityFromApprovalMode(v), approvalMode: v })
        await replyFixed(R.confirmApprovalMode(v), "applied")
        return true
      }
      const preset = (IM_MODE_PRESET_IDS as readonly string[]).includes(v)
        ? (v as ImModePresetId)
        : LEGACY_MODE_ALIASES[v as ConnectorMode]
      if (preset) {
        // Bound teams/workflows always run in the background, so inline
        // `assistant` is refused until unbound; `delegate` works on every
        // target including `direct` single-agent conversations.
        const targetKind = resolveImEffectiveConfig({
          adapter: adapterRow,
          override: override ?? null,
          rule: matchDispatchRule(adapterRow.dispatchRules, event),
          system: resolved,
          scope: event.channel.kind,
        }).target.effective.kind
        const unavailableReason = imModePresetUnavailableReason(preset, targetKind)
        if (unavailableReason !== null && targetKind !== "direct") {
          await replyFixed(R.denyAssistantWithTarget(targetKind), "denied", {
            reason: unavailableReason,
            preset,
          })
          return true
        }
        // Explicit mode edit: drop the assignment marker so a later unassign
        // does not undo the operator's choice (slice 1A). The preset patch
        // writes the axes AND the legacy mirror, so nothing stale survives:
        // `imModePresetPatch` clears `engagement` explicitly for the presets
        // that leave it derived, which is what keeps a conversation from
        // staying in the background under a preset that answers inline.
        await persist({
          ...imModePresetPatch(preset),
          ...ASSIGNMENT_ROUTING_MARKER_CLEAR,
        })
        if (preset === "silent" || preset === "draft") {
          abortConversationRunControllers(event.conversationKey, `conversation_mode_${preset}`)
        }
        await replyFixed(R.confirmMode(preset), "applied")
        return true
      }
      await replyFixed(R.renderUsage("mode"), "applied")
      return true
    }

    case "reasoning": {
      const v = arg.toLowerCase()
      if (!REASONING_LEVELS.has(v)) {
        await replyFixed(R.renderUsage("reasoning"), "applied")
        return true
      }
      await persist({ reasoningOverride: v as ConversationOverrideRow["reasoningOverride"] })
      await replyFixed(R.confirmReasoning(v), "applied")
      return true
    }

    case "character": {
      if (!arg) {
        await replyFixed(R.renderUsage("character"), "applied")
        return true
      }
      const normalized = arg.toLowerCase()
      if (normalized === "off" || normalized === "none") {
        await persist({
          characterId: undefined,
          characterDisabled: true,
          ...ASSIGNMENT_ROUTING_MARKER_CLEAR,
        })
        await replyFixed(R.confirmCharacterDisabled(), "applied")
        return true
      }
      if (normalized === "inherit") {
        await persist({
          characterId: undefined,
          characterDisabled: undefined,
          ...ASSIGNMENT_ROUTING_MARKER_CLEAR,
        })
        await replyFixed(R.confirmCharacterInherited(), "applied")
        return true
      }
      const byId = await getCharacterById(arg).catch(() => undefined)
      let match = byId
      if (!match) {
        const all = await listAllCharacters().catch(() => [])
        match = all.find((c) => c.name.toLowerCase() === arg.toLowerCase())
      }
      if (!match) {
        await replyFixed(R.renderUsage("character"), "applied")
        return true
      }
      // Explicit `/character <name>` switch must take effect over any
      // earlier Squad, Workflow, or CharacterTeam binding (or bot defaults).
      // Explicit routing edit also drops the assignment ↔ routing marker so
      // unassign no longer restores the pre-assignment routing (slice 1A).
      await persist({
        characterId: match.id,
        characterDisabled: undefined,
        squadId: undefined,
        squadDisabled: true,
        workflowId: undefined,
        workflowDisabled: true,
        characterTeamId: undefined,
        ...ASSIGNMENT_ROUTING_MARKER_CLEAR,
      })
      await reply(
        R.confirmCharacter(match.name),
        "applied",
        undefined,
        personalSinkHost.explicitHostPersonalSinkContext("background-service")
      )
      return true
    }

    case "team": {
      if (!arg || arg.toLowerCase() === "off") {
        // `squadDisabled` is the explicit sentinel: with a bot-level
        // `defaultTeamId` in play, merely clearing `squadId` would silently
        // fall back to the bot default instead of turning Squads off.
        await persist({
          squadId: undefined,
          squadDisabled: true,
          ...ASSIGNMENT_ROUTING_MARKER_CLEAR,
        })
        await reply(
          adapterRow.defaultTeamId?.trim() ? R.confirmTeamDisabled() : R.confirmTeamCleared(),
          "applied"
        )
        return true
      }
      const team = await resolveTeam(arg)
      if (!team) {
        await replyFixed(R.renderUsage("team"), "applied")
        return true
      }
      await persist({
        squadId: team.id,
        squadDisabled: undefined,
        workflowId: undefined,
        workflowDisabled: true,
        characterTeamId: undefined,
        ...ASSIGNMENT_ROUTING_MARKER_CLEAR,
      })
      await reply(
        R.confirmTeam(team.name),
        "applied",
        undefined,
        personalSinkHost.explicitHostPersonalSinkContext("background-service")
      )
      return true
    }

    case "workflow": {
      if (!arg || arg.toLowerCase() === "off") {
        // `workflowDisabled` is a ROUTING_SNAPSHOT_KEYS member, so writing it
        // without clearing the assignment marker meant a later unassign ran
        // `restoreRouting` and silently reinstated the pre-assignment value —
        // undoing the operator. Every sibling arm already spreads this; this
        // one was the only omission.
        await persist({
          workflowId: undefined,
          workflowDisabled: true,
          ...ASSIGNMENT_ROUTING_MARKER_CLEAR,
        })
        await replyFixed(R.confirmWorkflowCleared(), "applied")
        return true
      }
      const res = await resolveWorkflow(arg)
      if (!res.ok) {
        if (res.reason === "ambiguous") {
          await reply(
            R.renderWorkflowAmbiguous(res.candidates),
            "applied",
            undefined,
            personalSinkHost.explicitHostPersonalSinkContext("background-service")
          )
          return true
        }
        await replyFixed(R.renderUsage("workflow"), "applied")
        return true
      }
      if (!(await isWorkflowExecutable(res.workflowId))) {
        await reply(
          R.denyWorkflowNotDeployed(res.name),
          "denied",
          {
            reason: "workflow_not_deployed",
            workflowId: res.workflowId,
          },
          personalSinkHost.explicitHostPersonalSinkContext("background-service")
        )
        return true
      }
      await persist({
        workflowId: res.workflowId,
        workflowDisabled: undefined,
        squadId: undefined,
        squadDisabled: true,
        characterTeamId: undefined,
        ...ASSIGNMENT_ROUTING_MARKER_CLEAR,
      })
      await reply(
        R.confirmWorkflow(res.name),
        "applied",
        undefined,
        personalSinkHost.explicitHostPersonalSinkContext("background-service")
      )
      return true
    }

    case "goal": {
      // `/goal` has its own subcommand grammar + a headless driver, so it lives
      // in `commands/goal.ts`. It shares this scope's `reply` (confirmation +
      // audit) and `ensureSession` (the IM-bound session the guard checks).
      const handleGoal = deps.handleGoal ?? handleGoalCommand
      await handleGoal({
        event,
        arg,
        ensureSession,
        reply: (content, kind) =>
          reply(
            content,
            kind,
            undefined,
            active
              ? personalSinkHost.sessionPersonalSinkContext(active.id)
              : personalSinkHost.explicitHostPersonalSinkContext("fixed-notice")
          ),
      })
      return true
    }

    case "delegate": {
      const handleDelegate = deps.handleDelegate ?? handleDelegateCommand
      await handleDelegate({
        event,
        arg,
        reply: replyFixed,
        deps: {
          operatorIds: Array.isArray(adapterRow.settings.runOperatorUserIds)
            ? adapterRow.settings.runOperatorUserIds.filter(
                (value): value is string => typeof value === "string"
              )
            : [],
        },
      })
      return true
    }

    case "auth": {
      // The link is the sender's own, in their own direct chat (`commands/auth.ts`).
      await handleAuthCommand({ event, arg, adapterRow, reply: replyFixed })
      return true
    }

    case "handoff": {
      // Lives in `commands/handoff.ts` for the same reason `/goal` does: a
      // subcommand grammar plus a durable side effect is more than a `case`.
      const handleHandoff = deps.handleHandoff ?? handleHandoffCommand
      await handleHandoff({
        event,
        arg,
        // Acknowledgements contain fixed copy and the person's typed assignee;
        // the generated brief has its own exact-run delivery gate in handoff.ts.
        reply: (content, kind, extra) =>
          reply(
            content,
            kind,
            extra,
            personalSinkHost.explicitHostPersonalSinkContext("typed-send")
          ),
        deps: {
          operatorIds: Array.isArray(adapterRow.settings.runOperatorUserIds)
            ? adapterRow.settings.runOperatorUserIds.filter(
                (value): value is string => typeof value === "string"
              )
            : [],
        },
      })
      return true
    }

    case "tasks":
    case "schedule": {
      await handleScheduleCommand({
        name,
        arg,
        event,
        characterId: override?.characterId ?? resolved.characterId,
        ...(active ? { session: active } : {}),
        reply,
        scheduler: deps.scheduler,
        renderTasks: vendor?.commands?.renderTasks,
        renderScheduleCreated: vendor?.commands?.renderScheduleCreated,
      })
      return true
    }

    case "agent": {
      const action = arg.trim().toLowerCase()
      const getStatus =
        deps.getAgentTopicStatus ??
        ((conversationKey: string) =>
          loadAgentTopicStatus(conversationKey, adapterRow, override, at))
      const status = await getStatus(event.conversationKey)

      if (action === "status") {
        await reply(R.renderAgentTopicStatus(status), "applied")
        return true
      }

      if (action === "off") {
        const isActivator =
          status.activatedBy === event.sender.id || status.activatedBy === event.sender.remoteUserId
        if (!isActivator && !isCommandAllowed(event, policy)) {
          await replyFixed(R.renderDenied(), "denied", { reason: "agent_off_not_authorized" })
          return true
        }
        await (deps.closeAgentTopic ?? closeConnectorConversation)(event.conversationKey, {
          now: at,
        })
        await replyFixed(R.confirmAgentOff(), "applied")
        return true
      }

      if (action === "verify") {
        if (!isCommandAllowed(event, policy)) {
          await replyFixed(R.renderDenied(), "denied", { reason: "agent_verify_not_authorized" })
          return true
        }
        if (vendor?.conversations?.deliveryProbe?.(event) !== true) {
          await replyFixed(R.renderUsage("agent"), "denied", {
            reason: "probe_requires_lark_group",
          })
          return true
        }
        const expiresAt = at + 10 * 60 * 1000
        await (deps.updateAdapter ?? updateAdapterInstance)(adapterRow.id, {
          deliveryReadiness: "mentions_only",
          settings: {
            ...adapterRow.settings,
            unmentionedDeliveryProbe: {
              consoleConfirmed: true,
              startedAt: at,
              expiresAt,
            },
          },
        })
        await replyFixed(R.confirmAgentProbeStarted(), "applied", { expiresAt })
        return true
      }

      await replyFixed(R.renderUsage("agent"), "applied")
      return true
    }
  }

  // Exhaustive — every ControlCommandName is handled above.
  return assertNever(name)
}

function assertNever(x: never): never {
  throw new Error(`unhandled control command: ${String(x)}`)
}
