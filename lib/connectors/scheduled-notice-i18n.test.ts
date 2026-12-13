/**
 * @jest-environment node
 */
import { resolvePersonalNoticeI18n } from "@/lib/execution/personal-notice-i18n"
import { formatScheduledSlot, resolveScheduledNoticeI18n } from "./scheduled-notice-i18n"

describe("resolveScheduledNoticeI18n", () => {
  it("localizes the fixed disclosure actions and content-free terminal notice", () => {
    expect(resolveScheduledNoticeI18n("en").personalShare).toBe("Share to the group")
    expect(resolveScheduledNoticeI18n("en").personalKeepPrivate).toBe("Keep private")
    expect(resolveScheduledNoticeI18n("en").personalSharedBy("Alice")).toBe("Shared by Alice.")
    expect(resolveScheduledNoticeI18n("zh-CN").personalShare).toBe("分享到群组")
    expect(resolveScheduledNoticeI18n("zh-CN").personalKeptPrivate).toBe("已保持私密。")
  })
  it("uses localized fixed privacy notices without accepting protected content", () => {
    expect(resolveScheduledNoticeI18n("en").personalDelivery(true)).toContain("privately")
    expect(resolveScheduledNoticeI18n("en").personalDelivery(false)).toContain("withheld")
    expect(resolveScheduledNoticeI18n("zh-CN").personalDelivery(true)).toContain("私下发送")
    expect(resolveScheduledNoticeI18n("zh-CN").personalDelivery(false)).toContain("停止发送")
  })
  it("carries the personal sink's own notices, so IM and the Notification Center agree", () => {
    for (const locale of ["en", "zh-CN", "zh", "fr-FR"]) {
      const scheduled = resolveScheduledNoticeI18n(locale)
      const personal = resolvePersonalNoticeI18n(locale)
      expect(scheduled.personalDelivery(false)).toBe(personal.personalDelivery(false))
      expect(scheduled.personalDelivery(true)).toBe(personal.personalDelivery(true))
      expect(scheduled.personalKeepPrivate).toBe(personal.personalKeepPrivate)
    }
  })
  it("resolves every locale tag the app can persist", () => {
    for (const locale of ["zh-CN", "zh", "zh-Hans"]) {
      expect(resolveScheduledNoticeI18n(locale).lateDelivery("x")).toContain("延迟送达")
    }
    for (const locale of ["en", "en-US"]) {
      expect(resolveScheduledNoticeI18n(locale).lateDelivery("x")).toContain("Delayed")
    }
  })

  // An unknown/missing locale must still produce text — an empty notice reads as
  // if the delivery were on time, which is the exact confusion this prevents.
  it("falls back to English rather than producing empty text", () => {
    for (const locale of [undefined, null, "", "fr-FR", "klingon"]) {
      expect(resolveScheduledNoticeI18n(locale).lateDelivery("x")).toContain("Delayed")
    }
  })

  it("names the slot the run was scheduled for", () => {
    expect(resolveScheduledNoticeI18n("en").lateDelivery("7/30/26, 9:00 AM")).toContain(
      "7/30/26, 9:00 AM"
    )
    expect(resolveScheduledNoticeI18n("zh-CN").lateDelivery("2026/7/30 09:00")).toContain(
      "2026/7/30 09:00"
    )
  })
})

describe("formatScheduledSlot", () => {
  it("formats the slot for the given locale", () => {
    const slot = new Date("2026-07-30T09:00:00.000Z")
    expect(formatScheduledSlot(slot, "en-US")).toMatch(/7\/30\/26/)
    // Same instant, different locale rendering.
    expect(formatScheduledSlot(slot, "zh-CN")).not.toBe(formatScheduledSlot(slot, "en-US"))
  })

  // A bad locale tag in settings must not cost the delivery.
  it("falls back to an ISO string on an invalid locale tag", () => {
    const slot = new Date("2026-07-30T09:00:00.000Z")
    expect(formatScheduledSlot(slot, "not a locale")).toBe("2026-07-30T09:00:00.000Z")
  })

  it("treats a missing locale as English rather than throwing", () => {
    const slot = new Date("2026-07-30T09:00:00.000Z")
    expect(() => formatScheduledSlot(slot, undefined)).not.toThrow()
    expect(formatScheduledSlot(slot, undefined)).toMatch(/7\/30\/26/)
  })
})
