/** @jest-environment jsdom */
/**
 * Real-Dexie interleaving for the live-voice archive (audit C01).
 *
 * The voice writer used to read the whole history, merge its turns in, and
 * replace the transcript. The read happened before the per-session write
 * queue, so an ordinary message committed between the read and the replace was
 * missing from the snapshot and got deleted as an "omission". The writer now
 * upserts through `commitMessageDelta`, which never deletes what it was not
 * told to delete.
 */
import type { UIMessage } from "ai"
import { withholdForReaders } from "@cognia/plugin-contract/types/execution/personal-visibility"
import type { PersonalMarkV1 } from "@cognia/plugin-contract/types/execution/acting-identity"

import {
  __resetAccountContentCipherForTesting,
  AccountContentCipher,
  activateAccountContentCipher,
} from "@/lib/accounts/content-cipher"
import {
  clearMessages,
  commitMessageDelta,
  deleteStoredMessage,
  listMessages,
  persistMessages,
} from "@/lib/db/messages"
import { activateAccountDatabase, clearAccountDatabaseSelection, getDb } from "@/lib/db/schema"
import { deleteSession } from "@/lib/db/sessions"
import { createRecreatedDbTestFixture } from "@/lib/db/test-fixture"
import { useChatStore } from "@/stores/chat"

import {
  archiveBlankChatLiveVoiceCall,
  createLiveVoiceTurnPersister,
  liveVoiceMessageId,
  liveVoiceToolMessageId,
  openChatForLiveVoiceCall,
} from "./persist-turns"

const dbFixture = createRecreatedDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  await getDb().messages.clear()
})
afterAll(dbFixture.dispose)

async function putSession(id: string): Promise<void> {
  await getDb().sessions.put({
    id,
    projectId: "proj-A",
    title: id,
    updatedAt: 1,
    createdAt: 1,
  } as never)
}

function typed(id: string, text: string, createdAt: number): UIMessage {
  return {
    id,
    role: "user",
    parts: [{ type: "text", text }],
    metadata: { createdAt },
  } as UIMessage
}

const PROVENANCE = { provider: "openai", modelOrResource: "gpt-realtime-2.1", region: "global" }

it("never deletes an ordinary message another writer commits while a voice turn is saved", async () => {
  await putSession("chat")
  await persistMessages("chat", [typed("typed-before", "typed before the call", 10)])
  const persister = createLiveVoiceTurnPersister({
    sessionId: "chat",
    callId: "call-1",
    provenance: PROVENANCE as never,
    startedAt: 1_000,
  })

  // Start the voice write and, before it can land, commit a typed message the
  // voice writer has never seen.
  const voiceWrite = persister.append([{ id: "1:item_1", role: "user", text: "spoken" }])
  const typedWrite = commitMessageDelta("chat", {
    upserts: [typed("typed-during", "typed during the call", 500)],
  })
  await Promise.all([voiceWrite, typedWrite])
  await persister.flush([
    { id: "1:item_1", role: "user", text: "spoken" },
    { id: "1:item_2", role: "assistant", text: "answered" },
  ])

  expect((await listMessages("chat")).map((message) => message.id)).toEqual([
    "typed-before",
    "typed-during",
    liveVoiceMessageId("chat", "call-1", "1:item_1"),
    liveVoiceMessageId("chat", "call-1", "1:item_2"),
  ])
})

it("updates a revised turn in place and refreshes the session preview", async () => {
  await putSession("chat")
  const persister = createLiveVoiceTurnPersister({
    sessionId: "chat",
    callId: "call-1",
    provenance: PROVENANCE as never,
    startedAt: 2_000,
    now: () => 2_000,
  })

  await persister.append([{ id: "1:google-input-0", role: "user", text: "hello" }])
  await persister.append([{ id: "1:google-input-0", role: "user", text: "hello world" }])

  const messages = await listMessages("chat")
  expect(messages).toHaveLength(1)
  expect(messages[0].parts).toEqual([{ type: "text", text: "hello world" }])
  const session = await getDb().sessions.get("chat")
  expect(session?.lastMessagePreview).toBe("hello world")
  expect(session?.lastMessageAt).toBe(2_000)
})

it("previews the newest spoken turn, not the tool lifecycle row written after it", async () => {
  await putSession("chat")
  const persister = createLiveVoiceTurnPersister({
    sessionId: "chat",
    callId: "call-1",
    provenance: PROVENANCE as never,
    startedAt: 3_000,
  })

  await persister.flush(
    [{ id: "1:item_1", role: "assistant", text: "found two notes" }],
    [{ callId: "t1", name: "search_notes", status: "completed", durationMs: 4 }]
  )

  expect((await getDb().sessions.get("chat"))?.lastMessagePreview).toBe("found two notes")
})

