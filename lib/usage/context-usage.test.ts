import type { UIMessage } from "ai"

import {
  AUTO_COMPACT_FRACTION,
  computeContextWindowUsage,
  getLatestBilledTurnUsage,
  getLatestRunModelId,
  getLatestRunProviderId,
  getLatestWindowUsage,
  contextLevel,
  getLatestUsage,
  resolveContextWindowUsage,
  sumSessionUsage,
  tokensInWindow,
} from "./context-usage"
import { externalTokenUsageToUsageInfo, usageInfoFromUsageBlock } from "./usage-info"
import type { UsageInfo } from "@/lib/chat/sdk-message-adapter"

function asUiMessage(role: UIMessage["role"], metadata?: Record<string, unknown>): UIMessage {
  return {
    id: `m-${Math.random().toString(36).slice(2, 8)}`,
    role,
    parts: [],
    ...(metadata ? ({ metadata } as Record<string, unknown>) : {}),
  } as UIMessage
}

describe("tokensInWindow", () => {
  it("sums input + output + cacheRead + cacheCreation (full turn occupancy)", () => {
    const usage: UsageInfo = {
      inputTokens: 100,
      outputTokens: 50,
      cacheCreationInputTokens: 999,
      cacheReadInputTokens: 25,
    }
    expect(tokensInWindow(usage)).toBe(1174)
  })

  it("treats undefined fields as zero", () => {
    expect(tokensInWindow({})).toBe(0)
    expect(tokensInWindow({ inputTokens: 7 })).toBe(7)
  })

  it("prefers contextInputTokens (last leg) over the summed inputTokens for the window", () => {
    // ai-sdk agent loop: `inputTokens` sums every leg's prompt (billing), but the
    // window only holds the last leg's prompt — `contextInputTokens` reports it.
    const usage: UsageInfo = {
      inputTokens: 3000, // 3 legs × ~1000
      contextInputTokens: 1000, // last leg's prompt = actual window occupancy
      outputTokens: 50,
    }
    expect(tokensInWindow(usage)).toBe(1050)
  })

  it("prefers an authoritative live-context token count from an external agent", () => {
    expect(
      tokensInWindow({
        inputTokens: 10,
        outputTokens: 5,
        cacheReadInputTokens: 2,
        contextTokens: 120_000,
      })
    ).toBe(120_000)
  })
})

describe("contextLevel", () => {
  it("buckets fractions into ok / warn / crit", () => {
    expect(contextLevel(0)).toBe("ok")
    expect(contextLevel(0.59)).toBe("ok")
    expect(contextLevel(0.6)).toBe("warn")
    expect(contextLevel(0.83)).toBe("warn")
    expect(contextLevel(AUTO_COMPACT_FRACTION)).toBe("crit")
    expect(contextLevel(1)).toBe("crit")
  })
})

describe("computeContextWindowUsage", () => {
  it("returns a fresh-window snapshot when usage is null", () => {
    const r = computeContextWindowUsage(null, "claude-opus-4-8")
    expect(r.max).toBe(1_000_000)
    expect(r.used).toBe(0)
    expect(r.fraction).toBe(0)
    expect(r.remaining).toBe(1_000_000)
    expect(r.level).toBe("ok")
    expect(r.compactThresholdTokens).toBe(Math.round(1_000_000 * AUTO_COMPACT_FRACTION))
  })

  it("computes fraction / remaining / level from the latest turn", () => {
    const usage: UsageInfo = { inputTokens: 170_000, outputTokens: 0 }
    const r = computeContextWindowUsage(usage, "claude-sonnet-4-5") // 200k window
    expect(r.used).toBe(170_000)
    expect(r.fraction).toBeCloseTo(0.85, 5)
    expect(r.remaining).toBe(30_000)
    expect(r.level).toBe("crit") // past the 83.5% compact threshold
  })

  it("clamps fraction at 1 when the turn overflows the window", () => {
    const usage: UsageInfo = { inputTokens: 500_000 }
    const r = computeContextWindowUsage(usage, "gpt-4o", undefined) // 128k window
    expect(r.fraction).toBe(1)
    expect(r.remaining).toBe(0)
  })

  it("honours a maxOverride", () => {
    const usage: UsageInfo = { inputTokens: 2048 }
    const r = computeContextWindowUsage(usage, "claude-opus-4-8", 4096)
    expect(r.max).toBe(4096)
    expect(r.fraction).toBeCloseTo(0.5, 5)
    expect(r.windowSource).toBe("override")
  })

  it("prefers the window the agent itself reported over the table AND the override", () => {
    // External agents (ACP `usage_update.size`, Codex `modelContextWindow`) run
    // models this build has no table row for; their own figure is authoritative.
    const usage: UsageInfo = { contextTokens: 136_000, contextWindow: 272_000 }
    const r = computeContextWindowUsage(usage, "claude-opus-4-8", 4096)
    expect(r.max).toBe(272_000)
    expect(r.used).toBe(136_000)
    expect(r.fraction).toBeCloseTo(0.5, 5)
    expect(r.windowSource).toBe("agent")
  })

  it("ignores a non-positive agent window instead of dividing by it", () => {
    const usage: UsageInfo = { inputTokens: 100, contextWindow: 0 }
    const r = computeContextWindowUsage(usage, "claude-sonnet-4-5")
    expect(r.max).toBe(200_000)
    expect(r.windowSource).toBe("catalog")
  })

  it("marks occupancy unreported when the runtime published no usage at all", () => {
    // The caller must render this as unknown, never as an empty window.
    expect(computeContextWindowUsage(null, "claude-opus-4-8").reported).toBe(false)
    expect(computeContextWindowUsage({ inputTokens: 1 }, "claude-opus-4-8").reported).toBe(true)
  })
})

