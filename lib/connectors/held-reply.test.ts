/** @jest-environment jsdom */
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import type { OutboundRequest } from "@cognia/plugin-contract/types/connectors/outbound"

const mockCheck = jest.fn()
const mockNotice = jest.fn()
jest.mock("@/lib/execution/personal-sink", () => ({
  ...jest.requireActual("@/lib/execution/personal-sink"),
  checkPersonalSink: (...args: unknown[]) => mockCheck(...args),
}))
jest.mock("./personal-delivery", () => ({
  ...jest.requireActual("./personal-delivery"),
  sendPersonalDeliveryNotice: (...args: unknown[]) => mockNotice(...args),
}))

import {
  holdReplyAsDraft,
  readConversationReplyPolicy,
  replyPermission,
  watchReplyStop,
} from "./held-reply"

const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(async () => {
  await restoreDb()
  mockCheck.mockReset().mockResolvedValue({ outcome: "allow" })
  mockNotice.mockReset().mockResolvedValue(undefined)
})

describe("replyPermission", () => {
  it.each([
    ["observe", "assistant", "none"],
    ["act", "human", "none"],
    ["suggest", "human", "none"],
    ["suggest", "assistant", "hold"],
    ["act", "assistant", "send"],
    ["autopilot", "assistant", "send"],
  ] as const)("%s with %s in charge: %s", (autonomy, engagement, expected) => {
    expect(
      replyPermission({
        autonomy: { effective: autonomy },
        engagement: { effective: engagement },
      } as never)
    ).toBe(expected)
  })
})

describe("readConversationReplyPolicy", () => {
  const key = "discord:a1:c1"
  const saveBot = (fields: Record<string, unknown>) =>
    getDb().adapterInstances.put({
      id: "a1",
      type: "discord",
      displayName: "Bot",
      enabled: true,
      defaultMode: "auto",
      createdAt: 1,
      updatedAt: 1,
      ...fields,
    } as never)
  const saveOverride = (fields: Record<string, unknown>) =>
    getDb().conversationOverrides.put({
      id: "o1",
      conversationKey: key,
      createdAt: 1,
      updatedAt: 1,
      ...fields,
    } as never)

  const saveSilentCharacter = () =>
    getDb().characters.put({
      id: "c",
      name: "Quiet",
      platformDefaults: { mode: "manual" },
      createdAt: 1,
      updatedAt: 1,
    } as never)

  it("falls back from the conversation to the character to the bot", async () => {
    await saveBot({ defaultMode: "draft" })
    await saveSilentCharacter()
    const permission = async (characterId?: string) =>
      (await readConversationReplyPolicy("a1", key, characterId)).permission
    expect(await permission()).toBe("hold")
    // A turn that speaks as a character of its own, then one the bot is bound to.
    expect(await permission("c")).toBe("none")
    await saveBot({ defaultMode: "draft", defaultCharacterId: "c" })
    expect(await permission()).toBe("none")
    await saveOverride({ characterDisabled: true })
    expect(await permission()).toBe("hold")
    await saveOverride({ mode: "auto" })
    expect(await permission()).toBe("send")
  })

  it("tells a running turn once the conversation lets the AI do less than before", async () => {
    await saveBot({ defaultMode: "manual" })
    await saveOverride({ mode: "auto" })
    const stopped = jest.fn()
    const stop = watchReplyStop("a1", key, stopped)
    const settle = () => new Promise((resolve) => setTimeout(resolve, 30))
    await settle()
    await saveOverride({ mode: "auto", pinned: true })
    await settle()
    // Asking to see answers first is no reason to throw this one away.
    await saveOverride({ mode: "draft" })
    await settle()
    expect(stopped).not.toHaveBeenCalled()
    // Its own mode is cleared, so it follows the bot again.
    await saveOverride({})
    await settle()
    expect(stopped).toHaveBeenCalledWith("conversation_taken_over")
    stopped.mockClear()
    await saveBot({ enabled: false })
    await settle()
    expect(stopped).toHaveBeenCalledWith("connection_off")
    stop()
    stopped.mockClear()
    await saveBot({ defaultMode: "manual" })
    await settle()
    expect(stopped).not.toHaveBeenCalled()
  })

  it("reports a muted conversation", async () => {
    await saveBot({})
    await saveOverride({ muted: true })
    const policy = await readConversationReplyPolicy("a1", key)
    expect(policy.suppression.muted).toBe(true)
  })
})

describe("holdReplyAsDraft", () => {
  const request = {
    conversationRef: { platform: "discord", adapterId: "a1", channelId: "c1" },
    segments: [{ type: "text", text: "Answer" }],
    metadata: { idempotencyKey: "k" },
  } as unknown as OutboundRequest
  const input = {
    adapter: undefined,
    conversationKey: "discord:a1:c1",
    sessionId: "s1",
    personalContext: { sessionId: "s1", executionRunId: "run-1" } as never,
    sourceMessageId: "m1",
    request,
  }

  it("keeps the exact request the approval will send", async () => {
    const draft = await holdReplyAsDraft(input)
    await expect(getDb().connectorDrafts.toArray()).resolves.toEqual([
      expect.objectContaining({
        id: draft!.id,
        sessionId: "s1",
        sourceMessageId: "m1",
        personalExecutionRunId: "run-1",
        segments: request.segments,
        outboundPreview: request,
      }),
    ])
    expect(mockNotice).not.toHaveBeenCalled()
  })

  it("keeps nothing the conversation may not see, and says so there", async () => {
    mockCheck.mockResolvedValue({ outcome: "deny" })
    await expect(holdReplyAsDraft(input)).resolves.toBeNull()
    await expect(getDb().connectorDrafts.count()).resolves.toBe(0)
    expect(mockNotice).toHaveBeenCalledWith(undefined, input.conversationKey, request, false, {
      source: "ai-run",
      authorization: { kind: "origin-reply", inboundConversationKey: input.conversationKey },
    })
  })
})
