import { BrowserActionError, requireBrowserAction, waitingForAnswer } from "./action-outcome"

describe("waitingForAnswer", () => {
  it("quotes the question the page asks", () => {
    expect(
      waitingForAnswer({
        dialogPending: true,
        dialog: { type: "confirm", message: "Sure?", defaultValue: "" },
      })
    ).toBe("Action sent, and the page is waiting for an answer: Sure?")
    expect(waitingForAnswer({ dialogPending: true })).toBe(
      "Action sent, and the page is waiting for an answer."
    )
  })

  it("is null when nothing is asked", () => {
    expect(waitingForAnswer(undefined)).toBeNull()
    expect(waitingForAnswer({})).toBeNull()
  })
})

describe("requireBrowserAction", () => {
  const caught = (result: Parameters<typeof requireBrowserAction>[0]) => {
    try {
      requireBrowserAction(result, "click")
    } catch (error) {
      return error
    }
  }

  it("accepts an action that is done, and an engine that reports nothing", () => {
    expect(caught({ ok: true })).toBeUndefined()
    expect(caught(undefined)).toBeUndefined()
  })

  it("throws an error that is not retried, with the engine's own code if there is one", () => {
    expect(caught({ ok: false, error: "covered" })).toBeInstanceOf(BrowserActionError)
    expect(caught({ ok: false, error: "covered" })).toMatchObject({
      code: "browser_action_failed",
      message: "click failed: covered",
      retryable: false,
    })
    expect(caught({ ok: false, code: "outbound_refused" } as never)).toMatchObject({
      code: "outbound_refused",
      message: "click failed.",
    })
  })

  it("does not call an action done while the page is asking", () => {
    expect(caught({ ok: true, dialogPending: true })).toMatchObject({
      code: "browser_action_unconfirmed",
      retryable: false,
    })
  })
})
