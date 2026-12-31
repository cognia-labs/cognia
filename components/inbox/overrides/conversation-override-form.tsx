"use client"

/**
 * Shared editor for `ConversationOverrideRow` fields (im-refactored-crayon).
 *
 * Mounted at two call sites:
 *   1. Settings → Connections → Conversations tab "Edit" button
 *   2. Inbox → conversation header gear icon
 *
 * Both paths use the same form so per-channel behaviour stays consistent
 * regardless of where the operator opened it.
 *
 * Save persists via `upsertByConversationKey` (creates a row if none
 * exists yet; bumps `updatedAt` otherwise). Delete-Override removes the
 * row entirely so the channel falls back to its adapter defaults.
 */

import { parsePositiveInt, parsePositiveInt as parseSlaMinutes } from "@/lib/utils/common-helpers"
import { useEffect, useMemo, useState } from "react"
import type { Character, Team } from "@cognia/agent-config-types"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { useLiveQuery } from "dexie-react-hooks"
import { InfoIcon, ScanTextIcon, ShieldAlertIcon, XIcon } from "lucide-react"
import { Surface } from "@/components/surface/surface"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import { Label } from "@/components/ui/label"
import { Input } from "@/components/ui/input"
import { Badge } from "@/components/ui/badge"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { ASSIGNMENT_ROUTING_MARKER_CLEAR } from "@/lib/db/conversation-overrides"
import { mutateConversationOverride } from "@/lib/connectors/inbox-writes"
import { parseConversationKey } from "@cognia/plugin-contract/types/connectors/event"
import type { EscalationPolicy } from "@cognia/plugin-contract/types/connectors/escalation"
import { EscalationPolicyEditor } from "./escalation-policy-editor"
import { UnavailableNotice } from "@/components/platform/unavailable-notice"
import { useConfirmDialog } from "@/components/shared/confirm-dialog"
import { ConversationTriggerOverride } from "./conversation-trigger-override"
import { MediaGrantEditor } from "./media-grant-editor"
import type { MediaModelGrant } from "@/lib/connectors/media-model-gate"
import { updateAdapterConfigSection, type AdapterInstancePatch } from "@/lib/db/adapter-instances"
import { getDb } from "@/lib/db/schema"
import { getConnectorConversationState } from "@/lib/db/connector-conversation-state"
import { connectorGroupLinks, type ConnectorGroupLinkCandidate } from "@/lib/connectors/group-links"
import type {
  AdapterInstanceRow,
  ConversationOverrideRow,
  GroupAutoSpeakPolicy,
  QQGroupLinkRecord,
} from "@/lib/db/connector-types"
import type {
  ActiveRunDispatchMode,
  ConnectorMode,
  InboundActivationPolicy,
  TriggerPolicy,
} from "@cognia/plugin-contract/types/connectors/policy"
import { structurallyEqual } from "@/lib/chat/share-unchanged-messages"
import { imModePresetFor, type ImModeSelection } from "@/lib/connectors/composition/im-mode-presets"
import {
  botBehaviourFrom,
  projectStoredMode,
  type ImTargetKind,
} from "@/lib/connectors/composition/mode-projection"
import { resolveBinding } from "@/lib/connectors/policy-resolve"
import { resolveRequireHitlForWrites } from "@/lib/skills/built-in/channel-ceiling"
import { useActiveDatabaseEpoch } from "@/hooks/db/use-active-database-epoch"
import { useAdapterHealth } from "@/hooks/connectors/use-adapter-health"
import { useAdapterInstance } from "@/hooks/connectors/use-adapter-instance"
import { useInboundRecoveryJobs } from "@/hooks/connectors/use-inbound-recovery-jobs"
import {
  deriveAdapterReadinessStatus,
  evaluateDelegationReadiness,
  loadDelegationMcpTables,
  type DelegationAdapterStatus,
  type DelegationCheckItem,
} from "@/lib/connectors/delegation-readiness"
import { useAgentTeamStore } from "@/stores/squads/agent-team-store/store"
import { ConversationBehaviorEditor } from "@/components/settings/connections/forms/conversation-behavior-editor"
import { QuietHoursAndMute } from "@/components/settings/connections/forms/quiet-hours-and-mute"
import { AdapterFormSections } from "@/components/settings/connections/forms/_shared/adapter-form-sections"
import {
  decidingModelLevel,
  resolveImEffectiveConfig,
  type ImConfigSource,
  type ImExecutionTarget,
} from "@/lib/connectors/effective-config"
import { EntityPicker } from "@/components/settings/connections/forms/_shared/entity-picker"
import { TeamPicker } from "@/components/settings/connections/forms/_shared/team-picker"
import { ModelField } from "@/components/shared/model-field"
import {
  useDerivedDefault,
  useProviderAvailabilityContext,
} from "@/hooks/ai/use-provider-availability"
import { resolveProviderAvailability } from "@/lib/ai/model-options"
import { useModelSelectionSettings } from "@/hooks/ai/use-model-settings"
import { resolveAppDefaultModel } from "@/lib/ai/app-default-model"
import { sameValue } from "@/lib/utils/stable-json"
import { listEnabledProviderIds } from "@cognia/provider-routing/provider-model-catalog"
import { MemberVoicesEditor, memberVoicesForTeam } from "./member-voices-editor"

type SkillAllowMode = "inherit" | "all" | "whitelist"

/**
 * The conversation's own word on confirming write skills. `inherit` leaves it
 * to the bot (then the secure default, confirm); `require` and `off` are
 * explicit, so a conversation can require confirmation on a bot that does not.
 */
type HitlMode = "inherit" | "require" | "off"

function deriveHitlMode(value: ConversationOverrideRow["requireHitlForWrites"]): HitlMode {
  if (value === undefined) return "inherit"
  return value ? "require" : "off"
}

function hitlValue(mode: HitlMode): ConversationOverrideRow["requireHitlForWrites"] {
  return mode === "inherit" ? undefined : mode === "require"
}

type OverrideFields = Partial<
  Omit<ConversationOverrideRow, "id" | "conversationKey" | "sessionId" | "createdAt" | "updatedAt">
>

/**
 * Settings that only mean something together. Changing one of a set writes the
 * whole set, so a row never ends up with half of one choice and half of another.
 */
const FIELD_SETS: readonly (readonly (keyof OverrideFields)[])[] = [
  ["mode", "autonomy", "engagement"],
  ["characterId", "characterDisabled"],
  ["squadId", "squadDisabled", "workflowId", "workflowDisabled"],
  ["characterTeamId", "memberBotAdapterIds"],
  ["providerOverride", "modelOverride"],
]

const ROUTING_FIELDS = [...FIELD_SETS[0], ...FIELD_SETS[1], ...FIELD_SETS[2]]

/** The settings of `now` that differ from `saved`, each with the rest of its set. */
function editedFields(saved: OverrideFields, now: OverrideFields): OverrideFields {
  const edited: OverrideFields = {}
  for (const field of Object.keys(now) as (keyof OverrideFields)[]) {
    if (sameValue(saved[field], now[field])) continue
    for (const member of FIELD_SETS.find((set) => set.includes(field)) ?? [field]) {
      Object.assign(edited, { [member]: now[member] })
    }
  }
  return edited
}

interface QuietHoursDraft {
  enabled: boolean
  from: string
  to: string
  tz: string
}

/** `defaultMode` and the axes beside it are one line of its own: which preset it was, and becomes. */
const PROMOTION_BEHAVIOUR_FIELDS = ["defaultMode", "defaultAutonomy", "defaultEngagement"] as const

const PROMOTION_FIELD_LABELS = {
  inboundActivationPolicy: "activationPolicy",
  activeRunDispatchMode: "dispatchMode",
  activationTtlMs: "activationTtl",
  defaultCharacterId: "character",
  defaultTeamId: "team",
  defaultWorkflowId: "workflow",
  defaultProvider: "provider",
  defaultModel: "model",
  muted: "muted",
  quietHours: "quietHours",
  builtInSkillCeiling: "builtInSkillCeiling",
  requireHitlForWrites: "requireHitlForWrites",
} as const satisfies Partial<Record<keyof AdapterInstancePatch, string>>

/** Who answers a conversation that binds nothing of its own. */
function botTargetKind(row: AdapterInstanceRow | undefined): ImTargetKind {
  if (!row) return "direct"
  return resolveImEffectiveConfig({
    adapter: row,
    override: null,
    rule: null,
    system: { mode: "auto" },
  }).target.effective.kind
}

/** The named behaviour a bot's defaults add up to. */
function botPreset(row: Partial<AdapterInstanceRow> | undefined): ImModeSelection {
  return imModePresetFor(
    projectStoredMode({
      mode: row?.defaultMode ?? "auto",
      autonomy: row?.defaultAutonomy,
      engagement: row?.defaultEngagement,
      targetKind: botTargetKind(row as AdapterInstanceRow | undefined),
    })
  )
}

function deriveSkillMode(value: ConversationOverrideRow["allowedBuiltInSkillIds"]): SkillAllowMode {
  if (value === undefined) return "inherit"
  if (value === "all") return "all"
  return "whitelist"
}

function parseActivationTtlMs(buffer: string): number | undefined {
  const hours = Number(buffer.trim())
  return Number.isFinite(hours) && hours > 0 ? Math.round(hours * 3_600_000) : undefined
}

function parseKeywordList(buffer: string): string[] {
  return buffer
    .split(/[\n,，]+/)
    .map((item) => item.trim())
    .filter(Boolean)
}

