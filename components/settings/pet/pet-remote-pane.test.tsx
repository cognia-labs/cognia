/** @jest-environment jsdom */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { PetRemoteClient } from "@/lib/pet/remote/client"
import type { PetDndSetResult, PetRemoteSnapshot } from "@/lib/pet/remote/types"
import { generateBones } from "@/lib/pet/bones/generate"

jest.mock("@/stores/remote-host/remote-host-store", () => ({
  useRemoteHostStore: (select: (s: { activeHostId: string | null }) => unknown) =>
    select({ activeHostId: null }),
}))
const rendered = jest.fn()
jest.mock("@/components/pet/pet-renderer", () => ({
  PetRenderer: (props: { state: string }) => {
    rendered(props)
    return <div data-testid="stub-renderer" data-state={props.state} />
  },
}))
const routerPush = jest.fn()
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: routerPush }) }))
const toastSuccess = jest.fn()
const toastError = jest.fn()
jest.mock("sonner", () => ({
  toast: { success: (m: string) => toastSuccess(m), error: (m: string) => toastError(m) },
}))

import { PetRemotePane } from "./pet-remote-pane"

const NOW = 1_000_000
const bones = generateBones("install-1")

function snapshot(over: Partial<PetRemoteSnapshot> = {}): PetRemoteSnapshot {
  return {
    availability: { available: true },
    figure: { visible: true, bones },
    dndUntil: null,
    hostTime: 5_000,
    conversationId: null,
    ...over,
  }
}

const getSnapshot = jest.fn<Promise<PetRemoteSnapshot>, []>()
const setDnd = jest.fn<Promise<PetDndSetResult>, [number | null]>()
const client: PetRemoteClient = { getSnapshot, setDnd }
const getClient = () => client
const now = () => NOW

beforeEach(() => {
  getSnapshot.mockReset()
  setDnd.mockReset()
  rendered.mockClear()
  toastSuccess.mockReset()
  toastError.mockReset()
  routerPush.mockReset()
  jest.spyOn(Date, "now").mockReturnValue(NOW)
})
afterEach(() => jest.restoreAllMocks())

