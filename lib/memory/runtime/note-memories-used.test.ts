import { noteMemoriesUsed } from "./note-memories-used"

const mockTouch = jest.fn()
jest.mock("@/lib/db/memories", () => ({ touchMemories: (ids: string[]) => mockTouch(ids) }))

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
beforeEach(() => mockTouch.mockReset())

it("counts each memory once, and nothing for an empty delivery", async () => {
  noteMemoriesUsed(["a", "b", "a"])
  noteMemoriesUsed([])
  await settle()
  expect(mockTouch.mock.calls).toEqual([[["a", "b"]]])
})

it("keeps a failed count to itself", async () => {
  mockTouch.mockRejectedValue(new Error("database closed"))
  noteMemoriesUsed(["a"])
  await settle()
  expect(mockTouch).toHaveBeenCalledTimes(1)
})
