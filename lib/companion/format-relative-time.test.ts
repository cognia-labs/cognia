import { formatCompanionRelativeTime, type SyncTimeTranslator } from "./format-relative-time"

const tZh: SyncTimeTranslator = (key, values) => {
  switch (key) {
    case "sync.never":
      return "从未"
    case "sync.justNow":
      return "刚刚"
    case "sync.minutesAgo":
      return `${values?.n ?? 0} 分钟前`
    case "sync.hoursAgo":
      return `${values?.n ?? 0} 小时前`
    case "sync.daysAgo":
      return `${values?.n ?? 0} 天前`
    default:
      return key
  }
}

describe("formatCompanionRelativeTime", () => {
  const now = 1_700_000_000_000

  it("formats null as sync.never", () => {
    expect(formatCompanionRelativeTime(null, tZh, now)).toBe("从未")
  })

  it("formats timestamps under a minute (or slightly in the future) as sync.justNow", () => {
    expect(formatCompanionRelativeTime(now - 10_000, tZh, now)).toBe("刚刚")
    expect(formatCompanionRelativeTime(now + 5_000, tZh, now)).toBe("刚刚")
  })

  it("formats minutes, hours, and days using the caller's localized translator", () => {
    expect(formatCompanionRelativeTime(now - 5 * 60_000, tZh, now)).toBe("5 分钟前")
    expect(formatCompanionRelativeTime(now - 3 * 3_600_000, tZh, now)).toBe("3 小时前")
    expect(formatCompanionRelativeTime(now - 2 * 86_400_000, tZh, now)).toBe("2 天前")
  })
})
