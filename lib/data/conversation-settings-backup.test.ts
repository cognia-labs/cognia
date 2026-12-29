/** @jest-environment jsdom */

import type { ConversationOverrideRow } from "@/lib/db/connector-types"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { applyBackupPackage } from "./apply-package"
import { buildBackupPackage } from "./build-package"
import { buildBackupStream } from "./build-stream"
import { applyBackupStreamPackage } from "./read-stream-package"
import type { ImportMergeStrategy } from "./types"

const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
beforeEach(fixture.restore)
afterAll(fixture.dispose)

const KEY = "telegram:bot:1"

async function chat(id: string, extra: object = {}, conversationKey = KEY) {
  await getDb().sessions.put({
    id,
    title: id,
    createdAt: 1,
    updatedAt: 1,
    platformConversationKey: conversationKey,
    platformBinding: { platform: "telegram", adapterId: "bot", conversationKey },
    ...extra,
  } as never)
}

const settings = (extra: Partial<ConversationOverrideRow> = {}): ConversationOverrideRow => ({
  id: "cov_1",
  conversationKey: KEY,
  sessionId: "chat",
  createdAt: 1,
  updatedAt: 2,
  ...extra,
})

/** What the person set for the conversation, and is theirs to have back. */
const CHOSEN = {
  mode: "manual",
  assignee: { kind: "character", id: "char", label: "Mia" },
  assigneeKind: "character",
  characterId: "char",
  labelIds: ["vip"],
  status: "pending",
  pinned: true,
  muted: true,
  quietHours: { from: "22:00", to: "08:00", tz: "Asia/Shanghai" },
  slaResponseMinutes: 30,
  allowedBuiltInSkillIds: ["calendar.read"],
  allowComputerUse: false,
  approvalMode: "prompt",
  requireHitlForWrites: true,
} satisfies Partial<ConversationOverrideRow>

const FORMATS = {
  /** One JSON package. */
  package: async () => {
    const pkg = await buildBackupPackage(
      { includeSessions: true, includeApiKey: false },
      { storage: null }
    )
    return (mergeStrategy: ImportMergeStrategy, includeSessions = true) =>
      applyBackupPackage(
        JSON.parse(JSON.stringify(pkg)),
        { mergeStrategy, includeSessions, includeApiKey: false },
        { storage: null, projectMcp: async () => [] }
      )
  },
  /** The streamed file a local export writes. */
  stream: async () => {
    const records: Uint8Array[] = []
    for await (const chunk of buildBackupStream(
      { includeSessions: true, includeApiKey: false },
      { storage: null }
    ))
      records.push(chunk)
    return (mergeStrategy: ImportMergeStrategy, includeSessions = true) =>
      applyBackupStreamPackage(
        async function* () {
          yield* records
        },
        { mergeStrategy, includeSessions, includeApiKey: false },
        { storage: null, projectMcp: async () => [] }
      )
  },
}

const stored = () => getDb().conversationOverrides.toArray()

