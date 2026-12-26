import { beforeTurnStops } from "./turn-start"

describe("beforeTurnStops", () => {
  it("returns what the step returned", async () => {
    await expect(beforeTurnStops(undefined, async () => 7)).resolves.toBe(7)
    await expect(beforeTurnStops(new AbortController().signal, async () => 7)).resolves.toBe(7)
  })

  it("begins nothing for a turn that already stopped", async () => {
    const step = jest.fn(async () => 7)
    await expect(beforeTurnStops(AbortSignal.abort(), step)).rejects.toMatchObject({
      code: "aborted",
    })
    expect(step).not.toHaveBeenCalled()
  })

  it("stops waiting the moment the turn stops, whatever the step is doing", async () => {
    const turn = new AbortController()
    const waiting = beforeTurnStops(turn.signal, () => new Promise(() => {}))
    turn.abort("the turn exceeded its wall-clock deadline")
    await expect(waiting).rejects.toMatchObject({ code: "aborted" })
  })

  it("passes a step's own failure through", async () => {
    const failure = new Error("no such agent")
    await expect(
      beforeTurnStops(new AbortController().signal, async () => {
        throw failure
      })
    ).rejects.toBe(failure)
  })
})
