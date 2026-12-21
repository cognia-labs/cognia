import {
  __resetHostExternalTurnListenersForTesting,
  emitHostExternalTurnEnded,
  onHostExternalTurnEnded,
} from "./external-turn-events"

describe("external-turn-events", () => {
  beforeEach(() => {
    __resetHostExternalTurnListenersForTesting()
  })

  it("delivers session ids to active subscribers and isolates throwing listeners", () => {
    const seen: string[] = []
    const unsubBad = onHostExternalTurnEnded(() => {
      throw new Error("boom")
    })
    const unsubGood = onHostExternalTurnEnded((id) => seen.push(id))

    emitHostExternalTurnEnded("")
    emitHostExternalTurnEnded("sess-1")
    unsubGood()
    emitHostExternalTurnEnded("sess-2")
    unsubBad()

    expect(seen).toEqual(["sess-1"])
  })
})
