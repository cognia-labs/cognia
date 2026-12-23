import { externalNeedsInputHref, needsInputHref, needsInputTapHref } from "./needs-input-link"

describe("needsInputHref", () => {
  it("percent-encodes ids so a crafted session id cannot forge a query parameter", () => {
    expect(needsInputHref("s&decision=evil", "req-1")).toBe(
      "/remote-sessions?session=s%26decision%3Devil&decision=req-1"
    )
  })
})

describe("externalNeedsInputHref", () => {
  it("names the run only when there is one", () => {
    expect(externalNeedsInputHref("chat-1", "run-1:req-9", "run-1")).toBe(
      "/?session=chat-1&decision=run-1%3Areq-9&run=run-1"
    )
    expect(externalNeedsInputHref("chat-1", "d")).toBe("/?session=chat-1&decision=d")
  })
})

describe("needsInputTapHref", () => {
  it("opens the exact decision on the page the Host named", () => {
    const remote = needsInputHref("s-1", "req-1")
    expect(needsInputTapHref({ sessionId: "s-1", requestId: "req-1", href: remote })).toBe(remote)

    const external = externalNeedsInputHref("chat-1", "run-1:req-9", "run-1")
    expect(
      needsInputTapHref({ sessionId: "chat-1", requestId: "run-1:req-9", href: external })
    ).toBe(external)
  })

  it("round-trips ids that need encoding", () => {
    const sessionId = "room::char::a b::turn&1"
    const href = needsInputHref(sessionId, "req#1")
    expect(needsInputTapHref({ sessionId, requestId: "req#1", href })).toBe(href)
  })

  it("is not a needs-input push without a session, a request and a link", () => {
    expect(needsInputTapHref(undefined)).toBeNull()
    expect(needsInputTapHref({ sessionId: "s-1" })).toBeNull()
    expect(needsInputTapHref({ sessionId: "s-1", requestId: "r" })).toBeNull()
    expect(needsInputTapHref({ sessionId: "", requestId: "r", href: "/" })).toBeNull()
    expect(needsInputTapHref({ sessionId: 1, requestId: "r", href: "/" })).toBeNull()
  })

  it("refuses a link that names another page, session or request", () => {
    const data = { sessionId: "s-1", requestId: "req-1" }
    for (const href of [
      "/settings?session=s-1&decision=req-1",
      "//evil.example/remote-sessions?session=s-1&decision=req-1",
      "https://evil.example/?session=s-1&decision=req-1",
      "/remote-sessions?session=s-2&decision=req-1",
      "/remote-sessions?session=s-1&decision=req-2",
      "/remote-sessions",
    ]) {
      expect(needsInputTapHref({ ...data, href })).toBeNull()
    }
  })

  it("drops anything else the link carried", () => {
    expect(
      needsInputTapHref({
        sessionId: "s-1",
        requestId: "req-1",
        href: "/remote-sessions?session=s-1&decision=req-1&next=%2Fsettings#x",
      })
    ).toBe("/remote-sessions?session=s-1&decision=req-1")
  })
})
