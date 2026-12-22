/** @jest-environment jsdom */
const focusSessionInItsWorkspace = jest.fn(async (_id: string) => {})
jest.mock("@/lib/chat/focus-session", () => ({
  focusSessionInItsWorkspace: (id: string) => focusSessionInItsWorkspace(id),
}))
const showMainWindow = jest.fn(async () => true)
jest.mock("@/lib/tauri/overlay-windows", () => ({ showMainWindow: () => showMainWindow() }))

import { onDeliverySourceRequest, openDeliverySource } from "./open-source"

describe("openDeliverySource", () => {
  it("goes to the conversation, the workflow or the plugin", async () => {
    const navigate = jest.fn()
    const stop = onDeliverySourceRequest(navigate)
    await openDeliverySource({ kind: "agent", id: "s1", name: "S" })
    expect(focusSessionInItsWorkspace).toHaveBeenCalledWith("s1")
    await openDeliverySource({ kind: "workflow", id: "w 1", name: "W" })
    await openDeliverySource({ kind: "plugin", id: "p", name: "P" })
    expect(navigate.mock.calls).toEqual([["/workflows/editor?id=w%201"], ["/plugins?plugin=p"]])
    expect(showMainWindow).toHaveBeenCalledTimes(3)
    stop()
    await openDeliverySource({ kind: "plugin", id: "p", name: "P" })
    expect(navigate).toHaveBeenCalledTimes(2)
  })
})
