import { SelectionRequests, timedOut, type SelectionRequest } from "./requests"

const TIMEOUT_MS = 60_000

function pending() {
  return new Promise<never>(() => {})
}

beforeEach(() => jest.useFakeTimers())
afterEach(() => jest.useRealTimers())

it("runs a request once however often its message arrives", async () => {
  const requests = new SelectionRequests(TIMEOUT_MS)
  const work = jest.fn(async () => "done")
  await expect(requests.run("a", work)).resolves.toBe("done")
  await expect(requests.run("a", work)).resolves.toBeUndefined()
  expect(work).toHaveBeenCalledTimes(1)
  expect(jest.getTimerCount()).toBe(0)
})

it("ends a request that ignores its signal when the time is up", async () => {
  const requests = new SelectionRequests(TIMEOUT_MS)
  let request!: SelectionRequest
  const run = requests.run("a", (current) => {
    request = current
    return pending()
  })
  const outcome = expect(run).rejects.toThrow("timed out")
  jest.advanceTimersByTime(TIMEOUT_MS)
  await outcome
  expect(timedOut(request.signal)).toBe(true)
  expect(() => request.commit()).toThrow("timed out")
})

it("tells a cancel from a timeout and never commits after one", async () => {
  const requests = new SelectionRequests(TIMEOUT_MS)
  let request!: SelectionRequest
  const run = requests.run("a", (current) => {
    request = current
    return pending()
  })
  const outcome = expect(run).rejects.toMatchObject({ name: "AbortError" })
  requests.cancel("a")
  await outcome
  expect(timedOut(request.signal)).toBe(false)
  expect(() => request.commit()).toThrow()
})

it("does not start a request that was cancelled before it arrived", async () => {
  const requests = new SelectionRequests(TIMEOUT_MS)
  const work = jest.fn(async () => {})
  requests.cancel("late")
  await requests.run("late", work)
  expect(work).not.toHaveBeenCalled()
})

it("lets a committed request finish and report, past a cancel and past the deadline", async () => {
  const requests = new SelectionRequests(TIMEOUT_MS)
  let finish!: (value: string) => void
  const run = requests.run("a", (request) => {
    request.commit()
    return new Promise<string>((resolve) => (finish = resolve))
  })
  requests.cancel("a")
  jest.advanceTimersByTime(TIMEOUT_MS * 2)
  finish("saved")
  await expect(run).resolves.toBe("saved")
})

it("stops even committed work when the account goes away", async () => {
  const requests = new SelectionRequests(TIMEOUT_MS)
  const run = requests.run("a", (request) => {
    request.commit()
    return pending()
  })
  const outcome = expect(run).rejects.toMatchObject({ name: "AbortError" })
  requests.abortAll()
  await outcome
})

it("forgets the oldest ids instead of growing for the whole session", async () => {
  const requests = new SelectionRequests(TIMEOUT_MS)
  for (let index = 0; index < 300; index++) await requests.run(`id-${index}`, async () => {})
  await expect(requests.run("id-299", async () => "again")).resolves.toBeUndefined()
  await expect(requests.run("id-0", async () => "again")).resolves.toBe("again")
})
