"use client"

// Composer model picker — the SESSION-BOUND binding of the shared
// `<ModelSelect>` control (`components/shared/model-select.tsx`).
//
// The control itself (trigger chip, provider groups, capability glyphs, Auto
// row, active-row positioning) lives in the shared component so the A2UI hub
// composer renders exactly the same picker without inheriting chat's
// persistence. What stays here is everything that is genuinely about a chat
// session: persisting to the `ChatSession` row via `lib/db/sessions.ts:
// updateSession`, the in-place `setModel` live switch, closing the runtime on a
// provider change, the optimistic label overlay, and the static chip rendered
// between sessions.
//
// The thinking level is NOT here. It used to ride along on two of those
// surfaces — a `· low` qualifier on the trigger and the full effort selector at
// the bottom of the popover — while `./effort-chip` rendered the same tier as
// its own labelled chip immediately to the right. One setting stated three
// times, twice within a centimetre of itself. The chip is the one that stayed:
// it is readable without opening anything, which the other two were not.

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { useTranslations } from "next-intl"

import { toast } from "sonner"
import { RefreshCw, SparklesIcon, TriangleAlertIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"

import { useSettingsStore } from "@/stores/settings"
import { useNewChatDraftStore } from "@/stores/chat/new-chat-draft-store"
import { sameDraftValue } from "@/lib/chat/new-chat-draft"
import { getSession, updateSessionAgentModel } from "@/lib/db/sessions"
import { persistModelSelection } from "@/lib/chat/model-selection"
import { writeSessionModel } from "@/lib/chat/session-model-choice"
import { sidecarNativeId } from "@/lib/chat/engine-session"
import {
  agentHostAvailable,
  resolveAgentExecutionEnvironment,
} from "@/lib/ai/agent/execution/host-environment"
import { useOptionalChatScope } from "@/components/chat/chat-scope-provider"
import { setSessionModel, closeSession } from "@/lib/ai/agent/execution/sidecar-client"
import type {
  ChatSession,
  ExternalAgentCogniaModelBinding,
  ExternalAgentModelChoice,
} from "@cognia/agent-config-types"
import {
  buildCoherentSessionModelPatch,
  resolveModelForBuiltInProvider,
  resolveModelDisplayName,
} from "@/lib/ai/model-options"
import { useSavedChoice } from "@/hooks/ai/use-saved-choice"
import { useComposerModel } from "@/hooks/chat/use-composer-model"
import { ModelSelect } from "@/components/shared/model-select"
import type { ModelProviderGroup } from "@/components/shared/model-select-rows"
import { DEFAULT_AUTO_ROUTING } from "@cognia/plugin-contract/types/routing/tool-route"
import {
  EXTERNAL_AGENT_PROVIDER_ID,
  cogniaGatewayGroupId,
  cogniaProviderIdFromGroupId,
  externalAgentProviderId,
  isExternalAgentProviderId,
  resolveActiveAgentModel,
  resolveExternalAgentModelSelection,
} from "@/lib/ai/agent/external/session/session-models"
import {
  agentModelSurfaceRevision,
  lastKnownNativeSurface,
  subscribeAgentModelSurface,
} from "@/lib/ai/agent/external/capability/model-surface-cache"
import { useExternalAgentModels } from "@/hooks/agent/use-external-agent-models"
import {
  useCogniaGatewayModels,
  type CogniaGatewayModelsReason,
} from "@/hooks/agent/use-cognia-gateway-models"
import { useExternalAgentStore } from "@/stores/agent/external-agent-store"
import { usePersonAgents } from "@/hooks/chat/use-person-agents"
import { usePersonModelGroups } from "@/hooks/chat/use-person-model-groups"
import { personDefaultModel } from "@/lib/chat/person-agent-choice"
import { getProviderDisplayName } from "@/lib/ai/icons"
import { runtimeRefForSession, useAgentRuntimeStore } from "@/stores/agent/agent-runtime-store"

// The reserved group id moved next to the model vocabulary it belongs to, so
// the send path can recognise a session row this picker stamped. Re-exported
// here because this is where it was first published.
export { EXTERNAL_AGENT_PROVIDER_ID } from "@/lib/ai/agent/external/session/session-models"

/**
 * The row standing for "the agent's own default model" when it has listed no
 * models of its own. Never a model id an agent reports: those are its own names,
 * and none starts with two underscores and ends with two.
 */
const AGENT_DEFAULT_MODEL_ID = "__agent-default__"

/** The i18n key for each reason the Cognia section is offered disabled. */
const COGNIA_REASON_KEYS = {
  "unsupported-runtime": "cogniaUnsupportedRuntime",
  "remote-server": "cogniaRemoteServer",
  "no-process": "cogniaNoProcess",
  "network-endpoint": "cogniaNetworkEndpoint",
  "host-update-required": "cogniaHostUpdateRequired",
  "no-eligible-models": "cogniaNoEligibleModels",
  "account-locked": "cogniaAccountLocked",
  "public-https-required": "cogniaPublicHttpsRequired",
} as const satisfies Record<CogniaGatewayModelsReason, string>

interface ModelPickerProps {
  session: ChatSession | null
  /** Disable interaction while a turn is in flight. */
  disabled?: boolean
  className?: string
  /** Short label, no chevron: see `ModelSelectProps.compactLabel`. */
  compactLabel?: boolean
  /** Open provider settings when a listed provider needs credentials/setup. */
  onConfigureProvider?: (providerId?: string) => void
}

export function ModelPicker({
  session,
  disabled,
  className,
  compactLabel,
  onConfigureProvider,
}: ModelPickerProps) {
  const scope = useOptionalChatScope()
  const t = useTranslations("chat.composer.modelPicker")
  const defaultModel = useSettingsStore((s) => s.settings?.defaultModel)
  const defaultProvider = useSettingsStore((s) => s.settings?.defaultProvider)
  const autoRouting = useSettingsStore((s) => s.settings?.autoRouting)
  const providerSettings = useSettingsStore((s) => s.settings?.providerSettings)
  const customProviders = useSettingsStore((s) => s.settings?.customProviders)
  const appAgentModelDefaults = useSettingsStore((s) => s.settings?.externalAgentModelDefaults)
  const saveSettings = useSettingsStore((s) => s.save)
  // Before a conversation exists the picks are the welcome draft's
  // (ADR-0270 §7): shown over the app defaults, written onto the row the first
  // send creates, and never into the defaults themselves.
  const draftAgentModels = useNewChatDraftStore((s) => s.draft.externalAgentModels)
  const setNewChatDraft = useNewChatDraftStore((s) => s.setNewChatDraft)
  const externalAgentModelDefaults = useMemo(
    () =>
      !session && draftAgentModels
        ? { ...appAgentModelDefaults, ...draftAgentModels }
        : appAgentModelDefaults,
    [session, appAgentModelDefaults, draftAgentModels]
  )
  const autoEnabled = autoRouting?.enabled === true
  // What the agent bound to THIS conversation offers. `agentId` is null on a
  // built-in lane, which is what keeps the picker unchanged for an ordinary
  // chat.
  const agentModels = useExternalAgentModels(session?.id)
  const agentId = agentModels.agentId
  /**
   * An external agent runs this conversation's turns.
   *
   * Then the agent's OWN models are the only choice there is. The configured
   * providers used to be listed underneath, with the provider default ticked
   * and named on the chip: a Kimi Code conversation read "Sonnet 5" while
   * Kimi ran its own model. Auto routing goes with them, because it picks a
   * provider model tier per prompt and an external agent takes none.
   */
  const externalLane = agentId !== null
  const agentLabel = agentModels.agentName ?? t("agentFallbackName")
  // Whether the store knows this agent's connection at all. A configuration
  // the paired Host owns is not in this client's store, and "not connected"
  // said about it would be a guess.
  const agentStatus = useExternalAgentStore((s) =>
    agentId && s.agents[agentId] ? (s.connectionStatus[agentId] ?? "disconnected") : null
  )
  // A local agent's own default binding (`ExternalAgentConfig.cogniaModel`).
  // A configuration the paired Host owns is not in this store: its default is
  // the Host's, and `undefined` says this client does not know it.
  const agentDefaultBinding = useExternalAgentStore((s) =>
    agentId && s.agents[agentId] ? (s.agents[agentId].cogniaModel ?? null) : undefined
  )
  const cogniaModels = useCogniaGatewayModels(session?.id)
  /** What the org serves an org member on a shared Host: their only choice. */
  const personAgents = usePersonAgents().agents
  const memberGroups = usePersonModelGroups(externalLane ? null : personAgents, session)
  const memberLane = memberGroups !== null

  // --- What this conversation runs the agent on -----------------------------
  //
  // The same resolver the send path uses, so the chip and the turn cannot
  // disagree. It reads the conversation's per-agent choice, never the
  // built-in lane's `model` / `providerOverride`.
  const [optimisticChoice, setOptimisticChoice] = useState<ExternalAgentModelChoice | null>(null)
  const [externalChoicePersisted, setExternalChoicePersisted] = useState(false)
  const [externalChoiceSource, setExternalChoiceSource] = useState(session)
  const selection = agentId
    ? resolveExternalAgentModelSelection({
        agentId,
        session,
        ...(agentDefaultBinding !== undefined ? { agentDefault: agentDefaultBinding } : {}),
        appDefaults: { externalAgentModelDefaults, defaultModel, defaultProvider },
      })
    : null
  const choice = optimisticChoice ?? selection?.choice ?? null
  const cogniaBinding = choice?.kind === "cognia" ? choice.binding : null
  /**
   * While a Cognia model is selected the agent's own session is not the one
   * open (the turn runs in a gateway task), so the agent may have nothing to
   * list. The last list of its own models this machine saw is offered
   * instead, seeded: a pick is recorded and applied by the next native turn.
   */
  const surfaceRevision = useSyncExternalStore(
    subscribeAgentModelSurface,
    agentModelSurfaceRevision,
    () => 0
  )
  const lastNative = useMemo(() => {
    void surfaceRevision
    return agentId ? lastKnownNativeSurface(agentId) : null
  }, [agentId, surfaceRevision])
  const usingLastNative = cogniaBinding !== null && lastNative !== null
  const nativeSurface = usingLastNative ? lastNative.surface : agentModels.surface

  const hasNativeList = (nativeSurface?.choices.length ?? 0) > 0
  /**
   * The agent's own models, or, with no list, one row for its own default.
   *
   * The list arrives with a native turn, and a paired Host reports none for a
   * turn on a Cognia model. Without the default row a conversation that began
   * on a Cognia model could never be switched back to the agent's own models.
   */
  const agentGroups = useMemo<ModelProviderGroup[]>(() => {
    if (!agentId) return []
    const choices = nativeSurface?.choices ?? []
    return [
      {
        providerId: externalAgentProviderId(agentId),
        providerName: agentLabel,
        models:
          choices.length > 0
            ? choices.map((choice) => ({
                id: choice.modelId,
                name: choice.name,
                // The agent's own catalog facts, drawn with the same glyphs
                // the built-in rows wear.
                contextLength: choice.capabilities?.contextWindow,
                supportsVision: choice.capabilities?.vision,
                supportsReasoning: choice.capabilities?.reasoning,
              }))
            : [{ id: AGENT_DEFAULT_MODEL_ID, name: t("agentDefaultModelRow"), hideId: true }],
      },
    ]
  }, [agentId, nativeSurface, agentLabel, t])

  /**
   * The Cognia models the agent can run on through the gateway, as one
   * section under the agent's own. Offered disabled, with the reason, where
   * the agent or the Host cannot: hiding it would leave "why can't I" with no
   * answer.
   */
  const cogniaGroups = useMemo<ModelProviderGroup[]>(() => {
    if (!agentId) return []
    const agent = agentLabel
    const status = cogniaModels.status
    if (status === "idle") return []
    const notice =
      status === "ready"
        ? t("cogniaSectionHint", { agent })
        : status === "loading"
          ? t("cogniaModelsLoading")
          : status === "error"
            ? t("cogniaModelsFailed")
            : t(COGNIA_REASON_KEYS[cogniaModels.reason ?? "unsupported-runtime"], { agent })
    const section = {
      id: "cognia-gateway",
      label: t("cogniaSection"),
      icon: <SparklesIcon className="size-3.5 shrink-0 text-primary" aria-hidden />,
      notice,
    }
    if (status !== "ready") {
      return [{ providerId: cogniaGatewayGroupId(""), providerName: "", models: [], section }]
    }
    return cogniaModels.providers.map((provider) => ({
      providerId: cogniaGatewayGroupId(provider.providerId),
      providerName: provider.providerName,
      section,
      models: provider.models.map((model) => {
        // The gateway's launch adapter refuses a model explicitly lacking
        // either; unknown stays offered, as the agent editor's picker does.
        const disabledReason =
          model.supportsTools === false
            ? t("cogniaModelNoTools")
            : model.supportsStreaming === false
              ? t("cogniaModelNoStreaming")
              : undefined
        return {
          id: model.id,
          name: model.name,
          contextLength: model.contextLength,
          supportsTools: model.supportsTools,
          supportsVision: model.supportsVision,
          supportsReasoning: model.supportsReasoning,
          ...(disabledReason ? { disabled: true, disabledReason } : {}),
        }
      }),
    }))
  }, [agentId, agentLabel, cogniaModels.status, cogniaModels.reason, cogniaModels.providers, t])
  /**
   * What to say about the agent's list, if anything.
   *
   * With no list there are several different reasons, and each reads
   * differently: still reading it, the Host has not reported it yet, asked and
   * failed, offline, or asked and offered none. With a list, the one thing
   * worth saying is when a pick cannot reach the agent until the next message.
   */
  const agentNotice = useMemo(() => {
    if (!agentId) return null
    const agent = agentLabel
    if (hasNativeList) {
      return nativeSurface?.write.kind === "session-seed" ? t("agentModelAppliesNextTurn") : null
    }
    if (agentModels.loading) return t("agentModelsLoading", { agent })
    if (agentModels.status === "deferred") return t("agentModelsDeferred", { agent })
    if (agentModels.status === "error") return t("agentModelsFailed", { agent })
    if (agentStatus !== null && agentStatus !== "connected") {
      return t("agentNotConnected", { agent })
    }
    return t("agentNoModels", { agent })
  }, [
    agentId,
    agentLabel,
    hasNativeList,
    nativeSurface,
    agentModels.loading,
    agentModels.status,
    agentStatus,
    t,
  ])
  const agentProviderMarker = agentId
    ? externalAgentProviderId(agentId)
    : EXTERNAL_AGENT_PROVIDER_ID
  // The pick on its way to the row, shown until the row carries it. `source` is
  // the row it was made over: once saved, the next one read is the truth again.
  const [pick, setPick] = useState<{
    model: string | null
    provider: string | null
    source: ChatSession | null
    saved: boolean
  } | null>(null)
  const selectionSaveRef = useRef<Promise<void> | null>(null)
  // Reset the optimistic overlay when the session or the lane changes
  // (render-time setState). A pick made for one lane says nothing about the
  // other: switching Kimi Code back to the built-in agent kept naming the Kimi
  // model until the conversation was reopened.
  const laneKey = `${session?.id ?? ""}\u0000${agentId ?? ""}`
  const externalSelectionScopeRef = useRef<{ key: string; controller: AbortController } | null>(
    null
  )
  useEffect(() => {
    const previous = externalSelectionScopeRef.current
    if (previous?.key === laneKey && !previous.controller.signal.aborted) return
    previous?.controller.abort()
    externalSelectionScopeRef.current = { key: laneKey, controller: new AbortController() }
  }, [laneKey])
  useEffect(
    () => () => {
      selectionSaveRef.current = null
    },
    [laneKey]
  )
  const [prevLaneKey, setPrevLaneKey] = useState(laneKey)
  if (prevLaneKey !== laneKey) {
    setPrevLaneKey(laneKey)
    setPick(null)
    setOptimisticChoice(null)
    setExternalChoicePersisted(false)
  }
  if (pick?.saved && session !== pick.source) setPick(null)
  const persistedAgentChoice = agentId ? session?.externalAgentModels?.[agentId] : undefined
  const sourceAgentChoice = agentId
    ? externalChoiceSource?.externalAgentModels?.[agentId]
    : undefined
  if (
    externalChoicePersisted &&
    optimisticChoice &&
    session !== externalChoiceSource &&
    (JSON.stringify(persistedAgentChoice) === JSON.stringify(optimisticChoice) ||
      JSON.stringify(persistedAgentChoice) !== JSON.stringify(sourceAgentChoice))
  ) {
    setOptimisticChoice(null)
    setExternalChoicePersisted(false)
  }

  // --- External lane -------------------------------------------------------
  //
  // The agent's own model this conversation asked for, from the resolved
  // choice above (the conversation row, or the app default a welcome-screen
  // pick writes).
  // The seeded-vs-live precedence lives in `resolveActiveAgentModel`, shared
  // with the thinking dial and the context ring so all three name one model.
  const activeAgentModel = resolveActiveAgentModel({
    choice,
    surface: nativeSurface,
    preferChoice: optimisticChoice !== null,
  })
  const agentActiveModel = activeAgentModel.modelId ?? ""
  // A Cognia model, named compactly on the chip with a Cognia glyph, and in
  // full (agent, provider, model, route) on hover.
  const cogniaProvider = cogniaBinding
    ? cogniaModels.providers.find((provider) => provider.providerId === cogniaBinding.providerId)
    : undefined
  const cogniaModelName = cogniaBinding
    ? (cogniaProvider?.models.find((model) => model.id === cogniaBinding.modelId)?.name ??
      cogniaBinding.modelId)
    : ""
  const agentTriggerLabel = cogniaBinding
    ? cogniaModelName
    : agentActiveModel
      ? (activeAgentModel.model?.name ?? agentActiveModel)
      : t("agentDefaultModel", { agent: agentLabel })
  const agentTriggerTitle = cogniaBinding
    ? t("cogniaChipTitle", {
        agent: agentLabel,
        provider: cogniaProvider?.providerName ?? cogniaBinding.providerId,
        model: cogniaModelName,
      })
    : undefined

  // --- Built-in lane -------------------------------------------------------
  //
  // `useComposerModel` gathers what the send path resolves from, so the chip
  // names the model the next turn runs on.
  const builtIn = useComposerModel(session, {
    optimistic: pick,
    // Picking Auto switches routing on with it.
    autoEnablePending: !memberLane && pick?.model === "auto" && !pick.saved,
    withoutAuto: memberLane,
    askSignIns: !externalLane && !memberLane,
  })
  const { appDefault } = builtIn
  // Whoever named the model: the conversation, its agent or the app default.
  const ownLane = !externalLane && !memberLane && !builtIn.unconfigured && !builtIn.autoRequested
  const { problem } = useSavedChoice({
    provider: ownLane ? builtIn.named.provider : undefined,
    model: ownLane ? builtIn.named.model : undefined,
    offersRouting: ownLane,
  })
  // A provider may well answer for a model its list leaves out.
  const warning =
    problem && problem.key !== "modelNotListed"
      ? "provider" in problem
        ? t(problem.key, { provider: problem.provider })
        : t(problem.key)
      : undefined
  // Before a member's conversation exists, name what it will start on: the
  // same pick `startNewSession` seeds it with.
  const memberDefault =
    personAgents && memberLane && !session ? personDefaultModel(personAgents, {}, appDefault) : null
  const memberPick = builtIn.sessionModel ? null : memberDefault
  // An alias is named as itself, without the provider it happens to start with.
  const activeBuiltInProvider =
    memberPick?.providerOverride ?? (builtIn.alias ? "" : builtIn.provider)
  const activeModel = externalLane
    ? (cogniaBinding?.modelId ??
      (agentActiveModel || (hasNativeList ? agentActiveModel : AGENT_DEFAULT_MODEL_ID)))
    : (memberPick?.model ?? (builtIn.autoRequested ? "auto" : (builtIn.alias ?? builtIn.modelId)))
  const activeProvider = externalLane
    ? cogniaBinding
      ? cogniaGatewayGroupId(cogniaBinding.providerId)
      : agentProviderMarker
    : activeBuiltInProvider

  /**
   * Record what this conversation runs the agent on.
   *
   * In the conversation's own per-agent column, or before a conversation
   * exists, in the welcome draft the first send writes over the per-agent
   * picks the new row inherits; a pick equal to the app default is no pick.
   * Never in `model` / `providerOverride`: those are the built-in lane's pick,
   * and it survives every switch to and from an agent untouched.
   */
  const writeAgentChoice = async (next: ExternalAgentModelChoice) => {
    if (!agentId) return
    if (session?.id) {
      await updateSessionAgentModel(session.id, agentId, next)
      return
    }
    const picks = { ...useNewChatDraftStore.getState().draft.externalAgentModels }
    if (sameDraftValue(next, appAgentModelDefaults?.[agentId])) delete picks[agentId]
    else picks[agentId] = next
    setNewChatDraft({ externalAgentModels: Object.keys(picks).length > 0 ? picks : undefined })
  }

  const saveExternalSelection = (
    next: ExternalAgentModelChoice,
    key: "agentModelSwitchFailed" | "cogniaModelSwitchFailed",
    apply?: () => Promise<void>
  ) => {
    let scope = externalSelectionScopeRef.current
    if (!scope || scope.key !== laneKey) return
    if (scope.controller.signal.aborted) {
      scope = { key: laneKey, controller: new AbortController() }
      externalSelectionScopeRef.current = scope
    }
    const externalSelectionScope = scope
    setOptimisticChoice(next)
    setExternalChoicePersisted(false)
    setExternalChoiceSource(session)
    const runtimeKey = JSON.stringify(runtimeRefForSession(session?.id))
    const unsubscribeRuntime = useAgentRuntimeStore.subscribe(() => {
      if (JSON.stringify(runtimeRefForSession(session?.id)) !== runtimeKey) {
        externalSelectionScope.controller.abort()
      }
    })
    const save = persistModelSelection(
      session?.id ?? null,
      async () => {
        await apply?.()
        externalSelectionScope.controller.signal.throwIfAborted()
        await writeAgentChoice(next)
      },
      externalSelectionScope.controller.signal
    )
    void save.then(unsubscribeRuntime, unsubscribeRuntime)
    selectionSaveRef.current = save
    void save.then(
      () => {
        if (selectionSaveRef.current !== save) return
        selectionSaveRef.current = null
        if (session?.id) setExternalChoicePersisted(true)
        else setOptimisticChoice(null)
      },
      (err: unknown) => {
        if (selectionSaveRef.current !== save) return
        selectionSaveRef.current = null
        setOptimisticChoice(null)
        setExternalChoicePersisted(false)
        if (externalSelectionScope.controller.signal.aborted) return
        toast.error(t(key, { reason: err instanceof Error ? err.message : String(err) }))
      }
    )
  }

  const handleSelectAgentModel = (modelId: string) => {
    if (modelId === AGENT_DEFAULT_MODEL_ID) {
      // No list means no session of the agent's own to write to: the next turn
      // runs natively on whatever the agent defaults to.
      const next: ExternalAgentModelChoice = { kind: "native" }
      saveExternalSelection(next, "agentModelSwitchFailed")
      return
    }
    const next: ExternalAgentModelChoice = { kind: "native", modelId }
    // If a live native session is still open on `agentModels.surface`, push the
    // model change to it even when `usingLastNative` was displaying cached choices
    // while switching back from a Cognia gateway model; otherwise the next render
    // falls back to `agentModels.surface.currentModelId` and appears stuck.
    const liveNativeOpen =
      agentModels.surface !== null &&
      agentModels.surface.write.kind !== "none" &&
      agentModels.surface.write.kind !== "session-seed"
    saveExternalSelection(
      next,
      "agentModelSwitchFailed",
      !usingLastNative || liveNativeOpen ? () => agentModels.select(modelId) : undefined
    )
  }

  const handleSelectCogniaModel = (providerId: string, modelId: string) => {
    // The account a previous pick on the same provider pinned stays pinned;
    // otherwise the provider default is resolved when the task starts.
    const binding: ExternalAgentCogniaModelBinding = {
      providerId,
      modelId,
      ...(cogniaBinding?.providerId === providerId && cogniaBinding.accountId !== undefined
        ? { accountId: cogniaBinding.accountId }
        : {}),
    }
    const next: ExternalAgentModelChoice = { kind: "cognia", binding }
    // Nothing to write to the agent now: the next turn starts (or resumes)
    // the gateway task this binding names.
    saveExternalSelection(next, "cogniaModelSwitchFailed")
  }

  const handleSelect = ({ providerId, modelId }: { providerId: string; modelId: string }) => {
    if (isExternalAgentProviderId(providerId)) {
      handleSelectAgentModel(modelId)
      return
    }
    const cogniaProviderId = cogniaProviderIdFromGroupId(providerId)
    if (cogniaProviderId) {
      if (externalLane) handleSelectCogniaModel(cogniaProviderId, modelId)
      return
    }
    // Only the agent's own models and its Cognia section are offered on an
    // external lane, so a provider pick cannot come from there. Refused
    // rather than written: the built-in lane's pick is not a choice made for
    // an agent.
    if (externalLane) return
    const prevProvider = activeProvider
    // An alias has no provider: the empty id its group reports.
    return commitPick(modelId, providerId || null, async () => {
      const { settings } = useSettingsStore.getState()
      if (!session) {
        // No conversation yet: the welcome draft's pick. Read the policy when
        // this queued operation starts: an earlier Auto save may have enabled
        // routing since this click was rendered. The model the welcome would
        // start on anyway (the draft character's, else the default) is no pick.
        const baseline = builtIn.inherited(settings?.autoRouting)
        const isDefault =
          !baseline.autoRequested &&
          modelId === baseline.model &&
          providerId === (baseline.alias ? "" : baseline.provider)
        setNewChatDraft(
          isDefault
            ? { model: undefined, providerOverride: undefined }
            : { model: modelId, providerOverride: providerId || undefined }
        )
        return
      }
      const onHost = await writeSessionModel(
        session.id,
        buildCoherentSessionModelPatch({
          nextModel: modelId,
          nextProvider: providerId || undefined,
          session,
          settings,
          inheritedProvider: builtIn.inherited().provider,
        })
      )
      if (onHost || !agentHostAvailable(resolveAgentExecutionEnvironment())) return
      return async () => {
        // The next turn picks the alias's provider, as with Auto.
        if (!providerId) return resetBuiltInRuntime(session.id)
        if (providerId === prevProvider) {
          try {
            await (scope?.sessionId === session.id && scope.setModel
              ? scope.setModel(modelId)
              : setSessionModel(session.id, modelId))
            toast.success(t("liveSwitched", { model: modelId }))
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            if (!message.includes("no_active_session")) toast.error(t("liveSwitchFailed"))
          }
          return
        }
        await resetBuiltInRuntime(session.id)
        if (sidecarNativeId(session.engineSession)) {
          toast.info(
            t("providerSwitchedContextNotice", { provider: getProviderDisplayName(providerId) })
          )
        }
      }
    })
  }

  const resetBuiltInRuntime = async (sessionId: string) => {
    const reset =
      scope?.sessionId === sessionId && scope.resetRuntime
        ? scope.resetRuntime()
        : closeSession(sessionId)
    // A missing/already-closed runtime does not prevent the persisted choice.
    await reset.catch(() => undefined)
  }

  /**
   * Show a pick at once and save it. Resolves to whether it was accepted.
   * `write` may return a step that brings a running engine along: by then the
   * row holds the pick, so the row is what the picker shows.
   */
  const commitPick = (
    model: string | null,
    provider: string | null,
    write: () => Promise<void | (() => Promise<void>)>
  ): Promise<boolean> => {
    const shown = { model, provider, source: session, saved: false }
    setPick(shown)
    const save = persistModelSelection(session?.id ?? null, async () => {
      const applyLive = await write()
      // The welcome draft already answers. A row does with its next read.
      setPick((now) => (now === shown ? (session ? { ...shown, saved: true } : null) : now))
      await applyLive?.()
    })
    selectionSaveRef.current = save
    return save.then(
      () => {
        if (selectionSaveRef.current === save) selectionSaveRef.current = null
        return true
      },
      (error: unknown) => {
        // A newer pick for the conversation replaced this one. Without one the
        // failure is said, also after the user moved to another conversation.
        const replaced = selectionSaveRef.current !== null && selectionSaveRef.current !== save
        if (selectionSaveRef.current === save) selectionSaveRef.current = null
        setPick((now) => (now === shown ? null : now))
        if (!replaced) {
          toast.error(
            t("cogniaModelSwitchFailed", {
              reason: error instanceof Error ? error.message : String(error),
            })
          )
        }
        return false
      }
    )
  }

  const handleSelectAuto = () => {
    // Routing has to be on for Auto to mean anything.
    const enableAuto = async () => {
      if (useSettingsStore.getState().settings?.autoRouting?.enabled) return
      await saveSettings(({ autoRouting: saved }) => ({
        autoRouting: { ...(saved ?? DEFAULT_AUTO_ROUTING), enabled: true },
      }))
    }
    void commitPick("auto", null, async () => {
      if (!session) {
        // Whether the welcome starts on Auto is the draft's (ADR-0270 §7),
        // never the app's default selection; when the welcome would start on
        // Auto anyway, Auto is no pick.
        await enableAuto()
        const { settings } = useSettingsStore.getState()
        setNewChatDraft({
          model: builtIn.inherited(settings?.autoRouting).autoRequested ? undefined : "auto",
          providerOverride: undefined,
        })
        return
      }
      // The conversation first: a refused pick must not switch routing on for
      // the whole app. If switching it on then fails, the pick goes back.
      const before = await getSession(session.id)
      const onHost = await writeSessionModel(
        session.id,
        buildCoherentSessionModelPatch({ nextModel: "auto", session })
      )
      try {
        await enableAuto()
      } catch (error) {
        await writeSessionModel(session.id, {
          model: before?.model,
          providerOverride: before?.providerOverride,
          accountId: before?.accountId,
        })
        throw error
      }
      if (!onHost && agentHostAvailable(resolveAgentExecutionEnvironment())) {
        return () => resetBuiltInRuntime(session.id)
      }
    })
  }

  const inheritedSelection = builtIn.inherited()
  const inheritedModel = resolveModelForBuiltInProvider(
    inheritedSelection.provider,
    inheritedSelection.model,
    providerSettings,
    customProviders
  )
  const inheritedModelLabel = inheritedSelection.autoRequested
    ? t("autoModel")
    : (inheritedSelection.alias ??
      (inheritedModel &&
        resolveModelDisplayName(
          inheritedSelection.provider,
          inheritedModel,
          providerSettings,
          customProviders
        )))
  const canResetToInherited = Boolean(
    session?.id &&
    !externalLane &&
    !memberLane &&
    !isExternalAgentProviderId(session.providerOverride) &&
    (session.model !== undefined || session.providerOverride !== undefined)
  )
  const handleResetToInherited = () => {
    if (!session) return
    const providerChanges = activeProvider !== inheritedSelection.provider
    void commitPick(null, null, async () => {
      const onHost = await writeSessionModel(
        session.id,
        buildCoherentSessionModelPatch({ nextModel: undefined, session })
      )
      toast.success(t("resetToInheritedDone"))
      if (!onHost && providerChanges && agentHostAvailable(resolveAgentExecutionEnvironment())) {
        return () => resetBuiltInRuntime(session.id)
      }
    })
  }

  // Only where asking again can learn something: a paired Host's lane gets its
  // list with a turn, and a button that does nothing there is a dead control.
  const refreshAgentModelsButton = agentModels.canRefresh ? (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      // Sized to the heading row it sits in (`h-6`), so the row stays the
      // height of a plain group heading.
      className="h-6 gap-1.5 px-1.5 text-xs font-normal"
      disabled={agentModels.loading}
      onClick={agentModels.refresh}
      aria-label={t("refreshAgentModels")}
    >
      <RefreshCw
        className={cn("size-3", agentModels.loading && "animate-spin motion-reduce:animate-none")}
      />
      {t("refreshAgentModels")}
    </Button>
  ) : null

  // Between sessions this used to render a plain `<span>`: a label that looked
  // like the chip and could not be opened. The model it named was the app
  // default, which IS what the next turn will use, so there was a real choice
  // being shown and no way to make it. The control stays a control, and
  // `handleSelect` writes the default when there is no row to override.
  return (
    <ModelSelect
      model={activeModel}
      provider={activeProvider}
      onSelect={handleSelect}
      onSelectAuto={externalLane || memberLane ? undefined : handleSelectAuto}
      offersAliases={!externalLane && !memberLane}
      onResetToInherited={canResetToInherited ? handleResetToInherited : undefined}
      inheritedModelLabel={canResetToInherited ? inheritedModelLabel : undefined}
      hideProviderGroups={externalLane || memberLane}
      triggerLabel={
        externalLane
          ? agentTriggerLabel
          : builtIn.unconfigured && !memberLane
            ? t(builtIn.derivedDefault.anyReady ? "chooseModel" : "noModelConfigured")
            : undefined
      }
      triggerIcon={
        externalLane && cogniaBinding ? (
          <SparklesIcon className="size-3.5 shrink-0 text-primary" aria-label={t("cogniaGlyph")} />
        ) : warning ? (
          <TriangleAlertIcon className="size-3.5 shrink-0 text-destructive" />
        ) : undefined
      }
      triggerTitle={warning ?? agentTriggerTitle}
      leadingGroups={
        externalLane
          ? [
              ...agentGroups.map((group) => ({
                ...group,
                ...(refreshAgentModelsButton ? { headingAction: refreshAgentModelsButton } : {}),
              })),
              ...cogniaGroups,
            ]
          : (memberGroups ?? undefined)
      }
      leadingNotice={
        externalLane && agentNotice ? (
          <span className="flex flex-col gap-1" aria-live="polite">
            <span>{agentNotice}</span>
          </span>
        ) : memberGroups?.length === 0 ? (
          <span aria-live="polite">{t("memberNoModels")}</span>
        ) : warning ? (
          <span className="text-destructive">{warning}</span>
        ) : null
      }
      // The agent opens its session on the first turn, and nothing in any store
      // announces it. Without this the hook's one resolve, taken before that
      // turn, leaves the picker on "nothing open" for good.
      onOpen={
        agentModels.canRefresh || cogniaModels.lane === "host"
          ? () => {
              if (agentModels.canRefresh) agentModels.refresh()
              // The Host's providers and accounts can change between opens.
              if (cogniaModels.lane === "host") cogniaModels.refresh()
            }
          : undefined
      }
      autoEnabled={autoEnabled}
      onConfigureProvider={onConfigureProvider}
      disabled={disabled}
      className={className}
      compactLabel={compactLabel}
    />
  )
}
