import { askForWindow, useWindowQuestion } from "./window-choice"

const window = { processId: 1, windowId: 2, appName: "Notes", title: "" }
const call = { kind: "call", window: null } as const
const open = () => useWindowQuestion.getState().question

afterEach(() => open()?.answer(undefined))

it.each([[window], [null], [undefined]])("gives the answer %j and closes", async (answer) => {
  const asked = askForWindow(call)
  expect(open()?.purpose).toEqual(call)
  open()!.answer(answer)
  await expect(asked).resolves.toBe(answer)
  expect(open()).toBeNull()
})

it("puts a later question in the place of an earlier one", async () => {
  const first = askForWindow(call)
  const stale = open()!
  const task = { kind: "task", title: "Fill the form", appName: "Notes" } as const
  const second = askForWindow(task)
  await expect(first).resolves.toBeUndefined()
  // A late answer to the first list does not close the second.
  stale.answer(window)
  expect(open()?.purpose).toEqual(task)
  open()!.answer(window)
  await expect(second).resolves.toBe(window)
})

it("is taken back with what it was for", async () => {
  const over = new AbortController()
  const asked = askForWindow(call, over.signal)
  over.abort()
  await expect(asked).resolves.toBeUndefined()
  expect(open()).toBeNull()
  await expect(askForWindow(call, over.signal)).resolves.toBeUndefined()
  expect(open()).toBeNull()
})
