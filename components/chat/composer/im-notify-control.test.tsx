/** @jest-environment jsdom */
import { act, fireEvent, render, screen, within } from "@testing-library/react"

import { ImNotifyControl } from "./im-notify-control"
import { useImNotifyStore } from "@/stores/chat/im-notify-store"

// `listNotifyConversations` reads the connector conversation states and the
// adapter instances; both are stubbed at the database seam.
const convToArray = jest.fn()
jest.mock("@/lib/db/schema", () => ({
  getDb: () => ({ connectorConversationStates: { toArray: convToArray } }),
}))
const listAdapterInstances = jest.fn()
jest.mock("@/lib/db/adapter-instances", () => ({
  listAdapterInstances: () => listAdapterInstances(),
}))

async function renderControl() {
  await act(async () => {
    render(<ImNotifyControl />)
  })
}

beforeEach(() => {
  localStorage.clear()
  jest.clearAllMocks()
  convToArray.mockResolvedValue([])
  listAdapterInstances.mockResolvedValue([])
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

  it("lists real bound conversations in the send-via picker", async () => {
    convToArray.mockResolvedValue([
      {
        conversationKey: "ck1",
        adapterId: "a1",
        deliveryReadiness: "all_messages_verified",
        deliveryTarget: {
          address: {
            conversationKey: "ck1",
            platform: "lark",
            adapterId: "a1",
            scopeKind: "private",
            containerId: "c",
          },
          conversationRef: {},
          refreshedAt: 0,
        },
      },
    ])
    listAdapterInstances.mockResolvedValue([
      { id: "a1", type: "lark", displayName: "Lark Bot", enabled: true },
    ])
    useImNotifyStore.setState({ enabled: true })
    await renderControl()
    fireEvent.click(screen.getByTestId("im-notify-options"))
    fireEvent.click(await screen.findByTestId("im-notify-channel"))
    fireEvent.click(await screen.findByText(/Lark Bot/))
    expect(useImNotifyStore.getState().conversationKey).toBe("ck1")
  })

  it("shows the no-channels hint and disables send-via when nothing is bound", async () => {
    useImNotifyStore.setState({ enabled: true })
    await renderControl()
    fireEvent.click(screen.getByTestId("im-notify-options"))
    expect(await screen.findByText(/No bound IM conversations yet/)).toBeInTheDocument()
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
