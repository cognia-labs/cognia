import { createPetCardCalls } from "./call-host"

const deps = {
  emit: jest.fn(),
  onPhase: jest.fn(),
  permissionMode: () => null,
  onSaved: jest.fn(),
  onTaskPage: jest.fn(),
}
const host = () => ({
  prepare: jest.fn(async () => ({ candidates: [] })),
  save: jest.fn(async () => undefined),
  decideHandOver: jest.fn(async () => ({ calls: [] })),
  drop: jest.fn(),
})

it("loads the call host with the first call, once", async () => {
  const live = host()
  const load = jest.fn(async () => live as never)
  const calls = createPetCardCalls(deps, load)
  calls.drop()
  expect(load).not.toHaveBeenCalled()
  await calls.prepare("c1", { sessionId: "s1" })
  await calls.save("c1", { turns: [], tools: [] })
  const request = { conversation: "User: hi", done: [] }
  await expect(calls.decideHandOver("c1", request)).resolves.toEqual({ calls: [] })
  expect(live.decideHandOver).toHaveBeenCalledWith("c1", request)
  expect(load.mock.calls).toEqual([[deps]])
  expect(live.prepare).toHaveBeenCalledWith("c1", { sessionId: "s1" })
  calls.drop()
  await Promise.resolve()
  expect(live.drop).toHaveBeenCalledTimes(1)
})

it("tries again after a load that failed", async () => {
  const load = jest.fn(async () => host() as never)
  load.mockRejectedValueOnce(new Error("chunk failed"))
  const calls = createPetCardCalls(deps, load)
  await expect(calls.prepare("c1", { sessionId: "s1" })).rejects.toThrow("chunk failed")
  calls.drop()
  await expect(calls.prepare("c1", { sessionId: "s1" })).resolves.toEqual({ candidates: [] })
})