describe("getLatestUsage", () => {
  it("returns null on an empty list", () => {
    expect(getLatestUsage([])).toBeNull()
  })

  it("returns null when no assistant message has usage metadata", () => {
    const messages = [asUiMessage("user"), asUiMessage("assistant"), asUiMessage("user")]
    expect(getLatestUsage(messages)).toBeNull()
  })

  it("returns null when assistant metadata exists but lacks usage fields", () => {
    const messages = [asUiMessage("assistant", {})]
    expect(getLatestUsage(messages)).toBeNull()
  })

  it("returns null when usage exists but every recognised field is undefined", () => {
    const messages = [
      asUiMessage("assistant", {
        usage: { totalCostUsd: 0.001, durationMs: 10 } as UsageInfo,
      }),
    ]
    expect(getLatestUsage(messages)).toBeNull()
  })

  it("recognises authoritative external context usage without billable fields", () => {
    const usage: UsageInfo = { contextTokens: 120_000, contextWindow: 272_000 }
    expect(getLatestUsage([asUiMessage("assistant", { usage })])).toEqual(usage)
  })

  it("walks from the tail forward, picking the most recent assistant usage", () => {
    const usageOld: UsageInfo = { inputTokens: 1, outputTokens: 1 }
    const usageNew: UsageInfo = { inputTokens: 100, outputTokens: 50 }
    const messages = [
      asUiMessage("assistant", { usage: usageOld }),
      asUiMessage("user"),
      asUiMessage("assistant", { usage: usageNew }),
      asUiMessage("user"), // user messages are skipped — no metadata even if present
    ]
    expect(getLatestUsage(messages)).toEqual(usageNew)
  })

  it("accepts cacheReadInputTokens alone as a 'has usage' signal", () => {
    const usage: UsageInfo = { cacheReadInputTokens: 42 }
    expect(getLatestUsage([asUiMessage("assistant", { usage })])).toEqual(usage)
  })

  it("skips assistant messages without metadata and finds the next valid one", () => {
    const usage: UsageInfo = { inputTokens: 12 }
    const noMetaAssistant = asUiMessage("assistant")
    const messages = [asUiMessage("assistant", { usage }), noMetaAssistant]
    expect(getLatestUsage(messages)).toEqual(usage)
  })
})

