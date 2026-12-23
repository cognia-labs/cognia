/**
 * @jest-environment jsdom
 */

import { waitFor } from "@testing-library/react"

import {
  NETWORK_PROXY_APPLIED_EVENT,
  notifyNetworkProxyApplied,
  onNetworkPathChange,
} from "./proxy-events"

it("emits the renderer proxy-applied signal", () => {
  const listener = jest.fn()
  window.addEventListener(NETWORK_PROXY_APPLIED_EVENT, listener)

  notifyNetworkProxyApplied()

  expect(listener).toHaveBeenCalledTimes(1)
  window.removeEventListener(NETWORK_PROXY_APPLIED_EVENT, listener)
})

describe("onNetworkPathChange", () => {
  it("reports connection changes and proxy changes until it is stopped", async () => {
    const listener = jest.fn()
    const stop = onNetworkPathChange(listener)
    await waitFor(() => {
      window.dispatchEvent(new Event("offline"))
      expect(listener).toHaveBeenCalled()
    })
    listener.mockClear()
    window.dispatchEvent(new Event(NETWORK_PROXY_APPLIED_EVENT))
    expect(listener).toHaveBeenCalledTimes(1)

    stop()
    window.dispatchEvent(new Event("online"))
    window.dispatchEvent(new Event(NETWORK_PROXY_APPLIED_EVENT))
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it("leaves nothing subscribed when stopped before the subscription is ready", async () => {
    const listener = jest.fn()
    onNetworkPathChange(listener)()
    await new Promise((resolve) => setTimeout(resolve, 20))
    window.dispatchEvent(new Event("offline"))
    expect(listener).not.toHaveBeenCalled()
  })
})
