import type { NormalizedInboundEvent } from "@cognia/plugin-contract/types/connectors/event"
import {
  evaluateGroupAutoSpeak,
  recordGroupAutoSpeak,
  type GroupAutoSpeakState,
} from "./group-auto-speak"

function groupEvent(overrides: Partial<NormalizedInboundEvent> = {}): NormalizedInboundEvent {
  return {
    platform: "qq-official",
    adapterId: "qq-1",
    selfId: "bot-1",
    messageId: "m-1",
    conversationKey: "qq-official:qq-1:G1",
    conversationRef: { platform: "qq-official", adapterId: "qq-1", scene: "group", sceneId: "G1" },
    sender: {
      id: "qq:G1:u1",
      platform: "qq-official",
      adapterId: "qq-1",
      remoteUserId: "u1",
    },
    channel: { id: "qq-official:qq-1:G1", kind: "group", platformChannelId: "G1" },
    segments: [{ type: "text", text: "Can someone help debug the deploy?" }],
    plainText: "Can someone help debug the deploy?",
    mentions: { selfMentioned: false, users: [] },
    timestamp: Date.now(),
    raw: {},
    ...overrides,
  }
}

describe("evaluateGroupAutoSpeak (QQ-08)", () => {
  it("always allows direct @mentions and replies to the bot without burning cooldown", async () => {
    const state: GroupAutoSpeakState = { recentSpeakAt: [10_000] }
    const policy = {
      enabled: true,
      minChars: 100,
      blockKeywords: ["hi"],
      cooldownSecs: 600,
      selectiveAbstention: true,
    }

    const mentioned = await evaluateGroupAutoSpeak({
      policy,
      event: groupEvent({ plainText: "hi", mentions: { selfMentioned: true, users: ["bot-1"] } }),
      state,
      now: 10_001,
      judge: null,
    })
    expect(mentioned).toEqual({ speak: true, reason: "direct_address", directAddress: true })

    const replied = await evaluateGroupAutoSpeak({
      policy,
      event: groupEvent({
        plainText: "hi",
        replyTo: { messageId: "bot-msg", snippet: "prior", parentSenderId: "bot-1" },
      }),
      state,
      now: 10_001,
      judge: null,
    })
    expect(replied).toEqual({ speak: true, reason: "direct_address", directAddress: true })
  })

  it("enforces ignoreBots, minChars, blockKeywords, and allowKeywords deterministically", async () => {
    const state: GroupAutoSpeakState = { recentSpeakAt: [] }

    expect(
      await evaluateGroupAutoSpeak({
        policy: { enabled: true },
        event: groupEvent({ sender: { ...groupEvent().sender, kind: "bot" } }),
        state,
      })
    ).toEqual({ speak: false, reason: "bot_sender" })

    expect(
      await evaluateGroupAutoSpeak({
        policy: { enabled: true, ignoreBots: false },
        event: groupEvent({ sender: { ...groupEvent().sender, kind: "bot" } }),
        state,
      })
    ).toEqual({ speak: true, consumesAutoSpeakSlot: true })

    expect(
      await evaluateGroupAutoSpeak({
        policy: { enabled: true, minChars: 10 },
        event: groupEvent({ plainText: "  ok  " }),
        state,
      })
    ).toEqual({ speak: false, reason: "too_short" })

    expect(
      await evaluateGroupAutoSpeak({
        policy: { enabled: true, blockKeywords: ["spam", "ad"] },
        event: groupEvent({ plainText: "Check this SPAM link" }),
        state,
      })
    ).toEqual({ speak: false, reason: "blocked_keyword" })

    expect(
      await evaluateGroupAutoSpeak({
        policy: { enabled: true, allowKeywords: ["deploy", "incident"] },
        event: groupEvent({ plainText: "What is for lunch today?" }),
        state,
      })
    ).toEqual({ speak: false, reason: "allow_keyword_missed" })

    expect(
      await evaluateGroupAutoSpeak({
        policy: { enabled: true, allowKeywords: ["deploy", "incident"] },
        event: groupEvent({ plainText: "Need help with DEPLOY error" }),
        state,
      })
    ).toEqual({ speak: true, consumesAutoSpeakSlot: true })
  })

  it("enforces per-group cooldownSecs and rolling maxPerMinute limits", async () => {
    const state: GroupAutoSpeakState = { recentSpeakAt: [] }
    const policy = { enabled: true, cooldownSecs: 10, maxPerMinute: 2 }

    const first = await evaluateGroupAutoSpeak({ policy, event: groupEvent(), state, now: 1_000 })
    expect(first).toEqual({ speak: true, consumesAutoSpeakSlot: true })
    recordGroupAutoSpeak(state, 1_000)

    const duringCooldown = await evaluateGroupAutoSpeak({
      policy,
      event: groupEvent(),
      state,
      now: 8_000,
    })
    expect(duringCooldown).toEqual({ speak: false, reason: "cooldown" })

    const second = await evaluateGroupAutoSpeak({ policy, event: groupEvent(), state, now: 12_000 })
    expect(second).toEqual({ speak: true, consumesAutoSpeakSlot: true })
    recordGroupAutoSpeak(state, 12_000)

    const rateLimited = await evaluateGroupAutoSpeak({
      policy,
      event: groupEvent(),
      state,
      now: 30_000,
    })
    expect(rateLimited).toEqual({ speak: false, reason: "rate_limit" })

    // After the first speak falls out of the 60s rolling window, speaking resumes.
    const afterWindow = await evaluateGroupAutoSpeak({
      policy,
      event: groupEvent(),
      state,
      now: 62_000,
    })
    expect(afterWindow).toEqual({ speak: true, consumesAutoSpeakSlot: true })
  })

  it("fails closed on selectiveAbstention when judge is missing, abstains, or throws", async () => {
    const state: GroupAutoSpeakState = { recentSpeakAt: [] }
    const policy = { enabled: true, selectiveAbstention: true }

    expect(
      await evaluateGroupAutoSpeak({ policy, event: groupEvent(), state, judge: null })
    ).toEqual({ speak: false, reason: "judge_unavailable" })

    expect(
      await evaluateGroupAutoSpeak({
        policy,
        event: groupEvent(),
        state,
        judge: async () => ({ speak: false, reason: "off_topic" }),
      })
    ).toEqual({ speak: false, reason: "judge_abstained" })

    expect(
      await evaluateGroupAutoSpeak({
        policy,
        event: groupEvent(),
        state,
        judge: async () => {
          throw new Error("classifier timeout")
        },
      })
    ).toEqual({ speak: false, reason: "judge_error" })

    expect(
      await evaluateGroupAutoSpeak({
        policy,
        event: groupEvent(),
        state,
        judge: async () => ({ speak: true }),
      })
    ).toEqual({ speak: true, consumesAutoSpeakSlot: true })
  })
})