export interface ConversationOverrideFormProps {
  /** Bus-level adapter id (the middle segment of `conversationKey`). */
  adapterId: string
  /** `${platform}:${adapterId}:${chatId}`. */
  conversationKey: string
  /** Existing row, if any; null = creating a new override. */
  initialRow?: ConversationOverrideRow | null
  /** Inbox-bound conversations carry a fresh ChatSession; required to
   * upsert. Settings callers can derive it from the conversationKey. */
  sessionId: string
  /** Called after a successful Save / Delete. */
  onDone?: () => void
  /** Called when Cancel is clicked. */
  onCancel?: () => void
  /** Canonical effective-config provenance resolved by the caller. */
  effectiveSources?: Partial<
    Record<
      | "mode"
      | "autonomy"
      | "engagement"
      | "authority"
      | "inboundActivationPolicy"
      | "activeRunDispatchMode"
      | "activationTtlHours",
      ImConfigSource
    >
  >
}

/** Typed empty default — a bare `[]` infers `never[]` and poisons every read. */
const EMPTY_CHARACTERS: Character[] = []
const EMPTY_TEAMS: Team[] = []
const EMPTY_ADAPTERS: AdapterInstanceRow[] = []
const EMPTY_QQ_GROUP_LINKS: {
  candidates: ConnectorGroupLinkCandidate[]
  confirmed: QQGroupLinkRecord[]
} = { candidates: [], confirmed: [] }

