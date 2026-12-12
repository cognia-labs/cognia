import { parseImportedTranscript } from "./transcript-import"
import { MeetingError } from "./types"

describe("parseImportedTranscript", () => {
  it("parses WebVTT files with <v Speaker> voice tags and millisecond cues", () => {
    const vtt = [
      "WEBVTT",
      "",
      "00:00:01.000 --> 00:00:04.500",
      "<v Alice>Welcome everyone to the architecture review.</v>",
      "",
      "00:00:05.000 --> 00:00:09.250",
      "<v Bob>Let us ship the standalone plugin first.</v>",
    ].join("\n")

    const parsed = parseImportedTranscript(vtt, { baseEpochMs: 1_700_000_000_000 })
    expect(parsed.format).toBe("webvtt")
    expect(parsed.speakerCount).toBe(2)
    expect(parsed.items).toHaveLength(2)
    expect(parsed.items[0]).toMatchObject({
      displayName: "Alice",
      text: "Welcome everyone to the architecture review.",
      startTimeMs: 1_700_000_001_000,
      endTimeMs: 1_700_000_004_500,
      finality: "final",
    })
  })

  it("parses SubRip (.srt) subtitle files with comma milliseconds and speaker prefixes", () => {
    const srt = [
      "1",
      "00:01:00,000 --> 00:01:05,500",
      "张三：今天先确认灰度方案。",
      "",
      "2",
      "00:01:06,000 --> 00:01:10,000",
      "李四：同意，下周二验收。",
    ].join("\n")

    const parsed = parseImportedTranscript(srt, { baseEpochMs: 1_000_000 })
    expect(parsed.format).toBe("srt")
    expect(parsed.items).toHaveLength(2)
    expect(parsed.items[0]).toMatchObject({
      displayName: "张三",
      text: "今天先确认灰度方案。",
      startTimeMs: 1_060_000,
    })
    expect(parsed.items[1]).toMatchObject({
      displayName: "李四",
      text: "同意，下周二验收。",
    })
  })

  it("parses inline timestamped lines and plain speaker lines while rejecting empty text", () => {
    const tsText = "[00:02:10] Carol: Action item for Dave.\n[00:02:30] Dave: On it."
    const parsedTs = parseImportedTranscript(tsText, { baseEpochMs: 0 })
    expect(parsedTs.format).toBe("timestamped")
    expect(parsedTs.items).toHaveLength(2)
    expect(parsedTs.items[0]?.startTimeMs).toBe(130_000)

    const plain = "Alice: Point one\nJust an unattributed line"
    const parsedPlain = parseImportedTranscript(plain, { baseEpochMs: 0 })
    expect(parsedPlain.format).toBe("plain")
    expect(parsedPlain.items[0]?.displayName).toBe("Alice")
    expect(parsedPlain.items[1]?.displayName).toBe("Unknown speaker")

    expect(() => parseImportedTranscript("   \n  ")).toThrow(MeetingError)
  })
})
