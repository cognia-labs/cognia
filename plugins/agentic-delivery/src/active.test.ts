import type { PluginContext } from "@cognia/plugin-sdk"

import { getActiveContext, setActiveContext, subscribeActiveContext } from "./active"

describe("active context", () => {
  afterEach(() => setActiveContext(null))

  it("tells subscribers when activation sets and clears it", () => {
    const listener = jest.fn()
    const off = subscribeActiveContext(listener)
    const context = { pluginId: "agentic-delivery" } as unknown as PluginContext
    setActiveContext(context)
    expect(getActiveContext()).toBe(context)
    setActiveContext(null)
    expect(getActiveContext()).toBeNull()
    expect(listener).toHaveBeenCalledTimes(2)
    off()
    setActiveContext(context)
    expect(listener).toHaveBeenCalledTimes(2)
  })
})
