import {
  askRunInputs,
  canAskRunInputs,
  pendingRunInputs,
  subscribeRunInputs,
} from "./run-inputs-request"

const request = { name: "Digest", schema: { type: "object", properties: { query: {} } } }

it("refuses to ask when no window shows the form", async () => {
  expect(canAskRunInputs()).toBe(false)
  await expect(askRunInputs(request)).rejects.toThrow("No window")
})

describe("with a host", () => {
  let leave: () => void
  const notify = jest.fn()
  beforeEach(() => {
    notify.mockClear()
    leave = subscribeRunInputs(notify)
  })
  afterEach(() => leave())

  it("hands the host the question and the caller its answer", async () => {
    const answer = askRunInputs({ ...request, entered: { query: "a" } })
    expect(pendingRunInputs()).toMatchObject({ name: "Digest", entered: { query: "a" } })
    pendingRunInputs()!.settle({ query: "b" })
    await expect(answer).resolves.toEqual({ query: "b" })
    expect(pendingRunInputs()).toBeNull()
    expect(notify).toHaveBeenCalledTimes(2)
  })

  it("closes an open question when another is asked", async () => {
    const first = askRunInputs(request)
    const stale = pendingRunInputs()!
    const second = askRunInputs({ ...request, name: "Other" })
    await expect(first).resolves.toBeUndefined()
    // A late answer to the first must not close the second.
    stale.settle({ query: "late" })
    expect(pendingRunInputs()).toMatchObject({ name: "Other" })
    pendingRunInputs()!.settle({})
    await expect(second).resolves.toEqual({})
  })

  it("counts an open question as closed when the host goes away", async () => {
    const answer = askRunInputs(request)
    leave()
    await expect(answer).resolves.toBeUndefined()
    expect(canAskRunInputs()).toBe(false)
  })
})
