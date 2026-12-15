const mockEnabled = jest.fn(() => true)
jest.mock("@/lib/ai/eval/feature-flags", () => ({ isEvalLabEnabled: () => mockEnabled() }))
const mockUnsubscribe = jest.fn()
const mockStartOnlineEvalScheduler = jest.fn(async () => mockUnsubscribe)
jest.mock("@/lib/ai/eval/online/scheduler", () => ({
  startOnlineEvalScheduler: () => mockStartOnlineEvalScheduler(),
}))

import { start } from "./online-eval"

describe("online eval runtime", () => {
  it("starts the drain loop and hands back its unsubscribe as the teardown", async () => {
    const teardown = await start()
    expect(mockStartOnlineEvalScheduler).toHaveBeenCalledTimes(1)
    teardown()
    expect(mockUnsubscribe).toHaveBeenCalledTimes(1)
  })
})

it("does not start the queue when the Lab is rolled back", async () => {
  mockStartOnlineEvalScheduler.mockClear()
  mockEnabled.mockReturnValueOnce(false)
  const stop = await start()
  expect(mockStartOnlineEvalScheduler).not.toHaveBeenCalled()
  stop()
})
