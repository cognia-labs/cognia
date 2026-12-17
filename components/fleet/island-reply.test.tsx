/**
 * @jest-environment jsdom
 */

import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { islandSetReplyPending } from "@/lib/tauri/fleet"
import { IslandReply } from "./island-reply"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))
jest.mock("@/lib/tauri/fleet", () => ({ islandSetReplyPending: jest.fn() }))

const sendMock = jest.fn<Promise<boolean>, [string]>()
const pendingMock = jest.mocked(islandSetReplyPending)

beforeEach(() => {
  sendMock.mockReset()
  sendMock.mockResolvedValue(true)
  pendingMock.mockReset().mockResolvedValue(true)
})

describe("IslandReply", () => {
  it("protects all drafts until the last row clears or unmounts", () => {
    const first = render(<IslandReply send={sendMock} />)
    fireEvent.click(screen.getByRole("button", { name: "open" }))
    const input = screen.getByRole("textbox")
    expect(pendingMock).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: "first" } })
    fireEvent.change(input, { target: { value: "first draft" } })
    fireEvent.keyDown(input, { key: "Escape" })
    expect(pendingMock.mock.calls).toEqual([[true]])
    fireEvent.click(screen.getByRole("button", { name: "open" }))
    expect(screen.getByRole("textbox")).toHaveValue("first draft")

    render(<IslandReply send={sendMock} />)
    fireEvent.click(screen.getByRole("button", { name: "open" }))
    const second = screen.getAllByRole("textbox")[1]
    fireEvent.change(second, { target: { value: "second draft" } })
    first.unmount()
    expect(pendingMock.mock.calls).toEqual([[true]])
    fireEvent.change(second, { target: { value: "" } })
    expect(pendingMock.mock.calls).toEqual([[true], [false]])
  })

  it("releases the last claim when a row disappears while sending", async () => {
    let finish!: (success: boolean) => void
    const result = new Promise<boolean>((resolve) => {
      finish = resolve
    })
    sendMock.mockReturnValue(result)
    const view = render(<IslandReply send={sendMock} />)
    fireEvent.click(screen.getByRole("button", { name: "open" }))
    const input = screen.getByRole("textbox")
    fireEvent.change(input, { target: { value: "continue" } })
    fireEvent.keyDown(input, { key: "Enter" })
    expect(input).toBeDisabled()
    expect(pendingMock.mock.calls).toEqual([[true]])
    view.unmount()
    finish(true)
    await result
    expect(pendingMock.mock.calls).toEqual([[true], [false]])
  })

  it("expands to an input on click and sends on Enter", async () => {
    render(<IslandReply send={sendMock} />)
    fireEvent.click(screen.getByTestId("island-reply-open"))
    const input = screen.getByTestId("island-reply-input")
    fireEvent.change(input, { target: { value: "continue please" } })
    fireEvent.keyDown(input, { key: "Enter" })
    await waitFor(() => expect(sendMock).toHaveBeenCalledWith("continue please"))
    // Collapses back after a successful send.
    await waitFor(() => expect(screen.queryByTestId("island-reply-input")).toBeNull())
    await waitFor(() => expect(pendingMock.mock.calls).toEqual([[true], [false]]))
  })

  it("sends via the send button", async () => {
    render(<IslandReply send={sendMock} />)
    fireEvent.click(screen.getByTestId("island-reply-open"))
    fireEvent.change(screen.getByTestId("island-reply-input"), { target: { value: "hi" } })
    fireEvent.click(screen.getByTestId("island-reply-send"))
    await waitFor(() => expect(sendMock).toHaveBeenCalledWith("hi"))
  })

  it("does not send empty or whitespace-only text", () => {
    render(<IslandReply send={sendMock} />)
    fireEvent.click(screen.getByTestId("island-reply-open"))
    const input = screen.getByTestId("island-reply-input")
    fireEvent.change(input, { target: { value: "   " } })
    expect(screen.getByTestId("island-reply-send")).toBeDisabled()
    fireEvent.keyDown(input, { key: "Enter" })
    expect(sendMock).not.toHaveBeenCalled()
    expect(pendingMock).not.toHaveBeenCalled()
  })

  it("collapses on Escape", () => {
    render(<IslandReply send={sendMock} />)
    fireEvent.click(screen.getByTestId("island-reply-open"))
    fireEvent.keyDown(screen.getByTestId("island-reply-input"), { key: "Escape" })
    expect(screen.queryByTestId("island-reply-input")).toBeNull()
  })

  it("collapses on blur only when empty", () => {
    render(<IslandReply send={sendMock} />)
    fireEvent.click(screen.getByTestId("island-reply-open"))
    const input = screen.getByTestId("island-reply-input")
    fireEvent.change(input, { target: { value: "draft" } })
    fireEvent.blur(input)
    // Non-empty → stays open so the draft isn't lost.
    expect(screen.getByTestId("island-reply-input")).toBeInTheDocument()
    fireEvent.change(input, { target: { value: "" } })
    fireEvent.blur(input)
    expect(screen.queryByTestId("island-reply-input")).toBeNull()
  })

  it("keeps the input open when the send fails", async () => {
    sendMock.mockResolvedValue(false)
    render(<IslandReply send={sendMock} />)
    fireEvent.click(screen.getByTestId("island-reply-open"))
    fireEvent.change(screen.getByTestId("island-reply-input"), { target: { value: "x" } })
    fireEvent.click(screen.getByTestId("island-reply-send"))
    await waitFor(() => expect(sendMock).toHaveBeenCalled())
    expect(screen.getByTestId("island-reply-input")).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole("textbox")).toBeEnabled())
    expect(pendingMock.mock.calls).toEqual([[true]])
  })
})
