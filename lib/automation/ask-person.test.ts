const call = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/lib/tauri", () => ({
  transport: { call: (...args: unknown[]) => call(...args) },
}))
const getSession = jest.fn()
jest.mock("@/lib/db/sessions", () => ({ getSession: (id: string) => getSession(id) }))
jest.mock("@/lib/ai/agent/team/root-session", () => ({
  resolveRootSessionId: (id: string) => (id === "helper" ? "work" : id),
}))
jest.mock("@cognia/logging", () => ({ loggers: { scheduler: { warn: jest.fn() } } }))

import { tellPersonAsked, whilePersonAsked } from "./ask-person"

const told = (waiting: boolean, questionId: unknown = expect.any(String)) => [
  "automation_ask_person",
  { sessionKey: "work", questionId, waiting },
]
const window = { processId: 1, windowId: 2, appName: "Notes", title: "" }

beforeEach(() => {
  call.mockReset().mockResolvedValue(undefined)
  getSession.mockReset().mockImplementation(async (id: string) => ({
    id,
    ...(id === "work" ? { desktopWindow: window } : {}),
  }))
})

it("tells the desktop for as long as the person is asked", async () => {
  const answer = await whilePersonAsked("work", async () => {
    expect(call.mock.calls).toEqual([told(true)])
    return "yes"
  })
  expect(answer).toBe("yes")
  expect(call.mock.calls).toEqual([told(true), told(false)])
})

it("lets go when the question fails", async () => {
  await expect(
    whilePersonAsked("work", async () => {
      throw new Error("closed")
    })
  ).rejects.toThrow("closed")
  expect(call).toHaveBeenLastCalledWith(...told(false))
})

it("keeps two questions of the same work apart", async () => {
  await whilePersonAsked("work", () => whilePersonAsked("work", async () => 1))
  const ids = call.mock.calls.map((args) => (args[1] as { questionId: string }).questionId)
  expect(ids).toEqual([ids[0], ids[1], ids[1], ids[0]])
  expect(ids[0]).not.toBe(ids[1])
})

it("asks for the work when a helper of it asks", async () => {
  await (
    await tellPersonAsked("helper", "q")
  )()
  expect(call.mock.calls).toEqual([told(true, "q"), told(false, "q")])
})

it("says it again for as long as the question stands", async () => {
  jest.useFakeTimers()
  try {
    const over = await tellPersonAsked("work", "q")
    await jest.advanceTimersByTimeAsync(60_000)
    expect(call.mock.calls).toEqual([told(true, "q"), told(true, "q"), told(true, "q")])
    await over()
    await jest.advanceTimersByTimeAsync(60_000)
    expect(call).toHaveBeenCalledTimes(4)
    expect(call).toHaveBeenLastCalledWith(...told(false, "q"))
  } finally {
    jest.useRealTimers()
  }
})

it.each([undefined, null])("has nothing to tell for work whose window is %s", async (none) => {
  getSession.mockResolvedValue({ id: "work", desktopWindow: none })
  await expect(whilePersonAsked("work", async () => 1)).resolves.toBe(1)
  await expect(whilePersonAsked(undefined, async () => 2)).resolves.toBe(2)
  expect(call).not.toHaveBeenCalled()
})

it("asks the person also when the desktop cannot be told", async () => {
  call.mockRejectedValue(new Error("no such command"))
  await expect(whilePersonAsked("work", async () => "yes")).resolves.toBe("yes")
  getSession.mockRejectedValue(new Error("no database"))
  await expect(whilePersonAsked("work", async () => "yes")).resolves.toBe("yes")
})
