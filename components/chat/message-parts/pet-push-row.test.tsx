import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"

const port = {
  openSettings: jest.fn(),
  topicStanding: jest.fn(async () => "open"),
  answerTopic: jest.fn(async (_topic: string, watch: boolean): Promise<string> =>
    watch ? "watching" : "declined"
  ),
}
jest.mock("@/lib/modules/ports", () => ({ loadPort: async () => port }))
const toastError = jest.fn()
jest.mock("sonner", () => ({ toast: { error: (message: string) => toastError(message) } }))

import { MessageRenderProvider } from "@/components/chat/message-render-context"
import { PetPushRow } from "./pet-push-row"

beforeEach(() => jest.clearAllMocks())

describe("PetPushRow", () => {
  it("says what the pet's message is and opens its settings", async () => {
    render(<PetPushRow push={{ kind: "greeting-morning" }} />)
    fireEvent.click(screen.getByRole("button", { name: "Morning greeting · automatic" }))
    await waitFor(() => expect(port.openSettings).toHaveBeenCalledWith("pushes"))
    expect(port.topicStanding).not.toHaveBeenCalled()
  })

  it("names the watched topic", () => {
    render(<PetPushRow push={{ kind: "brief", topic: "curling" }} />)
    expect(screen.getByTestId("pet-push-row")).toHaveTextContent("Watching: curling · automatic")
  })

  it("takes the answer to an offered topic", async () => {
    render(<PetPushRow push={{ kind: "offer", topic: "curling" }} />)
    fireEvent.click(await screen.findByRole("button", { name: "Watch it" }))
    await waitFor(() => expect(port.answerTopic).toHaveBeenCalledWith("curling", true))
    expect(await screen.findByRole("status")).toHaveTextContent("On the watch list")
  })

  it("shows an offer already answered, and keeps the buttons when answering fails", async () => {
    port.topicStanding.mockResolvedValueOnce("declined")
    const { unmount } = render(<PetPushRow push={{ kind: "offer", topic: "golf" }} />)
    expect(await screen.findByRole("status")).toHaveTextContent("Not watching")
    unmount()
    port.answerTopic.mockRejectedValueOnce(new Error("bridge"))
    render(<PetPushRow push={{ kind: "offer", topic: "golf" }} />)
    fireEvent.click(await screen.findByRole("button", { name: "No thanks" }))
    await waitFor(() => expect(toastError).toHaveBeenCalled())
    expect(screen.getByRole("button", { name: "Watch it" })).toBeEnabled()
  })

  it("says that the list is full and where to edit it, and follows the edit", async () => {
    port.answerTopic.mockResolvedValueOnce("full")
    render(<PetPushRow push={{ kind: "offer", topic: "curling" }} />)
    fireEvent.click(await screen.findByRole("button", { name: "Watch it" }))
    expect(await screen.findByRole("status")).toHaveTextContent("The watch list is full")
    fireEvent.click(screen.getByRole("button", { name: "Edit the list" }))
    await waitFor(() => expect(port.openSettings).toHaveBeenCalledWith("pushes"))
    port.topicStanding.mockResolvedValueOnce("watching")
    act(() => void window.dispatchEvent(new Event("focus")))
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("On the watch list"))
  })

  it("asks the surface's own pet when it brings one", async () => {
    const own = { ...port, openSettings: jest.fn() }
    render(
      <MessageRenderProvider value={{ petCompanion: own as never }}>
        <PetPushRow push={{ kind: "reminder" }} />
      </MessageRenderProvider>
    )
    await act(async () => {
      fireEvent.click(screen.getByRole("button"))
    })
    expect(own.openSettings).toHaveBeenCalled()
    expect(port.openSettings).not.toHaveBeenCalled()
  })
})