export function ConversationOverrideForm(props: ConversationOverrideFormProps) {
  const { adapterId, conversationKey, initialRow, sessionId, onDone, onCancel, effectiveSources } =
    props
  const t = useTranslations("inbox.conversationOverride")
  const tBehavior = useTranslations("settings.connections.behaviorEditor")
  // The SSR branch and the default both need the row type spelled out; a bare
  // `[]` infers `never[]`, collapses the union, and every field read off a
  // character below then fails with "does not exist on type 'never'".
  const characters = useLiveQuery(
    () =>
      typeof window === "undefined"
        ? Promise.resolve<Character[]>([])
        : getDb().characters.toArray(),
    [],
    EMPTY_CHARACTERS
  )
  const executableWorkflows = useLiveQuery(async () => {
    if (typeof window === "undefined") return []
    const [workflows, deployments] = await Promise.all([
      getDb().workflows.toArray(),
      getDb().workflowDeployments.toArray(),
    ])
    const activeProductionIds = new Set(
      deployments
        .filter(
          (deployment) => deployment.environment === "production" && deployment.status === "active"
        )
        .map((deployment) => deployment.workflowId)
    )
    return workflows.filter((workflow) => activeProductionIds.has(workflow.id))
  }, [])
  // Character teams, for the group room binding (ADR-0177). Not the
  // Squads `TeamPicker` lists: a character team answers in the chat itself.
  const characterTeams = useLiveQuery(
    () => (typeof window === "undefined" ? Promise.resolve<Team[]>([]) : getDb().teams.toArray()),
    [],
    EMPTY_TEAMS
  )
  const availability = useProviderAvailabilityContext(true)
  const enabledProviders = useMemo(() => listEnabledProviderIds(availability), [availability])

  const [mode, setMode] = useState<ConnectorMode | "unset">(
    (initialRow?.mode as ConnectorMode | undefined) ?? "unset"
  )
  const [activationPolicy, setActivationPolicy] = useState<InboundActivationPolicy | "inherit">(
    initialRow?.inboundActivationPolicy ?? "inherit"
  )
  const [dispatchMode, setDispatchMode] = useState<ActiveRunDispatchMode | "inherit">(
    initialRow?.activeRunDispatchMode ?? "inherit"
  )
  const [activationTtlHours, setActivationTtlHours] = useState(
    initialRow?.activationTtlMs ? String(initialRow.activationTtlMs / 3_600_000) : ""
  )
  const [characterId, setCharacterId] = useState(initialRow?.characterId ?? "")
  const [characterState, setCharacterState] = useState<"inherit" | "none" | "character">(
    initialRow?.characterDisabled ? "none" : initialRow?.characterId ? "character" : "inherit"
  )
  // Squad binding (control-plane multi-agent). When set, inbound AI-run
  // routes to the Squad runtime instead of the single character.
  const [teamId, setTeamId] = useState(initialRow?.squadId ?? "")
  const [workflowId, setWorkflowId] = useState(initialRow?.workflowId ?? "")
  // A group's character team. Outranks the Squad and the workflow in a group;
  // a one-to-one chat ignores it.
  const [characterTeamId, setCharacterTeamId] = useState(initialRow?.characterTeamId ?? "")
  // The bot each member of that team speaks through; absent → this bot, signed.
  const [memberVoices, setMemberVoices] = useState<Record<string, string>>(
    initialRow?.memberBotAdapterIds ?? {}
  )
  const [targetKind, setTargetKind] = useState<"inherit" | "direct" | "team" | "workflow">(
    initialRow?.squadId
      ? "team"
      : initialRow?.workflowId
        ? "workflow"
        : initialRow?.squadDisabled && initialRow?.workflowDisabled
          ? "direct"
          : "inherit"
  )
  const [allowComputerUse, setAllowComputerUse] = useState(initialRow?.allowComputerUse ?? false)
  const [allowGoalDriving, setAllowGoalDriving] = useState(initialRow?.allowGoalDriving ?? false)
  const [allowScheduleTools, setAllowScheduleTools] = useState(
    initialRow?.allowScheduleTools ?? false
  )
  // Proactive IM push opt-in (control-plane notifications). Default OFF.
  const [proactivePush, setProactivePush] = useState(initialRow?.proactivePush ?? false)
  // Live in-turn activity card (control-plane visibility). DEFAULT ON —
  // persist `false` only to suppress for noisy channels.
  const [liveActivity, setLiveActivity] = useState(initialRow?.liveActivity !== false)
  const [appendActivity, setAppendActivity] = useState(initialRow?.appendActivity !== false)
  const [replyQuoting, setReplyQuoting] = useState(initialRow?.replyQuoting !== false)
  // Tri-state, so `undefined` (inherit the bot) is distinct from an explicit off.
  const [a2ui, setA2ui] = useState<boolean | undefined>(initialRow?.a2uiEnabled)
  // Default-ALLOW, unlike the three switches below it: reading an inbound image
  // is routinely what the conversation is about. `false` is the only value
  // worth persisting.
  const [allowOcr, setAllowOcr] = useState(initialRow?.allowOcr !== false)
  // The durable half of media consent; the in-chat card writes the same field.
  const [mediaGrant, setMediaGrant] = useState<MediaModelGrant | undefined>(
    initialRow?.mediaModelGrant
  )
  const [providerOverride, setProviderOverride] = useState(initialRow?.providerOverride ?? "")
  // The composition axes. `undefined` means "follow the layer below", which is
  // what an unset field has always meant here.
  const [autonomy, setAutonomy] = useState(initialRow?.autonomy)
  const [engagement, setEngagement] = useState(initialRow?.engagement)
  const [authority, setAuthority] = useState(initialRow?.authority)
  const [modelOverride, setModelOverride] = useState(initialRow?.modelOverride ?? "")
  // Per-conversation outbound mute (fine-grained control) — consulted by the
  // outbound runner with the same defer semantics as the adapter-level mute.
  const [muted, setMuted] = useState(initialRow?.muted ?? false)
  // Response-SLA target in minutes (CRM, schema v83). Empty string = no SLA.
  const [slaMinutes, setSlaMinutes] = useState<string>(
    initialRow?.slaResponseMinutes != null ? String(initialRow.slaResponseMinutes) : ""
  )
  // SLA escalation chain (slice 1B). `undefined` = inherit the bot default.
  const [escalation, setEscalation] = useState<EscalationPolicy | undefined>(initialRow?.escalation)
  // Per-chat trigger override. Three independent parts, each inheriting the
  // bot's until this chat takes it over — see `ConversationTriggerOverride`.
  const [trigger, setTrigger] = useState<Partial<TriggerPolicy> | undefined>(initialRow?.trigger)
  // What this chat inherits when it overrides nothing: the bot's own policy
  // with the character layer applied, resolved by the SAME function the bus
  // uses so the screen cannot describe a policy the conversation does not run.
  const adapterRow = useAdapterInstance(adapterId)
  const isDelegateSelected =
    engagement === "background" ||
    (engagement === undefined && initialRow?.engagement === "background")
  const inheritedTrigger: TriggerPolicy | undefined = useMemo(() => {
    if (!adapterRow) return undefined
    const boundCharacterId =
      characterState === "none"
        ? undefined
        : characterState === "character"
          ? characterId.trim() || undefined
          : adapterRow.defaultCharacterId
    const boundCharacter = boundCharacterId
      ? (characters.find((c) => c.id === boundCharacterId) ?? null)
      : null
    return resolveBinding({
      adapter: adapterRow,
      character: boundCharacter,
      override: null,
    }).trigger
  }, [adapterRow, characters, characterId, characterState])

  const platform = useMemo(() => {
    try {
      return parseConversationKey(conversationKey).platform
    } catch {
      return undefined
    }
  }, [conversationKey])
  // The bound character team's members and the platform's bots, for the
  // member voices. The members follow the team's order; a deleted one is left out.
  const boundCharacterTeam = (characterTeams ?? []).find(
    (team) => team.id === characterTeamId.trim()
  )
  const characterTeamMembers = useMemo(
    () =>
      (boundCharacterTeam?.members ?? []).flatMap((slot) => {
        const character = characters.find((candidate) => candidate.id === slot.characterId)
        return character ? [character] : []
      }),
    [boundCharacterTeam, characters]
  )
  const platformBots = useLiveQuery(
    () =>
      typeof window === "undefined" || !platform
        ? Promise.resolve<AdapterInstanceRow[]>([])
        : getDb().adapterInstances.where("type").equals(platform).toArray(),
    [platform],
    EMPTY_ADAPTERS
  )
  const conversationState = useLiveQuery(
    () =>
      typeof window === "undefined"
        ? Promise.resolve(undefined)
        : getConnectorConversationState(conversationKey).catch(() => undefined),
    [conversationKey]
  )
  const isQQOfficial = platform === "qq-official"
  // QQ-12 links come from the platform's vendor contribution, never an adapter import.
  const groupLinks = connectorGroupLinks(platform)
  const scopeKind = conversationState?.deliveryTarget?.address.scopeKind
  const isPrivateChat = scopeKind === "private"
  const showGroupControls = !isPrivateChat
  // Who would answer with the draft as it is, not as it was opened: which
  // presets can be picked follows the target the operator is choosing. In a
  // group its character team answers, whatever else is bound (ADR-0177).
  const draftTargetKind: ImTargetKind =
    characterTeamId.trim() && scopeKind !== undefined && !isPrivateChat
      ? "direct"
      : targetKind === "inherit"
        ? botTargetKind(adapterRow)
        : targetKind

  // Per-group auto-speak controls (QQ-08, platform-neutral).
  const [autoSpeakEnabled, setAutoSpeakEnabled] = useState(
    initialRow?.groupAutoSpeak?.enabled === true
  )
  const [autoSpeakIgnoreBots, setAutoSpeakIgnoreBots] = useState(
    initialRow?.groupAutoSpeak?.ignoreBots !== false
  )
  const [autoSpeakMinChars, setAutoSpeakMinChars] = useState(
    initialRow?.groupAutoSpeak?.minChars != null ? String(initialRow.groupAutoSpeak.minChars) : ""
  )
  const [autoSpeakCooldownSecs, setAutoSpeakCooldownSecs] = useState(
    initialRow?.groupAutoSpeak?.cooldownSecs != null
      ? String(initialRow.groupAutoSpeak.cooldownSecs)
      : ""
  )
  const [autoSpeakMaxPerMinute, setAutoSpeakMaxPerMinute] = useState(
    initialRow?.groupAutoSpeak?.maxPerMinute != null
      ? String(initialRow.groupAutoSpeak.maxPerMinute)
      : ""
  )
  const [autoSpeakAllowKeywords, setAutoSpeakAllowKeywords] = useState(
    (initialRow?.groupAutoSpeak?.allowKeywords ?? []).join(", ")
  )
  const [autoSpeakBlockKeywords, setAutoSpeakBlockKeywords] = useState(
    (initialRow?.groupAutoSpeak?.blockKeywords ?? []).join(", ")
  )

  // QQ developer-admin 50-reply passive opt-in (QQ-02).
  const [qqDeveloperAdminGroup, setQqDeveloperAdminGroup] = useState(
    initialRow?.qqDeveloperAdminGroup === true
  )

  // Operator-confirmed cross-app QQ union_group_openid links (QQ-12).
  const [qqLinkRevision, setQqLinkRevision] = useState(0)
  const [qqLinkBusyKey, setQqLinkBusyKey] = useState<string | null>(null)
  const [qqLinkError, setQqLinkError] = useState<string | null>(null)
  const qqGroupLinkData = useLiveQuery(
    async () => {
      if (typeof window === "undefined" || !isQQOfficial || !groupLinks || isPrivateChat) {
        return EMPTY_QQ_GROUP_LINKS
      }
      const [candidates, confirmed] = await Promise.all([
        groupLinks.candidates(conversationKey).catch(() => []),
        groupLinks.list(conversationKey).catch(() => []),
      ])
      return { candidates, confirmed }
    },
    [
      conversationKey,
      isQQOfficial,
      groupLinks,
      isPrivateChat,
      conversationState?.qqUnionGroupOpenId,
      qqLinkRevision,
    ],
    EMPTY_QQ_GROUP_LINKS
  )

  const handleConfirmQQGroupLink = async (candidate: ConnectorGroupLinkCandidate) => {
    if (!groupLinks) return
    setQqLinkBusyKey(candidate.conversationKey)
    setQqLinkError(null)
    try {
      await groupLinks.confirm({
        primaryConversationKey: conversationKey,
        linkedConversationKey: candidate.conversationKey,
        unionGroupOpenId: candidate.unionGroupOpenId,
        confirmedBy: "operator",
      })
      setQqLinkRevision((n) => n + 1)
    } catch (err) {
      setQqLinkError(
        t("fields.qqGroupLinks.actionFailed", {
          error: err instanceof Error ? err.message : String(err),
        })
      )
    } finally {
      setQqLinkBusyKey(null)
    }
  }

  const handleUnlinkQQGroupLink = async (link: QQGroupLinkRecord) => {
    if (!groupLinks) return
    const peerKey =
      link.primaryConversationKey === conversationKey
        ? link.linkedConversationKey
        : link.primaryConversationKey
    setQqLinkBusyKey(peerKey)
    setQqLinkError(null)
    try {
      await groupLinks.unlink(link.primaryConversationKey, link.linkedConversationKey)
      setQqLinkRevision((n) => n + 1)
    } catch (err) {
      setQqLinkError(
        t("fields.qqGroupLinks.actionFailed", {
          error: err instanceof Error ? err.message : String(err),
        })
      )
    } finally {
      setQqLinkBusyKey(null)
    }
  }

  const [saving, setSaving] = useState(false)

  // Quiet hours — toggle + three inputs. The "enabled" boolean tracks
  // whether the operator wants to send a quietHours object on save or
  // clear the existing one.
  const [quietHours, setQuietHours] = useState<QuietHoursDraft>({
    enabled: Boolean(initialRow?.quietHours),
    from: initialRow?.quietHours?.from ?? "22:00",
    to: initialRow?.quietHours?.to ?? "08:00",
    tz: initialRow?.quietHours?.tz ?? "UTC",
  })

  // Skill allowlist tri-state: inherit / all / whitelist. Whitelist mode
  // captures a comma- or newline-separated id list (or wildcard patterns
  // like `lark.calendar.*`) into a controlled string buffer.
  const [skillMode, setSkillMode] = useState<SkillAllowMode>(() =>
    deriveSkillMode(initialRow?.allowedBuiltInSkillIds)
  )
  const initialSkillIds = useMemo(() => {
    const v = initialRow?.allowedBuiltInSkillIds
    return Array.isArray(v) ? v : []
  }, [initialRow])
  const [skillInput, setSkillInput] = useState("")
  const [skillIds, setSkillIds] = useState<string[]>(initialSkillIds)

  // HITL on write skills, as the row states it: an explicit choice stays
  // explicit through a save that changes something else.
  const [hitlMode, setHitlMode] = useState<HitlMode>(() =>
    deriveHitlMode(initialRow?.requireHitlForWrites)
  )
  // What `inherit` resolves to right now (the bot's choice, then confirm).
  const inheritedHitl = resolveRequireHitlForWrites(adapterRow, null)

  function addSkillFromInput(): void {
    const raw = skillInput.trim()
    if (!raw) return
    const next = new Set(skillIds)
    for (const token of raw
      .split(/[\s,;]+/)
      .map((t) => t.trim())
      .filter(Boolean)) {
      next.add(token)
    }
    setSkillIds(Array.from(next))
    setSkillInput("")
  }

  function removeSkill(id: string): void {
    setSkillIds((prev) => prev.filter((s) => s !== id))
  }

  // Resetting on initialRow changes is handled at the call site via a `key`
  // prop on this component (see ConversationOverrideDialog) — that triggers
  // a fresh mount with the new initial values and avoids the
  // react-hooks/set-state-in-effect anti-pattern.

  /** Every setting of this form as it stands now, in the shape the row keeps it. */
  const currentFields = (): OverrideFields => ({
    mode: mode === "unset" ? undefined : mode,
    // The axes routing actually reads. `mode` above stays the mirror.
    autonomy,
    engagement,
    authority,
    inboundActivationPolicy: activationPolicy === "inherit" ? undefined : activationPolicy,
    activeRunDispatchMode: dispatchMode === "inherit" ? undefined : dispatchMode,
    activationTtlMs: parseActivationTtlMs(activationTtlHours),
    characterId: characterState === "character" ? characterId.trim() || undefined : undefined,
    characterDisabled: characterState === "none" ? true : undefined,
    squadId: targetKind === "team" ? teamId.trim() || undefined : undefined,
    squadDisabled: targetKind === "workflow" || targetKind === "direct" ? true : undefined,
    workflowId: targetKind === "workflow" ? workflowId.trim() || undefined : undefined,
    workflowDisabled: targetKind === "team" || targetKind === "direct" ? true : undefined,
    characterTeamId: characterTeamId.trim() || undefined,
    memberBotAdapterIds: boundCharacterTeam
      ? memberVoicesForTeam(
          memberVoices,
          characterTeamMembers.map((member) => member.id)
        )
      : undefined,
    proactivePush: proactivePush ? true : undefined,
    liveActivity: liveActivity ? undefined : false,
    appendActivity: appendActivity ? undefined : false,
    replyQuoting: replyQuoting ? undefined : false,
    allowComputerUse: allowComputerUse ? true : undefined,
    allowOcr: allowOcr ? undefined : false,
    mediaModelGrant: mediaGrant,
    a2uiEnabled: a2ui,
    allowGoalDriving: allowGoalDriving ? true : undefined,
    allowScheduleTools: allowScheduleTools ? true : undefined,
    providerOverride:
      targetKind === "team" || targetKind === "workflow"
        ? undefined
        : providerOverride.trim() || undefined,
    modelOverride:
      targetKind === "team" || targetKind === "workflow"
        ? undefined
        : modelOverride.trim() || undefined,
    muted: muted ? true : undefined,
    // inherit → undefined (the adapter / global defaults), all → "all".
    allowedBuiltInSkillIds:
      skillMode === "inherit" ? undefined : skillMode === "all" ? "all" : skillIds,
    requireHitlForWrites: hitlValue(hitlMode),
    quietHours:
      quietHours.enabled && quietHours.from && quietHours.to && quietHours.tz
        ? { from: quietHours.from, to: quietHours.to, tz: quietHours.tz }
        : undefined,
    // `undefined` clears the override, which is what "inherit everything"
    // means; `resolveBinding` reads an absent or empty partial the same way.
    trigger,
    groupAutoSpeak: (() => {
      if (!autoSpeakEnabled) return undefined
      const minChars = parsePositiveInt(autoSpeakMinChars)
      const cooldownSecs = parsePositiveInt(autoSpeakCooldownSecs)
      const maxPerMinute = parsePositiveInt(autoSpeakMaxPerMinute)
      const allowKeywords = parseKeywordList(autoSpeakAllowKeywords)
      const blockKeywords = parseKeywordList(autoSpeakBlockKeywords)
      const policy: GroupAutoSpeakPolicy = {
        enabled: true,
        ignoreBots: autoSpeakIgnoreBots,
        ...(minChars !== undefined ? { minChars } : {}),
        ...(cooldownSecs !== undefined ? { cooldownSecs } : {}),
        ...(maxPerMinute !== undefined ? { maxPerMinute } : {}),
        ...(allowKeywords.length > 0 ? { allowKeywords } : {}),
        ...(blockKeywords.length > 0 ? { blockKeywords } : {}),
        ...(initialRow?.groupAutoSpeak?.selectiveAbstention ? { selectiveAbstention: true } : {}),
      }
      return policy
    })(),
    qqDeveloperAdminGroup: qqDeveloperAdminGroup ? true : undefined,
  })
  const currentSla = (): OverrideFields => ({
    slaResponseMinutes: parseSlaMinutes(slaMinutes),
    // undefined = inherit the adapter default (`defaultEscalation`).
    escalation,
  })

  // What the row held when the form opened, then what was last saved. The member voices come from the row itself: the
  // team they are read against has not loaded yet on the first render.
  const [savedFields, setSavedFields] = useState(() => ({
    ...currentFields(),
    memberBotAdapterIds: initialRow?.memberBotAdapterIds,
  }))
  const [savedSla, setSavedSla] = useState(currentSla)

  const onSave = async () => {
    setSaving(true)
    try {
      // Only what was changed here goes out. The row may have moved on while
      // the form was open (a permission withdrawn on another device, a room
      // assigned), and the rest of the form still shows the older values.
      const responder = editedFields(savedFields, currentFields())
      if (Object.keys(responder).length > 0) {
        await mutateConversationOverride({
          kind: "configSection",
          adapterId,
          conversationKey,
          sessionId,
          section: "responder",
          source: "inbox.override.editor",
          patch: {
            // Explicit routing / mode edit → drop the assignment ↔ routing
            // marker (slice 1A) so a later unassign keeps what the operator
            // chose here. The assignee itself is untouched.
            ...(ROUTING_FIELDS.some((field) => field in responder)
              ? ASSIGNMENT_ROUTING_MARKER_CLEAR
              : {}),
            ...responder,
          },
        })
        setSavedFields((saved) => ({ ...saved, ...responder }))
      }
      const sla = editedFields(savedSla, currentSla())
      if (Object.keys(sla).length > 0) {
        await mutateConversationOverride({
          kind: "upsert",
          input: { conversationKey, sessionId, ...sla },
        })
        setSavedSla((saved) => ({ ...saved, ...sla }))
      }
      onDone?.()
    } finally {
      setSaving(false)
    }
  }

  const onDelete = async () => {
    if (!initialRow) {
      onCancel?.()
      return
    }
    // The same mutation the save path uses, so a thin client asks its Host and
    // the Host records the tombstone its paired clients need.
    await mutateConversationOverride({
      kind: "delete",
      conversationKey: initialRow.conversationKey,
    })
    onDone?.()
  }

  const [promotingToAdapter, setPromotingToAdapter] = useState(false)
  const { confirm: confirmPromotion, dialog: promotionDialog } = useConfirmDialog()

  const onPromoteToAdapter = async () => {
    if (!adapterId) return
    let resolvedAllowed: ConversationOverrideRow["allowedBuiltInSkillIds"]
    if (skillMode === "inherit") resolvedAllowed = undefined
    else if (skillMode === "all") resolvedAllowed = "all"
    else resolvedAllowed = skillIds
    const resolvedQuietHours =
      quietHours.enabled && quietHours.from && quietHours.to && quietHours.tz
        ? { from: quietHours.from, to: quietHours.to, tz: quietHours.tz }
        : undefined
    const patch: AdapterInstancePatch = {
      ...botBehaviourFrom(
        { mode: mode === "unset" ? undefined : mode, autonomy, engagement },
        adapterRow,
        botTargetKind(adapterRow)
      ),
      ...(activationPolicy !== "inherit" ? { inboundActivationPolicy: activationPolicy } : {}),
      ...(dispatchMode !== "inherit" ? { activeRunDispatchMode: dispatchMode } : {}),
      ...(parseActivationTtlMs(activationTtlHours)
        ? { activationTtlMs: parseActivationTtlMs(activationTtlHours) }
        : {}),
      ...(characterState === "character" && characterId.trim()
        ? { defaultCharacterId: characterId.trim() }
        : {}),
      ...(targetKind === "team" && teamId.trim()
        ? { defaultTeamId: teamId.trim(), defaultWorkflowId: undefined }
        : targetKind === "workflow" && workflowId.trim()
          ? { defaultWorkflowId: workflowId.trim(), defaultTeamId: undefined }
          : targetKind === "direct"
            ? { defaultTeamId: undefined, defaultWorkflowId: undefined }
            : {}),
      ...((targetKind === "direct" || (targetKind === "inherit" && draftTargetKind === "direct")) &&
      providerOverride.trim()
        ? { defaultProvider: providerOverride.trim() }
        : {}),
      ...((targetKind === "direct" || (targetKind === "inherit" && draftTargetKind === "direct")) &&
      modelOverride.trim()
        ? { defaultModel: modelOverride.trim() }
        : {}),
      ...(muted ? { muted: true } : {}),
      ...(resolvedQuietHours ? { quietHours: resolvedQuietHours } : {}),
      ...(resolvedAllowed !== undefined
        ? {
            builtInSkillCeiling: resolvedAllowed === "all" ? undefined : resolvedAllowed,
          }
        : {}),
      ...(hitlMode !== "inherit" ? { requireHitlForWrites: hitlMode === "require" } : {}),
    }
    // What the bot has already is no change, and is neither listed nor written.
    for (const key of Object.keys(patch) as Array<keyof AdapterInstancePatch>) {
      if (structurallyEqual(patch[key], adapterRow?.[key])) delete patch[key]
    }
    const changedKeys = Object.keys(patch)
    if (changedKeys.length === 0) {
      toast.info(t("fields.promoteNothing"))
      return
    }
    const translatedChanges = (
      Object.keys(PROMOTION_FIELD_LABELS) as Array<keyof typeof PROMOTION_FIELD_LABELS>
    )
      .filter((key) => changedKeys.includes(key))
      .map((key) => t(`fields.promotionFields.${PROMOTION_FIELD_LABELS[key]}`))
    if (PROMOTION_BEHAVIOUR_FIELDS.some((key) => changedKeys.includes(key))) {
      const presetName = (row: Partial<AdapterInstanceRow> | undefined) =>
        tBehavior(`preset_${botPreset(row)}`)
      translatedChanges.unshift(
        t("fields.promotionBehaviour", {
          from: presetName(adapterRow),
          to: presetName({ ...adapterRow, ...patch }),
        })
      )
    }
    // Two separate decisions: what becomes the adapter default, and — only
    // when the promotion widens or narrows permissions — a second yes for the
    // effect on every other conversation of this adapter.
    const promote = await confirmPromotion({
      title: t("fields.promoteConfirmTitle"),
      description: t("fields.promoteConfirm"),
      details: (
        <ul
          className="max-h-40 list-disc space-y-0.5 overflow-y-auto pl-5 text-muted-foreground"
          data-testid="conv-override-promote-changes"
        >
          {translatedChanges.map((label) => (
            <li key={label}>{label}</li>
          ))}
        </ul>
      ),
      confirmLabel: t("fields.promoteConfirmAction"),
      testid: "conv-override-promote-confirm",
    })
    if (!promote) return
    if ("builtInSkillCeiling" in patch || "requireHitlForWrites" in patch) {
      const widen = await confirmPromotion({
        title: t("fields.promotePermissionTitle"),
        description: t("fields.promotePermissionConfirm"),
        confirmLabel: t("fields.promotePermissionAction"),
        destructive: true,
        testid: "conv-override-promote-permission-confirm",
      })
      if (!widen) return
    }
    setPromotingToAdapter(true)
    try {
      await updateAdapterConfigSection(adapterId, "promotion", patch, "conversation-promotion")
      onDone?.()
    } finally {
      setPromotingToAdapter(false)
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="border-b pb-3 text-xs font-mono text-muted-foreground">{conversationKey}</div>

      {/* Twelve unrelated config domains used to sit flat in one column inside
       * a modal, which made "where do I turn off quiet hours" a scroll hunt.
       * Grouped onto the same collapsible shell every platform dialog uses,
       * in the order a reader asks the questions: does it answer, who runs it,
       * on what model, when may it speak, what may it touch.
       *
       * `dirty` is unconditional. The form has never tracked whether anything
       * changed, so its Save has always been live, and inventing dirty
       * tracking here would be a behaviour change hiding inside a layout one. */}
      <AdapterFormSections
        dirty
        submitting={saving}
        submitLabel={t("save")}
        cancelLabel={t("reset")}
        submitTestId="conv-override-save"
        cancelTestId="conv-override-cancel"
        onSubmit={onSave}
        onCancel={onCancel}
        footerSlot={
          <div className="mr-auto flex flex-wrap items-center gap-2">
            {initialRow && (
              <Button
                variant="destructive"
                size="sm"
                onClick={onDelete}
                data-testid="conv-override-delete"
              >
                {t("deleteOverride")}
              </Button>
            )}
            <Button
              variant="outline"
              size="sm"
              onClick={onPromoteToAdapter}
              disabled={promotingToAdapter || saving || !adapterId}
              data-testid="conv-override-promote-to-adapter"
              title={t("fields.promoteToAdapterTitle")}
            >
              {promotingToAdapter ? t("saving") : t("fields.promoteToAdapter")}
            </Button>
          </div>
        }
        sections={[
          {
            id: "behaviour",
            label: t("sections.behaviour"),
            description: t("sections.behaviourHelp"),
            defaultOpen: true,
            children: (
              <>
                <div className="border-b pb-5">
                  <ConversationBehaviorEditor
                    scope="conversation"
                    value={{
                      mode: mode === "unset" ? undefined : mode,
                      autonomy,
                      engagement,
                      authority,
                      inboundActivationPolicy:
                        activationPolicy === "inherit" ? undefined : activationPolicy,
                      activeRunDispatchMode: dispatchMode === "inherit" ? undefined : dispatchMode,
                      activationTtlHours,
                      a2ui,
                    }}
                    sources={effectiveSources}
                    targetKind={draftTargetKind}
                    onChange={(next) => {
                      setMode(next.mode ?? "unset")
                      setAutonomy(next.autonomy)
                      setEngagement(next.engagement)
                      setAuthority(next.authority)
                      setActivationPolicy(next.inboundActivationPolicy ?? "inherit")
                      setDispatchMode(next.activeRunDispatchMode ?? "inherit")
                      setActivationTtlHours(next.activationTtlHours ?? "")
                      setA2ui(next.a2ui)
                    }}
                  />
                  {isDelegateSelected && (
                    <DelegationReadinessStrip
                      adapterId={adapterId}
                      conversationKey={conversationKey}
                      adapterRow={adapterRow}
                      targetKind={targetKind}
                      effectiveTargetKind={draftTargetKind}
                      teamId={teamId}
                      workflowId={workflowId}
                      providerOverride={providerOverride}
                      modelOverride={modelOverride}
                      executableWorkflows={executableWorkflows}
                      skillMode={skillMode}
                      skillIds={skillIds}
                    />
                  )}
                </div>

                {/* Whether this chat answers at all. The editor itself needs the bot's
                 * policy — taking a part over seeds it from what the chat currently
                 * evaluates, and seeding from a placeholder would silence the chat — but
                 * an absent section reads as a feature that was never built (ADR-0152),
                 * so the section stays and says why it cannot be edited. */}
                <div className="border-b pb-5">
                  {inheritedTrigger ? (
                    <ConversationTriggerOverride
                      baseline={inheritedTrigger}
                      value={trigger}
                      onChange={setTrigger}
                    />
                  ) : (
                    <div className="space-y-2">
                      <h4 className="text-sm font-medium">{t("triggerUnavailable.title")}</h4>
                      <UnavailableNotice
                        cause="adapter-row-unreadable"
                        reason={t("triggerUnavailable.reason")}
                        nextStep={t("triggerUnavailable.nextStep")}
                        data-testid="conv-override-trigger-unavailable"
                      />
                    </div>
                  )}
                </div>

                {(showGroupControls || Boolean(initialRow?.groupAutoSpeak)) && (
                  <div className="space-y-3 border-b pb-5" data-testid="conv-override-auto-speak">
                    <div className="flex items-start gap-3">
                      <div className="flex-1 space-y-1">
                        <div className="flex items-center justify-between">
                          <Label
                            htmlFor="conv-override-auto-speak-enabled"
                            className="cursor-pointer"
                          >
                            {t("fields.groupAutoSpeak.enableLabel")}
                          </Label>
                          <Switch
                            id="conv-override-auto-speak-enabled"
                            checked={autoSpeakEnabled}
                            onCheckedChange={setAutoSpeakEnabled}
                            data-testid="conv-override-auto-speak-enabled"
                          />
                        </div>
                        <p className="text-xs text-muted-foreground">
                          {t("fields.groupAutoSpeak.enableHelp")}
                        </p>
                      </div>
                    </div>
                    {autoSpeakEnabled && (
                      <Surface className="space-y-3 rounded-md border bg-muted/20 p-3">
                        <div className="flex items-center justify-between gap-3">
                          <Label
                            htmlFor="conv-override-auto-speak-ignore-bots"
                            className="cursor-pointer text-xs"
                          >
                            {t("fields.groupAutoSpeak.ignoreBotsLabel")}
                          </Label>
                          <Switch
                            id="conv-override-auto-speak-ignore-bots"
                            checked={autoSpeakIgnoreBots}
                            onCheckedChange={setAutoSpeakIgnoreBots}
                            data-testid="conv-override-auto-speak-ignore-bots"
                          />
                        </div>
                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                          <div className="space-y-1">
                            <Label htmlFor="conv-override-auto-speak-min-chars" className="text-xs">
                              {t("fields.groupAutoSpeak.minCharsLabel")}
                            </Label>
                            <Input
                              id="conv-override-auto-speak-min-chars"
                              type="number"
                              min={1}
                              inputMode="numeric"
                              value={autoSpeakMinChars}
                              placeholder={t("fields.groupAutoSpeak.minCharsPlaceholder")}
                              onChange={(e) => setAutoSpeakMinChars(e.target.value)}
                              data-testid="conv-override-auto-speak-min-chars"
                            />
                          </div>
                          <div className="space-y-1">
                            <Label htmlFor="conv-override-auto-speak-cooldown" className="text-xs">
                              {t("fields.groupAutoSpeak.cooldownSecsLabel")}
                            </Label>
                            <Input
                              id="conv-override-auto-speak-cooldown"
                              type="number"
                              min={1}
                              inputMode="numeric"
                              value={autoSpeakCooldownSecs}
                              placeholder={t("fields.groupAutoSpeak.cooldownSecsPlaceholder")}
                              onChange={(e) => setAutoSpeakCooldownSecs(e.target.value)}
                              data-testid="conv-override-auto-speak-cooldown"
                            />
                          </div>
                          <div className="space-y-1">
                            <Label
                              htmlFor="conv-override-auto-speak-max-per-min"
                              className="text-xs"
                            >
                              {t("fields.groupAutoSpeak.maxPerMinuteLabel")}
                            </Label>
                            <Input
                              id="conv-override-auto-speak-max-per-min"
                              type="number"
                              min={1}
                              inputMode="numeric"
                              value={autoSpeakMaxPerMinute}
                              placeholder={t("fields.groupAutoSpeak.maxPerMinutePlaceholder")}
                              onChange={(e) => setAutoSpeakMaxPerMinute(e.target.value)}
                              data-testid="conv-override-auto-speak-max-per-min"
                            />
                          </div>
                        </div>
                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                          <div className="space-y-1">
                            <Label htmlFor="conv-override-auto-speak-allow" className="text-xs">
                              {t("fields.groupAutoSpeak.allowKeywordsLabel")}
                            </Label>
                            <Input
                              id="conv-override-auto-speak-allow"
                              value={autoSpeakAllowKeywords}
                              placeholder={t("fields.groupAutoSpeak.allowKeywordsPlaceholder")}
                              onChange={(e) => setAutoSpeakAllowKeywords(e.target.value)}
                              data-testid="conv-override-auto-speak-allow"
                            />
                          </div>
                          <div className="space-y-1">
                            <Label htmlFor="conv-override-auto-speak-block" className="text-xs">
                              {t("fields.groupAutoSpeak.blockKeywordsLabel")}
                            </Label>
                            <Input
                              id="conv-override-auto-speak-block"
                              value={autoSpeakBlockKeywords}
                              placeholder={t("fields.groupAutoSpeak.blockKeywordsPlaceholder")}
                              onChange={(e) => setAutoSpeakBlockKeywords(e.target.value)}
                              data-testid="conv-override-auto-speak-block"
                            />
                          </div>
                        </div>
                      </Surface>
                    )}
                  </div>
                )}

                {isQQOfficial &&
                  (showGroupControls || initialRow?.qqDeveloperAdminGroup !== undefined) && (
                    <div className="flex items-start gap-3 border-b pb-5">
                      <div className="flex-1 space-y-1">
                        <div className="flex items-center justify-between">
                          <Label htmlFor="conv-override-qq-dev-admin" className="cursor-pointer">
                            {t("fields.qqDeveloperAdminGroup.label")}
                          </Label>
                          <Switch
                            id="conv-override-qq-dev-admin"
                            checked={qqDeveloperAdminGroup}
                            onCheckedChange={setQqDeveloperAdminGroup}
                            data-testid="conv-override-qq-dev-admin"
                          />
                        </div>
                        <p className="text-xs text-muted-foreground">
                          {t("fields.qqDeveloperAdminGroup.help")}
                        </p>
                      </div>
                    </div>
                  )}

                {isQQOfficial &&
                  showGroupControls &&
                  (Boolean(conversationState?.qqUnionGroupOpenId) ||
                    qqGroupLinkData.confirmed.length > 0) && (
                    <div
                      className="space-y-3 border-b pb-5"
                      data-testid="conv-override-qq-group-links"
                    >
                      <div className="space-y-1">
                        <h4 className="text-sm font-medium">{t("fields.qqGroupLinks.title")}</h4>
                        {conversationState?.qqUnionGroupOpenId && (
                          <p className="font-mono text-xs text-muted-foreground">
                            {t("fields.qqGroupLinks.unionIdLabel", {
                              id: conversationState.qqUnionGroupOpenId,
                            })}
                          </p>
                        )}
                        <p className="text-xs text-muted-foreground">
                          {t("fields.qqGroupLinks.isolationHint")}
                        </p>
                      </div>
                      {qqLinkError && (
                        <Alert variant="destructive">
                          <AlertDescription className="text-xs">{qqLinkError}</AlertDescription>
                        </Alert>
                      )}
                      {qqGroupLinkData.confirmed.length > 0 && (
                        <div className="space-y-1.5">
                          <p className="text-xs font-medium">
                            {t("fields.qqGroupLinks.confirmedHeading")}
                          </p>
                          <ul className="space-y-1.5">
                            {qqGroupLinkData.confirmed.map((link) => {
                              const peerKey =
                                link.primaryConversationKey === conversationKey
                                  ? link.linkedConversationKey
                                  : link.primaryConversationKey
                              return (
                                <li
                                  key={peerKey}
                                  className="flex items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-xs"
                                  data-testid={`qq-group-link-confirmed-${peerKey}`}
                                >
                                  <span className="truncate font-mono">{peerKey}</span>
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    disabled={qqLinkBusyKey === peerKey}
                                    onClick={() => handleUnlinkQQGroupLink(link)}
                                  >
                                    {t("fields.qqGroupLinks.unlinkAction")}
                                  </Button>
                                </li>
                              )
                            })}
                          </ul>
                        </div>
                      )}
                      {qqGroupLinkData.candidates.filter((c) => !c.alreadyLinked).length > 0 ? (
                        <div className="space-y-1.5">
                          <p className="text-xs font-medium">
                            {t("fields.qqGroupLinks.candidatesHeading")}
                          </p>
                          <ul className="space-y-1.5">
                            {qqGroupLinkData.candidates
                              .filter((c) => !c.alreadyLinked)
                              .map((candidate) => (
                                <li
                                  key={candidate.conversationKey}
                                  className="flex items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-xs"
                                  data-testid={`qq-group-link-candidate-${candidate.conversationKey}`}
                                >
                                  <span className="truncate font-mono">
                                    {candidate.conversationKey}
                                  </span>
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    disabled={qqLinkBusyKey === candidate.conversationKey}
                                    onClick={() => handleConfirmQQGroupLink(candidate)}
                                  >
                                    {t("fields.qqGroupLinks.confirmAction")}
                                  </Button>
                                </li>
                              ))}
                          </ul>
                        </div>
                      ) : qqGroupLinkData.confirmed.length === 0 ? (
                        <p className="text-xs text-muted-foreground">
                          {t("fields.qqGroupLinks.noCandidates")}
                        </p>
                      ) : null}
                    </div>
                  )}
              </>
            ),
          },
          {
            id: "routing",
            label: t("sections.routing"),
            description: t("sections.routingHelp"),
            children: (
              <>
                <div className="space-y-2">
                  <Label htmlFor="conv-override-character-state">{t("fields.character")}</Label>
                  <Select
                    value={characterState}
                    onValueChange={(value) => setCharacterState(value as typeof characterState)}
                  >
                    <SelectTrigger
                      id="conv-override-character-state"
                      data-testid="conv-override-character-state"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="inherit">{t("fields.target.inherit")}</SelectItem>
                      <SelectItem value="none">{t("fields.target.none")}</SelectItem>
                      <SelectItem value="character">
                        {t("fields.target.specificCharacter")}
                      </SelectItem>
                    </SelectContent>
                  </Select>
                  {characterState === "character" && (
                    <EntityPicker
                      id="conv-override-character"
                      value={characterId}
                      items={(characters ?? []).map((character) => ({
                        id: character.id,
                        label: character.name,
                      }))}
                      emptyLabel={t("fields.characterPlaceholder")}
                      missingLabel={(id) => t("fields.referenceMissing", { id })}
                      onChange={(id) => setCharacterId(id ?? "")}
                      triggerTestId="conv-override-character"
                    />
                  )}
                </div>

                <div className="space-y-2">
                  <Label htmlFor="conv-override-target">{t("fields.target.label")}</Label>
                  <Select
                    value={targetKind}
                    onValueChange={(value) => setTargetKind(value as typeof targetKind)}
                  >
                    <SelectTrigger id="conv-override-target" data-testid="conv-override-target">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="inherit">{t("fields.target.inherit")}</SelectItem>
                      <SelectItem value="direct">{t("fields.target.direct")}</SelectItem>
                      <SelectItem value="team">{t("fields.target.team")}</SelectItem>
                      <SelectItem value="workflow">{t("fields.target.workflow")}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                {targetKind === "team" && (
                  <div className="space-y-2">
                    <Label htmlFor="conv-override-team">{t("fields.teamBinding")}</Label>
                    <TeamPicker
                      id="conv-override-team"
                      value={teamId}
                      onChange={(id) => setTeamId(id ?? "")}
                    />
                    <p className="text-[11px] text-muted-foreground">
                      {t("fields.teamBindingHelp")}
                    </p>
                  </div>
                )}

                {targetKind === "workflow" && (
                  <div className="space-y-2">
                    <Label htmlFor="conv-override-workflow">{t("fields.workflowBinding")}</Label>
                    <EntityPicker
                      id="conv-override-workflow"
                      value={workflowId}
                      items={(executableWorkflows ?? []).map((workflow) => ({
                        id: workflow.id,
                        label: workflow.name,
                        description: t("fields.workflowProduction"),
                      }))}
                      emptyLabel={t("fields.workflowBindingPlaceholder")}
                      missingLabel={(id) => t("fields.referenceMissing", { id })}
                      onChange={(id) => setWorkflowId(id ?? "")}
                      triggerTestId="conv-override-workflow"
                    />
                    <p className="text-[11px] text-muted-foreground">
                      {t("fields.workflowBindingHelp")}
                    </p>
                  </div>
                )}

                <div className="space-y-2">
                  <Label htmlFor="conv-override-character-team">
                    {t("fields.characterTeamBinding")}
                  </Label>
                  <EntityPicker
                    id="conv-override-character-team"
                    value={characterTeamId || undefined}
                    items={(characterTeams ?? [])
                      .slice()
                      .sort((a, b) => a.name.localeCompare(b.name))
                      .map((team) => ({ id: team.id, label: team.name }))}
                    emptyLabel={t("fields.characterTeamBindingPlaceholder")}
                    missingLabel={(id) => t("fields.referenceMissing", { id })}
                    onChange={(id) => setCharacterTeamId(id ?? "")}
                    triggerTestId="conv-override-character-team"
                  />
                  <p className="text-[11px] text-muted-foreground">
                    {t("fields.characterTeamBindingHelp")}
                  </p>
                </div>
                {boundCharacterTeam ? (
                  <MemberVoicesEditor
                    adapterId={adapterId}
                    members={characterTeamMembers}
                    bots={platformBots ?? EMPTY_ADAPTERS}
                    value={memberVoices}
                    onChange={setMemberVoices}
                  />
                ) : null}
              </>
            ),
          },
          {
            id: "model",
            label: t("sections.model"),
            description: t("sections.modelHelp"),
            children: (
              <>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  {targetKind === "team" ||
                  targetKind === "workflow" ||
                  (targetKind === "inherit" && draftTargetKind !== "direct") ? (
                    <p
                      className="text-xs text-muted-foreground"
                      data-testid="conv-override-model-managed"
                    >
                      {t("fields.modelManagedByTarget")}
                    </p>
                  ) : (
                    <div className="space-y-2">
                      <Label htmlFor="conv-override-provider-model">
                        {t("fields.providerModelOverride")}
                      </Label>
                      <ModelField
                        id="conv-override-provider-model"
                        testId="conv-override-provider-model"
                        label={t("fields.providerModelOverride")}
                        provider={providerOverride}
                        model={modelOverride}
                        emptyLabel={t("fields.providerModelDefault")}
                        offersRouting
                        onChange={(choice) => {
                          setProviderOverride(choice?.providerId ?? "")
                          setModelOverride(choice?.modelId ?? "")
                        }}
                      />
                    </div>
                  )}
                </div>
              </>
            ),
          },
          {
            id: "reach",
            label: t("sections.reach"),
            description: t("sections.reachHelp"),
            children: (
              <>
                <div className="space-y-2">
                  <Label htmlFor="conv-override-sla">{t("fields.slaResponseMinutes")}</Label>
                  <Input
                    id="conv-override-sla"
                    type="number"
                    min={1}
                    inputMode="numeric"
                    value={slaMinutes}
                    placeholder={t("fields.slaResponseMinutesPlaceholder")}
                    onChange={(e) => setSlaMinutes(e.target.value)}
                    data-testid="conv-override-sla"
                  />
                  <p className="text-xs text-muted-foreground">
                    {t("fields.slaResponseMinutesHint")}
                  </p>
                </div>

                {/* SLA escalation chain (slice 1B): per-conversation override of the
                 * bot-wide `defaultEscalation`; `undefined` inherits. */}
                <div className="space-y-2 border-b pb-5" data-testid="conv-override-escalation">
                  <Label>{t("escalation.title")}</Label>
                  <p className="text-xs text-muted-foreground">{t("escalation.sectionHint")}</p>
                  <EscalationPolicyEditor
                    scope="conversation"
                    platform={platform}
                    value={escalation}
                    onChange={setEscalation}
                    characters={(characters ?? []).map((c) => ({ id: c.id, name: c.name }))}
                    disabled={saving}
                    idPrefix="conv-override-escalation"
                  />
                </div>

                {/* Proactive IM push opt-in (control-plane notifications). Off by default
                 * so a customer-facing channel never gets surprise pushes. */}
                <div className="flex items-start gap-3 border-b pb-5">
                  <div className="flex-1 space-y-1">
                    <div className="flex items-center justify-between">
                      <Label htmlFor="conv-override-proactive" className="cursor-pointer">
                        {t("fields.proactivePush")}
                      </Label>
                      <Switch
                        id="conv-override-proactive"
                        checked={proactivePush}
                        onCheckedChange={setProactivePush}
                        data-testid="conv-override-proactive"
                      />
                    </div>
                    <p className="text-xs text-muted-foreground">{t("fields.proactivePushHint")}</p>
                  </div>
                </div>

                {/* Live activity card opt-OUT (control-plane visibility). DEFAULT ON —
                 * the live "the agent is working" card surfaces tool count / elapsed /
                 * file edits during a turn. Flip OFF to suppress on noisy channels. */}
                <div className="flex items-start gap-3 border-b pb-5">
                  <div className="flex-1 space-y-1">
                    <div className="flex items-center justify-between">
                      <Label htmlFor="conv-override-live-activity" className="cursor-pointer">
                        {t("fields.liveActivity")}
                      </Label>
                      <Switch
                        id="conv-override-live-activity"
                        checked={liveActivity}
                        onCheckedChange={setLiveActivity}
                        data-testid="conv-override-live-activity"
                      />
                    </div>
                    <p className="text-xs text-muted-foreground">{t("fields.liveActivityHint")}</p>
                  </div>
                </div>

                {/* Append-mode activity opt-OUT for adapters WITHOUT edit() (workflow⇄IM
                 * visibility parity). DEFAULT ON — such adapters get one compact progress
                 * line per boundary during a turn. Flip OFF to suppress on noisy channels. */}
                <div className="flex items-start gap-3 border-b pb-5">
                  <div className="flex-1 space-y-1">
                    <div className="flex items-center justify-between">
                      <Label htmlFor="conv-override-append-activity" className="cursor-pointer">
                        {t("fields.appendActivity")}
                      </Label>
                      <Switch
                        id="conv-override-append-activity"
                        checked={appendActivity}
                        onCheckedChange={setAppendActivity}
                        data-testid="conv-override-append-activity"
                      />
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {t("fields.appendActivityHint")}
                    </p>
                  </div>
                </div>

                {/* Reply quoting opt-OUT (ADR-0009 §3A.3). DEFAULT ON — group / thread
                 * ai-run replies quote the triggering message on platforms that declare
                 * `send.reply`. Flip OFF to send un-quoted replies in this conversation. */}
                <div className="flex items-start gap-3 border-b pb-5">
                  <div className="flex-1 space-y-1">
                    <div className="flex items-center justify-between">
                      <Label htmlFor="conv-override-reply-quoting" className="cursor-pointer">
                        {t("fields.replyQuoting")}
                      </Label>
                      <Switch
                        id="conv-override-reply-quoting"
                        checked={replyQuoting}
                        onCheckedChange={setReplyQuoting}
                        data-testid="conv-override-reply-quoting"
                      />
                    </div>
                    <p className="text-xs text-muted-foreground">{t("fields.replyQuotingHint")}</p>
                  </div>
                </div>

                {/* Mute + quiet hours, per conversation. Same defer semantics as the
                 * adapter-level pair, scoped to this conversation only.
                 *
                 * The shared editor, not the copy that used to live here: that copy took
                 * the timezone as a freeform `<Input>` with no validation, so a typo
                 * ("Asia/Shangai") silenced the bot on a window that never opened. This
                 * one offers the common zones, keeps a custom escape hatch, and says so
                 * when the zone does not resolve. `outbound-runner` reads the result
                 * either way. */}
                <div className="border-b pb-5">
                  <QuietHoursAndMute
                    idPrefix="conv-override"
                    muted={muted}
                    onMutedChange={setMuted}
                    quietHours={
                      quietHours.enabled
                        ? { from: quietHours.from, to: quietHours.to, tz: quietHours.tz }
                        : null
                    }
                    onQuietHoursChange={(next) =>
                      setQuietHours((prev) =>
                        next
                          ? { enabled: true, from: next.from, to: next.to, tz: next.tz }
                          : { ...prev, enabled: false }
                      )
                    }
                  />
                  <p className="pt-2 text-[11px] text-muted-foreground">
                    {t("fields.quietHours.help")}
                  </p>
                </div>
              </>
            ),
          },
          {
            id: "grants",
            label: t("sections.grants"),
            description: t("sections.grantsHelp"),
            children: (
              <>
                <div className="flex flex-col gap-4 border-b pb-5">
                  <div className="flex items-start gap-2">
                    <ShieldAlertIcon className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
                    <div className="flex-1 space-y-1">
                      <div className="flex items-center justify-between">
                        <Label htmlFor="conv-override-cu" className="cursor-pointer">
                          {t("fields.allowComputerUse")}
                        </Label>
                        <Switch
                          id="conv-override-cu"
                          checked={allowComputerUse}
                          onCheckedChange={setAllowComputerUse}
                          data-testid="conv-override-cu"
                        />
                      </div>
                      <p className="text-xs text-muted-foreground">
                        {t("fields.allowComputerUseWarning")}
                      </p>
                    </div>
                  </div>
                  {/* v49 — Per-conversation opt-in for self-driving `/goal` on
                   * IM channels. Off by default so a goal loop cannot auto-reply
                   * without operator review. */}
                  <div className="flex items-start gap-3 border-t pt-4">
                    <ShieldAlertIcon className="mt-0.5 size-4 shrink-0 text-destructive" />
                    <div className="flex-1 space-y-1">
                      <div className="flex items-center justify-between">
                        <Label htmlFor="conv-override-goal" className="cursor-pointer">
                          {t("fields.allowGoalDriving")}
                        </Label>
                        <Switch
                          id="conv-override-goal"
                          checked={allowGoalDriving}
                          onCheckedChange={setAllowGoalDriving}
                          data-testid="conv-override-goal"
                        />
                      </div>
                      <p className="text-xs text-muted-foreground">
                        {t("fields.allowGoalDrivingWarning")}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {t("fields.allowGoalDrivingPlatform")}
                      </p>
                    </div>
                  </div>
                  {/* Editable only once the bot row is readable: the switch seeds the
                   * grant with the provider this conversation resolves to, and seeding
                   * from an unloaded row would produce a grant naming nobody — which the
                   * resolver reads as no grant at all. Rendered either way, because a
                   * missing consent control is indistinguishable from one that was never
                   * built (ADR-0152). */}
                  <div className="border-t pt-4">
                    {adapterRow ? (
                      <MediaGrantEditor
                        value={mediaGrant}
                        onChange={setMediaGrant}
                        providers={enabledProviders}
                        // What this conversation actually resolves to, not just what it
                        // overrides — a grant seeded from an empty override would name no
                        // provider, and a grant naming none grants nothing.
                        effectiveProvider={providerOverride.trim() || adapterRow.defaultProvider}
                      />
                    ) : (
                      <div className="space-y-2">
                        <h4 className="text-sm font-medium">{t("mediaGrant.label")}</h4>
                        <UnavailableNotice
                          cause="adapter-row-unreadable"
                          reason={t("mediaGrantUnavailable.reason")}
                          nextStep={t("mediaGrantUnavailable.nextStep")}
                          data-testid="conv-override-media-grant-unavailable"
                        />
                      </div>
                    )}
                  </div>
                  {/* Default-ALLOW, and the only member of this group that is — no
                   * destructive marker, because switching it OFF is the restriction. */}
                  <div className="flex items-start gap-3 border-t pt-4">
                    <ScanTextIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                    <div className="flex-1 space-y-1">
                      <div className="flex items-center justify-between">
                        <Label htmlFor="conv-override-allow-ocr" className="cursor-pointer">
                          {t("fields.allowOcr")}
                        </Label>
                        <Switch
                          id="conv-override-allow-ocr"
                          checked={allowOcr}
                          onCheckedChange={setAllowOcr}
                          data-testid="conv-override-allow-ocr"
                        />
                      </div>
                      <p className="text-xs text-muted-foreground">{t("fields.allowOcrHint")}</p>
                    </div>
                  </div>
                  <div className="flex items-start gap-3 border-t pt-4">
                    <ShieldAlertIcon className="mt-0.5 size-4 shrink-0 text-destructive" />
                    <div className="flex-1 space-y-1">
                      <div className="flex items-center justify-between">
                        <Label htmlFor="conv-override-schedule-tools" className="cursor-pointer">
                          {t("fields.allowScheduleTools")}
                        </Label>
                        <Switch
                          id="conv-override-schedule-tools"
                          checked={allowScheduleTools}
                          onCheckedChange={setAllowScheduleTools}
                          data-testid="conv-override-schedule-tools"
                        />
                      </div>
                      <p className="text-xs text-muted-foreground">
                        {t("fields.allowScheduleToolsWarning")}
                      </p>
                    </div>
                  </div>
                </div>
              </>
            ),
          },
          {
            id: "skills",
            label: t("sections.skills"),
            description: t("sections.skillsHelp"),
            children: (
              <>
                {/* Built-in skill allowlist — tri-state radio + chip-input for the
                 * whitelist branch. Inherit falls back to the adapter / global
                 * defaults; "all" opens every registered skill (still subject to
                 * HITL routing). */}
                <div className="flex flex-col gap-2 border-b pb-5">
                  <Label className="cursor-pointer">{t("fields.allowedSkills.label")}</Label>
                  <RadioGroup
                    value={skillMode}
                    onValueChange={(v) => setSkillMode(v as SkillAllowMode)}
                    className="flex flex-wrap gap-3 text-xs"
                  >
                    <label className="flex items-center gap-1.5">
                      <RadioGroupItem
                        value="inherit"
                        id="conv-override-skills-inherit"
                        data-testid="conv-override-skills-inherit"
                      />
                      <span>{t("fields.allowedSkills.inherit")}</span>
                    </label>
                    <label className="flex items-center gap-1.5">
                      <RadioGroupItem
                        value="all"
                        id="conv-override-skills-all"
                        data-testid="conv-override-skills-all"
                      />
                      <span>{t("fields.allowedSkills.all")}</span>
                    </label>
                    <label className="flex items-center gap-1.5">
                      <RadioGroupItem
                        value="whitelist"
                        id="conv-override-skills-whitelist"
                        data-testid="conv-override-skills-whitelist"
                      />
                      <span>{t("fields.allowedSkills.whitelist")}</span>
                    </label>
                  </RadioGroup>
                  {skillMode === "whitelist" && (
                    <div className="space-y-2">
                      <div className="flex items-center gap-2">
                        <Input
                          value={skillInput}
                          placeholder={t("fields.allowedSkills.placeholder")}
                          onChange={(e) => setSkillInput(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === ",") {
                              e.preventDefault()
                              addSkillFromInput()
                            }
                          }}
                          onBlur={() => addSkillFromInput()}
                          data-testid="conv-override-skills-input"
                          className="text-xs"
                        />
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={addSkillFromInput}
                          data-testid="conv-override-skills-add"
                        >
                          {t("fields.allowedSkills.add")}
                        </Button>
                      </div>
                      {skillIds.length > 0 && (
                        <div
                          className="flex flex-wrap gap-1.5"
                          data-testid="conv-override-skills-chips"
                        >
                          {skillIds.map((id) => (
                            <Badge key={id} variant="secondary" className="gap-1 pr-1 text-[11px]">
                              <span className="font-mono">{id}</span>
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon"
                                onClick={() => removeSkill(id)}
                                aria-label={t("fields.allowedSkills.remove", { id })}
                                data-testid={`conv-override-skills-remove-${id}`}
                                className="size-4"
                              >
                                <XIcon className="size-2.5" aria-hidden />
                              </Button>
                            </Badge>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                  <p className="text-[11px] text-muted-foreground">
                    {t("fields.allowedSkills.help")}
                  </p>
                </div>

                {/* HITL guard on write-tier skills. Inherit follows the bot (then
                 * the secure default); Require and Off are this conversation's
                 * own choice, so Require holds even on a bot that turned it off. */}
                <Alert variant="destructive" className="rounded-none border-x-0 bg-transparent">
                  <ShieldAlertIcon aria-hidden />
                  <AlertDescription>
                    <div className="flex-1 space-y-2">
                      <Label className="cursor-pointer">
                        {t("fields.requireHitlForWrites.label")}
                      </Label>
                      <RadioGroup
                        value={hitlMode}
                        onValueChange={(v) => setHitlMode(v as HitlMode)}
                        className="flex flex-wrap gap-3 text-xs"
                        data-testid="conv-override-hitl"
                      >
                        <label className="flex items-center gap-1.5">
                          <RadioGroupItem
                            value="inherit"
                            id="conv-override-hitl-inherit"
                            data-testid="conv-override-hitl-inherit"
                          />
                          <span>{t("fields.requireHitlForWrites.inherit")}</span>
                        </label>
                        <label className="flex items-center gap-1.5">
                          <RadioGroupItem
                            value="require"
                            id="conv-override-hitl-require"
                            data-testid="conv-override-hitl-require"
                          />
                          <span>{t("fields.requireHitlForWrites.require")}</span>
                        </label>
                        <label className="flex items-center gap-1.5">
                          <RadioGroupItem
                            value="off"
                            id="conv-override-hitl-off"
                            data-testid="conv-override-hitl-off"
                          />
                          <span>{t("fields.requireHitlForWrites.off")}</span>
                        </label>
                      </RadioGroup>
                      {hitlMode === "inherit" ? (
                        <p
                          className="text-xs text-muted-foreground"
                          data-testid="conv-override-hitl-inherited"
                        >
                          {inheritedHitl
                            ? t("fields.requireHitlForWrites.inheritedRequire")
                            : t("fields.requireHitlForWrites.inheritedOff")}
                        </p>
                      ) : null}
                      <p className="text-xs text-muted-foreground">
                        {t("fields.requireHitlForWrites.help")}
                      </p>
                    </div>
                  </AlertDescription>
                </Alert>
              </>
            ),
          },
        ]}
      />

      <Alert
        className="rounded-none border-x-0 bg-transparent text-xs"
        data-testid="conv-override-quiet-hours-notice"
      >
        <InfoIcon aria-hidden />
        <AlertDescription>{t("fields.advancedJsonHelp")}</AlertDescription>
      </Alert>
      {promotionDialog}
    </div>
  )
}

function adapterStatusKey(status: DelegationAdapterStatus): string {
  switch (status) {
    case "missing":
      return "delegationReadiness.adapterMissing"
    case "disabled":
      return "delegationReadiness.adapterDisabled"
    case "reauth_required":
      return "delegationReadiness.reauthRequired"
    case "degraded":
      return "delegationReadiness.adapterDegraded"
    case "starting":
      return "delegationReadiness.adapterStarting"
    case "unknown":
      return "delegationReadiness.adapterUnknown"
    case "ready":
      return "delegationReadiness.adapterReady"
  }
}

function adapterDataStatus(status: DelegationAdapterStatus): string {
  switch (status) {
    case "ready":
      return "ready"
    case "starting":
    case "unknown":
      return "unverified"
    case "reauth_required":
      return "reauth_required"
    case "disabled":
      return "disabled"
    default:
      return "missing"
  }
}

function DelegationReadinessStrip({
  adapterId,
  conversationKey,
  adapterRow,
  targetKind,
  effectiveTargetKind,
  teamId,
  workflowId,
  providerOverride,
  modelOverride,
  executableWorkflows,
  skillMode,
  skillIds,
}: {
  adapterId: string
  conversationKey: string
  adapterRow: AdapterInstanceRow | undefined
  targetKind: "inherit" | ImExecutionTarget["kind"]
  effectiveTargetKind?: ImExecutionTarget["kind"]
  teamId: string
  workflowId: string
  providerOverride: string
  modelOverride: string
  executableWorkflows: ReadonlyArray<{ id: string; name: string }> | undefined
  skillMode: SkillAllowMode
  skillIds: readonly string[]
}) {
  const t = useTranslations("inbox.conversationOverride")
  const dbEpoch = useActiveDatabaseEpoch()
  const [clockNow, setClockNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setClockNow(Date.now()), 60_000)
    return () => clearInterval(timer)
  }, [])
  const adapterHealth = useAdapterHealth(adapterId)
  const recovery = useInboundRecoveryJobs(conversationKey)
  const agentTeamsRecord = useAgentTeamStore((s) => s.teams)
  const availableTeams = useMemo(
    () => Object.values(agentTeamsRecord).map((team) => ({ id: team.id, name: team.name })),
    [agentTeamsRecord]
  )

  const availability = useProviderAvailabilityContext(true)
  const { provider: appDefaultProvider } = resolveAppDefaultModel(useModelSelectionSettings())
  const derivedDefault = useDerivedDefault(true)
  const level = decidingModelLevel([
    { provider: providerOverride, model: modelOverride },
    { provider: adapterRow?.defaultProvider, model: adapterRow?.defaultModel },
  ])
  const directProvider = level ? level.provider?.trim() : appDefaultProvider
  const directModelReady = directProvider
    ? resolveProviderAvailability(directProvider, availability).status !== "needs_setup"
    : // An alias finds its own provider, so any that runs will do.
      (level !== undefined && derivedDefault.anyReady) || derivedDefault.unsetDefaultRuns !== false

  const adapterStatus = deriveAdapterReadinessStatus({
    adapterRow,
    healthState: adapterHealth.current.state,
    healthAt: adapterHealth.current.at,
    now: clockNow,
    reauthRequired: Boolean(adapterHealth.reauthRequired),
  })

  const reportResult = useLiveQuery(async () => {
    if (typeof window === "undefined") return { epoch: dbEpoch, report: undefined }
    const mcpTables = await loadDelegationMcpTables()
    return {
      epoch: dbEpoch,
      report: await evaluateDelegationReadiness({
        adapterRow,
        adapterHealthState: adapterHealth.current.state,
        adapterHealthAt: adapterHealth.current.at,
        reauthRequired: Boolean(adapterHealth.reauthRequired),
        recoveryJobCount: recovery.jobs.length,
        recoveryRead: recovery.state === "ready",
        targetKind,
        effectiveTargetKind,
        teamId,
        workflowId,
        providerOverride,
        modelOverride,
        directModelReady,
        availableTeams,
        executableWorkflows,
        skillMode,
        skillIds,
        ...mcpTables,
        now: clockNow,
      }),
    }
  }, [
    dbEpoch,
    adapterRow,
    adapterHealth.current.state,
    adapterHealth.current.at,
    adapterHealth.reauthRequired,
    recovery.jobs.length,
    recovery.state,
    targetKind,
    effectiveTargetKind,
    teamId,
    workflowId,
    providerOverride,
    modelOverride,
    directModelReady,
    availableTeams,
    executableWorkflows,
    skillMode,
    skillIds,
    clockNow,
  ])
  const report = reportResult && reportResult.epoch === dbEpoch ? reportResult.report : undefined

  const translateDynamic = t as unknown as (
    key: string,
    values?: Record<string, string | number>
  ) => string
  const formatItem = (item: DelegationCheckItem): string => {
    if (item.reason === "target_direct_ready" && item.params?.model === "default") {
      return t("delegationReadiness.checks.target_direct_ready", {
        model: t("fields.providerModelDefault"),
      })
    }
    return translateDynamic(`delegationReadiness.checks.${item.reason}`, item.params)
  }

  return (
    <Surface
      data-testid="delegation-readiness-strip"
      className="mt-3 rounded-md border bg-muted/30 px-3 py-2.5 text-xs"
    >
      <div className="mb-1.5 flex items-center gap-1.5 font-medium text-foreground">
        <InfoIcon className="size-3.5 shrink-0 text-muted-foreground" />
        <span>{t("delegationReadiness.title")}</span>
      </div>
      <ul className="space-y-1 text-muted-foreground">
        <li data-testid="delegation-readiness-host">
          {adapterRow?.owner?.kind === "remote-host"
            ? t("delegationReadiness.hostRemote", {
                host: adapterRow.owner.hostLabel?.trim() || adapterRow.owner.hostId,
              })
            : t("delegationReadiness.hostLocal")}
        </li>
        <li
          data-testid="delegation-readiness-adapter"
          data-status={adapterDataStatus(adapterStatus)}
        >
          {t(adapterStatusKey(adapterStatus) as never)}
        </li>
        <li data-testid="delegation-readiness-recovery">
          {recovery.jobs.length > 0
            ? t("delegationReadiness.recoveryPending", { count: recovery.jobs.length })
            : recovery.state === "ready"
              ? t("delegationReadiness.recoveryClean")
              : recovery.state === "loading"
                ? t("delegationReadiness.recoveryLoading")
                : t("delegationReadiness.recoveryUnknown")}
        </li>
        {report?.items.map((item) => (
          <li
            key={item.id}
            data-testid={`delegation-readiness-item-${item.id}`}
            data-status={item.status}
          >
            {formatItem(item)}
          </li>
        ))}
      </ul>
    </Surface>
  )
}
