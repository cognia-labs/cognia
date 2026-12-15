import { parseUsage } from "./usage-parser"

describe("minimax usage-parser", () => {
  it("inverts remaining percentages and surfaces weekly boost notice", () => {
    const output = parseUsage({
      status: 200,
      now: 0,
      locale: "en",
      providerId: "cognia-minimax-subscription:minimax-m-plan",
      body: JSON.stringify({
        model_remains: [
          { model_name: "video", current_interval_remaining_percent: 10 },
          {
            model_name: "general",
            current_interval_remaining_percent: 67,
            current_weekly_remaining_percent: 80,
            end_time: 1792328400000,
            weekly_end_time: 1792933200000,
            weekly_boost_permille: 200,
          },
        ],
      }),
    })

    expect(output).toEqual({
      notice: "Weekly boost +20%",
      meters: [
        expect.objectContaining({
          id: "session",
          usedPct: 33,
          resetAt: 1792328400000,
        }),
        expect.objectContaining({
          id: "weekly",
          usedPct: 20,
          resetAt: 1792933200000,
        }),
      ],
    })
  })

  it("falls back to usage/total counts when remaining percentages are omitted", () => {
    const output = parseUsage({
      status: 200,
      now: 0,
      locale: "zh-CN",
      providerId: "cognia-minimax-subscription:minimax-m-plan",
      body: JSON.stringify({
        model_remains: [
          {
            model_name: "general",
            current_interval_usage_count: 150,
            current_interval_total_count: 300,
            current_weekly_usage_count: 400,
            current_weekly_total_count: 1000,
            end_time: 1792328400,
            weekly_boost_permille: 150,
          },
        ],
      }),
    })

    expect(output).toEqual({
      notice: "周额度加成 +15%",
      meters: [
        expect.objectContaining({
          id: "session",
          usedPct: 50,
          used: 150,
          total: 300,
          resetAt: 1792328400 * 1000,
        }),
        expect.objectContaining({
          id: "weekly",
          usedPct: 40,
          used: 400,
          total: 1000,
        }),
      ],
    })
  })
})
