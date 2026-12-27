import { affectedBotWorkOf, BotWorkAffectedError, hasStartedBotWork } from "./affected-work"

describe("BotWorkAffectedError", () => {
  const work = { queued: 12, running: 1, waiting: 0 }

  it("carries its counts through a bridge that keeps only the message", () => {
    const crossed = new Error(`invoke failed: ${new BotWorkAffectedError(work).message}`)

    expect(affectedBotWorkOf(new BotWorkAffectedError(work))).toEqual(work)
    expect(affectedBotWorkOf(crossed)).toEqual(work)
    expect(affectedBotWorkOf(crossed.message)).toEqual(work)
  })

  it("reads no counts from any other failure", () => {
    expect(affectedBotWorkOf(new Error("offline"))).toBeUndefined()
    expect(affectedBotWorkOf(undefined)).toBeUndefined()
  })
})

it("counts a delivery as started from its lease until it settles", () => {
  expect(
    (["pending", "leased", "running", "parked", "failed", "deadletter", "succeeded"] as const).map(
      (status) => hasStartedBotWork({ status })
    )
  ).toEqual([false, true, true, true, false, false, false])
})
