"use client"

import { useCallback, useMemo } from "react"

import { useModelSelectionSettings } from "@/hooks/ai/use-model-settings"
import { useDerivedDefault, useProviderCatalogRevision } from "@/hooks/ai/use-provider-availability"
import { usePresetCatalog } from "@/hooks/agent/use-preset-catalog"
import {
  resolveAppDefaultModel,
  resolveEffectiveBuiltInModelSelection,
  type EffectiveBuiltInModelSelection,
  type ModelSource,
} from "@/lib/ai/app-default-model"
import { resolveModelForBuiltInProvider, type DerivedDefault } from "@/lib/ai/model-options"
import { aliasStartModel } from "@/lib/ai/routing/auto-model-resolution"
import { conversationModeModel } from "@/lib/chat/conversation-mode-model"
import { useOptionalCharacter, useOptionalPresets } from "@/lib/data-hooks/context"
import {
  useCompositionForSession,
  useRuntimeRefForSession,
} from "@/stores/agent/agent-runtime-store"
import { useComposerCharacterId } from "@/hooks/chat/use-composer-character-id"
import { useNewChatDraftModelFields } from "@/stores/chat/new-chat-draft-store"
import type { AppSettings, ChatSession } from "@cognia/agent-config-types"

export type ComposerModelSession = Pick<
  ChatSession,
  "id" | "model" | "providerOverride" | "characterId" | "kind" | "engineMode"
>

export interface ComposerModelOptions {
  /** A pick whose write is still in flight. */
  optimistic?: ModelSource | null
  autoEnablePending?: boolean
  /** The conversation cannot use Auto (an org member's lane). */
  withoutAuto?: boolean
  /** Ask the native host for sign-ins nobody has asked about. */
  askSignIns?: boolean
}

export interface ComposerModel extends EffectiveBuiltInModelSelection {
  /**
   * The model a window size, price or capability is read from: the one the turn
   * runs on. Before routing has chosen it is the app default for Auto and the
   * model an alias would start with (`provider` is that model's then). Empty
   * when none is known.
   */
  modelId: string
  derivedDefault: DerivedDefault
  /**
   * What the conversation starts on without its own pick, or without the
   * welcome draft's, under these Auto settings.
   */
  inherited: (autoRouting?: AppSettings["autoRouting"]) => EffectiveBuiltInModelSelection
}

/**
 * The built-in model the next turn starts on, for every control beside the
 * composer. It gathers the same sources the send path does, so a chip, a
 * context ring and the turn name one model. With no conversation it answers for
 * the one the welcome would start: the draft, the workspace's default agent and
 * the default preset.
 */
export function useComposerModel(
  session: ComposerModelSession | null | undefined,
  options: ComposerModelOptions = {}
): ComposerModel {
  const { optimistic, autoEnablePending, withoutAuto = false, askSignIns = false } = options
  const derivedDefault = useDerivedDefault(askSignIns)
  const revision = useProviderCatalogRevision()
  const saved = useModelSelectionSettings()
  const settings = useMemo(
    () => (withoutAuto ? { ...saved, autoRouting: undefined } : saved),
    [saved, withoutAuto]
  )
  const { autoRouting } = settings
  const draftModel = useNewChatDraftModelFields()
  const characterId = useComposerCharacterId(session)
  const character = useOptionalCharacter(characterId)
  const presets = useOptionalPresets()
  const runtimeRef = useRuntimeRefForSession(session?.id)
  const composition = useCompositionForSession(session?.id)
  // Resolving the mode reads the preset catalog; this is what follows it.
  const presetCatalog = usePresetCatalog()

  const sessionKind = session?.kind
  const engineMode = session?.engineMode
  const modeModel = useMemo(
    () =>
      conversationModeModel({
        session: { kind: sessionKind, engineMode },
        runtimeRef,
        composition,
        settings: { claudeCodeRuntime: settings.claudeCodeRuntime },
      }) ?? {},
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sessionKind, engineMode, runtimeRef, composition, settings.claudeCodeRuntime, presetCatalog]
  )

  // `createSession` applies the default preset only to a chat nothing else
  // was chosen for, and its model only where the app has no default.
  const autoByDefault = autoRouting?.enabled && autoRouting.defaultSelection === "auto"
  const defaultPreset =
    session || characterId || autoByDefault || resolveAppDefaultModel(settings).model
      ? undefined
      : presets?.find((preset) => preset.isDefault)
  const presetModel = defaultPreset?.model
  const presetProvider = presetModel ? defaultPreset?.providerId : undefined

  const inherited = useCallback(
    (routing: AppSettings["autoRouting"] = autoRouting) =>
      resolveEffectiveBuiltInModelSelection({
        character,
        appSettings: { ...settings, autoRouting: withoutAuto ? undefined : routing },
        inherited: [modeModel, { model: presetModel, provider: presetProvider }],
        ...derivedDefault,
      }),
    [
      character,
      settings,
      autoRouting,
      withoutAuto,
      modeModel,
      presetModel,
      presetProvider,
      derivedDefault,
    ]
  )
  const own = session ?? draftModel
  return useMemo(() => {
    const selection = resolveEffectiveBuiltInModelSelection({
      session: own,
      character,
      appSettings: settings,
      optimistic,
      inherited: [modeModel, { model: presetModel, provider: presetProvider }],
      autoEnablePending,
      ...derivedDefault,
    })
    const answer = { ...selection, derivedDefault, inherited }
    if (selection.unconfigured) return { ...answer, modelId: "" }
    if (selection.alias) {
      const start = aliasStartModel(selection.alias, settings)
      return start
        ? { ...answer, provider: start.providerId, modelId: start.modelId }
        : { ...answer, modelId: "" }
    }
    const modelId = resolveModelForBuiltInProvider(
      selection.provider,
      selection.autoRequested ? selection.appDefault.model : selection.model,
      settings.providerSettings,
      settings.customProviders
    )
    return { ...answer, modelId: modelId ?? "" }
    // The model catalog is read inside, outside React's view.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    own,
    character,
    settings,
    revision,
    optimistic,
    modeModel,
    presetModel,
    presetProvider,
    autoEnablePending,
    derivedDefault,
    inherited,
  ])
}
