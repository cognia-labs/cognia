/** @jest-environment jsdom */
import { renderHook, waitFor } from "@testing-library/react"

let mockConnection: string | null = null
jest.mock("@/hooks/companion/use-connection-state", () => ({
  useConnectionState: () => mockConnection,
}))

import { useReloadOnReconnect } from "./use-reload-on-reconnect"

beforeEach(() => {
  mockConnection = null
})

it("reloads when the network returns, until it unmounts", () => {
  const reload = jest.fn()
  const view = renderHook(() => useReloadOnReconnect(reload))
  expect(reload).not.toHaveBeenCalled()
  window.dispatchEvent(new Event("online"))
  expect(reload).toHaveBeenCalledTimes(1)
  view.unmount()
  window.dispatchEvent(new Event("online"))
  expect(reload).toHaveBeenCalledTimes(1)
})

it("reloads each time the Host link comes up, not while it is down", async () => {
  const reload = jest.fn()
  const view = renderHook(() => useReloadOnReconnect(reload))
  mockConnection = "connected"
  view.rerender()
  await waitFor(() => expect(reload).toHaveBeenCalledTimes(1))
  mockConnection = "reconnecting"
  view.rerender()
  mockConnection = "connected"
  view.rerender()
  await waitFor(() => expect(reload).toHaveBeenCalledTimes(2))
})
