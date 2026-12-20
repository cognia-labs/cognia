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
    const msg = buildRadarUserMessage(items, "en")
    expect(msg).toContain("[0] (memory, 1970-01-01) first thing")
    expect(msg).toContain("[1] (capture, 1970-01-01) second thing")
    expect(msg).toContain("UI locale: en")
    expect(msg).toContain("2 recent items")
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
      "zh-CN"
    )
    expect(msg).toContain("Prioritize urgent calendar conflicts")
    expect(RADAR_SYSTEM_PROMPT.defaultBody).toContain("personal assistant")
  })
})
