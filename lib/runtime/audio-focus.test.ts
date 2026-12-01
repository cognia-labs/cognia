import {
  __resetLiveVoiceFocusForTests,
  acquireLiveVoiceFocus,
  isLiveVoiceFocusActive,
  subscribeLiveVoiceFocus,
} from "./audio-focus"

beforeEach(() => {
  __resetLiveVoiceFocusForTests()
})

describe("lib/runtime/audio-focus", () => {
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
