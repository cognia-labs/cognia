"use client"

// The main window's end of the pet card bridge (ADR-0273 §5, plan §4.2). The
// card is a view over this window's runtime: this host answers its requests
// through the main window's own paths (the chat runtime's send, stop and
// approval bridges, the transcript pages paired devices read, the pet
// lifecycle) and tells it when the pet conversation's state changes. It
// renders nothing; `PetMainRuntime` mounts it in the main desktop window while
// the pet is on.

import { useCallback, useEffect, useRef, useState } from "react"
import { liveQuery } from "dexie"
import { useTranslations } from "next-intl"
import type { ChatSession, PendingApproval } from "@cognia/agent-config-types"
import { useComposerImageInput } from "@/components/chat/composer/hooks/use-composer-image-input"
import { answerChatApproval, stopChatTurn } from "@/hooks/chat/chat-control-bridge"
import { submitChatMessage } from "@/hooks/chat/chat-send-bridge"
import { useTopic } from "@/hooks/use-topic"
import type { PreparedOutboundAttachment } from "@/lib/chat/attachments/prepare-outbound"
import { focusSessionInItsWorkspace } from "@/lib/chat/focus-session"
import { DataAdapterProvider } from "@/lib/data-hooks/context"
import { dexieAdapter } from "@/lib/data-hooks/dexie-adapter"
import { listResolvedCharacters, resolveCharacterById } from "@/lib/db/characters"
import { getMessageMedia } from "@/lib/db/message-media"
import { isMessageMediaReferencedBySession } from "@/lib/db/message-media-refs"
import { getPetState } from "@/lib/db/pet"
import { getSessionState, markSessionRead } from "@/lib/db/session-state"
import { getSession } from "@/lib/db/sessions"
import { clearPetActivity, openPetActivity } from "@/lib/pet/activity/commands"
import type { PetActivity } from "@/lib/pet/activity/tray"
import { createPetCardCalls, type PetCardCalls } from "@/lib/pet/card/call-host"
import { createPetCardDictations } from "@/lib/pet/card/dictation-host"
import { petCardDictationEngine, petCardDictationPrefs } from "@/lib/pet/card/dictation-prefs"
import { startMainCardBridge, type MainCardBridge } from "@/lib/pet/card/bridge"
import {
  petCardApprovalsOf,
  petCardLiveTailOf,
  petCardStateOf,
  samePetCardApprovals,
  samePetCardState,
  type PetCardSliceView,
  type PetCardUnreadView,
} from "@/lib/pet/card/main-state"
import {
  PET_CARD_PANE_ID,
  type PetCardAttachmentState,
  type PetCardConversationState,
  type PetCardDictationUpdate,
  type PetCardImageInput,
  type PetCardSnapshot,
} from "@/lib/pet/card/protocol"
import { createPetCardService, type PetCardServiceDeps } from "@/lib/pet/card/service"
import {
  patchPetCardSettings,
  petCardShortcutOfferPending,
  takePetCardMessageTarget,
} from "@/lib/pet/card/window"
import {
  choosePet,
  clearPetConversation,
  createPetFromTemplate,
  ensurePetConversation,
} from "@/lib/pet/conversation"
import { requestPetConversation } from "@/lib/pet/open-conversation"
import type { PetTemplateCopy } from "@/lib/pet/template"
import { stopDeliverySource } from "@/lib/pet/delivery/live"
import { openDeliverySource } from "@/lib/pet/delivery/open-source"
import { answerTopicOffer, topicStanding } from "@/lib/pet/push/watch-list"
import { requestPetSettings } from "@/lib/pet/settings-panes"
import { loadPort } from "@/lib/modules/ports"
import { ensureSpeechProviderKeys, subscribeSpeechProviderKeys } from "@/lib/speech/provider-keys"
import { normalizeDictationHotwords, speechSettingsView } from "@/lib/speech/settings"
import { readTopic, subscribeTopic } from "@/lib/runtime/topics"
import { showMainWindow } from "@/lib/tauri/overlay-windows"
import { liveVoiceCallAvailability } from "@/lib/voice/live/availability"
import type { LiveVoiceCallPhase } from "@/lib/runtime/live-voice-call"
import { useChatStore } from "@/stores/chat/chat-store"

const MEDIA_HASH = /^[a-f0-9]{64}$/

function sliceOf(conversationId: string): PetCardSliceView | undefined {
  return useChatStore.getState().sessions[conversationId]
}

