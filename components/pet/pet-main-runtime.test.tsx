/** @jest-environment jsdom */
import { act, render } from "@testing-library/react"
import type { AppSettings } from "@cognia/agent-config-types"

const push = jest.fn()
jest.mock("next/navigation", () => ({ useRouter: () => ({ push }) }))

let lookResult: { look: unknown; state: unknown } = { look: null, state: undefined }
const usePetPushes = jest.fn()
jest.mock("@/hooks/pet/use-pet-pushes", () => ({
  usePetPushes: (waiting: string[]) => usePetPushes(waiting),
}))
jest.mock("@/hooks/pet/use-pet-look", () => ({ usePetLook: () => lookResult }))

let tray: PetActivity = NO_PET_ACTIVITY
jest.mock("@/hooks/pet/use-pet-activity", () => ({ usePetActivity: () => tray }))
let figureOnDesktop: boolean | undefined = true
let suspendFigure: () => void
let resumeFigure: () => void
let onCardVisibility: (open: boolean) => void
let onNativeState: (state: { open: boolean }) => void
const isPetCardOpen = jest.fn()
jest.mock("@/lib/tauri/pet-card-window", () => ({
  isPetCardOpen: () => isPetCardOpen(),
  onPetCardVisibility: (listener: typeof onCardVisibility) => {
    onCardVisibility = listener
    return jest.fn()
  },
}))
jest.mock("@/lib/tauri/pet-window", () => ({
  onPetNativeStateChanged: (listener: typeof onNativeState) => {
    onNativeState = listener
    return jest.fn()
  },
  onPetSuspend: (listener: () => void) => {
    suspendFigure = listener
    return jest.fn()
  },
  onPetResume: (listener: () => void) => {
    resumeFigure = listener
    return jest.fn()
  },
}))
jest.mock("@/lib/pet/settings", () => ({
  usePetSettingsView: (select: (settings: unknown) => unknown) =>
    select({
      petSettings: {
        desktopPet: figureOnDesktop === undefined ? undefined : { enabled: figureOnDesktop },
      },
    }),
}))

const publish = jest.fn()
const disposeBridge = jest.fn()
let bridgeDeps: {
  current: () => unknown
  onDnd: (request: unknown) => void
  onVisibility: (hidden: boolean) => void
  onCard: (
    action: "open" | "toggle",
    target?: { conversationId: string; messageId: string }
  ) => void
  onOpenSettings: () => void
} | null = null
jest.mock("@/lib/pet/figure/bridge", () => ({
  ...jest.requireActual("@/lib/pet/figure/bridge"),
  startMainFigureBridge: (deps: typeof bridgeDeps) => {
    bridgeDeps = deps
    return { publish, dispose: disposeBridge }
  },
}))

const assetSync = jest.fn()
const assetDispose = jest.fn()
const selections: Record<string, () => string | undefined> = {}
jest.mock("@/lib/pet/live2d/asset-bridge", () => ({
  startMainLive2dAssets: (deps: { selectedModel: () => string | undefined }) => {
    selections.live2d = deps.selectedModel
    return { sync: assetSync, dispose: assetDispose }
  },
}))
jest.mock("@/lib/pet/sprite-v2/asset-bridge", () => ({
  startMainSpriteAssets: (deps: { selectedPack: () => string | undefined }) => {
    selections.sprite = deps.selectedPack
    return { sync: assetSync, dispose: assetDispose }
  },
}))
jest.mock("@/lib/pet/media-packs/asset-bridge", () => ({
  startMainMediaAssets: (deps: { selectedPack: () => string | undefined }) => {
    selections.media = deps.selectedPack
    return { sync: assetSync, dispose: assetDispose }
  },
}))
jest.mock("@/lib/db/pet-models", () => ({ getPetModel: jest.fn() }))
jest.mock("@/lib/db/pet-sprite-packs", () => ({ getPetSpritePack: jest.fn() }))
jest.mock("@/lib/pet/skin-assets", () => ({ loadLive2dSkinAsset: jest.fn() }))

