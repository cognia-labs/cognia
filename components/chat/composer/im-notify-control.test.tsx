/** @jest-environment jsdom */
import { act, fireEvent, render, screen, within } from "@testing-library/react"

import { ImNotifyControl } from "./im-notify-control"
import { useImNotifyStore, type NotifyConversation } from "@/stores/chat/im-notify-store"

const mockList = jest.fn()
jest.mock("@/stores/chat/im-notify-store", () => ({
  ...jest.requireActual("@/stores/chat/im-notify-store"),
  listNotifyConversations: () => mockList(),
}))
const conversation = (conversationKey: string, title?: string): NotifyConversation => ({
  conversationKey,
  adapterId: "a1",
  platform: "lark",
  scopeKind: "private",
  adapterName: "Lark Bot",
  ...(title ? { title } : {}),
})

async function renderControl() {
  await act(async () => {
    render(<ImNotifyControl />)
  })
}

beforeEach(() => {
  localStorage.clear()
  jest.clearAllMocks()
  mockList.mockResolvedValue([])
  useImNotifyStore.setState({
    enabled: false,
    conversationKey: null,
    events: { done: true, error: true, attention: false },
    armed: {},
  })
})

describe("ImNotifyControl", () => {
  it("toggles IM notify into the persisted store", async () => {
    await renderControl()
    fireEvent.click(screen.getByTestId("im-notify-toggle"))
    expect(useImNotifyStore.getState().enabled).toBe(true)
  })

  // The icon element remounts on each state swap so its one-shot animation
  // re-fires: arming rings the bell, muting tilts it still.
  it("replays the bell's ring/mute animation classes on each toggle", async () => {
    await renderControl()
    const toggle = screen.getByTestId("im-notify-toggle")
    expect(toggle.querySelector("svg")).toHaveClass("im-bell-mute")
    fireEvent.click(toggle)
    expect(toggle.querySelector("svg")).toHaveClass("im-bell-ring")
    fireEvent.click(toggle)
    expect(toggle.querySelector("svg")).toHaveClass("im-bell-mute")
  })

  it("opens the notify panel from its own options button", async () => {
    await renderControl()
    fireEvent.click(screen.getByTestId("im-notify-options"))
    const panel = await screen.findByTestId("im-notify-panel")
    expect(within(panel).getByText("IM notify")).toBeInTheDocument()
  })

  it("tells two chats of one bot apart and names the one auto picks (E12)", async () => {
    mockList.mockResolvedValue([
      conversation("ck1", "Ada"),
      conversation("ck2", "Bob"),
      conversation("ck3"),
    ])
    useImNotifyStore.setState({ enabled: true })
    await renderControl()
    fireEvent.click(screen.getByTestId("im-notify-options"))
    const picker = await screen.findByTestId("im-notify-channel")
    expect(picker).toHaveTextContent("Auto (Ada · Lark Bot)")
    fireEvent.click(picker)
    expect(await screen.findByRole("option", { name: "Lark Bot · Lark" })).toBeVisible()
    fireEvent.click(screen.getByRole("option", { name: "Bob · Lark Bot" }))
    expect(useImNotifyStore.getState().conversationKey).toBe("ck2")
  })

  it("keeps a picked chat that cannot be pinged now, and says so", async () => {
    mockList.mockResolvedValue([conversation("ck1", "Ada")])
    useImNotifyStore.setState({ enabled: true, conversationKey: "closed" })
    await renderControl()
    fireEvent.click(screen.getByTestId("im-notify-options"))
    expect(await screen.findByTestId("im-notify-channel")).toHaveTextContent(
      "Can't take notifications right now"
    )
    expect(useImNotifyStore.getState().conversationKey).toBe("closed")
  })

  it("shows the no-channels hint and disables send-via when nothing is bound", async () => {
    useImNotifyStore.setState({ enabled: true })
    await renderControl()
    fireEvent.click(screen.getByTestId("im-notify-options"))
    expect(
      await screen.findByText(/No IM conversation takes notifications yet/)
    ).toBeInTheDocument()
    expect(screen.getByTestId("im-notify-channel")).toBeDisabled()
  })

  it("writes notify-when chips into the persisted event prefs", async () => {
    useImNotifyStore.setState({ enabled: true })
    await renderControl()
    fireEvent.click(screen.getByTestId("im-notify-options"))
    fireEvent.click(await screen.findByRole("button", { name: "Needs input" }))
    expect(useImNotifyStore.getState().events.attention).toBe(true)
  })
})
