/** @jest-environment jsdom */
import "fake-indexeddb/auto"

// The Host enqueue is the await a save makes before its transaction. Held
// open here so a later clear can be called while an older save is suspended.
const mockEnqueue = jest.fn(async (..._args: unknown[]): Promise<null> => null)
jest.mock("./mobile-outbound-queue", () => ({
  enqueueHostStateIntentIfAvailable: (...args: unknown[]) => mockEnqueue(...args),
}))

import { __resetDbForTesting, getDb, whenSeeded } from "./schema"
import {
  clearDraft,
  flushDebouncedDraftWrites,
  getDraft,
  setDraft,
  setDraftDebounced,
} from "./chat-drafts"

/** Hold the next Host enqueue open; `release` waits until it has been reached. */
function holdNextEnqueue(): () => Promise<void> {
  let release: (() => void) | undefined
  let reached!: () => void
  const entered = new Promise<void>((resolve) => {
    reached = resolve
  })
  mockEnqueue.mockImplementationOnce(
    () =>
      new Promise<null>((resolve) => {
        release = () => resolve(null)
        reached()
      })
  )
  return async () => {
    await entered
    release?.()
  }
}

beforeEach(async () => {
  mockEnqueue.mockReset()
  mockEnqueue.mockImplementation(async () => null)
  await getDb().delete()
  __resetDbForTesting()
  getDb()
  await whenSeeded()
})

describe("draft writes run in call order (F18)", () => {
  it("a save suspended on the Host enqueue cannot write back a draft cleared after it", async () => {
    await setDraft("ses_a", "existing")
    const release = holdNextEnqueue()
    const olderSave = setDraft("ses_a", "older snapshot queued before the clear")
    const clear = clearDraft("ses_a", { hostAlreadyCleared: true })
    await release()
    await Promise.all([olderSave, clear])

    expect(await getDraft("ses_a")).toBeNull()
  })

  it("queues Host intents in call order, so the Host also ends on the clear", async () => {
    const release = holdNextEnqueue()
    const olderSave = setDraft("ses_a", "older")
    const clear = clearDraft("ses_a")
    await release()
    await Promise.all([olderSave, clear])

    const texts = mockEnqueue.mock.calls.map(
      (call) => (call[0] as { action: { text: string } }).action.text
    )
    expect(texts).toEqual(["older", ""])
  })

  it("an older empty save cannot cancel a newer edit's pending save", async () => {
    await setDraft("ses_a", "seed")
    const release = holdNextEnqueue()
    const emptySave = setDraft("ses_a", "")
    // The user types again while the empty save waits on the Host.
    setDraftDebounced("ses_a", "typed after the empty save", [], 0)
    await release()
    await emptySave
    await new Promise((resolve) => setTimeout(resolve, 5))
    await flushDebouncedDraftWrites()

    expect((await getDraft("ses_a"))?.text).toBe("typed after the empty save")
  })
})