describe("sumSessionUsage", () => {
  it("returns all-zero totals for an empty list", () => {
    expect(sumSessionUsage([])).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 0,
      totalCostUsd: 0,
      turns: 0,
    })
  })

  it("sums every assistant turn's token fields and cost, counting turns", () => {
    const a: UsageInfo = {
      inputTokens: 100,
      outputTokens: 50,
      cacheReadInputTokens: 10,
      cacheCreationInputTokens: 5,
      totalCostUsd: 0.002,
    }
    const b: UsageInfo = { inputTokens: 200, outputTokens: 80, totalCostUsd: 0.003 }
    const messages = [
      asUiMessage("assistant", { usage: a }),
      asUiMessage("user"),
      asUiMessage("assistant", { usage: b }),
    ]
    expect(sumSessionUsage(messages)).toEqual({
      inputTokens: 300,
      outputTokens: 130,
      cacheCreationInputTokens: 5,
      cacheReadInputTokens: 10,
      totalCostUsd: 0.005,
      turns: 2,
    })
  })

  it("ignores user messages and assistant messages without usage metadata", () => {
    const a: UsageInfo = { inputTokens: 7 }
    const messages = [
      asUiMessage("user"),
      asUiMessage("assistant"),
      asUiMessage("assistant", {}),
      asUiMessage("assistant", { usage: a }),
    ]
    const total = sumSessionUsage(messages)
    expect(total.inputTokens).toBe(7)
    expect(total.turns).toBe(1)
  })

  it("counts a turn even when only cost is present (no token fields)", () => {
    // A result message can carry cost without token counts; it is still a turn.
    const messages = [asUiMessage("assistant", { usage: { totalCostUsd: 0.001 } as UsageInfo })]
    const total = sumSessionUsage(messages)
    expect(total.totalCostUsd).toBeCloseTo(0.001, 6)
    expect(total.turns).toBe(1)
  })
})

describe("getLatestRunProviderId", () => {
  const assistant = (run?: Record<string, unknown>) =>
    ({
      id: "a",
      role: "assistant",
      parts: [],
      metadata: run ? { run } : {},
    }) as unknown as UIMessage

  it("returns null before any assistant turn", () => {
    expect(getLatestRunProviderId([])).toBeNull()
    expect(getLatestRunProviderId([assistant()])).toBeNull()
  })

  it("reads the lane off the newest assistant turn", () => {
    expect(
      getLatestRunProviderId([
        assistant({ providerId: "anthropic" }),
        assistant({ providerId: "external" }),
      ])
    ).toBe("external")
  })

  // A turn that has not been stamped yet (still streaming, or a send that
  // aborted before the metadata was attached) has an UNKNOWN lane. Letting the
  // previous turn answer for it made a finished external turn disable
  // "Compact now" on the sidecar turn that followed it.
  it("does not let an older turn answer for an unstamped newest one", () => {
    expect(getLatestRunProviderId([assistant({ providerId: "external" }), assistant()])).toBeNull()
  })
})

describe("resolveContextWindowUsage", () => {
  it("prefers the SDK's live window and occupancy", () => {
    const win = resolveContextWindowUsage(
      { totalTokens: 50_000, maxTokens: 200_000, percentage: 25 },
      { inputTokens: 1 },
      "claude-sonnet-4-6"
    )
    expect(win).toMatchObject({
      used: 50_000,
      max: 200_000,
      fraction: 0.25,
      reported: true,
      windowSource: "agent",
      compactThresholdTokens: Math.round(200_000 * AUTO_COMPACT_FRACTION),
    })
  })

  it("falls back to the message-derived estimate without a usable snapshot", () => {
    const usage: UsageInfo = { inputTokens: 1000, outputTokens: 10 }
    expect(resolveContextWindowUsage(null, usage, "x", 10_000)).toEqual(
      computeContextWindowUsage(usage, "x", 10_000)
    )
    expect(
      resolveContextWindowUsage({ totalTokens: 1, maxTokens: 0, percentage: 0 }, usage, "x", 10_000)
        .windowSource
    ).toBe("override")
  })
})

describe("reported accounting in the context window", () => {
  it("splits explicitly cache-inclusive DSH prompts without double-counting billing or occupancy", () => {
    const usage = externalTokenUsageToUsageInfo({
      promptTokens: 33,
      promptTokensIncludeCache: true,
      completionTokens: 2,
      totalTokens: 35,
      cacheReadTokens: 20,
      cacheWriteTokens: 3,
      contextTokens: 35,
    })
    expect(usage).toMatchObject({
      inputTokens: 10,
      outputTokens: 2,
      cacheReadInputTokens: 20,
      cacheCreationInputTokens: 3,
    })
    expect(tokensInWindow(usage)).toBe(35)
    const billed = sumSessionUsage([asUiMessage("assistant", { usage })])
    expect(
      billed.inputTokens +
        billed.outputTokens +
        billed.cacheReadInputTokens +
        billed.cacheCreationInputTokens
    ).toBe(35)
  })

  it("carries the ai-sdk channel's measured window so cache reads are not added on top", () => {
    // A three-step turn: billing and cache reads are summed over the steps, the
    // window is the last call alone (60k prompt incl. cache + 400 output).
    const info = usageInfoFromUsageBlock({
      input_tokens: 177_000,
      output_tokens: 1_050,
      context_input_tokens: 60_000,
      context_tokens: 60_400,
      cache_read_input_tokens: 175_500,
      cache_creation_input_tokens: 0,
    })
    expect(info?.contextTokens).toBe(60_400)
    expect(tokensInWindow(info!)).toBe(60_400)
  })
})

