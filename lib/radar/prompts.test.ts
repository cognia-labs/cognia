import radarModule from "./module"
import { RADAR_SYSTEM_PROMPT, buildRadarUserMessage, prompts } from "./prompts"
import type { RadarDataItem } from "@cognia/plugin-contract/types/radar/index"

describe("RADAR_SYSTEM_PROMPT", () => {
  it("demands JSON-only output with the expected fields", () => {
    expect(RADAR_SYSTEM_PROMPT.defaultBody).toContain("verdict")
    expect(RADAR_SYSTEM_PROMPT.defaultBody).toContain("graveyard")
    expect(RADAR_SYSTEM_PROMPT.defaultBody).toContain("JSON")
    expect(RADAR_SYSTEM_PROMPT.defaultBody).toContain("sourceIndexes")
    expect(RADAR_SYSTEM_PROMPT.defaultBody).toContain("Never invent evidence")
  })
})

describe("buildRadarUserMessage", () => {
  it("numbers items 0-based with source + date", () => {
    const items: RadarDataItem[] = [
      { id: "a", text: "first thing", source: "memory", at: 0 },
      { id: "b", text: "second thing", source: "capture", at: 0 },
    ]
    const msg = buildRadarUserMessage(items, { locale: "en" })
    expect(msg).toContain("[0] (memory, 1970-01-01) first thing")
    expect(msg).toContain("[1] (capture, 1970-01-01) second thing")
    expect(msg).toContain("UI locale: en")
    expect(msg).toContain("2 recent items")
  })
})

describe("what the message says about time and gaps", () => {
  const items: RadarDataItem[] = [
    { id: "a", text: "late note", source: "memory", at: Date.UTC(2026, 11, 22, 17) },
  ]

  it("dates items and today in the user's own calendar (R14)", () => {
    const msg = buildRadarUserMessage(items, {
      now: Date.UTC(2026, 11, 22, 18),
      timeZone: "Asia/Shanghai",
    })
    expect(msg).toContain("[0] (memory, 2026-12-23) late note")
    expect(msg).toContain("Today: 2026-12-23 (Asia/Shanghai)")
  })

  it("tells the model which sources it must not call clear (R07)", () => {
    const msg = buildRadarUserMessage(items, {
      coverage: [
        { source: "lark", status: "ok" },
        { source: "google-calendar", status: "unavailable", reason: "timeout" },
        { source: "obligation", status: "partial", omitted: 4 },
      ],
    })
    expect(msg).toContain("Google Calendar: could not be read. Do not say or imply")
    expect(msg).toContain("goals and tasks: 4 more open items are not listed.")
    expect(msg).not.toContain("Lark:")
    expect(buildRadarUserMessage(items)).not.toContain("does not cover")
  })
})

describe("radar's prompt contribution", () => {
  it("lists the report prompt, as the manifest contributes it", async () => {
    expect(prompts).toEqual([RADAR_SYSTEM_PROMPT])
    expect((await radarModule.prompts()).prompts).toBe(prompts)
  })
})

describe("briefing prioritization for obligation/external signals (F26)", () => {
  it("instructs the model to lead with urgent obligations and external calendar/mail signals", () => {
    const msg = buildRadarUserMessage(
      [
        {
          id: "ext:lark:calendar:e1",
          text: "Calendar conflict: Standup",
          source: "external",
          at: 0,
        },
      ],
      { locale: "zh-CN" }
    )
    expect(msg).toContain("Prioritize urgent calendar conflicts")
    expect(RADAR_SYSTEM_PROMPT.defaultBody).toContain("personal assistant")
  })
})
