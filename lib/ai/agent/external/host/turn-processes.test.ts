import { trackTurnProcesses } from "./turn-processes"

const list = jest.fn()
jest.mock("../agent-transport", () => ({ listAgentProcesses: (query: unknown) => list(query) }))

/** What the Host answers, one look after the other; the last one stays. */
function answers(...looks: (string[] | undefined)[]) {
  for (const ids of looks.slice(0, -1)) list.mockResolvedValueOnce(ids && new Set(ids))
  const last = looks.at(-1)
  list.mockResolvedValue(last && new Set(last))
}
const track = async () => (await trackTurnProcesses("agent-1", "/repo"))!

beforeEach(() => {
  jest.useFakeTimers()
  list.mockReset()
})
afterEach(() => jest.useRealTimers())

it("is over at once when only what ran before still runs", async () => {
  answers(["tools@1", "helper@1"], ["tools@1"])
  await expect((await track()).ended()).resolves.toBe(true)
  expect(list).toHaveBeenCalledTimes(2)
  expect(list).toHaveBeenLastCalledWith({ agentId: "agent-1", workspace: "/repo", known: [] })
})

it("waits as long as something the turn started runs, and asks for it by id", async () => {
  answers(["tools@1"], ["tools@1", "server@2"])
  const ended = jest.fn()
  void (await track()).ended().then(ended)
  await jest.advanceTimersByTimeAsync(3 * 60 * 60_000)
  expect(ended).not.toHaveBeenCalled()
  // Hours of waiting are about one look a minute.
  expect(list.mock.calls.length).toBeLessThan(200)
  expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ known: ["server@2"] }))

  answers(["tools@1"])
  await jest.advanceTimersByTimeAsync(60_000)
  expect(ended).toHaveBeenCalledWith(true)
})

it("finds a process that ends with the turn within the time a caller waits for proof", async () => {
  answers([], ["shell@2"], ["shell@2"], [])
  const ended = jest.fn()
  void (await track()).ended().then(ended)
  await jest.advanceTimersByTimeAsync(500)
  expect(ended).toHaveBeenCalledWith(true)
})

it("proves nothing on a Host that cannot tell, before or later", async () => {
  answers(undefined)
  await expect(trackTurnProcesses("agent-1")).resolves.toBeUndefined()

  answers([], ["server@2"], undefined)
  const ended = jest.fn()
  void (await track()).ended().then(ended)
  await jest.advanceTimersByTimeAsync(1_000)
  expect(ended).toHaveBeenCalledWith(false)
})
