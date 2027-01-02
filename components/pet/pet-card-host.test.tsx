import { act, render, waitFor } from "@testing-library/react"
import type { Character, PendingApproval } from "@cognia/agent-config-types"
import type { UIMessage } from "ai"
import type { PetCardAnswer } from "@/lib/pet/card/bridge"
import type { PetCardEvent, PetCardRequest } from "@/lib/pet/card/protocol"
import { clearTopic, publishTopic } from "@/lib/runtime/topics"

interface LiveSubscription {
  query: () => Promise<unknown>
  next: (value: unknown) => void
  error?: (error: unknown) => void
  closed: boolean
}
const liveSubscriptions: LiveSubscription[] = []
jest.mock("dexie", () => ({
  __esModule: true,
  ...jest.requireActual("dexie"),
  default: jest.requireActual("dexie").default ?? jest.requireActual("dexie"),
  liveQuery: (query: () => Promise<unknown>) => ({
    subscribe: (observer: { next: (value: unknown) => void; error?: (error: unknown) => void }) => {
      const subscription: LiveSubscription = { query, ...observer, closed: false }
      liveSubscriptions.push(subscription)
      void query().then(
        (value) => !subscription.closed && subscription.next(value),
        (error: unknown) => subscription.error?.(error)
      )
      return {
        unsubscribe: () => {
          subscription.closed = true
        },
      }
    },
  }),
}))

/** Re-run every open live query, the way a Dexie write would. */
async function rerunLiveQueries() {
  await act(async () => {
    for (const subscription of liveSubscriptions.filter((entry) => !entry.closed)) {
      subscription.next(await subscription.query())
    }
  })
}