async function readBytes(blob: Blob): Promise<Uint8Array> {
  return new Uint8Array(await blob.arrayBuffer())
}

/** What the pet says of itself, for a call that speaks as it. */
async function petPersona(): Promise<string | undefined> {
  const { characterId } = await getPetState()
  return characterId ? (await resolveCharacterById(characterId))?.systemPrompt : undefined
}

/** The activity tray as the host was last given it, and what its rows do. */
export interface PetCardActivitySource {
  current(): PetActivity
  navigate(href: string): void
}

/** The live wiring of the card service. */
export function livePetCardServiceDeps(
  templateCopy: () => PetTemplateCopy,
  conversationState: (conversationId: string) => Promise<PetCardConversationState>,
  attachmentChanged: (uploadId: string, state: PetCardAttachmentState) => void,
  dictationUpdated: (dictationId: string, update: PetCardDictationUpdate) => void,
  activity: PetCardActivitySource,
  calls: PetCardCalls,
  /** Where this window shows what the running call handed over. */
  callTaskPage: () => string | null
): PetCardServiceDeps<PreparedOutboundAttachment> {
  return {
    conversationId: () => readTopic("pet.conversation")?.conversationId ?? null,
    async snapshot(): Promise<PetCardSnapshot> {
      const state = await getPetState()
      const empty: PetCardSnapshot = {
        pet: null,
        conversationId: null,
        dndUntil: state.dndUntil,
        state: null,
        approvals: [],
        liveTail: [],
        offerShortcut: false,
        dictation: petCardDictationPrefs(speechSettingsView.get()),
        activity: activity.current(),
        call: liveVoiceCallAvailability(),
      }
      // The pet's conversation, repaired or recreated when something else
      // removed it (plan §5). With the pet off the topic is null and the card
      // has nothing to show.
      if (readTopic("pet.conversation") === undefined) return empty
      const ensured = await ensurePetConversation()
      if (ensured.status === "no-pet") return empty
      const pet = (await resolveCharacterById(ensured.characterId)) ?? null
      if (!pet) return empty
      const slice = sliceOf(ensured.conversationId)
      return {
        pet,
        conversationId: ensured.conversationId,
        dndUntil: state.dndUntil,
        state: await conversationState(ensured.conversationId),
        approvals: petCardApprovalsOf(slice),
        liveTail: petCardLiveTailOf(slice),
        offerShortcut: petCardShortcutOfferPending(),
        dictation: petCardDictationPrefs(speechSettingsView.get()),
        activity: activity.current(),
        call: liveVoiceCallAvailability(),
      }
    },
    async readTimeline(request) {
      const { readTranscriptTimeline } = await import("@/lib/companion/desktop-message-source")
      return readTranscriptTimeline(request)
    },
    takeMessageTarget: takePetCardMessageTarget,
    async locateMessage(request) {
      const { locateTranscriptMessage } = await import("@/lib/companion/desktop-message-source")
      return locateTranscriptMessage(request)
    },
    async readTurnMessages(request) {
      const { readTranscriptTurnMessages } = await import("@/lib/companion/desktop-message-source")
      return readTranscriptTurnMessages(request)
    },
    async readMedia(conversationId, hash, variant) {
      // Only bytes the conversation references, read under the same rule the
      // paired devices' media requests follow.
      if (!MEDIA_HASH.test(hash)) return null
      if (!(await isMessageMediaReferencedBySession(conversationId, hash))) return null
      const media = await getMessageMedia(hash)
      if (!media) return null
      const blob = variant === "thumbnail" ? (media.thumbBlob ?? media.blob) : media.blob
      if (!blob) return null
      return { mediaType: blob.type || media.mediaType, bytes: await readBytes(blob) }
    },
    async send(conversationId, { text, attachments, confirmedLarge }) {
      if (attachments.length === 0) return submitChatMessage(conversationId, text)
      // What the main composer does with its staged files: build the message
      // from the prepared results, refuse it whole when one is unusable, and
      // ask before it carries more than the inline ceiling.
      const { buildSendContent, INLINE_TOKEN_CEILING } =
        await import("@/lib/chat/attachments/send-content")
      const built = await buildSendContent(
        text,
        attachments.map((attachment) => attachment.submitted),
        {
          precomputed: new Map(
            attachments.map(({ submitted, extracted }) => [submitted.id, extracted])
          ),
        }
      )
      if (built.rejected.length > 0) return "attachment-rejected"
      if (built.tokens > INLINE_TOKEN_CEILING && !confirmedLarge) {
        return { largeTokens: built.tokens }
      }
      return submitChatMessage(conversationId, built.content, built.manifest)
    },
    async prepareAttachment({ uploadId, file }, signal, onProgress) {
      const { prepareOutboundAttachment } = await import("@/lib/chat/attachments/prepare-outbound")
      return prepareOutboundAttachment({ id: uploadId, file, signal, onProgress })
    },
    attachmentChanged,
    dictations: createPetCardDictations({
      engine: () => petCardDictationEngine(speechSettingsView.get()),
      async startEngine(request) {
        const speech = await loadPort("speech")
        if (!speech) throw Object.assign(new Error("no speech port"), { code: "unsupported" })
        return speech.dictation.start(request)
      },
      emit: dictationUpdated,
    }),
    async formatDictation(conversationId, text) {
      const prefs = speechSettingsView.get()?.dictation
      const { formatDictation } = await import("@/lib/chat/completion/dictation")
      return formatDictation({
        text,
        style: prefs?.style ?? "auto",
        hotwords: normalizeDictationHotwords(prefs?.hotwords),
        session: (await getSession(conversationId)) ?? null,
        // The formatter bounds itself; the card has no way to take it back.
        signal: new AbortController().signal,
      })
    },
    async stop(conversationId) {
      const status = sliceOf(conversationId)?.status
      if (status !== "streaming" && status !== "awaiting_approval") return "idle"
      return (await stopChatTurn(conversationId)) ? "stopped" : "unavailable"
    },
    pendingApproval: (conversationId, approvalRequestId) =>
      sliceOf(conversationId)?.pendingApprovals.find(
        (candidate) =>
          candidate.requestId === approvalRequestId && candidate.status !== "interrupted"
      ) ?? null,
    answerApproval: (approval, decision, options) =>
      answerChatApproval(approval, decision, options),
    dismissApproval(conversationId, approvalRequestId) {
      const notice = sliceOf(conversationId)?.pendingApprovals.find(
        (candidate) =>
          candidate.requestId === approvalRequestId && candidate.status === "interrupted"
      )
      if (!notice) return false
      useChatStore.getState().clearApproval(approvalRequestId, conversationId)
      return true
    },
    markRead: (conversationId, readThrough) => markSessionRead(conversationId, readThrough),
    async clear() {
      const state = await getPetState()
      if (!state.characterId) return null
      const result = await clearPetConversation()
      // The main window follows the cleared conversation the way the list's
      // Clear does, so it never stays on a deleted one.
      const active = useChatStore.getState().activeSessionId
      if (result.previousConversationId && active === result.previousConversationId) {
        await focusSessionInItsWorkspace(result.conversationId)
      }
      return {
        conversationId: result.conversationId,
        previousConversationKept: result.previousConversationKept,
      }
    },
    async openInMain(target) {
      if (target === "conversation") {
        requestPetConversation()
        return
      }
      // The main window may be hidden behind the card: bring it forward.
      void showMainWindow()
      if (target === "call-window") {
        const { useDesktopChoice } = await import("@/lib/voice/live/desktop-choice")
        useDesktopChoice.getState().ask()
        return
      }
      if (target === "call-tasks") {
        const page = callTaskPage()
        if (page) activity.navigate(page)
        return
      }
      const pane =
        target === "pet-pushes" ? "pushes" : target === "pet-deliveries" ? "deliveries" : "pet"
      requestPetSettings({ pane })
    },
    async answerShortcutOffer(take) {
      await patchPetCardSettings({ shortcutOffered: true })
      if (!take) return
      void showMainWindow()
      requestPetSettings({ pane: "windows" })
    },
    openSource: openDeliverySource,
    stopSource: stopDeliverySource,
    calls,
    persona: petPersona,
    openActivity: (rowId) => openPetActivity(activity.current(), rowId, activity.navigate),
    clearActivity: (rowIds) => clearPetActivity(activity.current(), rowIds),
    topicStanding,
    answerTopic: answerTopicOffer,
    async pickerOptions() {
      const characters = await listResolvedCharacters()
      return {
        characters: characters.map((character) => ({
          characterId: character.id,
          name: character.name,
          avatarColor: character.avatarColor,
          ...(character.avatarEmoji ? { avatarEmoji: character.avatarEmoji } : {}),
        })),
      }
    },
    async choosePet(choice) {
      const ready =
        "characterId" in choice
          ? await choosePet(choice.characterId)
          : await createPetFromTemplate(choice.template.name, templateCopy())
      return ready.conversationId
    },
    holdPane: (conversationId) =>
      useChatStore.getState().retainPane(conversationId, PET_CARD_PANE_ID),
    releasePane: (conversationId) =>
      useChatStore.getState().releasePane(conversationId, PET_CARD_PANE_ID),
    setTimer: (run, ms) => setTimeout(run, ms),
    clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  }
}

