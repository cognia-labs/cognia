import type { DispatchRuleHit, RoutingSource } from "@/lib/connectors/dispatch-rules"
import { resolveEffectiveRouting } from "@/lib/connectors/dispatch-rules"
import { resolveImHostCapabilities } from "@/lib/connectors/permission-resolve"
import { resolveRequireHitlForWrites } from "@/lib/skills/built-in/channel-ceiling"
import { projectStoredMode, type ImTargetKind } from "@/lib/connectors/composition/mode-projection"
import { isExternalAgentProviderId } from "@/lib/ai/agent/external/session/session-models"
import type { ResolvedBinding } from "@/lib/connectors/policy-resolve"
import type { AdapterInstanceRow, ConversationOverrideRow } from "@/lib/db/connector-types"
import type {
  AgentAuthority,
  AutonomyLevel,
  EngagementMode,
} from "@cognia/agent-config-types/agent-composition"
import type { EffectiveValue } from "@/lib/config/effective-value"
import type {
  ActiveRunDispatchMode,
  ConnectorMode,
  InboundActivationPolicy,
} from "@cognia/plugin-contract/types/connectors/policy"
import type { ChannelKind } from "@cognia/plugin-contract/types/connectors/event"

export type ImConfigSource =
  | "conversation-override"
  /**
   * The value lives on the conversation override row but was written by an
   * assignment (`setAssignee`, slice 1A) rather than an explicit routing edit.
   */
  | "assignment"
  /**
   * The value was forced by an SLA escalation step rather than chosen. Without
   * this label the ladder silently rewriting a conversation's mode is
   * indistinguishable from an operator edit in every UI.
   */
  | "escalation"
  /**
   * The value came from the bound ChatSession. Real for provider/model: the
   * send path reads `session.model` between the conversation override and the
   * bot default, so omitting the layer here made `/status` report a model the
   * send would not use.
   */
  | "session"
  | "dispatch-rule"
  /**
   * The value came from the bound Character's `platformDefaults` — a
   * recommendation shipped with the persona rather than a bot-wide default.
   */
  | "character-default"
  | "adapter-default"
  | "system-default"
  | "target-managed"

/**
 * The IM specialisation of the shared layered-config shape. The generic lives
 * in `@/lib/config/effective-value` so the Bot control plane resolves its own
 * layers through the same type instead of a parallel one.
 */
export type EffectiveConfigValue<T> = EffectiveValue<T, ImConfigSource>

export type ImExecutionTarget =
  { kind: "direct" } | { kind: "team"; id: string } | { kind: "workflow"; id: string }

function sourceOf(source: RoutingSource): ImConfigSource {
  if (source === "override") return "conversation-override"
  if (source === "assignment") return "assignment"
  if (source === "rule") return "dispatch-rule"
  if (source === "instance-default") return "adapter-default"
  return "system-default"
}

/**
 * The highest level that names a model or a provider, which decides both. This
 * is the send path's rule (`resolveEffectiveBuiltInModelSelection`).
 */
export function decidingModelLevel<T extends { provider?: string; model?: string }>(
  levels: readonly T[]
): T | undefined {
  return levels.find(({ provider, model }) => provider?.trim() || model?.trim())
}

/**
 * Canonical, side-effect-free IM effective configuration facade. Runtime,
 * settings, `/status`, and control commands consume this projection so value
 * precedence and source labels cannot drift.
 */