it("keeps two calls in one chat as separate rows", async () => {
  await putSession("chat")
  for (const [callId, text, startedAt] of [
    ["call-1", "first call", 1_000],
    ["call-2", "second call", 5_000],
  ] as const) {
    const persister = createLiveVoiceTurnPersister({
      sessionId: "chat",
      callId,
      provenance: PROVENANCE as never,
      startedAt,
    })
    // Same provider item id in both calls (Gemini restarts its counter).
    await persister.flush([{ id: "1:google-input-0", role: "user", text }])
  }

  expect((await listMessages("chat")).map((message) => message.parts[0])).toEqual([
    { type: "text", text: "first call" },
    { type: "text", text: "second call" },
  ])
})

it("drops late writes after switching accounts or locking back to the default database (BV01)", async () => {
  const invalidated: string[] = []
  try {
    activateAccountDatabase("acct-a")
    activateAccountContentCipher(
      await AccountContentCipher.createForTesting("acct-a", getDb().name)
    )
    await putSession("chat-a")
    const persister = createLiveVoiceTurnPersister({
      sessionId: "chat-a",
      callId: "call-acct",
      provenance: PROVENANCE as never,
      startedAt: 1_000,
      onInvalidated: (reason) => invalidated.push(reason),
    })

    // Switch to account B before releasing a delayed turn + tool archive.
    activateAccountDatabase("acct-b")
    activateAccountContentCipher(
      await AccountContentCipher.createForTesting("acct-b", getDb().name)
    )
    await persister.flush(
      [{ id: "1:u1", role: "user", text: "account A secret" }],
      [{ callId: "t1", name: "notes", status: "completed", durationMs: 5 }]
    )
    expect(await getDb().messages.toArray()).toHaveLength(0)

    // Lock / clear account selection back to the legacy database and retry.
    __resetAccountContentCipherForTesting()
    clearAccountDatabaseSelection()
    await persister.flush([{ id: "1:u1", role: "user", text: "account A secret" }])
    expect(await getDb().messages.where("sessionId").equals("chat-a").toArray()).toHaveLength(0)
    expect(invalidated).toEqual(["database-scope-changed"])
    persister.dispose()
  } finally {
    __resetAccountContentCipherForTesting()
    clearAccountDatabaseSelection()
  }
})

it("refuses to write orphans after permanent session deletion or resurrect a deleted voice message (BV02)", async () => {
  await putSession("chat-del")
  const persister = createLiveVoiceTurnPersister({
    sessionId: "chat-del",
    callId: "call-del",
    provenance: PROVENANCE as never,
    startedAt: 1_000,
  })
  await persister.append([{ id: "1:u1", role: "user", text: "initial" }])

  // Deleting a single message prevents a later transcript revision from resurrecting its ID.
  const voiceMsgId = liveVoiceMessageId("chat-del", "call-del", "1:u1")
  await deleteStoredMessage(voiceMsgId)
  await persister.append([{ id: "1:u1", role: "user", text: "revised after delete" }])
  expect(await getDb().messages.get(voiceMsgId)).toBeUndefined()

  // Permanently deleting the session prevents delayed turns & tools from creating orphan rows.
  await deleteSession("chat-del")
  await persister.flush(
    [{ id: "1:u2", role: "user", text: "after session delete" }],
    [{ callId: "t1", name: "notes", status: "completed", durationMs: 3 }]
  )
  expect(await getDb().messages.where("sessionId").equals("chat-del").toArray()).toHaveLength(0)
  expect(await getDb().messages.get(liveVoiceToolMessageId("chat-del", "call-del"))).toBeUndefined()
  persister.dispose()
})

