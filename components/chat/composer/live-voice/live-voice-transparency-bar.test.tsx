/**
 * @jest-environment jsdom
 */
import React from "react"
import { render, screen } from "@testing-library/react"
import { LiveVoiceTransparencyBar } from "./live-voice-transparency-bar"
import type {
  LiveVoiceMetrics,
  LiveVoiceTransparencyInfo,
  LiveVoiceUsageSummary,
} from "@/lib/voice/live/usage"

const t = (key: string, values?: Record<string, string | number>) =>
  values ? `${key}:${JSON.stringify(values)}` : key

const BASE_TRANSPARENCY: LiveVoiceTransparencyInfo = {
  provider: "openai",
  modelOrResource: "gpt-realtime-2.1",
  region: "global",
  transport: "browser",
  supportsTools: true,
  supportsContextSeed: true,
  supportsTextInput: true,
  supportsPushToTalk: true,
  supportsNonInterruptingVad: true,
  toolCount: 3,
}

describe("LiveVoiceTransparencyBar", () => {
  it("renders nothing when transparency info is null", () => {
    const { container } = render(<LiveVoiceTransparencyBar t={t} transparency={null} />)
    expect(container.firstChild).toBeNull()
  })

  it("renders pre-call disclosure badges before connection", () => {
    render(
      <LiveVoiceTransparencyBar
        t={t}
        transparency={{ ...BASE_TRANSPARENCY, region: "cn", transport: "native", preCall: true }}
      />
    )
    const bar = screen.getByTestId("live-voice-transparency")
    expect(bar).toHaveTextContent("transparency.preCallBadge")
    expect(bar).toHaveTextContent("transparency.regionCn")
    expect(bar).toHaveTextContent("transparency.transportNative")
    expect(bar).toHaveTextContent("transparency.toolsCapable")
  })

  it("tells a model that hands work over from one that only talks", () => {
    const without = { ...BASE_TRANSPARENCY, supportsTools: false }
    const { rerender } = render(
      <LiveVoiceTransparencyBar t={t} transparency={{ ...without, handsOver: true }} />
    )
    const bar = screen.getByTestId("live-voice-transparency")
    expect(bar).toHaveTextContent("transparency.handsOver")
    expect(bar).not.toHaveTextContent("transparency.conversationOnly")

    rerender(<LiveVoiceTransparencyBar t={t} transparency={without} />)
    expect(bar).toHaveTextContent("transparency.conversationOnly")
  })

  it("renders latency, interruption, reconnect, and token usage pills", () => {
    const metrics: LiveVoiceMetrics = {
      connectDurationMs: 120,
      lastFirstAudioMs: 240,
      lastAudibleFirstAudioMs: 280,
      interruptionCount: 2,
      falseInterruptionCount: 1,
      reconnectCount: 1,
    }
    const usage: LiveVoiceUsageSummary = {
      inputTokens: 150,
      outputTokens: 90,
      cachedInputTokens: 0,
      inputAudioTokens: 120,
      outputAudioTokens: 80,
      inputTextTokens: 30,
      outputTextTokens: 10,
      seconds: 0,
      hasData: true,
    }
    render(
      <LiveVoiceTransparencyBar
        metrics={metrics}
        t={t}
        transparency={BASE_TRANSPARENCY}
        usage={usage}
      />
    )
    const bar = screen.getByTestId("live-voice-transparency")
    expect(bar).toHaveTextContent('transparency.connectMs:{"ms":120}')
    expect(bar).toHaveTextContent('transparency.firstAudioMs:{"ms":240}')
    expect(bar).toHaveTextContent('transparency.audibleAudioMs:{"ms":280}')
    expect(bar).toHaveTextContent('transparency.interruptions:{"count":2}')
    expect(bar).toHaveTextContent('transparency.falseInterruptions:{"count":1}')
    expect(bar).toHaveTextContent('transparency.reconnects:{"count":1}')
    expect(bar).toHaveTextContent('transparency.usageTokens:{"input":150,"output":90}')
  })

  it("formats localized fallback notice with error reasons and supports conversation-only mode", () => {
    render(
      <LiveVoiceTransparencyBar
        t={t}
        transparency={{
          ...BASE_TRANSPARENCY,
          supportsTools: false,
          fallback: {
            fromProviders: ["google"],
            reasons: ["authentication", "rate-limit"],
          },
        }}
        usage={{
          inputTokens: 0,
          outputTokens: 0,
          cachedInputTokens: 0,
          inputAudioTokens: 0,
          outputAudioTokens: 0,
          inputTextTokens: 0,
          outputTextTokens: 0,
          seconds: 42.4,
          hasData: true,
        }}
      />
    )
    expect(screen.getByTestId("live-voice-transparency")).toHaveTextContent(
      "transparency.conversationOnly"
    )
    expect(screen.getByTestId("live-voice-transparency")).toHaveTextContent(
      'transparency.usageSeconds:{"seconds":42}'
    )
    expect(screen.getByTestId("live-voice-fallback-notice")).toHaveTextContent(
      "errors.codes.authentication; errors.codes.rateLimit"
    )
  })
})