describe("PetRemotePane", () => {
  it("opens the pet's conversation in this device's chats", async () => {
    getSnapshot.mockResolvedValue(snapshot({ conversationId: "s-pet" }))
    render(<PetRemotePane getClient={getClient} now={now} />)
    fireEvent.click(await screen.findByTestId("pet-remote-open-conversation"))
    expect(routerPush).toHaveBeenCalledWith("/?session=s-pet")
    expect(
      screen.getByText("Opens in your chats, where it is an ordinary conversation.")
    ).toBeInTheDocument()
  })

  it("offers no conversation while the desktop names none", async () => {
    getSnapshot.mockResolvedValue(snapshot())
    render(<PetRemotePane getClient={getClient} now={now} />)
    await waitFor(() =>
      expect(screen.getByTestId("pet-remote-pane")).toHaveAttribute("data-state", "ready")
    )
    expect(screen.queryByTestId("pet-remote-open-conversation")).toBeNull()
  })

  it("draws the desktop's figure and says it is showing", async () => {
    getSnapshot.mockResolvedValue(snapshot())
    render(<PetRemotePane getClient={getClient} now={now} />)
    await waitFor(() =>
      expect(screen.getByTestId("pet-remote-pane")).toHaveAttribute("data-state", "ready")
    )
    expect(screen.getByTestId("stub-renderer")).toHaveAttribute("data-state", "idle")
    expect(rendered).toHaveBeenLastCalledWith(
      expect.objectContaining({ bones, selection: { skinId: "svg" } })
    )
    expect(screen.getByTestId("pet-remote-figure")).toHaveTextContent("Showing on your desktop")
  })

  it("rests the figure while the desktop's do not disturb runs, on this device's clock", async () => {
    // The host clock is far from this device's; only the remainder counts.
    getSnapshot.mockResolvedValue(snapshot({ hostTime: 5_000, dndUntil: 5_000 + 600_000 }))
    render(<PetRemotePane getClient={getClient} now={now} />)
    await waitFor(() => expect(screen.getByTestId("pet-dnd-active")).toBeInTheDocument())
    expect(screen.getByTestId("stub-renderer")).toHaveAttribute("data-state", "sleeping")
    expect(screen.getByTestId("pet-dnd-active")).toHaveTextContent(
      new Date(NOW + 600_000).toISOString()
    )
  })

  it("starts do not disturb on the desktop, then reads the desktop again", async () => {
    getSnapshot
      .mockResolvedValueOnce(snapshot())
      .mockResolvedValueOnce(snapshot({ hostTime: 6_000, dndUntil: 6_000 + 3_600_000 }))
    setDnd.mockResolvedValue({ ok: true, dndUntil: 6_000 + 3_600_000 })
    render(<PetRemotePane getClient={getClient} now={now} />)
    await waitFor(() => expect(screen.getByTestId("pet-dnd-preset-hour")).toBeEnabled())
    fireEvent.click(screen.getByTestId("pet-dnd-preset-hour"))
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledTimes(1))
    expect(setDnd).toHaveBeenCalledWith(3_600_000)
    expect(getSnapshot).toHaveBeenCalledTimes(2)
    expect(toastSuccess.mock.calls[0][0]).toContain(new Date(NOW + 3_600_000).toISOString())
  })

  it("ends do not disturb, and explains a desktop that refuses", async () => {
    getSnapshot.mockResolvedValue(snapshot({ dndUntil: 5_000 + 60_000 }))
    setDnd.mockResolvedValueOnce({ ok: false, refusal: { code: "disabled" } })
    render(<PetRemotePane getClient={getClient} now={now} />)
    await waitFor(() => expect(screen.getByTestId("pet-dnd-active")).toBeInTheDocument())
    fireEvent.click(screen.getByRole("button", { name: "End now" }))
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith(
        "Your desktop didn't accept that. Open the desktop app and try again."
      )
    )
    expect(setDnd).toHaveBeenCalledWith(null)
  })

  it("keeps the desktop's answer when the read after a write fails", async () => {
    getSnapshot.mockResolvedValueOnce(snapshot()).mockRejectedValueOnce(new Error("offline"))
    setDnd.mockResolvedValue({ ok: true, dndUntil: 9_999 })
    render(<PetRemotePane getClient={getClient} now={now} />)
    await waitFor(() => expect(screen.getByTestId("pet-dnd-preset-halfHour")).toBeEnabled())
    fireEvent.click(screen.getByTestId("pet-dnd-preset-halfHour"))
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledTimes(1))
    expect(toastSuccess.mock.calls[0][0]).toContain(new Date(NOW + 1_800_000).toISOString())
    expect(screen.getByTestId("pet-remote-stale")).toBeInTheDocument()
  })

  it("says why the desktop cannot be reached, and retries", async () => {
    getSnapshot.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(snapshot())
    render(<PetRemotePane getClient={getClient} now={now} />)
    await waitFor(() =>
      expect(screen.getByTestId("pet-remote-pane")).toHaveAttribute("data-state", "error")
    )
    expect(
      screen.getByText("Couldn't reach your desktop. Check that it is on and paired.")
    ).toBeInTheDocument()
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Try again" }))
    })
    await waitFor(() =>
      expect(screen.getByTestId("pet-remote-pane")).toHaveAttribute("data-state", "ready")
    )
  })

  it("names a switched-off pet and a desktop with no figure yet", async () => {
    getSnapshot.mockResolvedValue(
      snapshot({ availability: { available: false, reason: "disabled" }, figure: null })
    )
    render(<PetRemotePane getClient={getClient} now={now} />)
    await waitFor(() => expect(screen.getByTestId("pet-remote-unavailable")).toBeInTheDocument())
    expect(screen.getByTestId("pet-remote-figure")).toHaveTextContent(
      "Your desktop has no pet to show yet."
    )
    expect(screen.queryByTestId("stub-renderer")).toBeNull()
  })

  it("offers no write against a headless host", async () => {
    getSnapshot.mockResolvedValue(
      snapshot({ availability: { available: false, reason: "headless-host" }, figure: null })
    )
    render(<PetRemotePane getClient={getClient} now={now} />)
    await waitFor(() => expect(screen.getByTestId("pet-dnd-preset-hour")).toBeDisabled())
  })
})