/** The conversation's revision and unread pointer, read together. */
async function readConversationRows(conversationId: string): Promise<{
  revision: number
  unread: PetCardUnreadView | undefined
}> {
  const [session, unread] = await Promise.all([
    getSession(conversationId),
    getSessionState(conversationId),
  ])
  return { revision: session?.transcriptRevision ?? 0, unread }
}

/**
 * Whether the pet conversation's model sees images, by the main composer's own
 * check. A component because that check is a hook over the agent, the
 * Character and the settings; it says the verdict and draws nothing.
 */
function PetCardImageInputWatch({
  conversationId,
  onChange,
}: {
  conversationId: string
  onChange: (verdict: PetCardImageInput | null) => void
}): null {
  const [session, setSession] = useState<ChatSession | null>(null)
  useEffect(() => {
    const subscription = liveQuery(() => getSession(conversationId)).subscribe({
      next: (row) => setSession(row ?? null),
      error: () => setSession(null),
    })
    return () => subscription.unsubscribe()
  }, [conversationId])
  const verdict = useComposerImageInput(session)
  useEffect(() => {
    // Without its row the hook would answer for the welcome draft.
    onChange(session && !verdict.accepted ? verdict : null)
  }, [onChange, session, verdict])
  useEffect(() => () => onChange(null), [onChange])
  return null
}