jest.mock("@/stores/chat/chat-store", () => {
  const { create } = jest.requireActual<typeof import("zustand")>("zustand")
  return {
    useChatStore: create(() => ({
      sessions: {} as Record<string, unknown>,
      activeSessionId: null as string | null,
      retainPane: jest.fn(),
      releasePane: jest.fn(),
      clearApproval: jest.fn(),
    })),
  }
})
jest.mock("@/hooks/chat/chat-control-bridge", () => ({
  answerChatApproval: jest.fn(),
  stopChatTurn: jest.fn(),
}))
let imageVerdict: unknown = { accepted: true }
jest.mock("@/components/chat/composer/hooks/use-composer-image-input", () => ({
  useComposerImageInput: () => imageVerdict,
}))
jest.mock("@/lib/data-hooks/dexie-adapter", () => ({ dexieAdapter: {} }))
let speechSettings: Record<string, unknown> | null = null
const speechListeners = new Set<(next: unknown, previous: unknown) => void>()
jest.mock("@/lib/speech/settings", () => ({
  normalizeDictationHotwords: (words: unknown) => words ?? [],
  speechSettingsView: {
    get: () => speechSettings,
    subscribe: (listener: (next: unknown, previous: unknown) => void) => {
      speechListeners.add(listener)
      return () => speechListeners.delete(listener)
    },
  },
}))
const keyListeners = new Set<() => void>()
const ensureKeys = jest.fn(async () => undefined)
jest.mock("@/lib/speech/provider-keys", () => ({
  ensureSpeechProviderKeys: () => ensureKeys(),
  subscribeSpeechProviderKeys: (listener: () => void) => {
    keyListeners.add(listener)
    return () => keyListeners.delete(listener)
  },
}))
let callAvailability = "off"
jest.mock("@/lib/voice/live/availability", () => ({
  liveVoiceCallAvailability: () => callAvailability,
}))
const startEngine = jest.fn()
let speechPort: unknown = { dictation: { start: startEngine } }
jest.mock("@/lib/modules/ports", () => ({ loadPort: async () => speechPort }))
const formatDictation = jest.fn()
jest.mock("@/lib/chat/completion/dictation", () => ({
  formatDictation: (request: unknown) => formatDictation(request),
}))
jest.mock("@/hooks/chat/chat-send-bridge", () => ({ submitChatMessage: jest.fn() }))
jest.mock("@/lib/chat/focus-session", () => ({ focusSessionInItsWorkspace: jest.fn() }))
jest.mock("@/lib/db/characters", () => ({
  listResolvedCharacters: jest.fn(),
  resolveCharacterById: jest.fn(),
}))
jest.mock("@/lib/db/message-media", () => ({ getMessageMedia: jest.fn() }))
jest.mock("@/lib/db/message-media-refs", () => ({ isMessageMediaReferencedBySession: jest.fn() }))
jest.mock("@/lib/db/pet", () => ({ getPetState: jest.fn() }))
jest.mock("@/lib/db/session-state", () => ({
  getSessionState: jest.fn(),
  markSessionRead: jest.fn(),
}))
jest.mock("@/lib/db/sessions", () => ({ getSession: jest.fn() }))
jest.mock("@/lib/pet/conversation", () => ({
  choosePet: jest.fn(),
  clearPetConversation: jest.fn(),
  createPetFromTemplate: jest.fn(),
  ensurePetConversation: jest.fn(),
}))
jest.mock("@/lib/pet/open-conversation", () => ({ requestPetConversation: jest.fn() }))
jest.mock("@/lib/pet/settings-panes", () => ({ requestPetSettings: jest.fn() }))
jest.mock("@/lib/pet/card/window", () => ({
  takePetCardMessageTarget: jest.fn(() => "m"),
  patchPetCardSettings: jest.fn(async () => undefined),
  petCardShortcutOfferPending: jest.fn(() => true),
}))
jest.mock("@/lib/tauri/overlay-windows", () => ({ showMainWindow: jest.fn(async () => true) }))
jest.mock("@/lib/companion/desktop-message-source", () => ({
  locateTranscriptMessage: jest.fn(async () => ({ found: true, revision: 3 })),
  readTranscriptTimeline: jest.fn(),
  readTranscriptTurnMessages: jest.fn(),
}))
const bridge = {
  handle: null as ((request: PetCardRequest) => Promise<PetCardAnswer>) | null,
  events: [] as PetCardEvent[],
  dispose: jest.fn(),
}
jest.mock("@/lib/pet/card/bridge", () => ({
  ...jest.requireActual("@/lib/pet/card/bridge"),
  startMainCardBridge: ({
    handle,
  }: {
    handle: (request: PetCardRequest) => Promise<PetCardAnswer>
  }) => {
    bridge.handle = handle
    return { emit: (event: PetCardEvent) => bridge.events.push(event), dispose: bridge.dispose }
  },
}))

import { answerChatApproval, stopChatTurn } from "@/hooks/chat/chat-control-bridge"
import type { PreparedOutboundAttachment } from "@/lib/chat/attachments/prepare-outbound"
import { submitChatMessage } from "@/hooks/chat/chat-send-bridge"
import {
  readTranscriptTimeline,
  readTranscriptTurnMessages,
} from "@/lib/companion/desktop-message-source"
import { focusSessionInItsWorkspace } from "@/lib/chat/focus-session"
import { listResolvedCharacters, resolveCharacterById } from "@/lib/db/characters"
import { getMessageMedia } from "@/lib/db/message-media"
import { isMessageMediaReferencedBySession } from "@/lib/db/message-media-refs"
import { getPetState } from "@/lib/db/pet"
import { getSessionState, markSessionRead } from "@/lib/db/session-state"
import { getSession } from "@/lib/db/sessions"
import {
  choosePet,
  clearPetConversation,
  createPetFromTemplate,
  ensurePetConversation,
} from "@/lib/pet/conversation"
import { requestPetConversation } from "@/lib/pet/open-conversation"
import { requestPetSettings } from "@/lib/pet/settings-panes"
import { patchPetCardSettings, petCardShortcutOfferPending } from "@/lib/pet/card/window"
import { showMainWindow } from "@/lib/tauri/overlay-windows"
import { useChatStore } from "@/stores/chat/chat-store"
import { livePetCardServiceDeps, PetCardHost } from "./pet-card-host"
import { NO_PET_ACTIVITY } from "@/lib/pet/activity/tray"
import type { PetCardCalls } from "@/lib/pet/card/call-host"
import { useWindowQuestion } from "@/lib/automation/window-choice"
import { acquireLiveVoiceFocus } from "@/lib/runtime/audio-focus"
import { useDesktopChoice } from "@/lib/voice/live/desktop-choice"

