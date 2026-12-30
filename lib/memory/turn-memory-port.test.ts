const mockRunTurnMemory = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("./run-turn-memory", () => ({
  runTurnMemory: (...args: unknown[]) => mockRunTurnMemory(...args),
}))

import { port } from "./turn-memory-port"

it("hands a finished turn to memory with how and when it ended", async () => {
  await port.turnEnded("s1", { outcome: "failed", endedAt: 7 })
  expect(mockRunTurnMemory).toHaveBeenCalledWith("s1", { outcome: "failed", endedAt: 7 })
})
