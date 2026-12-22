import type { ReactNode } from "react"
import { fireEvent, render, screen } from "@testing-library/react"
import type { Character } from "@cognia/agent-config-types"
import type { PetCardSession } from "@/hooks/pet/use-pet-card-session"
import type { PetCardWindow } from "@/hooks/pet/use-pet-card-window"

const mockSession = { current: null as unknown as PetCardSession }
jest.mock("@/hooks/pet/use-pet-card-session", () => ({
  usePetCardSession: () => mockSession.current,
}))
const mockWindow = { current: null as unknown as PetCardWindow }
jest.mock("@/hooks/pet/use-pet-card-window", () => ({
  usePetCardWindow: () => mockWindow.current,
}))
const cancelReveal = jest.fn()
const scheduleOverlayWindowReveal = jest.fn(() => cancelReveal)
jest.mock("@/lib/tauri/overlay-reveal", () => ({
  scheduleOverlayWindowReveal: () => scheduleOverlayWindowReveal(),
}))
jest.mock("@/lib/tauri/overlay-windows", () => ({ showMainWindow: jest.fn(async () => undefined) }))
jest.mock("./pet-card-conversation", () => ({
  PetCardConversation: ({
    pet,
    conversationId,
    windowControls,
    notice,
    focusRequest,
  }: {
    pet: Character
    conversationId: string
    windowControls: ReactNode
    notice: ReactNode
    focusRequest: number
  }) => (
    <div data-testid="conversation" data-focus-request={focusRequest}>
      {pet.name}:{conversationId}
      {windowControls}
      {notice}
    </div>
  ),
}))
jest.mock("./pet-card-picker", () => ({
  PetCardPicker: ({ onPicked }: { onPicked: () => void }) => (
    <button type="button" data-testid="picker" onClick={onPicked}>
      pick
    </button>
  ),
}))

import { showMainWindow } from "@/lib/tauri/overlay-windows"
import { PetCardView } from "./pet-card-view"
import { NO_PET_ACTIVITY } from "@/lib/pet/activity/tray"

const pet = { id: "pet", name: "Pebble", avatarColor: "red" } as Character

function cardWindow(overrides: Partial<PetCardWindow> = {}): PetCardWindow {
  return {
    pinned: false,
    appearance: { material: "opaque", reduceTransparency: false },
    shownCount: 0,
    collapse: jest.fn(),
    setPinned: jest.fn(),
    ...overrides,
  }
}

beforeEach(() => {
  mockWindow.current = cardWindow()
  scheduleOverlayWindowReveal.mockClear()
  cancelReveal.mockClear()
})

const ready = (offerShortcut: boolean) =>
  session({
    snapshot: {
      pet,
      conversationId: "c1",
      dndUntil: null,
      state: null,
      approvals: [],
      liveTail: [],
      offerShortcut,
      activity: NO_PET_ACTIVITY,
      call: "off",
      dictation: { source: "browser" as const, language: "en-US", ready: true, autoFormat: false },
    },
  })

function session(overrides: Partial<PetCardSession>): PetCardSession {
  return {
    phase: "ready",
    attempt: 1,
    snapshot: null,
    state: null,
    approvals: [],
    tail: [],
    request: jest.fn(),
    source: {} as never,
    retry: jest.fn(),
    refresh: jest.fn(),
    reconcileTail: jest.fn(),
    ...overrides,
  } as unknown as PetCardSession
}