it("recomputes or clears session lastMessagePreview when deleting or clearing voice messages (BV03)", async () => {
  await putSession("chat-preview")
  const persister = createLiveVoiceTurnPersister({
    sessionId: "chat-preview",
    callId: "call-prev",
    provenance: PROVENANCE as never,
    startedAt: 1_000,
    now: () => 1_000,
  })
  await persister.flush([
    { id: "1:u1", role: "user", text: "first line" },
    { id: "1:a1", role: "assistant", text: "secret deleted line" },
  ])
  expect((await getDb().sessions.get("chat-preview"))?.lastMessagePreview).toBe(
    "secret deleted line"
  )

  // Deleting the newest message must recompute the preview from the surviving previous message.
  await deleteStoredMessage(liveVoiceMessageId("chat-preview", "call-prev", "1:a1"))
  expect((await getDb().sessions.get("chat-preview"))?.lastMessagePreview).toBe("first line")

  // Deleting the last remaining message clears the preview completely.
  await deleteStoredMessage(liveVoiceMessageId("chat-preview", "call-prev", "1:u1"))
  expect((await getDb().sessions.get("chat-preview"))?.lastMessagePreview).toBeUndefined()

  // Clearing the session also clears the preview.
  const persister2 = createLiveVoiceTurnPersister({
    sessionId: "chat-preview",
    callId: "call-prev-2",
    provenance: PROVENANCE as never,
    startedAt: 5_000,
    now: () => 5_000,
  })
  await persister2.flush([{ id: "1:u1", role: "user", text: "will be cleared" }])
  expect((await getDb().sessions.get("chat-preview"))?.lastMessagePreview).toBe("will be cleared")
  await clearMessages("chat-preview")
  expect((await getDb().sessions.get("chat-preview"))?.lastMessagePreview).toBeUndefined()
  persister.dispose()
  persister2.dispose()
})

it("propagates inherited personalMarks so anonymous share projection withholds derived voice replies (BV04)", async () => {
  await putSession("chat-private")
  const mark: PersonalMarkV1 = {
    person: { kind: "local-person" },
    source: "lark-user",
    markedAt: 100,
  }
  const persister = createLiveVoiceTurnPersister({
    sessionId: "chat-private",
    callId: "call-priv",
    provenance: PROVENANCE as never,
    startedAt: 1_000,
    inheritedPersonalMarks: [mark],
  })
  await persister.flush([
    { id: "1:u1", role: "user", text: "summarize my private note" },
    { id: "1:a1", role: "assistant", text: "your private code is 9912" },
  ])

  const stored = await getDb().messages.where("sessionId").equals("chat-private").toArray()
  expect(stored).toHaveLength(2)
  const session = await getDb().sessions.get("chat-private")
  const projected = withholdForReaders(stored, [], session ?? {})
  expect(projected.withheldMessageIds).toHaveLength(2)
  expect(JSON.stringify(projected.messages)).not.toContain("9912")
  expect(JSON.stringify(projected.messages)).toContain("[Withheld:")
  persister.dispose()
})

describe("a call that started in a blank chat", () => {
  const TURNS = [
    { id: "a1", role: "assistant" as const, text: "Hello" },
    { id: "u1", role: "user" as const, text: " Tidy the docs " },
  ]
  const call = {
    callId: "call-1",
    provenance: PROVENANCE as never,
    startedAt: 1_000,
    turns: TURNS,
    newChat: { draft: { permissionMode: "plan" as const, model: "gemini-4-pro" } },
  }
  const saidIn = async (chatId: string) =>
    (await listMessages(chatId)).map(({ parts }) => (parts[0] as { text: string }).text)

  it("gets its chat while it goes on, named after the user's first words", async () => {
    const before = await getDb().sessions.count()
    const onPersisted = jest.fn()
    const { sessionId, persister } = (await openChatForLiveVoiceCall({ ...call, onPersisted }))!
    // What the welcome was set to counts for this chat, and it stays in the back.
    await expect(getDb().sessions.get(sessionId)).resolves.toMatchObject({
      title: "Tidy the docs",
      permissionMode: "plan",
      model: "gemini-4-pro",
    })
    expect(useChatStore.getState().activeSessionId).toBeNull()
    await persister.append(TURNS)
    await persister.append([...TURNS, { id: "u2", role: "user", text: "And the tests" }])
    await expect(saidIn(sessionId)).resolves.toEqual(["Hello", "Tidy the docs", "And the tests"])
    expect(onPersisted).toHaveBeenCalledWith(sessionId, expect.any(Array))
    await expect(getDb().sessions.count()).resolves.toBe(before + 1)
    persister.dispose()
  })

  it("gets one at the end when it had none", async () => {
    const chatId = await archiveBlankChatLiveVoiceCall(call)
    await expect(saidIn(chatId!)).resolves.toEqual(["Hello", "Tidy the docs"])
  })

  it("leaves nothing behind when nobody spoke, or under another account", async () => {
    const before = await getDb().sessions.count()
    await expect(
      archiveBlankChatLiveVoiceCall({ ...call, turns: [{ id: "u", role: "user", text: " " }] })
    ).resolves.toBeNull()
    const scope = {
      assertActive: () => {
        throw new Error("another account")
      },
    } as never
    await expect(openChatForLiveVoiceCall({ ...call, scope })).resolves.toBeNull()
    await expect(getDb().sessions.count()).resolves.toBe(before)
  })
})
