/** @jest-environment node */
import { readFileSync } from "node:fs"
import { join } from "node:path"

const mockHost = { connectedOwners: [] as unknown[] }
jest.mock("@/lib/execution/personal-sink", () => ({
  readHostPersonContext: jest.fn(async () => mockHost),
}))
jest.mock("@/lib/execution/personal-visibility", () => ({
  samePersonForHost: jest.fn(
    (left: { remoteUserId?: string }, right: { remoteUserId?: string }) =>
      left.remoteUserId === right.remoteUserId
  ),
}))

import type { PlatformAdapter } from "@cognia/plugin-contract/types/connectors/index"
import { slackContribution } from "./contribution"

const person = (remoteUserId: string) => ({
  kind: "platform" as const,
  platform: "slack",
  adapterId: "slack-1",
  remoteUserId,
})

const narrowInput = (adapter: Partial<PlatformAdapter>) => ({
  adapter: { id: "slack-1", meta: { type: "slack", capabilities: [] }, ...adapter } as never,
  conversationKey: "slack:slack-1:C1",
  conversation: {
    platform: "slack" as const,
    adapterId: "slack-1",
    remoteChatId: "C1",
    threadId: undefined,
  },
  person: person("U1"),
  segments: [{ type: "text" as const, text: "hi" }],
  metadata: { idempotencyKey: "k" },
})

beforeEach(() => {
  mockHost.connectedOwners = []
})

describe("slackContribution", () => {
  const personal = slackContribution.personalDelivery!

  it("serves the slack platform and imports nothing eagerly", () => {
    expect(slackContribution.platform).toBe("slack")
    expect(slackContribution.resumesMultipart).toBe(true)
    const source = readFileSync(join(__dirname, "contribution.ts"), "utf8")
    expect(source.match(/^import\s+(?!type\b)/gm)).toBeNull()
  })

  it("accepts a direct-conversation peer only when they are a verified connected owner", async () => {
    await expect(
      personal.acceptAudience!({ kind: "person", person: person("U1") })
    ).resolves.toEqual({
      kind: "unknown",
      label: "Slack IM peer is not a verified connected owner",
    })
    mockHost.connectedOwners = [person("U1")]
    await expect(
      personal.acceptAudience!({ kind: "person", person: person("U1") })
    ).resolves.toEqual({
      kind: "person",
      person: person("U1"),
    })
    const group = { kind: "group" as const, members: [] }
    await expect(personal.acceptAudience!(group)).resolves.toBe(group)
  })

  it("narrows to the person's own direct conversation on this adapter", async () => {
    const personalDirectConversation = jest.fn(async () => "slack:slack-1:D9")
    await expect(
      personal.narrowToDirect!(narrowInput({ personalDirectConversation }))
    ).resolves.toEqual({
      conversationKey: "slack:slack-1:D9",
      request: {
        conversationRef: { platform: "slack", adapterId: "slack-1", channelId: "D9" },
        segments: [{ type: "text", text: "hi" }],
        metadata: { idempotencyKey: "k" },
      },
    })
    expect(personalDirectConversation).toHaveBeenCalledWith("U1")
  })

  it("refuses a direct conversation it cannot open or that belongs elsewhere", async () => {
    await expect(personal.narrowToDirect!(narrowInput({}))).resolves.toBeUndefined()
    await expect(
      personal.narrowToDirect!(narrowInput({ personalDirectConversation: async () => undefined }))
    ).resolves.toBeUndefined()
    await expect(
      personal.narrowToDirect!(
        narrowInput({ personalDirectConversation: async () => "slack:other:D9" })
      )
    ).resolves.toBeUndefined()
    await expect(
      personal.narrowToDirect!(
        narrowInput({ personalDirectConversation: async () => "lark:slack-1:D9" })
      )
    ).resolves.toBeUndefined()
  })
})
