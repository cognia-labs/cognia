import { yieldToMain } from "./yield-to-main"

/**
 * The DOM lib types `scheduler` as a member `Window` always has, so a test that
 * installs or removes it has to talk to the global as a plain bag of properties.
 */
const g = globalThis as unknown as { scheduler?: { yield?: () => Promise<void> } }

describe("yieldToMain", () => {
  afterEach(() => {
    delete g.scheduler
  })

  it("prefers scheduler.yield when the platform has it", async () => {
    const yieldFn = jest.fn().mockResolvedValue(undefined)
    g.scheduler = { yield: yieldFn }

    await yieldToMain()

    expect(yieldFn).toHaveBeenCalledTimes(1)
  })

  it("still yields when scheduler.yield rejects", async () => {
    // An aborted task signal rejects the yield. The pull must continue: the
    // point is to hand the thread back, not to hand it back a particular way.
    g.scheduler = { yield: jest.fn().mockRejectedValue(new Error("aborted")) }

    await expect(yieldToMain()).resolves.toBeUndefined()
  })

  it("resolves without a scheduler at all", async () => {
    await expect(yieldToMain()).resolves.toBeUndefined()
  })

  it("resolves promptly under jsdom rather than waiting on a port message", async () => {
    // Regression guard for the MessageChannel path this module deliberately
    // does not take: jsdom delivers port messages at ~600 ms apiece after the
    // first, which turned a 100-page drain into a test-suite timeout.
    const started = Date.now()
    for (let i = 0; i < 20; i++) await yieldToMain()
    expect(Date.now() - started).toBeLessThan(2_000)
  })
})