const pet = { id: "pet", name: "Pebble", avatarColor: "red" } as Character
const copy = { defaultName: "Buddy", description: "A pet" }
const HASH = "a".repeat(64)

const store = useChatStore as unknown as {
  getState: () => {
    sessions: Record<string, unknown>
    activeSessionId: string | null
    retainPane: jest.Mock
    releasePane: jest.Mock
    clearApproval: jest.Mock
  }
  setState: (partial: Record<string, unknown>) => void
}

const ask = (overrides: Partial<PendingApproval> = {}): PendingApproval => ({
  requestId: "a1",
  sessionId: "c1",
  toolUseID: "t",
  toolName: "Bash",
  input: {},
  ...overrides,
})

const slice = (overrides: Record<string, unknown> = {}) => ({
  status: "idle",
  errorMessage: null,
  pendingApprovals: [],
  steerQueue: [],
  messages: [] as UIMessage[],
  ...overrides,
})

const conversationState = jest.fn(async (conversationId: string) => ({
  conversationId,
  status: "idle" as const,
  errorMessage: null,
  queued: [],
  unread: { count: 0, readThrough: 0 },
  revision: 3,
}))

const navigate = jest.fn()
const onCallPhase = jest.fn()
const calls = { drop: jest.fn() } as unknown as PetCardCalls
const activity = NO_PET_ACTIVITY
const attachmentChanged = jest.fn()
const dictationUpdated = jest.fn()
const deps = () =>
  livePetCardServiceDeps(
    () => copy,
    conversationState,
    attachmentChanged,
    dictationUpdated,
    {
      current: () => activity,
      navigate,
    },
    calls,
    () => callTaskPage
  )
let callTaskPage: string | null = null

function blob(text: string, type: string) {
  const bytes = new TextEncoder().encode(text)
  return { type, arrayBuffer: async () => bytes.buffer } as unknown as Blob
}

beforeEach(() => {
  jest.clearAllMocks()
  liveSubscriptions.length = 0
  bridge.handle = null
  bridge.events.length = 0
  clearTopic("pet.conversation")
  store.setState({ sessions: {}, activeSessionId: null })
  jest.mocked(getPetState).mockResolvedValue({ characterId: "pet", dndUntil: null } as never)
  jest.mocked(resolveCharacterById).mockResolvedValue(pet)
})