describe("PetCardView", () => {
  it("shows that it is connecting to the main window", () => {
    mockSession.current = session({ phase: "connecting" })
    render(<PetCardView />)
    expect(screen.getByTestId("pet-card")).toHaveAttribute("data-phase", "connecting")
    expect(screen.getByTestId("pet-card-connecting")).toHaveTextContent(
      "Connecting to the main window…"
    )
  })

  it("offers to bring the main window forward when it never answers", () => {
    const value = session({ phase: "unreachable" })
    mockSession.current = value
    render(<PetCardView />)
    expect(screen.getByTestId("pet-card-unreachable")).toHaveTextContent(
      "The main window isn't answering."
    )
    fireEvent.click(screen.getByTestId("pet-card-open-main"))
    expect(showMainWindow).toHaveBeenCalled()
    expect(value.retry).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByTestId("pet-card-retry"))
    expect(value.retry).toHaveBeenCalledTimes(2)
  })

  it("lets the person pick a pet when there is none, then takes a fresh snapshot", () => {
    const value = session({
      snapshot: {
        pet: null,
        conversationId: null,
        dndUntil: null,
        state: null,
        approvals: [],
        liveTail: [],
        offerShortcut: false,
        activity: NO_PET_ACTIVITY,
        call: "off",
        dictation: {
          source: "browser" as const,
          language: "en-US",
          ready: true,
          autoFormat: false,
        },
      },
    })
    mockSession.current = value
    render(<PetCardView />)
    fireEvent.click(screen.getByTestId("picker"))
    expect(value.refresh).toHaveBeenCalled()
  })

  it("shows the pet conversation once it has one", () => {
    mockSession.current = session({
      snapshot: {
        pet,
        conversationId: "c1",
        dndUntil: null,
        state: null,
        approvals: [],
        liveTail: [],
        offerShortcut: false,
        activity: NO_PET_ACTIVITY,
        call: "off",
        dictation: {
          source: "browser" as const,
          language: "en-US",
          ready: true,
          autoFormat: false,
        },
      },
    })
    render(<PetCardView />)
    expect(screen.getByTestId("conversation")).toHaveTextContent("Pebble:c1")
    expect(screen.queryByTestId("picker")).toBeNull()
  })

  it("marks the page transparent while it is mounted", () => {
    mockSession.current = session({ phase: "connecting" })
    const { unmount } = render(<PetCardView />)
    expect(document.documentElement).toHaveAttribute("data-pet-overlay", "1")
    unmount()
    expect(document.documentElement).not.toHaveAttribute("data-pet-overlay")
  })

  it("shows its window once the first frame painted, and cancels on unmount", () => {
    mockSession.current = session({ phase: "connecting" })
    const { unmount } = render(<PetCardView />)
    expect(scheduleOverlayWindowReveal).toHaveBeenCalledTimes(1)
    unmount()
    expect(cancelReveal).toHaveBeenCalledTimes(1)
  })

  it("keeps a draggable bar with the window buttons while there is no conversation", () => {
    mockSession.current = session({ phase: "connecting" })
    render(<PetCardView />)
    const bar = screen.getByTestId("pet-card-window-bar")
    expect(bar).toHaveAttribute("data-tauri-drag-region")
    fireEvent.click(screen.getByTestId("pet-card-collapse"))
    expect(mockWindow.current.collapse).toHaveBeenCalled()
  })

  it("hands the window buttons and the composer's focus to the conversation's header", () => {
    mockWindow.current = cardWindow({ shownCount: 3 })
    mockSession.current = ready(false)
    render(<PetCardView />)
    expect(screen.queryByTestId("pet-card-window-bar")).toBeNull()
    expect(screen.getByTestId("conversation")).toHaveAttribute("data-focus-request", "3")
    fireEvent.click(screen.getByTestId("pet-card-pin"))
    expect(mockWindow.current.setPinned).toHaveBeenCalledWith(true)
  })

  it("draws on the native glass, or as an opaque card", () => {
    mockSession.current = session({ phase: "connecting" })
    const { rerender } = render(<PetCardView />)
    expect(screen.getByTestId("pet-card")).toHaveAttribute("data-material", "opaque")
    mockWindow.current = cardWindow({
      appearance: { material: "liquidGlass", reduceTransparency: false },
    })
    rerender(<PetCardView />)
    expect(screen.getByTestId("pet-card")).toHaveAttribute("data-material", "liquidGlass")
  })

  it("offers a shortcut once and records the answer", () => {
    const value = ready(true)
    jest.mocked(value.request).mockResolvedValue({ answered: true } as never)
    mockSession.current = value
    render(<PetCardView />)
    fireEvent.click(screen.getByTestId("pet-card-shortcut-offer-take"))
    expect(value.request).toHaveBeenCalledWith("answerShortcutOffer", { take: true })
    expect(screen.queryByTestId("pet-card-shortcut-offer")).toBeNull()
  })

  it("makes no offer the snapshot does not ask for", () => {
    mockSession.current = ready(false)
    render(<PetCardView />)
    expect(screen.queryByTestId("pet-card-shortcut-offer")).toBeNull()
  })
})