const startPetDnd = jest.fn().mockResolvedValue({ ok: true, dndUntil: 1 })
const endPetDnd = jest.fn().mockResolvedValue({ ok: true, dndUntil: null })
jest.mock("@/lib/pet/set-dnd", () => ({
  startPetDnd: (ms: number) => startPetDnd(ms),
  endPetDnd: () => endPetDnd(),
}))

const openPetCardWindow = jest.fn().mockResolvedValue(true)
const togglePetCardWindow = jest.fn().mockResolvedValue(true)
const stopCardSync = jest.fn()
const startPetCardWindowSync = jest.fn(() => stopCardSync)
jest.mock("@/lib/pet/card/window", () => ({
  openPetCardWindow: (options: unknown) => openPetCardWindow(options),
  togglePetCardWindow: (options: unknown) => togglePetCardWindow(options),
  startPetCardWindowSync: () => startPetCardWindowSync(),
}))

const showMainWindow = jest.fn().mockResolvedValue(true)
jest.mock("@/lib/tauri/overlay-windows", () => ({ showMainWindow: () => showMainWindow() }))

let tauri = true
let reportCall: (phase: string | null) => void = () => {}
jest.mock("@/lib/platform/detect", () => ({ isTauri: () => tauri }))
const trayStore = {
  unreadDot: false,
  setUnreadDot: (on: boolean) => void (trayStore.unreadDot = on),
}
jest.mock("@/lib/tray/store", () => ({ useTrayStore: { getState: () => trayStore } }))
jest.mock("./pet-card-host", () => ({
  PetCardHost: ({ onCallPhase }: { onCallPhase: (phase: string | null) => void }) => {
    reportCall = onCallPhase
    return <div data-testid="pet-card-host" />
  },
}))

jest.mock("@/stores/chat/chat-store", () => {
  const { create } = jest.requireActual<typeof import("zustand")>("zustand")
  return { useChatStore: create(() => ({ sessions: {} as Record<string, unknown> })) }
})

let topic: { conversationId: string | null } | undefined = undefined
jest.mock("@/hooks/use-topic", () => ({ useTopic: () => topic }))
const getLatestReplyPreview = jest.fn()
jest.mock("@/lib/db/messages", () => ({
  getLatestReplyPreview: (id: string) => getLatestReplyPreview(id),
}))
const getSessionState = jest.fn()
jest.mock("@/lib/db/session-state", () => ({
  getSessionState: (id: string) => getSessionState(id),
}))
/** Open live queries; `rerunLive` re-reads them the way a Dexie write would. */
const live: Array<{
  query: () => Promise<unknown>
  next: (value: unknown) => void
  open: boolean
}> = []
jest.mock("dexie", () => ({
  __esModule: true,
  ...jest.requireActual("dexie"),
  default: jest.requireActual("dexie").default ?? jest.requireActual("dexie"),
  liveQuery: (query: () => Promise<unknown>) => ({
    subscribe: ({ next }: { next: (value: unknown) => void }) => {
      const entry = { query, next, open: true }
      live.push(entry)
      void query().then((value) => entry.open && next(value))
      return {
        unsubscribe: () => {
          entry.open = false
        },
      }
    },
  }),
}))
async function rerunLive() {
  await act(async () => {
    for (const entry of live.filter((candidate) => candidate.open)) {
      entry.next(await entry.query())
    }
  })
}

import { useChatStore } from "@/stores/chat/chat-store"
import { NO_PET_ACTIVITY, type PetActivity } from "@/lib/pet/activity/tray"
import { PetMainRuntime, runFigureDndRequest } from "./pet-main-runtime"

/** Put the given chat slices in the (stubbed) chat store. */
function setSlices(sessions: Record<string, { status: string; messages: unknown[] }>) {
  act(() => {
    ;(useChatStore as unknown as { setState: (state: unknown) => void }).setState({ sessions })
  })
}

const bones = { species: "cat" }
const settings = {} as AppSettings

const NOTHING_UNREAD = { count: 0, reply: null }

