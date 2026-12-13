/**
 * @jest-environment node
 */
import { resolvePersonalNoticeI18n } from "./personal-notice-i18n"

describe("resolvePersonalNoticeI18n", () => {
  it("localizes the disclosure card's actions", () => {
    expect(resolvePersonalNoticeI18n("en").personalShare).toBe("Share to the group")
    expect(resolvePersonalNoticeI18n("en").personalKeepPrivate).toBe("Keep private")
    expect(resolvePersonalNoticeI18n("en").personalSharedBy("Alice")).toBe("Shared by Alice.")
    expect(resolvePersonalNoticeI18n("en").personalSharedBy("")).toBe("Shared by the person.")
    expect(resolvePersonalNoticeI18n("zh-CN").personalShare).toBe("分享到群组")
    expect(resolvePersonalNoticeI18n("zh-CN").personalKeptPrivate).toBe("已保持私密。")
    expect(resolvePersonalNoticeI18n("zh-CN").personalSharedBy("")).toBe("已由本人分享。")
  })

  it("words the content-free notice for a narrowed and a withheld answer", () => {
    expect(resolvePersonalNoticeI18n("en").personalDelivery(true)).toContain("privately")
    expect(resolvePersonalNoticeI18n("en").personalDelivery(false)).toContain("withheld")
    expect(resolvePersonalNoticeI18n("zh-CN").personalDelivery(true)).toContain("私下发送")
    expect(resolvePersonalNoticeI18n("zh-CN").personalDelivery(false)).toContain("停止发送")
  })

  it("resolves every persisted locale tag and falls back to English", () => {
    for (const locale of ["zh-CN", "zh", "zh-Hans"])
      expect(resolvePersonalNoticeI18n(locale).personalKeepPrivate).toBe("保持私密")
    for (const locale of ["en", "en-US", undefined, null, "", "fr-FR"])
      expect(resolvePersonalNoticeI18n(locale).personalKeepPrivate).toBe("Keep private")
  })
})
