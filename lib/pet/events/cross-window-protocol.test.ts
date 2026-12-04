import {
  decodePetBridgeMessage,
  encodePetBridgeMessage,
  PET_BRIDGE_CHANNEL,
  type PetBridgeMessage,
} from "./cross-window-protocol"
import { createDefaultProfile } from "@/lib/pet/defaults"
import { generateBones } from "@/lib/pet/bones/generate"

const profileSnapshot = {
  profile: {
    ...createDefaultProfile("companion-mirror", 0),
    mirroredBones: generateBones("private-account"),
  },
  binding: null,
}

describe("cross-window-protocol", () => {
  const valid: PetBridgeMessage[] = [
    { v: 1, t: "profile", snapshot: profileSnapshot },
    { v: 1, t: "profile", snapshot: null },
    { v: 1, t: "visual-state", state: "thinking" },
    { v: 1, t: "visual-state", state: "unwell" },
    { v: 1, t: "one-shot", shot: "levelUp" },
    { v: 1, t: "one-shot", shot: "sad" },
    { v: 1, t: "one-shot", shot: "surprised" },
    { v: 1, t: "one-shot", shot: "love" },
    { v: 1, t: "one-shot", shot: "sleepy" },
    { v: 1, t: "bubble", bubble: { text: "hi" } },
    { v: 1, t: "bubble", bubble: { text: "hi", origin: "llm" } },
    {
      v: 1,
      t: "bubble",
      bubble: { text: "hi", origin: "system", action: { kind: "open-console", tab: "insights" } },
    },
    { v: 1, t: "bubble", bubble: null },
    { v: 1, t: "interaction", kind: "fed" },
    { v: 1, t: "interaction", kind: "talked", text: "hello pet" },
    { v: 1, t: "interaction", kind: "slept" },
    { v: 1, t: "interaction", kind: "cleaned" },
    { v: 1, t: "interaction", kind: "treated" },
    { v: 1, t: "request-state" },
    { v: 1, t: "activity", at: 1717575600000 },
    { v: 1, t: "open-console", tab: "shop" },
    { v: 1, t: "open-console", tab: "achievements" },
    { v: 1, t: "focus", action: "start", durationMs: 3_600_000 },
    { v: 1, t: "focus", action: "end" },
    { v: 1, t: "tasks", list: null },
    { v: 1, t: "tasks", list: { rows: [], total: 0 } },
    {
      v: 1,
      t: "tasks",
      list: {
        rows: [
          {
            id: "attention:team:t1:g1",
            state: "waiting",
            title: "Ship release",
            detail: "Approve deploy",
            at: 10,
            target: { source: "team", teamId: "t1" },
          },
          {
            id: "chat:s2",
            state: "running",
            title: "Refactor",
            at: 9,
            target: { source: "chat", sessionId: "s2" },
          },
        ],
        total: 2,
      },
    },
    { v: 1, t: "open-task", target: { source: "chat", sessionId: "s1" } },
    { v: 1, t: "open-task", target: { source: "run", runId: "r1" } },
    { v: 1, t: "open-task", target: { source: "team" } },
    { v: 1, t: "open-task", target: { source: "fleet", sessionId: "f1" } },
    {
      v: 1,
      t: "profile",
      snapshot: {
        ...profileSnapshot,
        profile: {
          ...profileSnapshot.profile,
          focusUntil: "2026-12-04T10:00:00.000Z",
          carePauses: [{ from: "2026-12-04T09:00:00.000Z", until: "2026-12-05T09:00:00.000Z" }],
        },
      },
    },
    { v: 1, t: "appearance", selection: { skinId: "live2d", modelId: "m1" } },
    { v: 1, t: "appearance", selection: { skinId: "media", packId: "mp_whale" } },
    {
      v: 1,
      t: "profile",
      snapshot: {
        ...profileSnapshot,
        binding: { characterId: "c", skin: { skinId: "media", packId: "mp_whale" }, updatedAt: "" },
      },
    },
    {
      v: 1,
      t: "look-target",
      target: { x: 0.5, y: -0.25, updatedAt: 1717575600000, source: "screen" },
    },
    { v: 1, t: "look-target", target: null },
  ]

  it("exposes the shared channel name", () => {
    expect(PET_BRIDGE_CHANNEL).toBe("cognia-pet-bridge")
  })

  it("rejects malformed profiles and account fingerprints at the presentation boundary", () => {
    for (const profile of [
      {},
      { ...profileSnapshot.profile, accountFingerprint: "private-account" },
      { ...profileSnapshot.profile, mirroredBones: undefined },
      { ...profileSnapshot.profile, needs: { energy: 100 } },
      { ...profileSnapshot.profile, stage: "unknown" },
      { ...profileSnapshot.profile, xp: NaN },
      {
        ...profileSnapshot.profile,
        mirroredBones: { ...profileSnapshot.profile.mirroredBones, species: "unknown" },
      },
    ]) {
      expect(
        decodePetBridgeMessage({ v: 1, t: "profile", snapshot: { profile, binding: null } })
      ).toBeNull()
    }
    expect(
      decodePetBridgeMessage({
        v: 1,
        t: "profile",
        snapshot: { ...profileSnapshot, binding: { skin: { skinId: "unknown" } } },
      })
    ).toBeNull()
  })

  it("strips controller-only bookkeeping from a mirrored profile", () => {
    const message = decodePetBridgeMessage({
      v: 1,
      t: "profile",
      snapshot: {
        ...profileSnapshot,
        profile: { ...profileSnapshot.profile, proactiveState: { spoken: 1 }, extra: "private" },
      },
    })
    expect(message).toEqual({ v: 1, t: "profile", snapshot: profileSnapshot })
  })

  it("keeps the host-side care pause and focus fields the overlay derives from (ADR-0058 D17, D18)", () => {
    const profile = {
      ...profileSnapshot.profile,
      carePauses: [{ from: "2026-12-04T00:00:00.000Z", until: "2026-12-07T00:00:00.000Z" }],
      focusUntil: "2026-12-04T13:00:00.000Z",
    }
    expect(
      decodePetBridgeMessage({ v: 1, t: "profile", snapshot: { profile, binding: null } })
    ).toEqual({ v: 1, t: "profile", snapshot: { profile, binding: null } })
    expect(
      decodePetBridgeMessage({
        v: 1,
        t: "profile",
        snapshot: { profile: { ...profile, carePauses: [{ from: 1 }] }, binding: null },
      })
    ).toBeNull()
  })

  it("round-trips every valid message (encode → decode)", () => {
    for (const msg of valid) {
      expect(decodePetBridgeMessage(encodePetBridgeMessage(msg))).toEqual(msg)
    }
  })

  it("keeps a valid bubble origin and strips an unknown one", () => {
    expect(
      decodePetBridgeMessage({ v: 1, t: "bubble", bubble: { text: "hello", origin: "llm" } })
    ).toEqual({ v: 1, t: "bubble", bubble: { text: "hello", origin: "llm" } })
    expect(
      decodePetBridgeMessage({ v: 1, t: "bubble", bubble: { text: "hello", origin: "weird" } })
    ).toEqual({ v: 1, t: "bubble", bubble: { text: "hello" } })
  })

  it("carries a valid bubble action and rebuilds it without extra keys", () => {
    expect(
      decodePetBridgeMessage({
        v: 1,
        t: "bubble",
        bubble: {
          text: "report!",
          action: { kind: "open-console", tab: "insights", href: "https://evil.example" },
        },
      })
    ).toEqual({
      v: 1,
      t: "bubble",
      bubble: { text: "report!", action: { kind: "open-console", tab: "insights" } },
    })
  })

  it.each([
    ["an unknown action kind", { kind: "navigate", tab: "insights" }],
    ["an unknown tab", { kind: "open-console", tab: "not-a-tab" }],
    ["a non-object action", "open-console"],
  ])("drops %s but keeps the bubble's text", (_label, action) => {
    expect(
      decodePetBridgeMessage({ v: 1, t: "bubble", bubble: { text: "still here", action } })
    ).toEqual({ v: 1, t: "bubble", bubble: { text: "still here" } })
  })

  it("caps interaction text at 500 chars and drops empty/non-string text", () => {
    const long = "x".repeat(600)
    expect(decodePetBridgeMessage({ v: 1, t: "interaction", kind: "talked", text: long })).toEqual({
      v: 1,
      t: "interaction",
      kind: "talked",
      text: "x".repeat(500),
    })
    expect(decodePetBridgeMessage({ v: 1, t: "interaction", kind: "talked", text: "   " })).toEqual(
      { v: 1, t: "interaction", kind: "talked" }
    )
    expect(decodePetBridgeMessage({ v: 1, t: "interaction", kind: "talked", text: 7 })).toEqual({
      v: 1,
      t: "interaction",
      kind: "talked",
    })
  })

  describe("rejection", () => {
    const rejected: [string, unknown][] = [
      ["null", null],
      ["non-object", 42],
      ["string", "visual-state"],
      ["wrong version", { v: 2, t: "request-state" }],
      ["missing version", { t: "request-state" }],
      ["unknown type", { v: 1, t: "explode" }],
      ["visual-state with bad state", { v: 1, t: "visual-state", state: "nope" }],
      ["visual-state with non-string state", { v: 1, t: "visual-state", state: 3 }],
      ["one-shot with bad shot", { v: 1, t: "one-shot", shot: "spin" }],
      ["bubble with non-object payload", { v: 1, t: "bubble", bubble: "hi" }],
      ["bubble with missing text", { v: 1, t: "bubble", bubble: {} }],
      ["bubble with non-string text", { v: 1, t: "bubble", bubble: { text: 5 } }],
      ["interaction with bad kind", { v: 1, t: "interaction", kind: "sneezed" }],
      ["interaction with non-string kind", { v: 1, t: "interaction", kind: 1 }],
      ["activity with non-number at", { v: 1, t: "activity", at: "now" }],
      ["activity with non-finite at", { v: 1, t: "activity", at: Number.NaN }],
      ["open-console with unknown tab", { v: 1, t: "open-console", tab: "settings" }],
      ["open-console with non-string tab", { v: 1, t: "open-console", tab: 3 }],
      ["open-console with missing tab", { v: 1, t: "open-console" }],
      ["focus with an unknown action", { v: 1, t: "focus", action: "pause" }],
      ["tasks without a list", { v: 1, t: "tasks" }],
      [
        "tasks with an unknown state",
        {
          v: 1,
          t: "tasks",
          list: {
            rows: [{ id: "x", state: "paused", title: "t", at: 1, target: { source: "team" } }],
            total: 1,
          },
        },
      ],
      [
        "tasks claiming fewer rows than it carries",
        {
          v: 1,
          t: "tasks",
          list: {
            rows: [{ id: "x", state: "done", title: "t", at: 1, target: { source: "team" } }],
            total: 0,
          },
        },
      ],
      [
        "tasks with more rows than the menu shows",
        {
          v: 1,
          t: "tasks",
          list: {
            rows: Array.from({ length: 7 }, (_, i) => ({
              id: `chat:${i}`,
              state: "done",
              title: "t",
              at: i,
              target: { source: "chat", sessionId: String(i) },
            })),
            total: 7,
          },
        },
      ],
      ["open-task with an unknown source", { v: 1, t: "open-task", target: { source: "web" } }],
      [
        "open-task carrying a URL",
        { v: 1, t: "open-task", target: { source: "chat", sessionId: "s", href: "https://x" } },
      ],
      ["open-task chat without a session", { v: 1, t: "open-task", target: { source: "chat" } }],
      ["focus start without a length", { v: 1, t: "focus", action: "start" }],
      ["focus start with a string length", { v: 1, t: "focus", action: "start", durationMs: "60" }],
      ["focus start with a zero length", { v: 1, t: "focus", action: "start", durationMs: 0 }],
      [
        "focus start beyond the longest session",
        { v: 1, t: "focus", action: "start", durationMs: 13 * 3_600_000 },
      ],
      ["appearance with unknown skin", { v: 1, t: "appearance", selection: { skinId: "vrm" } }],
      [
        "look-target outside normalized bounds",
        { v: 1, t: "look-target", target: { x: 2, y: 0, updatedAt: 1, source: "screen" } },
      ],
    ]

    it.each(rejected)("rejects %s → null", (_label, raw) => {
      expect(decodePetBridgeMessage(raw)).toBeNull()
    })
  })

  it("encode is identity", () => {
    const msg: PetBridgeMessage = { v: 1, t: "request-state" }
    expect(encodePetBridgeMessage(msg)).toBe(msg)
  })

  it("round-trips reposition messages and rejects non-finite coordinates (F56)", () => {
    expect(decodePetBridgeMessage({ v: 1, t: "reposition", x: 120, y: 340 })).toEqual({
      v: 1,
      t: "reposition",
      x: 120,
      y: 340,
    })
    expect(decodePetBridgeMessage({ v: 1, t: "reposition", x: Number.NaN, y: 0 })).toBeNull()
    expect(decodePetBridgeMessage({ v: 1, t: "reposition", x: 10 })).toBeNull()
  })

  it("preserves attentionId and fleetAgent on open-attention messages (F34)", () => {
    expect(
      decodePetBridgeMessage({
        v: 1,
        t: "open-attention",
        source: "fleet",
        attentionId: "fleet:sess-1:waiting",
        sessionId: "sess-1",
        fleetAgent: "codex",
      })
    ).toEqual({
      v: 1,
      t: "open-attention",
      source: "fleet",
      attentionId: "fleet:sess-1:waiting",
      sessionId: "sess-1",
      fleetAgent: "codex",
    })
  })
})