it("uses the latest accepted projection for occupancy without changing billed usage", () => {
  const history = [asUiMessage("assistant", { usage: { inputTokens: 9000, outputTokens: 300 } })]
  const marker = {
    id: "pruned",
    role: "system",
    parts: [{ type: "session-notice", variant: "context-pruned", estTokensAfter: 2500 }],
    metadata: { projectionUsage: { contextTokens: 2500 } },
  } as unknown as UIMessage
  const messages = [...history, marker]
  expect(tokensInWindow(getLatestUsage(messages)!)).toBe(2500)
  expect(sumSessionUsage(messages)).toEqual(sumSessionUsage(history))
  expect(
    tokensInWindow(
      getLatestUsage([...messages, asUiMessage("assistant", { usage: { inputTokens: 3100 } })])!
    )
  ).toBe(3100)
})

describe("context-usage regressions (split window vs billed, cache dedup, thresholds, models)", () => {
  it("splits getLatestWindowUsage from getLatestBilledTurnUsage across compact-boundary and live stepUsage", () => {
    const settled = asUiMessage("assistant", {
      usage: { inputTokens: 12_000, outputTokens: 400, cacheReadInputTokens: 30_000 },
      run: { modelId: "claude-sonnet-4-6" },
    })
    const boundary = {
      id: "cb",
      role: "system",
      parts: [{ type: "compact-boundary", preTokens: 42_400, postTokens: 8_000 }],
      metadata: { projectionUsage: { contextTokens: 8_000 } },
    } as unknown as UIMessage
    const streaming = asUiMessage("assistant", {
      stepUsage: { inputTokens: 9_000, outputTokens: 50 },
    })

    expect(getLatestWindowUsage([settled, boundary])).toEqual({ contextTokens: 8_000 })
    expect(getLatestBilledTurnUsage([settled, boundary])).toEqual({
      inputTokens: 12_000,
      outputTokens: 400,
      cacheReadInputTokens: 30_000,
    })
    expect(getLatestWindowUsage([settled, boundary, streaming])).toEqual({
      inputTokens: 9_000,
      outputTokens: 50,
    })
    expect(getLatestBilledTurnUsage([settled, boundary, streaming])).toEqual({
      inputTokens: 12_000,
      outputTokens: 400,
      cacheReadInputTokens: 30_000,
    })
    expect(getLatestRunModelId([settled, boundary])).toBe("claude-sonnet-4-6")
  })

  it("does not double-count cacheRead/cacheCreation when contextInputTokens is set", () => {
    expect(
      tokensInWindow({
        inputTokens: 150_000,
        contextInputTokens: 40_000,
        cacheReadInputTokens: 35_000,
        cacheCreationInputTokens: 2_000,
        outputTokens: 600,
      })
    ).toBe(40_600)
  })

  it("honors sdkUsage.autoCompactThreshold (tokens or fraction) and isAutoCompactEnabled=false", () => {
    const byTokens = resolveContextWindowUsage(
      { totalTokens: 100_000, maxTokens: 200_000, percentage: 50, autoCompactThreshold: 180_000 },
      null,
      "claude-sonnet-4-5"
    )
    expect(byTokens.compactThresholdTokens).toBe(180_000)

    const byFraction = resolveContextWindowUsage(
      { totalTokens: 100_000, maxTokens: 200_000, percentage: 50, autoCompactThreshold: 0.9 },
      null,
      "claude-sonnet-4-5"
    )
    expect(byFraction.compactThresholdTokens).toBe(180_000)

    const disabled = resolveContextWindowUsage(
      {
        totalTokens: 100_000,
        maxTokens: 200_000,
        percentage: 50,
        autoCompactThreshold: 180_000,
        isAutoCompactEnabled: false,
      },
      null,
      "claude-sonnet-4-5"
    )
    expect(disabled.compactThresholdTokens).toBe(0)
  })
})