beforeEach(() => {
  jest.clearAllMocks()
  bridgeDeps = null
  tauri = true
  tray = NO_PET_ACTIVITY
  figureOnDesktop = true
  lookResult = { look: null, state: undefined }
  topic = undefined
  live.length = 0
  getLatestReplyPreview.mockResolvedValue(undefined)
  isPetCardOpen.mockResolvedValue(false)
  getSessionState.mockResolvedValue(undefined)
  ;(useChatStore as unknown as { setState: (state: unknown) => void }).setState({ sessions: {} })
})

describe("PetMainRuntime", () => {
  it("publishes the look and do not disturb to the figure", () => {
    lookResult = {
      look: { bones, selection: { skinId: "svg" } },
      state: { dndUntil: 42, characterId: "paw" },
    }
    render(<PetMainRuntime settings={settings} />)
    expect(publish).toHaveBeenLastCalledWith({
      characterId: "paw",
      look: { bones, selection: { skinId: "svg" } },
      dndUntil: 42,
      activity: "idle",
      unread: NOTHING_UNREAD,
    })
    expect(bridgeDeps?.current()).toEqual({
      characterId: "paw",
      look: { bones, selection: { skinId: "svg" } },
      dndUntil: 42,
      activity: "idle",
      unread: NOTHING_UNREAD,
    })
  })

  it("drives the figure's expression from the pet conversation's run", async () => {
    lookResult = { look: { bones, selection: { skinId: "svg" } }, state: { dndUntil: null } }
    topic = { conversationId: "pet-chat" }
    const user = { id: "u", role: "user", parts: [{ type: "text", text: "hi" }] }
    render(<PetMainRuntime settings={settings} />)
    await act(async () => {})
    const lastActivity = () => (publish.mock.lastCall?.[0] as { activity: string }).activity

    setSlices({ "pet-chat": { status: "streaming", messages: [user] } })
    expect(lastActivity()).toBe("thinking")

    const reply = {
      id: "a",
      role: "assistant",
      parts: [{ type: "text", text: "Su", state: "streaming" }],
    }
    setSlices({ "pet-chat": { status: "streaming", messages: [user, reply] } })
    expect(lastActivity()).toBe("speaking")

    setSlices({ "pet-chat": { status: "awaiting_approval", messages: [user, reply] } })
    expect(lastActivity()).toBe("waiting")

    setSlices({ "pet-chat": { status: "error", messages: [user] } })
    expect(lastActivity()).toBe("error")

    // Another conversation's run is not the pet's.
    setSlices({ other: { status: "streaming", messages: [user] } })
    expect(lastActivity()).toBe("idle")
  })

  it("keeps the figure idle without a pet conversation, whatever else runs", async () => {
    lookResult = { look: { bones, selection: { skinId: "svg" } }, state: { dndUntil: null } }
    topic = { conversationId: null }
    render(<PetMainRuntime settings={settings} />)
    await act(async () => {})
    setSlices({ other: { status: "streaming", messages: [] } })
    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ activity: "idle" }))
  })

  it("tells the figure what is unread in the pet conversation, and follows it", async () => {
    lookResult = { look: { bones, selection: { skinId: "svg" } }, state: { dndUntil: null } }
    topic = { conversationId: "pet-chat" }
    const target = { conversationId: "pet-chat", messageId: "m1" }
    getLatestReplyPreview.mockResolvedValue({ id: "m1", text: "Your build finished.", at: 50 })
    getSessionState.mockResolvedValue({ unreadCount: 2 })
    render(<PetMainRuntime settings={settings} />)
    await act(async () => {})
    expect(getLatestReplyPreview).toHaveBeenCalledWith("pet-chat")
    expect(publish).toHaveBeenLastCalledWith(
      expect.objectContaining({
        unread: { count: 2, reply: { at: 50, text: "Your build finished." }, target },
      })
    )

    getLatestReplyPreview.mockResolvedValue({ id: "m2", text: "Your build finished.", at: 50 })
    await rerunLive()
    expect(publish).toHaveBeenLastCalledWith(
      expect.objectContaining({
        unread: expect.objectContaining({ target: { ...target, messageId: "m2" } }),
      })
    )
    bridgeDeps?.onCard("open", target)
    expect(openPetCardWindow).toHaveBeenCalledWith({ focus: true, target })

    // Read in the main window: the badge and bubble go away.
    getSessionState.mockResolvedValue({ unreadCount: 0 })
    await rerunLive()
    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ unread: NOTHING_UNREAD }))
  })

  it("holds the preview back while a card that is already open can show the reply", async () => {
    lookResult = { look: { bones, selection: { skinId: "svg" } }, state: { dndUntil: null } }
    topic = { conversationId: "c1" }
    isPetCardOpen.mockResolvedValue(true)
    getSessionState.mockResolvedValue({ unreadCount: 1 })
    getLatestReplyPreview.mockResolvedValue({ id: "m1", at: 1, text: "hi" })
    render(<PetMainRuntime settings={settings} />)
    await act(async () => {})
    const target = { conversationId: "c1", messageId: "m1" }
    expect(publish.mock.lastCall?.[0].unread).toEqual({ count: 1, target, reply: null })
    act(() => onCardVisibility(false))
    expect(publish.mock.lastCall?.[0].unread.reply).toEqual({ at: 1, text: "hi" })
  })

  it("shows the activity tray's highest state while the pet conversation rests", async () => {
    topic = { conversationId: "c1" }
    lookResult = { look: { bones, selection: { skinId: "svg" } }, state: { dndUntil: null } }
    tray = { rows: [], counts: { "needs-you": 0, unread: 2, working: 1 } }
    render(<PetMainRuntime settings={settings} />)
    await act(async () => {})
    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ activity: "review" }))
  })

  it("lets the figure listen and speak along with a voice call", async () => {
    topic = { conversationId: "c1" }
    lookResult = { look: { bones, selection: { skinId: "svg" } }, state: { dndUntil: null } }
    render(<PetMainRuntime settings={settings} />)
    await act(async () => {})
    act(() => reportCall("listening"))
    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ activity: "listening" }))
    act(() => reportCall("responding"))
    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ activity: "speaking" }))
    act(() => reportCall(null))
    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ activity: "idle" }))
  })

  it("puts the unread dot on the tray icon only while no figure can show it", async () => {
    topic = { conversationId: "c1" }
    getSessionState.mockResolvedValue({ unreadCount: 1 })
    getLatestReplyPreview.mockResolvedValue({ id: "m1", at: 1, text: "hi" })
    const first = render(<PetMainRuntime settings={settings} />)
    await act(async () => {})
    expect(trayStore.unreadDot).toBe(false)
    first.unmount()
    figureOnDesktop = false
    const second = render(<PetMainRuntime settings={settings} />)
    await act(async () => {})
    expect(trayStore.unreadDot).toBe(true)
    second.unmount()
    expect(trayStore.unreadDot).toBe(false)
  })

  it("uses default-on visibility and follows temporary full-screen hides", async () => {
    topic = { conversationId: "c1" }
    figureOnDesktop = undefined
    getSessionState.mockResolvedValue({ unreadCount: 1 })
    getLatestReplyPreview.mockResolvedValue({ id: "m1", at: 1, text: "hi" })
    render(<PetMainRuntime settings={settings} />)
    await act(async () => {})
    expect(trayStore.unreadDot).toBe(false)
    act(() => suspendFigure())
    expect(trayStore.unreadDot).toBe(true)
    act(() => resumeFigure())
    expect(trayStore.unreadDot).toBe(false)
    act(() => suspendFigure())
    act(() => onNativeState({ open: true }))
    expect(trayStore.unreadDot).toBe(true)
    act(() => resumeFigure())
    expect(trayStore.unreadDot).toBe(false)
    act(() => onNativeState({ open: false }))
    expect(trayStore.unreadDot).toBe(true)
    act(() => onNativeState({ open: true }))
    expect(trayStore.unreadDot).toBe(false)
    act(() => bridgeDeps?.onVisibility(true))
    expect(trayStore.unreadDot).toBe(true)
    act(() => bridgeDeps?.onVisibility(false))
    expect(trayStore.unreadDot).toBe(false)
  })

  it("shows nothing unread without a pet conversation", async () => {
    lookResult = { look: { bones, selection: { skinId: "svg" } }, state: { dndUntil: null } }
    topic = { conversationId: null }
    render(<PetMainRuntime settings={settings} />)
    await act(async () => {})
    expect(getLatestReplyPreview).not.toHaveBeenCalled()
    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ unread: NOTHING_UNREAD }))
  })

  it("publishes nothing to draw before the look resolves", () => {
    render(<PetMainRuntime settings={settings} />)
    expect(publish).toHaveBeenLastCalledWith(null)
  })

  it("projects only the selected skin's asset and re-syncs on a change", () => {
    lookResult = {
      look: { bones, selection: { skinId: "sprite-v2", packId: "pack-1" } },
      state: { dndUntil: null },
    }
    const { rerender } = render(<PetMainRuntime settings={settings} />)
    expect(selections.sprite()).toBe("pack-1")
    expect(selections.live2d()).toBeUndefined()
    expect(selections.media()).toBeUndefined()
    const before = assetSync.mock.calls.length
    lookResult = {
      look: { bones, selection: { skinId: "live2d", modelId: "model-1" } },
      state: { dndUntil: null },
    }
    rerender(<PetMainRuntime settings={settings} />)
    expect(selections.live2d()).toBe("model-1")
    expect(assetSync.mock.calls.length).toBeGreaterThan(before)
  })

  it("brings the main window forward and opens Settings → Pet for the figure's menu", () => {
    render(<PetMainRuntime settings={settings} />)
    bridgeDeps?.onOpenSettings()
    expect(showMainWindow).toHaveBeenCalled()
    expect(push).toHaveBeenCalledWith("/settings?section=pet")
  })

  it("toggles the card for a tap and opens it for the bubble or the menu, focused", () => {
    render(<PetMainRuntime settings={settings} />)
    bridgeDeps?.onCard("toggle")
    expect(togglePetCardWindow).toHaveBeenCalledWith({ focus: true })
    bridgeDeps?.onCard("open")
    expect(openPetCardWindow).toHaveBeenCalledWith({ focus: true })
  })

  it("remembers the card's spot and pin while it runs on the desktop", () => {
    const { unmount } = render(<PetMainRuntime settings={settings} />)
    expect(startPetCardWindowSync).toHaveBeenCalledTimes(1)
    unmount()
    expect(stopCardSync).toHaveBeenCalledTimes(1)
  })

  it("tears the bridge and asset channels down on unmount", () => {
    const { unmount } = render(<PetMainRuntime settings={settings} />)
    unmount()
    expect(disposeBridge).toHaveBeenCalledTimes(1)
    expect(assetDispose).toHaveBeenCalledTimes(3)
  })

  it("answers the pet card from the desktop main window only", () => {
    const desktop = render(<PetMainRuntime settings={settings} />)
    expect(desktop.getByTestId("pet-card-host")).toBeInTheDocument()
    desktop.unmount()
    tauri = false
    const browser = render(<PetMainRuntime settings={settings} />)
    expect(browser.queryByTestId("pet-card-host")).toBeNull()
  })

  it("opens no channel in the browser, which has no figure window", () => {
    tauri = false
    render(<PetMainRuntime settings={settings} />)
    expect(bridgeDeps).toBeNull()
    expect(assetSync).not.toHaveBeenCalled()
  })
})

describe("runFigureDndRequest", () => {
  it("starts or ends do not disturb", () => {
    runFigureDndRequest({ action: "start", durationMs: 1_800_000 })
    expect(startPetDnd).toHaveBeenCalledWith(1_800_000)
    runFigureDndRequest({ action: "end" })
    expect(endPetDnd).toHaveBeenCalled()
  })

  it("logs a failed write instead of throwing", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
    endPetDnd.mockRejectedValueOnce(new Error("locked"))
    runFigureDndRequest({ action: "end" })
    await Promise.resolve()
    await Promise.resolve()
    expect(warn).toHaveBeenCalledWith("pet do-not-disturb request failed", expect.any(Error))
    warn.mockRestore()
  })
})
