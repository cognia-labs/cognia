import { fireEvent, render, screen } from "@testing-library/react"
import type { Character } from "@cognia/agent-config-types"
import type { PetCardSession } from "@/hooks/pet/use-pet-card-session"

const mockSession = { current: null as unknown as PetCardSession }
jest.mock("@/hooks/pet/use-pet-card-session", () => ({
  usePetCardSession: () => mockSession.current,
}))
jest.mock("@/lib/tauri/overlay-windows", () => ({ showMainWindow: jest.fn(async () => undefined) }))
jest.mock("./pet-card-conversation", () => ({
  PetCardConversation: ({ pet, conversationId }: { pet: Character; conversationId: string }) => (
    <div data-testid="conversation">
      {pet.name}:{conversationId}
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

const pet = { id: "pet", name: "Pebble", avatarColor: "red" } as Character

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
})