export function resolveImEffectiveConfig(input: {
  adapter: AdapterInstanceRow
  override: ConversationOverrideRow | null
  rule: DispatchRuleHit | null
  system: {
    mode: ConnectorMode
    characterId?: string
    /**
     * Which layer produced `system.mode` (see `resolveBinding`). A mode the
     * character recommends outranks the bot's axis defaults as well as its
     * mode, so a caller that resolved a character must pass it.
     */
    modeSource?: ResolvedBinding["modeSource"]
  }
  /**
   * The conversation's active ChatSession, when the caller has one resolved.
   * Optional so every existing call site keeps today's behaviour; passing it
   * is what makes the reported provider/model match what `resolveSendOptions`
   * will actually send.
   */
  session?: { model?: string; providerOverride?: string }
  /** Auto is switched off, so a level that asks for it names no model. */
  autoIsOff?: boolean
  characterComputerUseEnabled?: boolean
  /**
   * The conversation's scope, when the caller knows it (the inbound event's
   * channel, the bound session's). A group's character team outranks the
   * Squad and the workflow only in a room (ADR-0177); an unknown
   * scope keeps the target routing would otherwise pick, and still reports
   * the team.
   */
  scope?: ChannelKind
  references?: {
    teamExists?: boolean
    workflowExecutable?: boolean
    characterExists?: boolean
  }
}) {
  const { adapter, override, rule, system, session, references } = input
  const routing = resolveEffectiveRouting(adapter, override, rule)
  // A room's members each answer directly, so a bound character team makes
  // the turn direct whatever Squad or workflow is also bound.
  const characterTeam: EffectiveConfigValue<string | undefined> = {
    requested: override?.characterTeamId,
    effective: routing.characterTeamId,
    source: routing.characterTeamId ? "conversation-override" : "system-default",
    ...(routing.characterTeamId && input.scope === "private"
      ? { blockedReason: "character_team_private_chat" }
      : {}),
  }
  const roomTeamAnswers =
    routing.characterTeamId !== undefined && input.scope !== undefined && input.scope !== "private"
  const effectiveCharacterId = override?.characterDisabled
    ? undefined
    : (routing.characterId ?? system.characterId)

  let target: EffectiveConfigValue<ImExecutionTarget>
  if (roomTeamAnswers) {
    target = {
      requested: { kind: "direct" },
      effective: { kind: "direct" },
      source: "conversation-override",
    }
  } else if (routing.squadId) {
    target = {
      requested: override?.squadId ? { kind: "team", id: override.squadId } : undefined,
      effective: { kind: "team", id: routing.squadId },
      source: sourceOf(routing.squadSource),
      ...(references?.teamExists === false ? { blockedReason: "team_reference_missing" } : {}),
    }
  } else if (routing.workflowId) {
    target = {
      requested: override?.workflowId ? { kind: "workflow", id: override.workflowId } : undefined,
      effective: { kind: "workflow", id: routing.workflowId },
      source: sourceOf(routing.workflowSource),
      ...(references?.workflowExecutable === false
        ? { blockedReason: "workflow_not_deployed" }
        : {}),
    }
  } else {
    target = {
      requested:
        override?.squadDisabled || override?.workflowDisabled ? { kind: "direct" } : undefined,
      effective: { kind: "direct" },
      source:
        override?.squadDisabled || override?.workflowDisabled
          ? "conversation-override"
          : "system-default",
    }
  }

  const character: EffectiveConfigValue<string | undefined> = {
    requested: override?.characterDisabled ? undefined : override?.characterId,
    effective: effectiveCharacterId,
    source: override?.characterDisabled
      ? "conversation-override"
      : routing.characterId
        ? sourceOf(routing.characterSource)
        : system.characterId
          ? "system-default"
          : "system-default",
    ...(effectiveCharacterId && references?.characterExists === false
      ? { blockedReason: "character_reference_missing" }
      : {}),
  }

  const targetManaged = target.effective.kind !== "direct"
  // The session layer is not decoration: `resolveSendOptions` reads
  // `session.model` between the conversation override and the bot default, so
  // a facade that skips it reports a model the send will not use.
  const sessionMarked = isExternalAgentProviderId(session?.providerOverride)
  const levels: { source: ImConfigSource; provider?: string; model?: string }[] = [
    {
      source: "conversation-override",
      provider: override?.providerOverride,
      model: override?.modelOverride,
    },
    ...(sessionMarked
      ? []
      : [
          {
            source: "session" as const,
            provider: session?.providerOverride,
            model: session?.model,
          },
        ]),
    {
      source: "adapter-default",
      provider: adapter.defaultProvider,
      model: adapter.defaultModel,
    },
  ]
  const level = decidingModelLevel(
    levels.map((entry) =>
      input.autoIsOff && entry.model?.trim().toLowerCase() === "auto"
        ? { ...entry, model: undefined }
        : entry
    )
  )
  const provider: EffectiveConfigValue<string | undefined> = {
    requested: override?.providerOverride,
    effective: targetManaged ? undefined : level?.provider,
    source: targetManaged ? "target-managed" : level?.provider ? level.source : "system-default",
    ...(targetManaged ? { blockedReason: "managed_by_target" } : {}),
  }
  const model: EffectiveConfigValue<string | undefined> = {
    requested: override?.modelOverride,
    effective: targetManaged ? undefined : level?.model,
    source: targetManaged ? "target-managed" : level?.model ? level.source : "system-default",
    ...(targetManaged ? { blockedReason: "managed_by_target" } : {}),
  }

  // Declared, not inferred: without a contextual type each `source:` ternary
  // widens from the `ImConfigSource` literals to plain `string`, which the
  // consumers (`conversation-override-dialog.tsx`) then cannot accept. `mode`
  // and `target` already avoid this by going through typed locals.
  const behavior: {
    inboundActivationPolicy: EffectiveConfigValue<InboundActivationPolicy>
    activeRunDispatchMode: EffectiveConfigValue<ActiveRunDispatchMode>
    activationTtlMs: EffectiveConfigValue<number | undefined>
  } = {
    inboundActivationPolicy: {
      requested: override?.inboundActivationPolicy,
      effective:
        override?.inboundActivationPolicy ?? adapter.inboundActivationPolicy ?? "mention_activates",
      source:
        override?.inboundActivationPolicy !== undefined
          ? "conversation-override"
          : adapter.inboundActivationPolicy !== undefined
            ? "adapter-default"
            : "system-default",
    },
    activeRunDispatchMode: {
      requested: override?.activeRunDispatchMode,
      effective: override?.activeRunDispatchMode ?? adapter.activeRunDispatchMode ?? "queue",
      source:
        override?.activeRunDispatchMode !== undefined
          ? "conversation-override"
          : adapter.activeRunDispatchMode !== undefined
            ? "adapter-default"
            : "system-default",
    },
    activationTtlMs: {
      requested: override?.activationTtlMs,
      effective: override?.activationTtlMs ?? adapter.activationTtlMs,
      source:
        override?.activationTtlMs !== undefined
          ? "conversation-override"
          : adapter.activationTtlMs !== undefined
            ? "adapter-default"
            : "system-default",
    },
  }

  // --- composed-mode axes (ADR-0117) ---------------------------------------
  // Derived from the axis fields when a row has them and from the legacy pair
  // otherwise, so no backfill is owed. `mode` below stays as the compat
  // mirror; these are what consumers should read.
  //
  // The conversation layer wins as a WHOLE, not field by field. A chat that
  // pinned `mode` and no axis MEANS the mode it pinned: mixing its mode with
  // the bot's axis default would let a bot-wide `defaultAutonomy: "act"`
  // outrank `/mode manual` — the conversation would read "manual" everywhere
  // while the bot kept answering. So a conversation-level `mode` suppresses the
  // adapter-level axis defaults, and `projectStoredMode` derives from that mode
  // instead. The character layer sits above the bot too, so the same holds for
  // the mode it recommends.
  const modeOutranksBot = override?.mode !== undefined || system.modeSource === "character-default"
  const autonomyLayer =
    override?.autonomy ?? (modeOutranksBot ? undefined : adapter.defaultAutonomy)
  const engagementLayer =
    override?.engagement ?? (modeOutranksBot ? undefined : adapter.defaultEngagement)
  // Authority's conversation-level spelling is `approvalMode`, not `mode` — a
  // chat switched to manual has said nothing about permissions — so it is the
  // one that suppresses the bot default here.
  const authorityLayer =
    override?.authority ??
    (override?.approvalMode !== undefined ? undefined : adapter.defaultAuthority)
  const projected = projectStoredMode({
    mode: override?.mode ?? system.mode,
    targetKind: target.effective.kind as ImTargetKind,
    autonomy: autonomyLayer,
    engagement: engagementLayer,
    approvalMode: override?.approvalMode,
    authority: authorityLayer,
  })

  const modeSource: ImConfigSource =
    override?.modeForcedBy === "escalation"
      ? "escalation"
      : override?.mode
        ? override.assignmentPreviousMode !== undefined
          ? "assignment"
          : "conversation-override"
        : (system.modeSource ?? "adapter-default")

  function axisSource(
    fromOverride: unknown,
    fromAdapter: unknown,
    fallback: ImConfigSource
  ): ImConfigSource {
    if (fromOverride !== undefined)
      return modeSource === "escalation" ? "escalation" : "conversation-override"
    if (fromAdapter !== undefined) return "adapter-default"
    return fallback
  }

  const autonomy: EffectiveConfigValue<AutonomyLevel> = {
    requested: override?.autonomy,
    effective: projected.autonomy,
    // An axis value that was never written derives from `mode`, so it inherits
    // `mode`'s provenance rather than claiming a default nobody chose.
    // `autonomyLayer`, not `adapter.defaultAutonomy`: a bot default the
    // conversation's own `mode` suppressed is not where this value came from.
    source: axisSource(override?.autonomy, autonomyLayer, modeSource),
  }
  const engagement: EffectiveConfigValue<EngagementMode> = {
    requested: override?.engagement,
    effective: projected.engagement,
    // Engagement follows the target when it is not explicitly set, so an
    // unset value is sourced where the target came from.
    source:
      override?.engagement !== undefined
        ? "conversation-override"
        : engagementLayer !== undefined
          ? "adapter-default"
          : projected.engagement === "human"
            ? modeSource
            : target.source,
  }
  const authority: EffectiveConfigValue<AgentAuthority | undefined> = {
    requested: override?.authority,
    effective: projected.authority,
    source: axisSource(
      override?.authority ?? override?.approvalMode,
      adapter.defaultAuthority,
      "system-default"
    ),
  }

  return {
    contentSafety: {
      injectionProtection: {
        effective: adapter.promptInjectionProtection !== false,
        source:
          adapter.promptInjectionProtection === undefined ? "system-default" : "adapter-default",
      },
    },
    routing,
    target,
    characterTeam,
    character,
    autonomy,
    engagement,
    authority,
    mode: {
      requested: override?.mode,
      effective: override?.mode ?? system.mode,
      // Kept as the compat mirror of `autonomy` + `engagement`. A human
      // assignment forces `mode = "manual"` and remembers the prior mode in
      // `assignmentPreviousMode` (slice 1A); an SLA step sets `modeForcedBy`.
      // Both are labelled so the chip can say who changed it.
      source: modeSource,
    } satisfies EffectiveConfigValue<ConnectorMode>,
    behavior: behavior,
    provider,
    model,
    permissions: {
      builtInSkillCeiling: {
        requested: override?.allowedBuiltInSkillIds,
        effective: {
          adapter: adapter.builtInSkillCeiling,
          conversation: override?.allowedBuiltInSkillIds,
        },
        source:
          override?.allowedBuiltInSkillIds !== undefined
            ? "conversation-override"
            : adapter.builtInSkillCeiling !== undefined
              ? "adapter-default"
              : "system-default",
      },
      hostCapabilities: resolveImHostCapabilities({
        adapter,
        override,
        characterComputerUseEnabled: input.characterComputerUseEnabled,
      }),
      requireHitlForWrites: {
        requested: override?.requireHitlForWrites,
        effective: resolveRequireHitlForWrites(adapter, override),
        source:
          override?.requireHitlForWrites !== undefined
            ? "conversation-override"
            : adapter.requireHitlForWrites !== undefined
              ? "adapter-default"
              : "system-default",
      } satisfies EffectiveConfigValue<boolean>,
    },
  }
}
