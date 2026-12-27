/**
 * @jest-environment jsdom
 */

import { waitFor } from "@testing-library/react"

import {
  NETWORK_PROXY_APPLIED_EVENT,
  notifyNetworkProxyApplied,
  notifyNetworkProxyRefused,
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
    notifyNetworkProxyApplied()
    // A refused policy blocks, which is another path as well.
    notifyNetworkProxyRefused()
    expect(listener).toHaveBeenCalledTimes(2)

    stop()
    window.dispatchEvent(new Event("online"))
    notifyNetworkProxyApplied()
    notifyNetworkProxyRefused()
    expect(listener).toHaveBeenCalledTimes(2)
  })

  it("leaves nothing subscribed when stopped before the subscription is ready", async () => {
    const listener = jest.fn()
    onNetworkPathChange(listener)()
    await new Promise((resolve) => setTimeout(resolve, 20))
    window.dispatchEvent(new Event("offline"))
    expect(listener).not.toHaveBeenCalled()
  })
})
