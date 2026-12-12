import { parseMeetingInputOrInvitation } from "./invite-parser"
import { MeetingError } from "./types"

describe("parseMeetingInputOrInvitation", () => {
  it("parses single-line official links and 9-digit Feishu meeting numbers", () => {
    const num = parseMeetingInputOrInvitation("123 456 789")
    expect(num.link.provider).toBe("feishu")
    expect(num.link.meetingNumber).toBe("123456789")
    expect(num.link.officialUrl).toBe("https://vc.feishu.cn/j/123456789")

    const zoom = parseMeetingInputOrInvitation("https://us02web.zoom.us/j/81234567890?pwd=secret")
    expect(zoom.link.provider).toBe("zoom")
    expect(zoom.link.hasEmbeddedPasswordHint).toBe(true)
    expect(zoom.link.officialUrl).not.toContain("secret")
  })

  it("extracts official URL, topic, schedule time, duration, and transient PIN from a multi-line Feishu invitation", () => {
    const invite = [
      "Alice 邀请你参加飞书视频会议",
      "会议主题：Q4 产品架构评审",
      "会议时间：2026/12/10 14:00 - 15:30",
      "会议链接：https://vc.feishu.cn/j/123456789",
      "会议 ID：123 456 789",
      "入会密码：8492",
    ].join("\n")

    const parsed = parseMeetingInputOrInvitation(invite)
    expect(parsed.link.provider).toBe("feishu")
    expect(parsed.link.meetingNumber).toBe("123456789")
    expect(parsed.link.officialUrl).toBe("https://vc.feishu.cn/j/123456789")
    expect(parsed.topic).toBe("Q4 产品架构评审")
    expect(parsed.transientPassword).toBe("8492")
    expect(parsed.durationMinutes).toBe(90)
    expect(parsed.startAt).toBe(new Date(2026, 11, 10, 14, 0, 0, 0).getTime())
  })

  it("falls back to Meeting ID line for Tencent / Zoom invitations without a URL", () => {
    const tencent = [
      "腾讯会议邀请",
      "Topic: Weekly Design Sync",
      "会议号：987 654 321",
      "密码：Ab12",
    ].join("\n")
    const parsed = parseMeetingInputOrInvitation(tencent)
    expect(parsed.link.provider).toBe("tencent")
    expect(parsed.link.meetingNumber).toBe("987654321")
    expect(parsed.topic).toBe("Weekly Design Sync")
    expect(parsed.transientPassword).toBe("Ab12")
  })

  it("rejects unsafe schemes, spoofed hosts, and empty input", () => {
    expect(() => parseMeetingInputOrInvitation("")).toThrow(MeetingError)
    expect(() => parseMeetingInputOrInvitation("javascript:alert(1)")).toThrow(MeetingError)
    expect(() => parseMeetingInputOrInvitation("http://vc.feishu.cn/j/123456789")).toThrow(
      MeetingError
    )
    expect(() =>
      parseMeetingInputOrInvitation("Topic: Fake\nLink: https://vc.feishu.cn.evil.com/j/123456789")
    ).toThrow(MeetingError)
  })
})
