import {
  buildFeishuMeetingUrl,
  getProviderCapabilities,
  normalizeMeetingNumber,
  parseOfficialMeetingLink,
  PROVIDER_CAPABILITIES,
} from "./providers"
import { MeetingError } from "./types"

describe("providers: official URL validation and capability matrix", () => {
  it("parses official Feishu/Lark HTTPS links and strips sensitive password query params", () => {
    const parsed = parseOfficialMeetingLink(
      "https://vc.feishu.cn/j/123456789?pwd=secret123&token=abc#frag"
    )
    expect(parsed).toMatchObject({
      provider: "feishu",
      meetingNumber: "123456789",
      officialUrl: "https://vc.feishu.cn/j/123456789",
      deepLinkUrl: "feishu://applink.feishu.cn/client/vc/join?no=123456789",
      hasEmbeddedPasswordHint: true,
    })

    const lark = parseOfficialMeetingLink(
      "lark://applink.larksuite.com/client/vc/join?no=987654321"
    )
    expect(lark.provider).toBe("feishu")
    expect(lark.meetingNumber).toBe("987654321")
    expect(lark.officialUrl).toBe("https://vc.larksuite.com/j/987654321")
  })

  it("parses Zoom, Tencent Meeting, Teams, and Google Meet official links", () => {
    expect(parseOfficialMeetingLink("https://us02web.zoom.us/j/81234567890?pwd=xyz")).toMatchObject(
      {
        provider: "zoom",
        meetingNumber: "81234567890",
        deepLinkUrl: "zoommtg://zoom.us/join?confno=81234567890",
        hasEmbeddedPasswordHint: true,
      }
    )
    expect(
      parseOfficialMeetingLink("https://meeting.tencent.com/dm/abc123?meeting_code=123456789")
    ).toMatchObject({
      provider: "tencent",
      meetingNumber: "123456789",
    })
    expect(
      parseOfficialMeetingLink("https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc")
    ).toMatchObject({
      provider: "teams",
      host: "teams.microsoft.com",
    })
    expect(parseOfficialMeetingLink("https://meet.google.com/abc-defg-hij")).toMatchObject({
      provider: "google-meet",
      meetingNumber: "abc-defg-hij",
    })
  })

  it.each([
    "javascript:alert(1)",
    "file:///etc/passwd",
    "data:text/html,<script>alert(1)</script>",
    "http://vc.feishu.cn/j/123456789",
    "https://user:pass@vc.feishu.cn/j/123456789",
    "https://vc.feishu.cn.evil.com/j/123456789",
    "https://evil.example/redirect?to=https://vc.feishu.cn/j/123456789",
    "https://vc.feishu.cn/j/123456789\n",
  ])("rejects unsafe or spoofed target %s", (bad) => {
    expect(() => parseOfficialMeetingLink(bad)).toThrow(MeetingError)
  })

  it("normalizes meeting numbers and rejects non-digit garbage", () => {
    expect(normalizeMeetingNumber("123 456 789")).toBe("123456789")
    expect(normalizeMeetingNumber("123-456-7890")).toBe("1234567890")
    expect(() => normalizeMeetingNumber("12345")).toThrow(MeetingError)
    expect(() => normalizeMeetingNumber("abc123456")).toThrow(MeetingError)
    expect(buildFeishuMeetingUrl("123456789", "https://accounts.larksuite.com")).toEqual({
      officialUrl: "https://vc.larksuite.com/j/123456789",
      deepLinkUrl: "lark://applink.larksuite.com/client/vc/join?no=123456789",
    })
  })

  it("exposes granular per-platform capabilities without overclaiming bot or audio support", () => {
    expect(PROVIDER_CAPABILITIES).toHaveLength(5)
    expect(getProviderCapabilities("feishu")).toMatchObject({
      joinParticipant: "supported",
      receiveTranscript: "supported",
      sendAudio: "unsupported",
      personalEntry: "supported",
    })
    expect(getProviderCapabilities("zoom")).toMatchObject({
      joinParticipant: "unsupported",
      sendAudio: "unsupported",
      personalEntry: "supported",
    })
    expect(getProviderCapabilities("google-meet").joinParticipant).toBe("unsupported")
  })
})
