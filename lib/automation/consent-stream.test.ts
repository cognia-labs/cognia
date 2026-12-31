import type { ConsentRequestEvent } from "./client"

const respondToDesktop = jest.fn()
const pending = jest.fn()
jest.mock("./client", () => ({
  desktop: {
    consentRespond: (args: unknown) => respondToDesktop(args),
    consentPending: () => pending(),
  },
}))

import { __resetConsentRouting, isConsentSettled } from "./consent-routing"
import { openConsentStream, type PendingConsent } from "./consent-stream"

const request = (id: string, over: Partial<ConsentRequestEvent> = {}): ConsentRequestEvent => ({
  id,
  command: "perform_action",
  surface: "computerUse",
  pluginId: null,
  processName: null,
  windowTitle: null,
  timeoutMs: 30_000,
  ...over,
})
const settled = async () => {
  for (let turn = 0; turn < 10; turn++) await Promise.resolve()
}

const handlers = new Map<string, (payload: never) => void>()
const unsubscribe = jest.fn()
let queue: PendingConsent[] = []
let current = true
const expired = jest.fn()
const open = () =>
  openConsentStream({
    source: {
      subscribe: (event: string, handler: (payload: never) => void) => {
        handlers.set(event, handler)
        return unsubscribe
      },
    } as never,
    isCurrent: () => current,
    onQueue: (next) => (queue = next),
    onExpired: ({ id }) => expired(id),
  })
const ask = (event: ConsentRequestEvent) =>
  handlers.get("automation:consent-request")!(event as never)
const settle = (id: string, outcome = "answered") =>
  handlers.get("automation:consent-settled")!({ id, outcome } as never)
const ids = () => queue.map(({ id }) => id)

beforeEach(() => {
  jest.clearAllMocks()
  __resetConsentRouting()
  handlers.clear()
  queue = []
  current = true
  pending.mockResolvedValue([])
  respondToDesktop.mockResolvedValue(undefined)
})

it("has what waited before it was opened, once, with the time that was left", async () => {
  pending.mockResolvedValue([request("a", { timeoutMs: 5_000 }), request("b")])
  open()
  ask(request("a", { timeoutMs: 30_000 }))
  await settled()
  expect(ids()).toEqual(["a", "b"])
  expect(queue[0].expiresAt).toBeLessThanOrEqual(Date.now() + 5_000)
})

it("drops what was settled elsewhere, and does not take it back", () => {
  open()
  ask(request("a"))
  settle("a")
  ask(request("a"))
  expect(ids()).toEqual([])
})

it("says which prompt nobody answered in time", () => {
  open()
  for (const id of ["a", "b", "c"]) ask(request(id))
  settle("a", "expired")
  settle("b", "withdrawn")
  settle("c")
  settle("a", "expired")
  expect(expired.mock.calls).toEqual([["a"]])
  expect(ids()).toEqual([])
})

it.each([
  ["arrived after the end", () => Promise.resolve()],
  ["got no receipt", () => Promise.reject(new Error("closed"))],
])("does not count an answer that %s", async (_name, receipt) => {
  const stream = open()
  ask(request("a"))
  let arrive!: () => void
  respondToDesktop.mockReturnValueOnce(
    new Promise<void>((resolve) => (arrive = resolve)).then(receipt)
  )
  const answer = stream.respond(queue[0], true)
  settle("a", "expired")
  arrive()
  await expect(answer).resolves.toBe("gone")
  expect(expired).not.toHaveBeenCalled()
})

it("keeps a prompt until the desktop has the answer", async () => {
  const stream = open()
  ask(request("a", { sessionKey: "work" }))
  const answer = stream.respond(queue[0], true)
  expect(queue[0].answer).toEqual({ state: "sending" })
  // A second answer is no answer.
  await expect(stream.respond(queue[0], false)).resolves.toBe("gone")
  await expect(answer).resolves.toBe("answered")
  expect(respondToDesktop.mock.calls).toEqual([
    [{ id: "a", allow: true, persist: false, prompt: undefined, grantDurationMs: undefined }],
  ])
  expect(ids()).toEqual([])
  expect(isConsentSettled("a")).toBe(true)
})

it("says what a lasting answer covers", async () => {
  const stream = open()
  ask(request("a", { sessionKey: "work" }))
  await stream.respond(queue[0], true, true, 60_000)
  expect(respondToDesktop).toHaveBeenCalledWith(
    expect.objectContaining({
      persist: true,
      grantDurationMs: 60_000,
      prompt: expect.objectContaining({ sessionKey: "work", command: "perform_action" }),
    })
  )
})

it("tells a failed answer from one whose receipt was lost", async () => {
  const stream = open()
  await settled()
  respondToDesktop.mockRejectedValue(new Error("connection lost"))
  ask(request("a"))
  pending.mockResolvedValue([request("a")])
  await expect(stream.respond(queue[0], true)).resolves.toBe("failed")
  expect(queue[0].answer).toEqual({ state: "failed", error: "connection lost" })
  // The desktop no longer asks, so the answer did arrive.
  pending.mockResolvedValue([])
  await expect(stream.respond(queue[0], true)).resolves.toBe("answered")
  expect(ids()).toEqual([])
})

it("answers nothing that ran out, or that another computer asks now", async () => {
  const stream = open()
  ask(request("a"))
  const [prompt] = queue
  await expect(stream.respond({ ...prompt, expiresAt: Date.now() - 1 }, true)).resolves.toBe("gone")
  current = false
  await expect(stream.respond(prompt, true)).resolves.toBe("gone")
  expect(respondToDesktop).not.toHaveBeenCalled()
})

it("sweeps what ran out, and nothing after it was closed", () => {
  const stream = open()
  ask(request("a", { timeoutMs: 1_000 }))
  ask(request("b"))
  stream.sweep(Date.now() + 5_000)
  expect(ids()).toEqual(["b"])
  stream.close()
  expect(unsubscribe).toHaveBeenCalledTimes(2)
  ask(request("c"))
  expect(ids()).toEqual(["b"])
})