export function PetCardHost({
  activity,
  navigate,
  onCallPhase,
}: {
  /** What the activity tray lists now. */
  activity: PetActivity
  /** The main window's router. */
  navigate: (href: string) => void
  /** The voice call's phase, or null while there is none. */
  onCallPhase: (phase: LiveVoiceCallPhase | null) => void
}) {
  const t = useTranslations("pet.picker")
  const copyRef = useRef<PetTemplateCopy>({
    defaultName: t("template.defaultName"),
    description: t("template.agentDescription"),
  })
  useEffect(() => {
    copyRef.current = {
      defaultName: t("template.defaultName"),
      description: t("template.agentDescription"),
    }
  }, [t])

  const watched = useTopic("pet.conversation")?.conversationId ?? null
  const imageInputRef = useRef<PetCardImageInput | null>(null)
  const publishRef = useRef<() => void>(() => {})
  const bridgeRef = useRef<MainCardBridge | null>(null)
  const activityRef = useRef(activity)
  const navigateRef = useRef(navigate)
  const onCallPhaseRef = useRef(onCallPhase)
  useEffect(() => {
    navigateRef.current = navigate
    onCallPhaseRef.current = onCallPhase
  }, [navigate, onCallPhase])
  useEffect(() => {
    activityRef.current = activity
    bridgeRef.current?.emit({ event: "activity", activity })
  }, [activity])
  const onImageInput = useCallback((verdict: PetCardImageInput | null) => {
    imageInputRef.current = verdict
    publishRef.current()
  }, [])

  useEffect(() => {
    let disposed = false
    let bridge: MainCardBridge | null = null
    let conversationId: string | null = readTopic("pet.conversation")?.conversationId ?? null
    let rows: { revision: number; unread: PetCardUnreadView | undefined } | null = null
    let lastState: PetCardConversationState | null = null
    let lastApprovals: PendingApproval[] = []
    let stopRows: (() => void) | null = null
    let taskPage: string | null = null

    const stateOf = (id: string, current: typeof rows) =>
      petCardStateOf({
        conversationId: id,
        slice: sliceOf(id),
        unread: current?.unread,
        revision: current?.revision ?? 0,
        imageInput: id === conversationId ? imageInputRef.current : null,
      })

    const service = createPetCardService(
      livePetCardServiceDeps(
        () => copyRef.current,
        async (id) =>
          stateOf(id, id === conversationId && rows ? rows : await readConversationRows(id)),
        (uploadId, state) => bridge?.emit({ event: "attachment", uploadId, state }),
        (dictationId, update) => bridge?.emit({ event: "dictation", dictationId, update }),
        {
          current: () => activityRef.current,
          navigate: (href) => navigateRef.current(href),
        },
        createPetCardCalls(
          {
            emit: (callId, update) => bridge?.emit({ event: "call", callId, update }),
            onPhase: (phase) => onCallPhaseRef.current(phase),
            permissionMode: (sessionId) =>
              useChatStore.getState().sessions[sessionId]?.permissionMode,
            onSaved: (sessionId, messages) =>
              useChatStore.getState().upsertSessionMessages(sessionId, messages),
            onTaskPage: (href) => {
              taskPage = href
            },
          },
          async (hostDeps) =>
            (await import("@/lib/voice/live/call-host")).createLiveVoiceCallHost(hostDeps)
        ),
        () => taskPage
      )
    )

    const publish = () => {
      if (disposed || !bridge || conversationId === null) return
      const id = conversationId
      const state = stateOf(id, rows)
      if (!samePetCardState(lastState, state)) {
        lastState = state
        bridge.emit({ event: "state", state })
      }
      const approvals = petCardApprovalsOf(sliceOf(id))
      if (!samePetCardApprovals(lastApprovals, approvals)) {
        lastApprovals = approvals
        bridge.emit({ event: "approvals", conversationId: id, approvals })
      }
    }

    publishRef.current = publish

    const watchRows = (id: string | null) => {
      stopRows?.()
      stopRows = null
      rows = null
      lastState = null
      lastApprovals = []
      if (id === null) return
      const subscription = liveQuery(() => readConversationRows(id)).subscribe({
        next: (next) => {
          if (conversationId !== id) return
          rows = next
          publish()
        },
        error: (error: unknown) => console.warn("pet card could not watch its conversation", error),
      })
      stopRows = () => subscription.unsubscribe()
    }

    bridge = startMainCardBridge({ handle: (request) => service.handle(request) })
    bridgeRef.current = bridge
    watchRows(conversationId)

    const stopTopic = subscribeTopic("pet.conversation", (value) => {
      const next = value?.conversationId ?? null
      if (next === conversationId) return
      conversationId = next
      service.conversationChanged(next)
      watchRows(next)
      bridge?.emit({ event: "conversation-changed", conversationId: next })
    })

    // The pet's Character changing (a rename, a new avatar) redraws the card's
    // header: the card takes a fresh snapshot.
    let characterSeen = false
    const character = liveQuery(async () => {
      const state = await getPetState()
      const resolved = state.characterId ? await resolveCharacterById(state.characterId) : undefined
      return resolved
        ? [
            resolved.id,
            resolved.name,
            resolved.avatarColor,
            resolved.avatarEmoji ?? "",
            resolved.updatedAt ?? 0,
          ].join("\u0000")
        : null
    }).subscribe({
      next: () => {
        if (!characterSeen) {
          characterSeen = true
          return
        }
        bridge?.emit({ event: "conversation-changed", conversationId })
      },
      error: (error: unknown) => console.warn("pet card could not watch the pet's agent", error),
    })

    // A changed speech setting or key changes how the card dictates and
    // whether it can call: a fresh snapshot.
    const speechView = () =>
      JSON.stringify([petCardDictationPrefs(speechSettingsView.get()), liveVoiceCallAvailability()])
    let speech = speechView()
    const speechChanged = () => {
      const next = speechView()
      if (next === speech) return
      speech = next
      bridge?.emit({ event: "conversation-changed", conversationId })
    }
    // Whether it can call depends on the keys, which nothing else reads until
    // someone speaks. Only a person who switched live voice on is asked for them.
    const readKeys = () => {
      if (speechSettingsView.get()?.liveVoice?.enabled) void ensureSpeechProviderKeys()
    }
    readKeys()
    const stopSpeech = speechSettingsView.subscribe(() => {
      readKeys()
      speechChanged()
    })
    const stopKeys = subscribeSpeechProviderKeys(speechChanged)

    const stopStore = useChatStore.subscribe((state, previous) => {
      if (conversationId === null) return
      if (state.sessions[conversationId] !== previous.sessions[conversationId]) publish()
    })

    return () => {
      disposed = true
      publishRef.current = () => {}
      stopStore()
      stopSpeech()
      stopKeys()
      character.unsubscribe()
      stopTopic()
      stopRows?.()
      service.dispose()
      bridge?.dispose()
      bridge = null
      bridgeRef.current = null
    }
  }, [])

  return watched ? (
    // The module effects mount outside the app's data adapter, which the check
    // reads the Character's model through.
    <DataAdapterProvider adapter={dexieAdapter}>
      <PetCardImageInputWatch key={watched} conversationId={watched} onChange={onImageInput} />
    </DataAdapterProvider>
  ) : null
}
