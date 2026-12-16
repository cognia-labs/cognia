import {
  WELCOME_NOTICE_PRIORITY,
  pickWelcomeNotice,
  welcomeNoticeSendHint,
  type WelcomeNotice,
  type WelcomeNoticeEntry,
} from "./welcome-notice"

const notice = (title: string, extra: Partial<WelcomeNotice> = {}): WelcomeNotice => ({
  title,
  blocksSend: false,
  ...extra,
})

const entry = (id: string, priority: number, title = id): WelcomeNoticeEntry => ({
  id,
  priority,
  notice: notice(title),
})

describe("pickWelcomeNotice", () => {
  it("draws nothing when no source has a notice", () => {
    expect(pickWelcomeNotice([])).toBeNull()
  })

  it("draws the notice with the highest priority", () => {
    const model = entry("model", WELCOME_NOTICE_PRIORITY.model)
    const quota = entry("quota", WELCOME_NOTICE_PRIORITY.quota)
    const moduleNotice = entry("delivery:pr", 10)
    expect(pickWelcomeNotice([moduleNotice, quota, model])).toBe(model)
    expect(pickWelcomeNotice([moduleNotice, quota])).toBe(quota)
  })

  it("breaks a tie on the id, so the pick does not depend on arrival order", () => {
    const a = entry("alpha:one", 5)
    const b = entry("beta:one", 5)
    expect(pickWelcomeNotice([a, b])).toBe(a)
    expect(pickWelcomeNotice([b, a])).toBe(a)
  })

  it("returns the entry object itself, so a store selector keeps its identity", () => {
    const only = entry("model", 1000)
    expect(pickWelcomeNotice(new Set([only]))).toBe(only)
  })

  it("ranks every built-in source above the highest priority a module may declare", () => {
    expect(WELCOME_NOTICE_PRIORITY.model).toBeGreaterThan(WELCOME_NOTICE_PRIORITY.quota)
    expect(WELCOME_NOTICE_PRIORITY.quota).toBeGreaterThan(WELCOME_NOTICE_PRIORITY.moduleMax)
  })
})

describe("welcomeNoticeSendHint", () => {
  it("gives no reason when there is no notice, or it does not hold the send", () => {
    expect(welcomeNoticeSendHint(null)).toBeUndefined()
    expect(welcomeNoticeSendHint(undefined)).toBeUndefined()
    expect(welcomeNoticeSendHint(notice("Heads up", { sendHint: "unused" }))).toBeUndefined()
  })

  it("uses the notice's send hint when it holds the send", () => {
    expect(
      welcomeNoticeSendHint(notice("No model", { blocksSend: true, sendHint: "Connect first" }))
    ).toBe("Connect first")
  })

  it("falls back to the title when a held send has no hint of its own", () => {
    expect(welcomeNoticeSendHint(notice("No model", { blocksSend: true }))).toBe("No model")
  })
})
