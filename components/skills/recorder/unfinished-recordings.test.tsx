/**
 * @jest-environment jsdom
 */

const listUnfinishedRecordings = jest.fn()
const openRecording = jest.fn()
const discardRecording = jest.fn()
jest.mock("@/lib/skills/recording/controller", () => ({
  listUnfinishedRecordings: () => listUnfinishedRecordings(),
  openRecording: (id: string) => openRecording(id),
  discardRecording: (id: string) => discardRecording(id),
}))
jest.mock("sonner", () => ({ toast: { error: jest.fn() } }))

import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { toast } from "sonner"

import type { UnfinishedRecording } from "@/lib/skills/recording/recovery"
import { OTHER_RECORDING, RECORDING } from "@/lib/skills/recording/test-support"

import { UnfinishedRecordings } from "./unfinished-recordings"

const CUT_OFF: UnfinishedRecording = {
  id: RECORDING,
  startedAt: Date.UTC(2026, 0, 2, 12),
  stepCount: 12,
  scopeSummary: "Safari — Invoices",
  hasDraft: false,
  interruptReason: "appShutdown",
}
const PUT_AWAY: UnfinishedRecording = {
  id: OTHER_RECORDING,
  startedAt: Date.UTC(2026, 0, 1, 12),
  stepCount: 1,
  scopeSummary: "",
  hasDraft: true,
}

async function renderBoth(disabled = false) {
  render(<UnfinishedRecordings disabled={disabled} />)
  await screen.findByText("Unfinished recordings")
  return screen.getAllByRole("listitem")
}

beforeEach(() => {
  jest.clearAllMocks()
  listUnfinishedRecordings.mockResolvedValue([CUT_OFF, PUT_AWAY])
  openRecording.mockResolvedValue(true)
  discardRecording.mockResolvedValue(undefined)
})

describe("UnfinishedRecordings", () => {
  it("lists every one of them and chooses none", async () => {
    const [first, second] = await renderBoth()
    expect(first).toHaveTextContent("Safari — Invoices")
    expect(first).toHaveTextContent("12 steps · Cognia quit while recording.")
    expect(second).toHaveTextContent("Draft written")
    expect(openRecording).not.toHaveBeenCalled()
    expect(discardRecording).not.toHaveBeenCalled()
  })

  it("opens the one that was asked for", async () => {
    const [, second] = await renderBoth()
    await userEvent.click(within(second).getByRole("button", { name: "Review it" }))
    expect(openRecording).toHaveBeenCalledWith(OTHER_RECORDING)
    expect(toast.error).not.toHaveBeenCalled()
  })

  it.each([
    ["was not there", () => openRecording.mockResolvedValue(false)],
    ["could not be read", () => openRecording.mockRejectedValue(new Error("no database"))],
  ])("says so when it %s", async (_name, arrange) => {
    arrange()
    const [first] = await renderBoth()
    await userEvent.click(within(first).getByRole("button", { name: "Review it" }))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("That recording could not be opened.")
    )
  })

  it("deletes one only after the user agreed, and then no longer lists it", async () => {
    const [first] = await renderBoth()
    await userEvent.click(within(first).getByRole("button", { name: "Delete it" }))
    const question = await screen.findByRole("alertdialog", { name: "Delete this recording?" })
    expect(discardRecording).not.toHaveBeenCalled()

    listUnfinishedRecordings.mockResolvedValue([PUT_AWAY])
    await userEvent.click(within(question).getByRole("button", { name: "Delete it" }))
    await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(1))
    expect(discardRecording).toHaveBeenCalledWith(RECORDING)
  })

  it("keeps it when the user thought better of it", async () => {
    const [first] = await renderBoth()
    await userEvent.click(within(first).getByRole("button", { name: "Delete it" }))
    const question = await screen.findByRole("alertdialog")
    await userEvent.click(within(question).getByRole("button", { name: "Cancel" }))
    expect(discardRecording).not.toHaveBeenCalled()
  })

  it("says so when it could not be deleted, and still lists it", async () => {
    discardRecording.mockRejectedValue(new Error("busy"))
    const [first] = await renderBoth()
    await userEvent.click(within(first).getByRole("button", { name: "Delete it" }))
    const question = await screen.findByRole("alertdialog")
    await userEvent.click(within(question).getByRole("button", { name: "Delete it" }))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        expect.stringContaining("could not be deleted completely")
      )
    )
    expect(screen.getAllByRole("listitem")).toHaveLength(2)
  })

  it("opens and deletes nothing while a recording is about to start", async () => {
    await renderBoth(true)
    for (const button of screen.getAllByRole("button")) expect(button).toBeDisabled()
  })

  it.each([
    ["there are none", () => listUnfinishedRecordings.mockResolvedValue([])],
    ["they cannot be listed", () => listUnfinishedRecordings.mockRejectedValue(new Error("x"))],
  ])("takes no room when %s", async (_name, arrange) => {
    arrange()
    const { container } = render(<UnfinishedRecordings disabled={false} />)
    await waitFor(() => expect(listUnfinishedRecordings).toHaveBeenCalled())
    await Promise.resolve()
    expect(container).toBeEmptyDOMElement()
  })
})
