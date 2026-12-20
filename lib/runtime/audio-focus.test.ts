import {
  __resetLiveVoiceFocusForTests,
  acquireLiveVoiceFocus,
  getDictationFocusOwner,
  isLiveVoiceFocusActive,
  subscribeDictationFocus,
  subscribeLiveVoiceFocus,
  tryAcquireDictationFocus,
} from "./audio-focus"

beforeEach(() => {
  __resetLiveVoiceFocusForTests()
})

describe("lib/runtime/audio-focus", () => {
  it("releases local ownership if accessing the Web Locks accessor is denied", async () => {
    const original = Object.getOwnPropertyDescriptor(navigator, "locks")
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      get() {
        throw new Error("sandboxed")
      },
    })
    try {
      const denied = tryAcquireDictationFocus(Symbol("denied"))
      await expect(denied?.ready).resolves.toBeNull()
      expect(getDictationFocusOwner()).toBeNull()
    } finally {
      __resetLiveVoiceFocusForTests()
      if (original) Object.defineProperty(navigator, "locks", original)
      else Reflect.deleteProperty(navigator, "locks")
    }
  })

  it("holds one non-queued origin lock, releases it exactly once, and refuses stale grants", async () => {
    const original = Object.getOwnPropertyDescriptor(navigator, "locks")
    const granted = Promise.withResolvers<void>()
    const unlocked = jest.fn()
    const request = jest.fn(
      async (_name, _options, grant: (lock: object) => Promise<void> | void) => {
        await granted.promise
        await grant({})
        unlocked()
      }
    )
    Object.defineProperty(navigator, "locks", { configurable: true, value: { request } })
    try {
      const first = tryAcquireDictationFocus(Symbol("cancelled"))
      expect(request).toHaveBeenCalledWith(
        "cognia:dictation",
        { ifAvailable: true },
        expect.any(Function)
      )
      first?.()
      granted.resolve()
      await expect(first?.ready).resolves.toBe(false)
      expect(getDictationFocusOwner()).toBeNull()
      const owner = Symbol("next")
      const second = tryAcquireDictationFocus(owner)
      await expect(second?.ready).resolves.toBe(true)
      first?.()
      expect(getDictationFocusOwner()).toBe(owner)
      expect(unlocked).toHaveBeenCalledTimes(1)
      second?.()
      second?.()
      await Promise.resolve()
      expect(unlocked).toHaveBeenCalledTimes(2)
    } finally {
      __resetLiveVoiceFocusForTests()
      if (original) Object.defineProperty(navigator, "locks", original)
      else Reflect.deleteProperty(navigator, "locks")
    }
  })

  it("reserves dictation atomically before permission and ignores a stale release", () => {
    const pane = Symbol("pane")
    const panel = Symbol("panel")
    const changed = jest.fn()
    const unsubscribe = subscribeDictationFocus(changed)
    const releasePane = tryAcquireDictationFocus(pane)
    expect(getDictationFocusOwner()).toBe(pane)
    expect(tryAcquireDictationFocus(panel)).toBeNull()
    expect(tryAcquireDictationFocus(pane)).toBeNull()
    expect(isLiveVoiceFocusActive()).toBe(false)
    releasePane?.()
    const releasePanel = tryAcquireDictationFocus(panel)
    releasePane?.()
    expect(getDictationFocusOwner()).toBe(panel)
    const releaseVoice = acquireLiveVoiceFocus("call")
    releasePanel?.()
    expect(tryAcquireDictationFocus(pane)).toBeNull()
    releaseVoice()
    expect(getDictationFocusOwner()).toBeNull()
    expect(changed).toHaveBeenCalledTimes(4)
    unsubscribe()
  })

  it("tracks active state and notifies only on boolean transitions", () => {
    const events: boolean[] = []
    const unsubscribe = subscribeLiveVoiceFocus((active) => events.push(active))

    expect(isLiveVoiceFocusActive()).toBe(false)

    const releaseA = acquireLiveVoiceFocus("call-a")
    expect(isLiveVoiceFocusActive()).toBe(true)
    expect(events).toEqual([true])

    const releaseB = acquireLiveVoiceFocus("call-b")
    expect(isLiveVoiceFocusActive()).toBe(true)
    expect(events).toEqual([true])

    releaseA()
    expect(isLiveVoiceFocusActive()).toBe(true)
    expect(events).toEqual([true])

    // Repeated release is idempotent.
    releaseA()
    expect(isLiveVoiceFocusActive()).toBe(true)

    releaseB()
    expect(isLiveVoiceFocusActive()).toBe(false)
    expect(events).toEqual([true, false])

    unsubscribe()
  })

  it("isolates throwing listeners from other subscribers", () => {
    const observed: boolean[] = []
    const unsubBad = subscribeLiveVoiceFocus(() => {
      throw new Error("boom")
    })
    const unsubGood = subscribeLiveVoiceFocus((active) => observed.push(active))

    const release = acquireLiveVoiceFocus("call-1")
    release()

    expect(observed).toEqual([true, false])
    unsubBad()
    unsubGood()
  })
})
