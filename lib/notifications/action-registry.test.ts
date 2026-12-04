import {
  registerNotificationCommand,
  hasNotificationCommand,
  dispatchNotificationCommand,
  notificationActionFailureMessageKey,
  __resetNotificationCommandsForTesting,
} from "./action-registry"

beforeEach(() => __resetNotificationCommandsForTesting())

describe("registerNotificationCommand", () => {
  it("registers a handler and reports presence", () => {
    expect(hasNotificationCommand("open")).toBe(false)
    registerNotificationCommand("open", () => {})
    expect(hasNotificationCommand("open")).toBe(true)
  })

  it("unregister removes only the matching handler", () => {
    const h = () => {}
    const off = registerNotificationCommand("open", h)
    registerNotificationCommand("open", () => {}) // replaces
    off() // should NOT remove the replacement (identity guard)
    expect(hasNotificationCommand("open")).toBe(true)
  })
})

describe("dispatchNotificationCommand", () => {
  it("invokes the handler with the context", async () => {
    const seen: unknown[] = []
    registerNotificationCommand("open", (ctx) => {
      seen.push(ctx)
    })
    const res = await dispatchNotificationCommand({
      notificationId: "n1",
      command: "open",
      args: { x: 1 },
    })
    expect(res).toEqual({ ok: true })
    expect(seen).toEqual([{ notificationId: "n1", command: "open", args: { x: 1 } }])
  })

  it("awaits async handlers", async () => {
    let done = false
    registerNotificationCommand("async", async () => {
      await Promise.resolve()
      done = true
    })
    await expect(
      dispatchNotificationCommand({ notificationId: "n", command: "async" })
    ).resolves.toEqual({
      ok: true,
    })
    expect(done).toBe(true)
  })

  it("reports failure (without throwing) on an unknown command (F20)", async () => {
    await expect(
      dispatchNotificationCommand({ notificationId: "n", command: "missing" })
    ).resolves.toEqual({
      ok: false,
      error: expect.stringContaining("missing"),
    })
  })

  it("reports failure (without throwing) when handler throws or returns false (F20)", async () => {
    registerNotificationCommand("boom", () => {
      throw new Error("nope")
    })
    await expect(
      dispatchNotificationCommand({ notificationId: "n", command: "boom" })
    ).resolves.toEqual({
      ok: false,
      error: "nope",
    })
    registerNotificationCommand("decline", () => false)
    await expect(
      dispatchNotificationCommand({ notificationId: "n", command: "decline" })
    ).resolves.toEqual({
      ok: false,
      error: expect.any(String),
    })
  })
})

describe("a refusal that names its reason (B03)", () => {
  it("is not a success, and carries the reason to the surface", async () => {
    registerNotificationCommand("decide", () => ({ ok: false, reason: "already-handled" }))
    await expect(
      dispatchNotificationCommand({ notificationId: "n", command: "decide" })
    ).resolves.toEqual({
      ok: false,
      reason: "already-handled",
      error: expect.stringContaining("already-handled"),
    })
  })

  it("maps each reason to its own message and anything else to the generic failure", () => {
    expect(notificationActionFailureMessageKey({ reason: "already-handled" })).toBe(
      "actionAlreadyHandled"
    )
    expect(notificationActionFailureMessageKey({ reason: "expired" })).toBe("actionExpired")
    expect(notificationActionFailureMessageKey({ reason: "gone" })).toBe("actionGone")
    expect(notificationActionFailureMessageKey({})).toBe("actionFailed")
  })
})