describe("livePetCardServiceDeps", () => {
  it("answers an empty snapshot while the pet is off", async () => {
    jest.mocked(getPetState).mockResolvedValue({ characterId: null, dndUntil: 9 } as never)
    await expect(deps().snapshot()).resolves.toEqual({
      pet: null,
      conversationId: null,
      dndUntil: 9,
      state: null,
      approvals: [],
      liveTail: [],
      offerShortcut: false,
      activity,
      call: "off",
      dictation: { source: "browser", language: "en-US", ready: true, autoFormat: false },
    })
    expect(ensurePetConversation).not.toHaveBeenCalled()
  })

  it("answers an empty snapshot when there is no pet, or its agent is gone", async () => {
    publishTopic("pet.conversation", { conversationId: "c1" })
    jest.mocked(ensurePetConversation).mockResolvedValueOnce({ status: "no-pet" } as never)
    await expect(deps().snapshot()).resolves.toMatchObject({ pet: null, conversationId: null })
    jest
      .mocked(ensurePetConversation)
      .mockResolvedValueOnce({ status: "ready", characterId: "pet", conversationId: "c1" } as never)
    jest.mocked(resolveCharacterById).mockResolvedValueOnce(undefined)
    await expect(deps().snapshot()).resolves.toMatchObject({ pet: null, conversationId: null })
  })

  it("snapshots the pet, its conversation and the running turn", async () => {
    publishTopic("pet.conversation", { conversationId: "c1" })
    jest
      .mocked(ensurePetConversation)
      .mockResolvedValue({ status: "ready", characterId: "pet", conversationId: "c1" } as never)
    const user = { id: "u", role: "user", parts: [] } as UIMessage
    const reply = { id: "r", role: "assistant", parts: [] } as UIMessage
    store.setState({
      sessions: {
        c1: slice({
          status: "awaiting_approval",
          pendingApprovals: [ask()],
          messages: [{ id: "old", role: "assistant", parts: [] }, user, reply],
        }),
      },
    })
    const snapshot = await deps().snapshot()
    expect(snapshot).toMatchObject({ pet, conversationId: "c1", state: { revision: 3 } })
    expect(snapshot.approvals.map((entry) => entry.requestId)).toEqual(["a1"])
    expect(snapshot.liveTail.map((message) => message.id)).toEqual(["u", "r"])
    expect(conversationState).toHaveBeenCalledWith("c1")
    // The card offers its shortcut until the person answers or binds one.
    expect(snapshot.offerShortcut).toBe(true)
    jest.mocked(petCardShortcutOfferPending).mockReturnValueOnce(false)
    await expect(deps().snapshot()).resolves.toMatchObject({ offerShortcut: false })
  })

  it("reads transcript pages through the projection paired devices read", async () => {
    jest.mocked(readTranscriptTimeline).mockResolvedValue({ revision: 1 } as never)
    jest.mocked(readTranscriptTurnMessages).mockResolvedValue({ revision: 2 } as never)
    const live = deps()
    await expect(live.readTimeline({ sessionId: "c1" } as never)).resolves.toEqual({ revision: 1 })
    await expect(live.readTurnMessages({ sessionId: "c1" } as never)).resolves.toEqual({
      revision: 2,
    })
    expect(readTranscriptTimeline).toHaveBeenCalledWith({ sessionId: "c1" })
    expect(live.takeMessageTarget("c1")).toBe("m")
    await expect(live.locateMessage({ sessionId: "c1", messageId: "m" })).resolves.toEqual({
      found: true,
      revision: 3,
    })
  })

  it("serves only media the conversation references", async () => {
    const live = deps()
    await expect(live.readMedia("c1", "not-a-hash", "canonical")).resolves.toBeNull()
    expect(isMessageMediaReferencedBySession).not.toHaveBeenCalled()

    jest.mocked(isMessageMediaReferencedBySession).mockResolvedValueOnce(false)
    await expect(live.readMedia("c1", HASH, "canonical")).resolves.toBeNull()
    expect(getMessageMedia).not.toHaveBeenCalled()

    jest.mocked(isMessageMediaReferencedBySession).mockResolvedValue(true)
    jest.mocked(getMessageMedia).mockResolvedValueOnce(undefined)
    await expect(live.readMedia("c1", HASH, "canonical")).resolves.toBeNull()

    jest
      .mocked(getMessageMedia)
      .mockResolvedValue({ mediaType: "image/png", blob: blob("full", "image/png") } as never)
    const thumb = await live.readMedia("c1", HASH, "thumbnail")
    expect(thumb?.mediaType).toBe("image/png")
    expect(new TextDecoder().decode(thumb!.bytes)).toBe("full")

    jest.mocked(getMessageMedia).mockResolvedValue({
      mediaType: "image/png",
      blob: blob("full", ""),
      thumbBlob: blob("small", "image/webp"),
    } as never)
    const small = await live.readMedia("c1", HASH, "thumbnail")
    expect(small?.mediaType).toBe("image/webp")
    expect(new TextDecoder().decode(small!.bytes)).toBe("small")
    const full = await live.readMedia("c1", HASH, "canonical")
    expect(full?.mediaType).toBe("image/png")
  })

  it("sends through the chat runtime", async () => {
    jest.mocked(submitChatMessage).mockResolvedValue("accepted")
    await expect(
      deps().send("c1", { text: "hi", attachments: [], confirmedLarge: false })
    ).resolves.toBe("accepted")
    expect(submitChatMessage).toHaveBeenCalledWith("c1", "hi")
  })

  it("builds a message with files as the main composer does", async () => {
    jest.mocked(submitChatMessage).mockResolvedValue("accepted")
    const attachment = (id: string, text: string): PreparedOutboundAttachment => ({
      submitted: { id, url: "", mediaType: "text/plain", filename: `${id}.txt` },
      extracted: { kind: "document", block: { type: "text", text }, tokens: 3, text },
    })
    const live = deps()
    const send = (attachments: PreparedOutboundAttachment[], confirmedLarge = false) =>
      live.send("c1", { text: "read this", attachments, confirmedLarge })

    await expect(send([attachment("u1", "body")])).resolves.toBe("accepted")
    expect(submitChatMessage).toHaveBeenCalledWith(
      "c1",
      [
        { type: "text", text: expect.stringContaining("body") },
        { type: "text", text: "read this" },
      ],
      [expect.objectContaining({ filename: "u1.txt", kind: "document" })]
    )

    // Over the inline ceiling: ask first, then send what was confirmed.
    jest.mocked(submitChatMessage).mockClear()
    const large = attachment("u2", "word ".repeat(80_000))
    await expect(send([large])).resolves.toEqual({ largeTokens: expect.any(Number) })
    expect(submitChatMessage).not.toHaveBeenCalled()
    await expect(send([large], true)).resolves.toBe("accepted")

    const unusable = attachment("u3", "x")
    unusable.extracted = {
      kind: "document",
      block: null,
      tokens: 0,
      rejectReason: "parse-failed",
    }
    await expect(send([unusable])).resolves.toBe("attachment-rejected")
  })

  it("runs the speech engine the person chose, and says when there is none", async () => {
    speechSettings = { sttLanguage: "zh-CN", dictation: { source: "local" } }
    startEngine.mockReturnValue(new Promise(() => {}))
    const live = deps()
    live.dictations.start("d1")
    await waitFor(() =>
      expect(startEngine).toHaveBeenCalledWith(
        expect.objectContaining({ source: "local", language: "zh-CN" })
      )
    )
    speechPort = null
    live.dictations.start("d2")
    await waitFor(() =>
      expect(dictationUpdated).toHaveBeenCalledWith("d2", { kind: "error", code: "unsupported" })
    )
    speechPort = { dictation: { start: startEngine } }
    speechSettings = null
  })

  it("tidies a transcript with the person's style and vocabulary", async () => {
    speechSettings = { dictation: { style: "list", hotwords: ["Cognia"] } }
    jest.mocked(getSession).mockResolvedValue({ id: "c1" } as never)
    formatDictation.mockResolvedValue("- one")
    await expect(deps().formatDictation("c1", "one")).resolves.toBe("- one")
    expect(formatDictation).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "one",
        style: "list",
        hotwords: ["Cognia"],
        session: { id: "c1" },
      })
    )
    speechSettings = null
  })

  it("prepares a handed-over file with the main window's pipeline", async () => {
    const refused = await deps().prepareAttachment(
      { uploadId: "u1", file: new File(["x"], "memo.mp3", { type: "audio/mpeg" }) },
      new AbortController().signal,
      jest.fn()
    )
    expect(refused).toEqual({ ok: false, reason: "audio-unprocessed" })
  })

  it("stops only a running turn", async () => {
    const live = deps()
    store.setState({ sessions: { c1: slice() } })
    await expect(live.stop("c1")).resolves.toBe("idle")
    expect(stopChatTurn).not.toHaveBeenCalled()

    store.setState({ sessions: { c1: slice({ status: "streaming" }) } })
    jest.mocked(stopChatTurn).mockResolvedValueOnce(true)
    await expect(live.stop("c1")).resolves.toBe("stopped")
    jest.mocked(stopChatTurn).mockResolvedValueOnce(false)
    await expect(live.stop("c1")).resolves.toBe("unavailable")
  })

  it("answers live asks and dismisses only interrupted notices", async () => {
    const live = deps()
    const pending = ask()
    const interrupted = ask({ requestId: "a2", status: "interrupted" })
    store.setState({ sessions: { c1: slice({ pendingApprovals: [pending, interrupted] }) } })
    expect(live.pendingApproval("c1", "a1")).toBe(pending)
    expect(live.pendingApproval("c1", "a2")).toBeNull()
    expect(live.pendingApproval("other", "a1")).toBeNull()

    await live.answerApproval(pending, "allow", { message: "ok" })
    expect(answerChatApproval).toHaveBeenCalledWith(pending, "allow", { message: "ok" })

    expect(live.dismissApproval("c1", "a1")).toBe(false)
    expect(store.getState().clearApproval).not.toHaveBeenCalled()
    expect(live.dismissApproval("c1", "a2")).toBe(true)
    expect(store.getState().clearApproval).toHaveBeenCalledWith("a2", "c1")
  })

  it("marks read through the card's watermark", async () => {
    jest.mocked(markSessionRead).mockResolvedValue(undefined as never)
    await deps().markRead("c1", 42)
    expect(markSessionRead).toHaveBeenCalledWith("c1", 42)
  })

  it("clears the pet conversation and moves the main window off a deleted one", async () => {
    const live = deps()
    jest.mocked(getPetState).mockResolvedValueOnce({ characterId: null, dndUntil: null } as never)
    await expect(live.clear()).resolves.toBeNull()
    expect(clearPetConversation).not.toHaveBeenCalled()

    jest.mocked(clearPetConversation).mockResolvedValue({
      conversationId: "c2",
      previousConversationId: "c1",
      previousConversationKept: false,
    } as never)
    store.setState({ activeSessionId: "elsewhere" })
    await expect(live.clear()).resolves.toEqual({
      conversationId: "c2",
      previousConversationKept: false,
    })
    expect(focusSessionInItsWorkspace).not.toHaveBeenCalled()

    store.setState({ activeSessionId: "c1" })
    await live.clear()
    expect(focusSessionInItsWorkspace).toHaveBeenCalledWith("c2")
  })

  it("opens the conversation or the pet settings in the main window", async () => {
    const live = deps()
    await live.openInMain("conversation")
    expect(requestPetConversation).toHaveBeenCalled()
    expect(showMainWindow).not.toHaveBeenCalled()
    await live.openInMain("pet-settings")
    expect(showMainWindow).toHaveBeenCalledTimes(1)
    expect(requestPetSettings).toHaveBeenCalledWith({ pane: "pet" })
  })

  it("shows what the call handed over in the main window", async () => {
    callTaskPage = "/agent-runs?run=execution%3Aa1"
    await deps().openInMain("call-tasks")
    expect(showMainWindow).toHaveBeenCalledTimes(1)
    expect(navigate).toHaveBeenCalledWith("/agent-runs?run=execution%3Aa1")
    expect(requestPetSettings).not.toHaveBeenCalled()

    // The call ended on the way: the window still comes forward.
    callTaskPage = null
    await deps().openInMain("call-tasks")
    expect(showMainWindow).toHaveBeenCalledTimes(2)
    expect(navigate).toHaveBeenCalledTimes(1)
  })

  it("asks for the window of the call's desktop tasks here", async () => {
    const hangUp = acquireLiveVoiceFocus("call")
    await deps().openInMain("call-window")
    expect(showMainWindow).toHaveBeenCalledTimes(1)
    expect(useWindowQuestion.getState().question?.purpose.kind).toBe("call")
    useDesktopChoice.getState().reset()
    hangUp()
  })

  it("records the answer to the shortcut offer and opens where the shortcut is set", async () => {
    const live = deps()
    await live.answerShortcutOffer(false)
    expect(patchPetCardSettings).toHaveBeenLastCalledWith({ shortcutOffered: true })
    expect(requestPetSettings).not.toHaveBeenCalled()
    await live.answerShortcutOffer(true)
    expect(patchPetCardSettings).toHaveBeenCalledTimes(2)
    expect(showMainWindow).toHaveBeenCalledTimes(1)
    expect(requestPetSettings).toHaveBeenCalledWith({ pane: "windows" })
  })

  it("lists agents to pick and chooses or creates the pet", async () => {
    jest.mocked(listResolvedCharacters).mockResolvedValue([
      { id: "a", name: "Ada", avatarColor: "blue", avatarEmoji: "🦊" },
      { id: "b", name: "Bo", avatarColor: "green" },
    ] as Character[])
    const live = deps()
    await expect(live.pickerOptions()).resolves.toEqual({
      characters: [
        { characterId: "a", name: "Ada", avatarColor: "blue", avatarEmoji: "🦊" },
        { characterId: "b", name: "Bo", avatarColor: "green" },
      ],
    })

    jest.mocked(choosePet).mockResolvedValue({ conversationId: "c-a" } as never)
    await expect(live.choosePet({ characterId: "a" })).resolves.toBe("c-a")
    expect(choosePet).toHaveBeenCalledWith("a")

    jest.mocked(createPetFromTemplate).mockResolvedValue({ conversationId: "c-new" } as never)
    await expect(live.choosePet({ template: { name: "Mochi" } })).resolves.toBe("c-new")
    expect(createPetFromTemplate).toHaveBeenCalledWith("Mochi", copy)
  })

  it("holds and releases the card's pane in the chat store", () => {
    const live = deps()
    live.holdPane("c1")
    expect(store.getState().retainPane).toHaveBeenCalledWith("c1", "pet-card")
    live.releasePane("c1")
    expect(store.getState().releasePane).toHaveBeenCalledWith("c1", "pet-card")
  })
})

