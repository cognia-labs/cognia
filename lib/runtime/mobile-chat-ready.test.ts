import {
  __resetMobileChatReadyForTesting,
  getMobileChatReadySnapshot,
  getServerMobileChatReadySnapshot,
  isMobileChatHomePath,
  isMobileChatSplashHolding,
  markMobileChatShellReady,
  subscribeMobileChatReady,
} from "./mobile-chat-ready"

describe("mobile-chat-ready", () => {
  beforeEach(() => {
    __resetMobileChatReadyForTesting()
  })

  it("recognizes canonical and static-export home paths only", () => {
    expect(isMobileChatHomePath("/")).toBe(true)
    expect(isMobileChatHomePath("/index.html")).toBe(true)
    expect(isMobileChatHomePath("/workflows")).toBe(false)
    expect(isMobileChatHomePath("/settings")).toBe(false)
    expect(isMobileChatHomePath(null)).toBe(false)
  })

  it("holds splash on the home route until AppShellMobile mounts", () => {
    const listener = jest.fn()
    const unsubscribe = subscribeMobileChatReady(listener)

    expect(getMobileChatReadySnapshot()).toEqual({ shellReady: false })
    expect(getServerMobileChatReadySnapshot()).toEqual({ shellReady: false })
    expect(isMobileChatSplashHolding("/", getMobileChatReadySnapshot())).toBe(true)
    expect(isMobileChatSplashHolding("/index.html", getMobileChatReadySnapshot())).toBe(true)
    expect(isMobileChatSplashHolding("/workflows", getMobileChatReadySnapshot())).toBe(false)

    markMobileChatShellReady()
    expect(listener).toHaveBeenCalledTimes(1)
    expect(isMobileChatSplashHolding("/", getMobileChatReadySnapshot())).toBe(false)

    // Duplicate mark does not notify redundantly.
    markMobileChatShellReady()
    expect(listener).toHaveBeenCalledTimes(1)

    unsubscribe()
  })
})
