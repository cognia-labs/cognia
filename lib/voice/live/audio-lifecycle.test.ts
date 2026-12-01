import { createLiveVoiceAudioLifecycleMonitor } from "./audio-lifecycle"

describe("createLiveVoiceAudioLifecycleMonitor (PG5)", () => {
  it("forwards background and foreground transitions and cleans up cleanly", async () => {
    const holder: { listener: ((state: { isActive: boolean }) => void) | null } = {
      listener: null,
    }
    const unsubscribe = jest.fn()
    const onBackgrounded = jest.fn()
    const onForegrounded = jest.fn()

    const monitor = createLiveVoiceAudioLifecycleMonitor({
      getSelectedDeviceId: () => undefined,
      onBackgrounded,
      onForegrounded,
      onRouteChanged: jest.fn(),
      mediaDevices: null,
      subscribeAppStateChange: async (handler) => {
        holder.listener = handler
        return unsubscribe
      },
    })

    monitor.start()
    await Promise.resolve()
    await Promise.resolve()

    holder.listener?.({ isActive: false })
    holder.listener?.({ isActive: true })
    expect(onBackgrounded).toHaveBeenCalledTimes(1)
    expect(onForegrounded).toHaveBeenCalledTimes(1)

    monitor.dispose()
    expect(unsubscribe).toHaveBeenCalledTimes(1)

    holder.listener?.({ isActive: false })
    expect(onBackgrounded).toHaveBeenCalledTimes(1)
  })

  it("unsubscribes immediately if disposed before subscribeAppStateChange resolves", async () => {
    const holder: { resolveSub: ((unsub: () => void) => void) | null } = { resolveSub: null }
    const unsubscribe = jest.fn()

    const monitor = createLiveVoiceAudioLifecycleMonitor({
      getSelectedDeviceId: () => undefined,
      onBackgrounded: jest.fn(),
      onForegrounded: jest.fn(),
      onRouteChanged: jest.fn(),
      mediaDevices: null,
      subscribeAppStateChange: () =>
        new Promise((resolve) => {
          holder.resolveSub = resolve
        }),
    })

    monitor.start()
    monitor.dispose()
    holder.resolveSub?.(unsubscribe)
    await Promise.resolve()
    await Promise.resolve()

    expect(unsubscribe).toHaveBeenCalledTimes(1)
  })

  it("detects Bluetooth/headset route changes and missing selected devices", async () => {
    const holder: { deviceChangeHandler: (() => void) | null } = { deviceChangeHandler: null }
    let currentDevices = [
      { kind: "audioinput", deviceId: "default", label: "Built-in Mic" },
      { kind: "audioinput", deviceId: "bt-1", label: "AirPods Pro" },
    ]
    const onRouteChanged = jest.fn()
    const removeEventListener = jest.fn()

    const monitor = createLiveVoiceAudioLifecycleMonitor({
      getSelectedDeviceId: () => "bt-1",
      onBackgrounded: jest.fn(),
      onForegrounded: jest.fn(),
      onRouteChanged,
      subscribeAppStateChange: async () => () => {},
      mediaDevices: {
        addEventListener: (_type, cb) => {
          holder.deviceChangeHandler = cb
        },
        removeEventListener,
        enumerateDevices: async () => currentDevices,
      },
    })

    monitor.start()
    await Promise.resolve()
    await Promise.resolve()
    expect(onRouteChanged).not.toHaveBeenCalled()

    // Bluetooth headset disconnects
    currentDevices = [{ kind: "audioinput", deviceId: "default", label: "Built-in Mic" }]
    holder.deviceChangeHandler?.()
    await Promise.resolve()
    await Promise.resolve()

    expect(onRouteChanged).toHaveBeenCalledWith({
      activeDeviceLost: true,
      routeLabel: "Built-in Mic",
      deviceIds: ["default"],
      activeOutputDeviceLost: false,
      outputRouteLabel: undefined,
      outputDeviceIds: [],
    })

    monitor.dispose()
    expect(removeEventListener).toHaveBeenCalledWith("devicechange", expect.any(Function))
  })

  it("monitors audiooutput route changes and detects lost output sinks", async () => {
    const holder: { deviceChangeHandler: (() => void) | null } = { deviceChangeHandler: null }
    let currentDevices = [
      { kind: "audioinput", deviceId: "default", label: "Built-in Mic" },
      { kind: "audiooutput", deviceId: "default", label: "MacBook Speakers" },
      { kind: "audiooutput", deviceId: "bt-out-1", label: "AirPods Output" },
    ]
    const onRouteChanged = jest.fn()

    const monitor = createLiveVoiceAudioLifecycleMonitor({
      getSelectedDeviceId: () => "default",
      getSelectedOutputDeviceId: () => "bt-out-1",
      onBackgrounded: jest.fn(),
      onForegrounded: jest.fn(),
      onRouteChanged,
      subscribeAppStateChange: async () => () => {},
      mediaDevices: {
        addEventListener: (_type, cb) => {
          holder.deviceChangeHandler = cb
        },
        removeEventListener: jest.fn(),
        enumerateDevices: async () => currentDevices,
      },
    })

    monitor.start()
    await Promise.resolve()
    await Promise.resolve()
    expect(onRouteChanged).not.toHaveBeenCalled()

    // Output sink disconnects while mic remains
    currentDevices = [
      { kind: "audioinput", deviceId: "default", label: "Built-in Mic" },
      { kind: "audiooutput", deviceId: "default", label: "MacBook Speakers" },
    ]
    holder.deviceChangeHandler?.()
    await Promise.resolve()
    await Promise.resolve()

    expect(onRouteChanged).toHaveBeenCalledWith({
      activeDeviceLost: false,
      routeLabel: "Built-in Mic",
      deviceIds: ["default"],
      activeOutputDeviceLost: true,
      outputRouteLabel: "MacBook Speakers",
      outputDeviceIds: ["default"],
    })

    monitor.dispose()
  })
})