describe("PetCardHost", () => {
  beforeEach(() => {
    jest.mocked(getSession).mockResolvedValue({ transcriptRevision: 5 } as never)
    jest.mocked(getSessionState).mockResolvedValue({ unreadCount: 2, updatedAt: 70 } as never)
  })

  const request = (kind: string, body: Record<string, unknown> = {}, requestId = kind) =>
    bridge.handle!({ requestId, source: "pet-card", kind, ...body } as PetCardRequest)

  it("tells the card the conversation's state, and again when it changes", async () => {
    publishTopic("pet.conversation", { conversationId: "c1" })
    store.setState({ sessions: { c1: slice() } })
    const { unmount } = render(
      <PetCardHost activity={activity} navigate={navigate} onCallPhase={onCallPhase} />
    )
    await act(async () => {})
    expect(bridge.handle).not.toBeNull()
    expect(bridge.events).toContainEqual({
      event: "state",
      state: expect.objectContaining({
        conversationId: "c1",
        status: "idle",
        revision: 5,
        unread: { count: 2, readThrough: 70 },
      }),
    })

    bridge.events.length = 0
    act(() => {
      store.setState({
        sessions: { c1: slice({ status: "awaiting_approval", pendingApprovals: [ask()] }) },
      })
    })
    expect(bridge.events).toEqual([
      { event: "state", state: expect.objectContaining({ status: "awaiting-approval" }) },
      { event: "approvals", conversationId: "c1", approvals: [ask()] },
    ])

    // An unchanged state is not sent again.
    bridge.events.length = 0
    act(() => {
      store.setState({
        sessions: { c1: slice({ status: "awaiting_approval", pendingApprovals: [ask()] }) },
      })
    })
    expect(bridge.events).toEqual([])

    // A new transcript revision is.
    jest.mocked(getSession).mockResolvedValue({ transcriptRevision: 6 } as never)
    await rerunLiveQueries()
    expect(bridge.events).toContainEqual({
      event: "state",
      state: expect.objectContaining({ revision: 6 }),
    })

    unmount()
    expect(bridge.dispose).toHaveBeenCalled()
  })

  it("tells the card when the model would not see images, and when dictation changes", async () => {
    publishTopic("pet.conversation", { conversationId: "c1" })
    jest.mocked(getSession).mockResolvedValue({ id: "c1", transcriptRevision: 1 } as never)
    imageVerdict = {
      accepted: false,
      reason: "model-no-vision",
      modelName: "Blindfold",
      agentName: null,
    }
    const { unmount } = render(
      <PetCardHost activity={activity} navigate={navigate} onCallPhase={onCallPhase} />
    )
    await rerunLiveQueries()
    await waitFor(() =>
      expect(bridge.events).toContainEqual({
        event: "state",
        state: expect.objectContaining({ imageInput: imageVerdict }),
      })
    )
    bridge.events.length = 0
    const tell = (next: unknown, previous: unknown) =>
      speechListeners.forEach((listener) => listener(next, previous))
    tell({ ttsEnabled: true }, {})
    expect(bridge.events).toEqual([])
    speechSettings = { dictation: { source: "local" } }
    tell(speechSettings, {})
    expect(bridge.events).toEqual([{ event: "conversation-changed", conversationId: "c1" }])
    unmount()
    expect(speechListeners.size).toBe(0)
    imageVerdict = { accepted: true }
  })

  it("tells the card when it can call the pet, asking for keys only with live voice on", async () => {
    publishTopic("pet.conversation", { conversationId: "c1" })
    speechSettings = {}
    const { unmount } = render(
      <PetCardHost activity={activity} navigate={navigate} onCallPhase={onCallPhase} />
    )
    await act(async () => {})
    expect(ensureKeys).not.toHaveBeenCalled()
    bridge.events.length = 0
    speechSettings = { liveVoice: { enabled: true } }
    speechListeners.forEach((listener) => listener(speechSettings, {}))
    expect(ensureKeys).toHaveBeenCalled()
    expect(bridge.events).toEqual([])
    callAvailability = "ready"
    keyListeners.forEach((listener) => listener())
    expect(bridge.events).toEqual([{ event: "conversation-changed", conversationId: "c1" }])
    unmount()
    expect(keyListeners.size).toBe(0)
    callAvailability = "off"
  })

  it("follows the pet's conversation and refuses writes aimed at the old one", async () => {
    publishTopic("pet.conversation", { conversationId: "c1" })
    jest.mocked(submitChatMessage).mockResolvedValue("accepted")
    render(<PetCardHost activity={activity} navigate={navigate} onCallPhase={onCallPhase} />)
    await act(async () => {})
    await expect(
      request("send", { conversationId: "c1", clientRequestId: "x", text: "hi" })
    ).resolves.toMatchObject({ ok: true })

    act(() => publishTopic("pet.conversation", { conversationId: "c2" }))
    expect(bridge.events).toContainEqual({ event: "conversation-changed", conversationId: "c2" })
    await expect(
      request("send", { conversationId: "c1", clientRequestId: "y", text: "hi" }, "send-2")
    ).resolves.toMatchObject({ ok: false, error: "conversation-changed" })

    act(() => clearTopic("pet.conversation"))
    expect(bridge.events).toContainEqual({ event: "conversation-changed", conversationId: null })
    await expect(request("abort", { conversationId: "c2" })).resolves.toMatchObject({
      ok: false,
      error: "no-pet",
    })
  })

  it("asks the card for a fresh snapshot when the pet's agent changes", async () => {
    publishTopic("pet.conversation", { conversationId: "c1" })
    render(<PetCardHost activity={activity} navigate={navigate} onCallPhase={onCallPhase} />)
    await act(async () => {})
    expect(bridge.events.some((event) => event.event === "conversation-changed")).toBe(false)

    jest.mocked(resolveCharacterById).mockResolvedValue({ ...pet, name: "Pebbles" })
    await rerunLiveQueries()
    expect(bridge.events).toContainEqual({ event: "conversation-changed", conversationId: "c1" })
  })

  it("holds the conversation's pane while the card is present", async () => {
    publishTopic("pet.conversation", { conversationId: "c1" })
    const { unmount } = render(
      <PetCardHost activity={activity} navigate={navigate} onCallPhase={onCallPhase} />
    )
    await act(async () => {})
    await expect(request("presence")).resolves.toMatchObject({ ok: true, value: { held: true } })
    expect(store.getState().retainPane).toHaveBeenCalledWith("c1", "pet-card")
    unmount()
    expect(store.getState().releasePane).toHaveBeenCalledWith("c1", "pet-card")
  })
})
