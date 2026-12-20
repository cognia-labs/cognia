import {
  __setPluginSecurityPostureForTesting,
  getPluginSecurityPosture,
  setPluginSecurityPostureSource,
  subscribePluginSecurityPosture,
  type PluginSecurityPosture,
} from "./security-posture"

afterEach(() => {
  __setPluginSecurityPostureForTesting(null)
  setPluginSecurityPostureSource(null)
})

describe("getPluginSecurityPosture", () => {
  it("defaults to balanced with no source registered", () => {
    expect(getPluginSecurityPosture()).toBe("balanced")
  })

  it("reads from the registered source", () => {
    setPluginSecurityPostureSource(() => "strict")
    expect(getPluginSecurityPosture()).toBe("strict")
  })

  it("falls back to balanced when the source returns undefined", () => {
    setPluginSecurityPostureSource(() => undefined)
    expect(getPluginSecurityPosture()).toBe("balanced")
  })

  it("test override wins over the source", () => {
    setPluginSecurityPostureSource(() => "balanced")
    __setPluginSecurityPostureForTesting("strict")
    expect(getPluginSecurityPosture()).toBe("strict")
  })

  it("detaches the source when set to null", () => {
    setPluginSecurityPostureSource(() => "strict")
    setPluginSecurityPostureSource(null)
    expect(getPluginSecurityPosture()).toBe("balanced")
  })
})

describe("subscribePluginSecurityPosture", () => {
  it("tells listeners when the subscribed source changes, with the previous posture", () => {
    let value: PluginSecurityPosture = "balanced"
    let notify: () => void = () => {}
    const detach = jest.fn()
    setPluginSecurityPostureSource(
      () => value,
      (onChange) => {
        notify = onChange
        return detach
      }
    )
    const listener = jest.fn()
    const unsubscribe = subscribePluginSecurityPosture(listener)

    notify()
    expect(listener).not.toHaveBeenCalled()

    value = "strict"
    notify()
    expect(listener).toHaveBeenCalledWith("strict", "balanced")

    notify()
    expect(listener).toHaveBeenCalledTimes(1)

    value = "balanced"
    notify()
    expect(listener).toHaveBeenLastCalledWith("balanced", "strict")

    unsubscribe()
    value = "strict"
    notify()
    expect(listener).toHaveBeenCalledTimes(2)

    setPluginSecurityPostureSource(null)
    expect(detach).toHaveBeenCalledTimes(1)
  })

  it("hears a source registered with a different posture and the test override", () => {
    const listener = jest.fn()
    const unsubscribe = subscribePluginSecurityPosture(listener)
    setPluginSecurityPostureSource(() => "strict")
    expect(listener).toHaveBeenCalledWith("strict", "balanced")
    setPluginSecurityPostureSource(null)
    expect(listener).toHaveBeenLastCalledWith("balanced", "strict")
    __setPluginSecurityPostureForTesting("strict")
    expect(listener).toHaveBeenLastCalledWith("strict", "balanced")
    unsubscribe()
  })

  it("keeps notifying the others when one listener throws", () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
    const broken = subscribePluginSecurityPosture(() => {
      throw new Error("boom")
    })
    const listener = jest.fn()
    const unsubscribe = subscribePluginSecurityPosture(listener)
    __setPluginSecurityPostureForTesting("strict")
    expect(listener).toHaveBeenCalledWith("strict", "balanced")
    expect(warn).toHaveBeenCalled()
    broken()
    unsubscribe()
    warn.mockRestore()
  })
})
