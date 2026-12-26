import { SEND_IN_ORDER_OFFER_MS } from "@/lib/chat/follow-up-intent"
import { putBackOnStop } from "./stop-put-back"

const info = jest.fn()
const warning = jest.fn()
jest.mock("sonner", () => ({
  toast: {
    info: (...args: unknown[]) => info(...args),
    warning: (...args: unknown[]) => warning(...args),
  },
}))

const putBackPendingSteers = jest.fn()
let status = "idle"
jest.mock("@/lib/chat/steer-runtime", () => ({
  putBackPendingSteers: (...args: unknown[]) => putBackPendingSteers(...args),
  sessionStatusOf: () => status,
}))

let waiting = false
jest.mock("@/lib/execution/chat-lease", () => ({ isChatTurnQueued: () => waiting }))

let stopPending = false
jest.mock("@/lib/execution/session-turn-lock", () => ({ sessionStopPending: () => stopPending }))

const tSteer = ((key: string, values?: { count: number }) =>
  values ? `${key}:${values.count}` : key) as never
const queued = [
  { id: "a", text: "first" },
  { id: "b", text: "second" },
] as never

const sendQueued = jest.fn()
const requeue = jest.fn(async () => true)

function stop(overrides: Partial<Parameters<typeof putBackOnStop>[0]> = {}) {
  return putBackOnStop({
    sessionId: "s1",
    queued,
    tSteer,
    stopped: Promise.resolve(),
    sendQueued,
    ...overrides,
  })
}

/** Press the button on the notice and let its work finish. */
async function press() {
  info.mock.calls[0]![1].action.onClick()
  for (let i = 0; i < 6; i++) await Promise.resolve()
}

beforeEach(() => {
  jest.clearAllMocks()
  status = "idle"
  waiting = false
  stopPending = false
  requeue.mockResolvedValue(true)
  putBackPendingSteers.mockResolvedValue({ count: 2, requeue })
})

it("puts the queue back and offers to send two or more in order", async () => {
  await stop()
  expect(putBackPendingSteers).toHaveBeenCalledWith("s1", ["a", "b"], queued)
  expect(info).toHaveBeenCalledWith("restoredOnStop:2", {
    duration: SEND_IN_ORDER_OFFER_MS,
    action: { label: "sendInOrder", onClick: expect.any(Function) },
  })
  // Stop alone sends nothing.
  expect(requeue).not.toHaveBeenCalled()

  await press()
  expect(requeue).toHaveBeenCalledTimes(1)
  expect(sendQueued).toHaveBeenCalledWith("s1")
})

it.each([
  ["one follow-up came back", { count: 1, requeue }, {}],
  ["they cannot be queued as they were", { count: 2 }, {}],
  ["the draft took in other messages too", { count: 2, requeue }, { sendQueued: undefined }],
])("only says so when %s", async (_case, result, overrides) => {
  putBackPendingSteers.mockResolvedValue(result)
  await stop(overrides)
  expect(info.mock.calls).toEqual([[`restoredOnStop:${result.count}`]])
})

it("stays silent when nothing was queued or nothing came back", async () => {
  await stop({ queued: [] })
  expect(putBackPendingSteers).not.toHaveBeenCalled()
  putBackPendingSteers.mockResolvedValue({ count: 0 })
  await stop()
  expect(info).not.toHaveBeenCalled()
})

it("waits for the stopped turn before it queues anything", async () => {
  let end = () => {}
  await stop({ stopped: new Promise<void>((resolve) => (end = resolve)) })
  await press()
  expect(requeue).not.toHaveBeenCalled()
  end()
  for (let i = 0; i < 6; i++) await Promise.resolve()
  expect(sendQueued).toHaveBeenCalledTimes(1)
})

it("leaves the draft alone while the stop is still unconfirmed", async () => {
  await stop()
  stopPending = true
  await press()
  expect(requeue).not.toHaveBeenCalled()
  expect(warning).toHaveBeenCalledWith("sendInOrderStopping")
})

it("says why nothing was sent once the message box changed", async () => {
  requeue.mockResolvedValue(false)
  await stop()
  await press()
  expect(sendQueued).not.toHaveBeenCalled()
  expect(info).toHaveBeenLastCalledWith("sendInOrderChanged")
})

it.each(["streaming", "awaiting_approval", "waiting"])(
  "leaves the queue to a turn that is %s by then",
  async (now) => {
    await stop()
    if (now === "waiting") waiting = true
    else status = now
    await press()
    expect(requeue).toHaveBeenCalled()
    expect(sendQueued).not.toHaveBeenCalled()
  }
)