describe.each(Object.keys(FORMATS) as Array<keyof typeof FORMATS>)("in a %s", (format) => {
  const exported = FORMATS[format]

  it("brings back how a conversation is answered and by whom", async () => {
    await chat("chat")
    await getDb().conversationOverrides.put(settings(CHOSEN))
    const restore = await exported()
    await fixture.restore()

    const summary = await restore("skip")
    expect(summary.added.conversationOverrides).toBe(1)
    expect(await stored()).toEqual([settings(CHOSEN)])
    // A paired phone that has seen a later change asks again for this row.
    expect(await getDb().syncTombstones.get(["conversationOverrides", "cov_1"])).toBeDefined()
  })

  it("brings back no permission, no reply deadline and no member list", async () => {
    await chat("chat")
    await getDb().conversationOverrides.put(
      settings({
        mode: "auto",
        allowComputerUse: true,
        allowGoalDriving: true,
        allowScheduleTools: true,
        proactivePush: true,
        qqDeveloperAdminGroup: true,
        requireHitlForWrites: false,
        approvalMode: "yolo",
        authority: "bypassPermissions",
        mediaModelGrant: { provider: "openai", grantedAt: 1 } as never,
        nextResponseDueAt: 5,
        slaInboundMessageId: "m",
        escalatedStep: 0,
        statusOperationId: "op",
        roomRoster: { tier: "complete", members: [], readAt: 1 } as never,
        roomRosterAttemptAt: 1,
      })
    )
    const restore = await exported()
    await fixture.restore()
    await restore("skip")
    expect(await stored()).toEqual([settings({ mode: "auto" })])
  })

  it.each(["skip", "duplicate"] as const)(
    "keeps the settings a conversation has here (%s)",
    async (strategy) => {
      await chat("chat")
      await getDb().conversationOverrides.put(settings({ mode: "auto" }))
      const restore = await exported()
      await getDb().conversationOverrides.put(settings({ mode: "manual" }))

      const summary = await restore(strategy)
      expect(summary.skipped.conversationOverrides).toBe(1)
      expect(await stored()).toEqual([settings({ mode: "manual" })])
    }
  )

  it("replaces the settings but not what was granted here since", async () => {
    await chat("chat")
    await getDb().conversationOverrides.put(settings({ mode: "manual", approvalMode: "yolo" }))
    const restore = await exported()
    // Made again since, under another id.
    await getDb().conversationOverrides.clear()
    await getDb().conversationOverrides.put(
      settings({
        id: "cov_here",
        createdAt: 7,
        mode: "auto",
        pinned: true,
        allowComputerUse: true,
        approvalMode: "prompt",
        nextResponseDueAt: 5,
        statusOperationId: "op",
      })
    )

    const summary = await restore("overwrite")
    expect(summary.overwritten.conversationOverrides).toBe(1)
    expect(await stored()).toEqual([
      settings({
        id: "cov_here",
        createdAt: 7,
        mode: "manual",
        allowComputerUse: true,
        approvalMode: "prompt",
        nextResponseDueAt: 5,
      }),
    ])
  })

  it("leaves a conversation with its original when the chats are copied", async () => {
    await chat("chat")
    await getDb().conversationOverrides.put(settings({ mode: "manual", activeSessionId: "chat" }))
    const restore = await exported()
    await getDb().conversationOverrides.clear()

    await restore("duplicate")
    expect(await getDb().sessions.count()).toBe(2)
    expect(await stored()).toEqual([settings({ mode: "manual", activeSessionId: "chat" })])
  })

  it("follows the conversation when the chat it was set in is gone", async () => {
    await chat("later", { projectId: "ws" })
    await getDb().conversationOverrides.put(
      settings({ sessionId: "deleted", activeSessionId: "deleted", mode: "manual" })
    )
    const restore = await exported()
    await fixture.restore()
    await restore("skip")
    const [row] = await stored()
    expect(row).toMatchObject({ sessionId: "later", mode: "manual" })
    expect(row).not.toHaveProperty("activeSessionId")
    expect(row!.projectId).toBe((await getDb().sessions.get("later"))?.projectId)
  })

  it("exports none for a chat that is not exported, and restores none without chats", async () => {
    await chat("hidden", { kind: "resource-workbench", visibility: "embedded" }, "telegram:bot:2")
    await getDb().conversationOverrides.put(
      settings({ id: "cov_2", conversationKey: "telegram:bot:2", sessionId: "hidden" })
    )
    await chat("chat")
    await getDb().conversationOverrides.put(settings({ mode: "manual" }))
    const restore = await exported()
    await fixture.restore()

    await restore("skip", false)
    expect(await stored()).toEqual([])
    await restore("skip")
    expect((await stored()).map((row) => row.id)).toEqual(["cov_1"])
  })

  it("does not bring back the settings of a chat deleted here", async () => {
    await chat("chat")
    await getDb().conversationOverrides.put(settings({ mode: "manual" }))
    const restore = await exported()
    await fixture.restore()
    await getDb().syncFieldClocks.put({
      table: "sessions",
      rowId: "chat",
      fields: {},
      tombstone: "0000000000010000dev_" + "B".repeat(26),
    })
    const summary = await restore("skip")
    expect(summary.skipped.conversationOverrides).toBe(1)
    expect(await stored()).toEqual([])
  })
})
