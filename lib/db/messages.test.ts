import {
  createOperationPerformanceRecorder,
  getOperationPerformanceRecorder,
} from "@/lib/perf/operation-performance"
// Coverage for the messages CRUD layer — list/persist/clear/truncate.
// Persistence is diff-based so we exercise the upsert-vs-delete branches
// directly, plus the metadata hoisting (senderId/senderKind) round-trip.

import type { UIMessage } from "ai"
import { isCommittedMessage } from "@/lib/chat/search/committed-messages"
import { loggers } from "@cognia/logging"
import {
  appendImageEditVersion,
  clearMessages,
  commitMessageDelta,
  prepareMessageDelta,
  deleteStoredMessage,
  deleteStoredMessages,
  listMessages,
  listColdHistory,
  rowToUIMessage,
  listRecentMessages,
  getLatestReplyPreview,
  countMessages,
  persistMessages,
  persistStreamingMessages,
  repairEndedTurnToolParts,
  replaceSessionTranscript,
  setMessageReaction,
  stampSessionLastMessage,
  readThreadTruncation,
  truncateThread,
  updateMessageMetadata,
  ImageEditAppendError,
  invalidatePersistSnapshot,
  scrubDeletedMemorySourcesFromMessages,
} from "./messages"
import Dexie from "dexie"
import { CogniaDB, getDb } from "./schema"
import { policyForTable } from "@/lib/data-governance/table-catalog"
import { type7Percentile } from "@/lib/perf/comparison"
import { HISTORY_PREVIEW_TAIL } from "@/lib/chat/history-preview"
import { createDbTestFixture } from "./test-fixture"
import { isMediaRef, putMessageMedia } from "./message-media"
import { listMessageMediaRefsForSession } from "./message-media-refs"
import {
  readImageEditVersion,
  IMAGE_EDIT_SCHEMA_VERSION,
  type ImageEditVersionV1,
} from "@/lib/chat/image-edit/version"
import { composeTurnText } from "@/lib/chat/prompt-preamble"
import { putSessionAsset, getSessionAsset, persistMessageSessionAssets } from "./session-assets"
import * as revisionEvents from "@/lib/chat/transcript/revision-events"
import * as memoryGovernance from "./memory-governance"
import { finishMemoryRevocation } from "@/lib/memory/lifecycle/claim-deletion-closure"

it("canonicalizes malformed IM history without replaying historical media payloads", () => {
  const row = {
    id: "legacy-media",
    sessionId: "session",
    role: "user",
    createdAt: 1,
    metadata: { platformMessage: { platform: "matrix", messageId: "!room|$event" } },
    parts: [
      null,
      { type: "text", text: 42 },
      { type: "text", text: "caption" },
      { type: "file", url: "data:image/png;base64,DISPLAY_SENTINEL", mediaType: "image/png" },
    ],
  }
  expect(rowToUIMessage(row as never).parts).toEqual([
    { type: "text", text: "caption" },
    { type: "text", text: "[image]" },
  ])
})

it.each([{ platformMessage: null }, { inboundA2UI: {} }])(
  "scrubs legacy display bytes with malformed IM provenance %p",
  (metadata) => {
    const row = {
      id: "legacy",
      sessionId: "session",
      role: "user",
      parts: [{ type: "text", text: "[image: data:image/png;base64,DISPLAY]" }],
      createdAt: 1,
      metadata,
    }
    expect(rowToUIMessage(row as never).parts).toEqual([{ type: "text", text: "[image]" }])
  }
)

jest.mock("@/lib/chat/transcript/revision-events", () => {
  const actual = jest.requireActual("@/lib/chat/transcript/revision-events")
  return {
    ...actual,
    publishTranscriptRevision: jest.fn(actual.publishTranscriptRevision),
    invalidateTranscriptRuntime: jest.fn(async () => {}),
  }
})

jest.mock("./session-assets", () => {
  const actual = jest.requireActual("./session-assets")
  return { ...actual, persistMessageSessionAssets: jest.fn(actual.persistMessageSessionAssets) }
})

jest.mock("./schema", () => {
  const actual = jest.requireActual<typeof import("./schema")>("./schema")
  return Object.defineProperties(
    {},
    {
      ...Object.getOwnPropertyDescriptors(actual),
      getDb: {
        value: jest.fn((...args: Parameters<typeof actual.getDb>) => actual.getDb(...args)),
        writable: true,
        enumerable: true,
        configurable: true,
      },
    }
  )
})

jest.setTimeout(30_000)

jest.mock("./memory-governance", () => {
  const actual = jest.requireActual<typeof import("./memory-governance")>("./memory-governance")
  return {
    ...actual,
    revokeMemoryEvidenceForMessages: jest.fn(actual.revokeMemoryEvidenceForMessages),
  }
})

jest.mock("@/lib/memory/lifecycle/claim-deletion-closure", () => {
  const actual = jest.requireActual<typeof import("@/lib/memory/lifecycle/claim-deletion-closure")>(
    "@/lib/memory/lifecycle/claim-deletion-closure"
  )
  return { ...actual, finishMemoryRevocation: jest.fn(actual.finishMemoryRevocation) }
})

async function putSession(id: string, projectId = "proj-A"): Promise<void> {
  await getDb().sessions.put({
    id,
    projectId,
    title: id,
    updatedAt: 1,
    createdAt: 1,
  } as never)
}

it("removes explicitly recalled rows after reload while retaining an unknown background row", async () => {
  await putSession("recall-agent-turn")
  await getDb().sessions.update("recall-agent-turn", {
    agentTurnOwner: { kind: "bot", id: "owner" },
  })
  const queued: UIMessage = {
    id: "queued",
    role: "user",
    parts: [{ type: "text", text: "Recall me" }],
  }
  const background: UIMessage = {
    id: "background",
    role: "assistant",
    parts: [{ type: "text", text: "New background reply" }],
  }
  await persistMessages("recall-agent-turn", [queued])
  await commitMessageDelta("recall-agent-turn", { upserts: [background] })
  await persistMessages("recall-agent-turn", [], { deleteIds: [queued.id] })
  invalidatePersistSnapshot("recall-agent-turn")
  expect((await listMessages("recall-agent-turn")).map((row) => row.id)).toEqual(["background"])
})

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  await getDb().messages.clear()
})
afterAll(dbFixture.dispose)

// Opt in on a quiet machine. Only the hot preview has a latency budget.
// The complete, writable transcript is a separate workload.
;(process.env.DB_QUERY_BENCHMARK === "1" ? it : it.skip)(
  "checks the chat preview against the catalog query budget",
  async () => {
    const { pageSize, hotReadMaxMs } = policyForTable("messages")!.queryBudget
    const db = getDb()
    const sessionId = "query-budget"
    const size = pageSize * 4
    await db.messages.bulkPut(
      Array.from({ length: size }, (_, i) => ({
        id: String(i),
        sessionId,
        role: "user" as const,
        createdAt: i,
        parts: [{ type: "text" as const, text: "x".repeat(1024) }],
      }))
    )
    const measure = async (read: () => Promise<UIMessage[]>) => {
      const times: number[] = []
      const sample = await read()
      for (let i = 0; i < 11; i++) {
        const start = performance.now()
        await read()
        times.push(performance.now() - start)
      }
      return {
        rows: sample.length,
        serializedBytes: new TextEncoder().encode(JSON.stringify(sample)).length,
        p50: type7Percentile(times, 0.5),
        p95: type7Percentile(times, 0.95),
      }
    }
    const preview = await measure(async () => {
      await countMessages(sessionId)
      return listRecentMessages(sessionId, HISTORY_PREVIEW_TAIL)
    })
    const full = await measure(() => listMessages(sessionId))
    const cold = await measure(
      async () =>
        (await listColdHistory(
          sessionId,
          {},
          () => {},
          () => true
        ))!
    )
    console.info("Chat query budget", { preview, full, cold, hotReadMaxMs, pageSize })
    expect(cold.rows).toBe(full.rows)
    expect(cold.serializedBytes).toBe(full.serializedBytes)
    expect(preview.rows).toBe(HISTORY_PREVIEW_TAIL)
    expect(preview.rows).toBeLessThanOrEqual(pageSize)
    expect(full.rows).toBe(size)
    expect(preview.p95).toBeLessThanOrEqual(hotReadMaxMs)
  },
  60000
)

it("persists a bound stream while a writer queues for both sessions and execution runs", async () => {
  const db = getDb()
  const { bindPersonalMessageRun } = await import("@/lib/execution/personal-marks")
  const authority = await import("@/lib/execution/acting-authority")
  const id = "dispatch-wait"
  await putSession(id)
  const run = await authority.startToolExecutionRun(id, {
    localAuthorization: authority.LOCAL_PERSON_RUN,
  })
  const reply = msg("bound-reply", "assistant", "first")
  await persistMessages(id, [reply])
  bindPersonalMessageRun(reply.id, run.id)
  const mark = { person: { kind: "local-person" as const }, source: "google-docs", markedAt: 10 }
  await db.executionRuns.update(run.id, { personalMarks: [mark] })
  let queued: Promise<unknown> | undefined
  await persistStreamingMessages(id, [msg(reply.id, "assistant", "second")], {
    shouldPersist() {
      // Force the same interleaving as a dispatch during a streaming flush.
      if (!queued && Dexie.currentTransaction?.storeNames.includes("messages")) {
        queued = Dexie.ignoreTransaction(() =>
          db.transaction("rw", db.sessions, db.executionRuns, async () => {
            await db.sessions.update(id, { updatedAt: Date.now() })
          })
        )
      }
      return true
    },
  })
  expect(queued).toBeDefined()
  await queued
  expect((await db.messages.get(reply.id))?.metadata).toMatchObject({ personalMarks: [mark] })
}, 5000)

it("binds a prepared delta to its session and does not prepare assets inside the commit", async () => {
  await putSession("prepared")
  const prepared = await prepareMessageDelta("prepared", {
    upserts: [msg("prepared-message", "assistant", "done")],
  })
  jest.mocked(persistMessageSessionAssets).mockClear()
  await expect(commitMessageDelta("other-session", prepared)).rejects.toThrow(
    "Prepared message delta scope changed"
  )
  const db = getDb()
  await db.transaction("rw", db.sessions, db.messages, db.messageMediaRefs, async () => {
    await commitMessageDelta("prepared", prepared)
  })
  expect(persistMessageSessionAssets).not.toHaveBeenCalled()
  expect((await listMessages("prepared"))[0].id).toBe("prepared-message")
})

it.each([
  ["bot turn", { agentTurnOwner: { kind: "bot", id: "owner" } }],
  ["plugin turn", { agentTurnOwner: { kind: "plugin", id: "owner" } }],
  ["integration event", { integrationThreadKey: "thread" }],
] as const)(
  "keeps unobserved %s rows when a stale pane persists its follow-up",
  async (_writer, owner) => {
    const id = "owned-background"
    await putSession(id)
    await getDb().sessions.update(id, owner)
    await persistMessages(id, [msg("earlier", "user", "Earlier")])
    const stale = await listMessages(id)
    await commitMessageDelta(id, {
      upserts: [
        msg("background-user", "user", "Review"),
        msg("background-reply", "assistant", "Reviewed"),
      ],
    })
    await persistMessages(id, [...stale, msg("follow-up", "user", "Re-review")])
    expect((await listMessages(id)).map((message) => message.id)).toEqual(
      expect.arrayContaining(["earlier", "background-user", "background-reply", "follow-up"])
    )
    // There is no renderer snapshot after a reload, either. Explicit deletion
    // remains available, as it is for connector-owned transcript rows.
    invalidatePersistSnapshot(id)
    await persistStreamingMessages(id, [msg("follow-up", "user", "Re-review")])
    expect(await countMessages(id)).toBe(4)
    await commitMessageDelta(id, { deleteIds: ["background-reply"] })
    expect(await countMessages(id)).toBe(3)
  }
)

it("retains a terminal continuation stamp when a delayed streaming snapshot is persisted", async () => {
  await putSession("continuation")
  const user: UIMessage = {
    id: "resume-u",
    role: "user",
    parts: [{ type: "text", text: "Implement it" }],
  }
  await persistMessages("continuation", [user])
  const chatTurnOutcome = { state: "interrupted", revision: 2, retryable: true }
  await updateMessageMetadata("continuation", user.id, { chatTurnOutcome })
  await persistMessages("continuation", [
    { ...user, parts: [{ type: "text", text: "Implement it now" }] },
  ])
  expect((await listMessages("continuation"))[0].metadata).toMatchObject({ chatTurnOutcome })
  await commitMessageDelta("continuation", {
    upserts: [{ ...user, parts: [{ type: "text", text: "Delayed partial write" }] }],
  })
  expect((await listMessages("continuation"))[0].metadata).toMatchObject({ chatTurnOutcome })
  await persistStreamingMessages("continuation", [
    { ...user, parts: [{ type: "text", text: "Delayed streaming write" }] },
  ])
  expect((await listMessages("continuation"))[0].metadata).toMatchObject({ chatTurnOutcome })
})

it("keeps a locally refused HostState message through transcript replacement", async () => {
  await putSession("refused-host")
  await getDb().messages.put({
    id: "refused",
    sessionId: "refused-host",
    role: "user",
    parts: [{ type: "text", text: "keep what I typed" }],
    metadata: {
      hostState: {
        optimistic: true,
        refusal: { code: "model_access_unavailable", at: 123 },
        attachmentRefs: [{ name: "notes.txt", mediaType: "text/plain", size: 4 }],
      },
    },
    createdAt: 100,
  })
  await replaceSessionTranscript("refused-host", [])
  await replaceSessionTranscript("refused-host", [msg("confirmed", "assistant", "later")])
  await expect(getDb().messages.get("refused")).resolves.toMatchObject({
    parts: [{ type: "text", text: "keep what I typed" }],
    metadata: { hostState: { refusal: { code: "model_access_unavailable" } } },
  })
  // Explicit user deletion still removes the local copy.
  await deleteStoredMessage("refused")
  await expect(getDb().messages.get("refused")).resolves.toBeUndefined()
})

it("merges metadata against the current recall tombstone inside the write transaction", async () => {
  await putSession("metadata-recall")
  await persistMessages("metadata-recall", [
    {
      id: "metadata-im",
      role: "user",
      parts: [{ type: "text", text: "original" }],
      metadata: {
        platformMessage: { messageId: "remote", platform: "lark" },
        inboundA2UI: { v: 1, source: "lark", body: [{ kind: "text", text: "secret" }] },
      },
    } as UIMessage,
  ])
  const db = getDb()
  const originalGet = db.sessions.get.bind(db.sessions)
  const get = jest.spyOn(db.sessions, "get").mockImplementationOnce((async (...args: unknown[]) => {
    const row = await db.messages.get("metadata-im")
    const { inboundA2UI: _rich, ...metadata } = row!.metadata! as Record<string, unknown>
    await db.messages.update("metadata-im", {
      parts: [{ type: "text", text: "[deleted]" }],
      metadata: { ...metadata, deletedAt: 10 },
    })
    return originalGet(...(args as [string]))
  }) as never)
  try {
    await updateMessageMetadata("metadata-recall", "metadata-im", { minimapLabel: "label" })
  } finally {
    get.mockRestore()
  }
  const row = await db.messages.get("metadata-im")
  expect(row?.metadata?.deletedAt).toBe(10)
  expect(row?.metadata?.inboundA2UI).toBeUndefined()
  expect(row?.metadata?.minimapLabel).toBe("label")
})

it.each([
  persistMessages,
  persistStreamingMessages,
  async (id: string, rows: UIMessage[]) => commitMessageDelta(id, { upserts: rows }),
])(
  "preserves connector revisions and message lookup keys against stale transcript writes",
  async (persist) => {
    await putSession("im-revision")
    await getDb().messages.put({
      id: "im-row",
      sessionId: "im-revision",
      role: "user",
      createdAt: 1,
      platformMessageId: "remote-1",
      platformConversationKey: "telegram:room",
      parts: [{ type: "text", text: "original" }],
      metadata: {
        platformMessage: {
          messageId: "remote-1",
          platform: "telegram",
          conversationKey: "telegram:room",
        },
      },
    } as never)
    const indexed = () =>
      getDb()
        .messages.where("[platformMessageId+platformConversationKey]")
        .equals(["remote-1", "telegram:room"])
        .primaryKeys()
    expect(await indexed()).toEqual(["im-row"])
    const stale = await listMessages("im-revision")
    await persistMessages("im-revision", stale)
    expect((await getDb().messages.get("im-row"))?.platformMessageId).toBe("remote-1")
    const transportHistory = {
      inboundEditBase: { parts: [{ type: "text", text: "original" }] },
      inboundMutationRevision: { jobId: "inbound-job", revision: 2 },
      inboundMatrixRevisions: {
        edits: {
          "!r:s|$edit": {
            revision: { at: 2, order: "$edit" },
            parts: [{ type: "text", text: "latest" }],
          },
        },
        redactedEditIds: [],
      },
    }
    await getDb().messages.update("im-row", {
      parts: [{ type: "text", text: "[deleted]" }],
      metadata: {
        ...(stale[0].metadata as Record<string, unknown>),
        ...transportHistory,
        deletedAt: 100,
      },
    })
    invalidatePersistSnapshot("im-revision")
    await persist("im-revision", stale)
    const row = await getDb().messages.get("im-row")
    expect(row?.parts).toEqual([{ type: "text", text: "[deleted]" }])
    expect(row?.metadata?.deletedAt).toBe(100)
    expect(row?.metadata?.inboundEditBase).toEqual(transportHistory.inboundEditBase)
    expect(row?.metadata?.inboundMatrixRevisions).toEqual(transportHistory.inboundMatrixRevisions)
    expect(row?.metadata?.inboundMutationRevision).toEqual(transportHistory.inboundMutationRevision)
    expect(row?.platformMessageId).toBe("remote-1")
    expect(await indexed()).toEqual(["im-row"])
  }
)

it.each(
  (["dingtalk", "wecom", "onebot", "qq-official", "matrix"] as const).flatMap((platform) =>
    (
      [
        ["full", persistMessages],
        ["streaming", persistStreamingMessages],
      ] as const
    ).map(([writer, persist]) => ({ platform, writer, persist }))
  )
)(
  "keeps $platform revisions when $writer stale snapshots omit and later restore their source",
  async ({ platform, persist }) => {
    const sessionId = "omitted-inbound"
    await putSession(sessionId)
    const db = getDb()
    const platformMessage = (messageId: string) => ({
      platform,
      messageId,
      adapterId: "adapter",
      conversationKey: `${platform}:adapter:chat`,
      sender: { id: "sender", platform, adapterId: "adapter", remoteUserId: "sender" },
    })
    const oldRich = {
      v: 1,
      source: platform,
      body: [{ kind: "image", src: "data:image/png;base64,WITHDRAWN_DISPLAY" }],
    }
    for (const id of ["edited-source", "recalled-source"]) {
      await db.messages.put({
        id,
        sessionId,
        role: "user",
        platformMessageId: id,
        parts: [
          { type: "text", text: "original" },
          { type: "file", url: "data:image/png;base64,OLD_DISPLAY", mediaType: "image/png" },
        ],
        metadata: { platformMessage: platformMessage(id), inboundA2UI: oldRich },
        createdAt: 1,
      } as never)
    }
    await db.messages.put({
      id: "ordinary-source",
      sessionId,
      role: "assistant",
      parts: [{ type: "text", text: "ordinary" }],
      createdAt: 2,
    })
    const stale = await listMessages(sessionId)
    await persistMessages(sessionId, stale)
    await db.messages.update("edited-source", {
      parts: [{ type: "text", text: "newest revision" }],
      metadata: {
        platformMessage: platformMessage("edited-source"),
        editedAt: 3,
        editCount: 1,
        inboundEditRevision: { at: 3 },
      },
    })
    await db.messages.update("recalled-source", {
      parts: [{ type: "text", text: "[deleted]" }],
      metadata: { platformMessage: platformMessage("recalled-source"), deletedAt: 4 },
    })
    invalidatePersistSnapshot(sessionId)

    // Separate windows may hold an empty pane or a pane that never received
    // these platform rows. Neither omission transfers ownership of their content.
    await persist(sessionId, [])
    const afterEmpty = await db.messages.bulkGet(["edited-source", "recalled-source"])
    const local = {
      id: "local-follow-up",
      role: "user",
      parts: [{ type: "text", text: "follow-up" }],
      metadata: { triggerWorkflows: false },
    } as UIMessage
    await persist(sessionId, [local])
    const afterMissing = await db.messages.bulkGet(["edited-source", "recalled-source"])
    const ordinaryAfterOmission = await db.messages.get("ordinary-source")
    // A later stale window writes its old copy of the same platform rows.
    await persist(sessionId, [...stale, local])

    const edited = await db.messages.get("edited-source")
    const recalled = await db.messages.get("recalled-source")
    expect(edited?.parts).toEqual([{ type: "text", text: "newest revision" }])
    expect(edited?.metadata?.inboundEditRevision).toEqual({ at: 3 })
    expect(recalled?.parts).toEqual([{ type: "text", text: "[deleted]" }])
    expect(recalled?.metadata?.deletedAt).toBe(4)
    for (const row of [...afterEmpty, ...afterMissing, edited, recalled]) {
      expect(row).toBeDefined()
      expect(row?.metadata?.inboundA2UI).toBeUndefined()
      expect(JSON.stringify(rowToUIMessage(row!).parts)).not.toMatch(/DISPLAY|data:image/)
    }
    expect(ordinaryAfterOmission).toBeUndefined()
    expect(
      (await listMessages(sessionId)).filter((message) => message.id === "edited-source")
    ).toHaveLength(1)
  }
)

it.each([
  ["clear", (sessionId: string) => clearMessages(sessionId)],
  ["delete", (_sessionId: string) => deleteStoredMessage("explicit-inbound")],
  [
    "truncate",
    async (sessionId: string) => {
      const plan = await readThreadTruncation(sessionId, "explicit-inbound", {})
      return truncateThread(sessionId, "explicit-inbound", {}, plan!.ids)
    },
  ],
  [
    "delta",
    (sessionId: string) => commitMessageDelta(sessionId, { deleteIds: ["explicit-inbound"] }),
  ],
] as const)(
  "keeps explicit %s operations available for connector tombstones",
  async (_kind, remove) => {
    const sessionId = "explicit-inbound-delete"
    await putSession(sessionId)
    await getDb().messages.put({
      id: "explicit-inbound",
      sessionId,
      role: "user",
      parts: [{ type: "text", text: "[deleted]" }],
      platformMessageId: "remote",
      metadata: { platformMessage: { platform: "matrix", messageId: "remote" }, deletedAt: 4 },
      createdAt: 1,
    } as never)
    await remove(sessionId)
    expect(await getDb().messages.get("explicit-inbound")).toBeUndefined()
  }
)

it.each([persistMessages, persistStreamingMessages])(
  "does not restore an obsolete runtime transcript after asynchronous media preparation",
  async (persist) => {
    await putSession("generation-fence")
    const message = {
      id: "generation-message",
      role: "assistant",
      parts: [{ type: "text", text: "Old context" }],
    } as UIMessage
    await persistMessages("generation-fence", [message])
    let release!: () => void
    let entered!: () => void
    const preparing = new Promise<void>((resolve) => {
      entered = resolve
    })
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    jest.mocked(persistMessageSessionAssets).mockImplementationOnce(async (_sessionId, value) => {
      entered()
      await gate
      return value
    })
    const pending = persist(
      "generation-fence",
      [{ ...message, parts: [{ type: "text", text: "Late old result" }] }],
      {
        shouldPersist: () => true,
        runtimeGeneration: { value: undefined },
      }
    )
    await preparing
    // Another renderer commits a destructive change while this write is still
    // preparing media. Its durable generation must fence the queued writer.
    await getDb().transaction("rw", getDb().sessions, getDb().messages, async () => {
      await getDb().sessions.update("generation-fence", {
        engineSession: { generation: "replacement" },
      })
      await getDb().messages.delete(message.id)
    })
    release()
    await pending
    expect(await getDb().messages.get(message.id)).toBeUndefined()
    await persist(
      "generation-fence",
      [{ ...message, parts: [{ type: "text", text: "Replacement result" }] }],
      {
        runtimeGeneration: { value: "replacement" },
      }
    )
    expect((await getDb().messages.get(message.id))?.parts).toEqual([
      { type: "text", text: "Replacement result" },
    ])
  }
)

it("refuses destructive transcript changes when the live runtime cannot be invalidated", async () => {
  await putSession("runtime-fence")
  const message = {
    id: "fence-message",
    role: "user",
    parts: [{ type: "text", text: "Keep until cancellation succeeds" }],
  } as UIMessage
  await persistMessages("runtime-fence", [message])
  for (const remove of [
    () => clearMessages("runtime-fence"),
    () => deleteStoredMessage(message.id),
    () => truncateThread("runtime-fence", message.id, {}, [message.id]),
  ]) {
    jest
      .mocked(revisionEvents.invalidateTranscriptRuntime)
      .mockRejectedValueOnce(new Error("Runtime unavailable"))
    await expect(remove()).rejects.toThrow("Runtime unavailable")
    expect(await getDb().messages.get(message.id)).toBeDefined()
  }
})

it("keeps WorkingSet history across delta upserts and ignores renderer metadata as its source", async () => {
  await putSession("working-set-delta")
  const first = {
    id: "ws-first",
    role: "user",
    parts: [{ type: "text", text: "Start" }],
  } as UIMessage
  await commitMessageDelta("working-set-delta", { upserts: [first] })
  const recorded = (await getDb().messages.get(first.id))?.workingSetSnapshot
  expect(recorded).toMatchObject({ revision: 0, entries: [] })
  await getDb().sessions.update("working-set-delta", {
    workingSet: { contractVersion: 1, revision: 7, entries: [], updatedAt: 50 },
  })
  await commitMessageDelta("working-set-delta", {
    upserts: [
      {
        ...first,
        parts: [{ type: "text", text: "Edited" }],
        metadata: { workingSetSnapshot: { revision: 99 } },
      },
    ],
  })
  expect((await getDb().messages.get(first.id))?.workingSetSnapshot).toEqual(recorded)
  await commitMessageDelta("working-set-delta", { upserts: [{ ...first, id: "ws-next" }] })
  expect((await getDb().messages.get("ws-next"))?.workingSetSnapshot?.revision).toBe(7)
})

function msg(
  id: string,
  role: UIMessage["role"],
  text: string,
  metadata?: Record<string, unknown>
): UIMessage {
  return {
    id,
    role,
    parts: [{ type: "text", text }],
    ...(metadata ? { metadata } : {}),
  } as UIMessage
}

describe("persistMessages + listMessages", () => {
  it("marks hydrated and successfully persisted message references as committed for search", async () => {
    const id = "search-baseline"
    await putSession(id)
    const message = msg("m", "assistant", "body")
    await persistMessages(id, [message])
    expect(isCommittedMessage(id, message)).toBe(true)
    expect(isCommittedMessage(id, (await listMessages(id))[0])).toBe(true)
    const changed = msg("m", "assistant", "edited")
    await persistMessages(id, [changed], { shouldPersist: () => false })
    expect(isCommittedMessage(id, changed)).toBe(false)
    await commitMessageDelta(id, { upserts: [changed] })
    expect(isCommittedMessage(id, changed)).toBe(true)
  })

  it.each([
    { writer: "full", persist: persistMessages },
    { writer: "streaming", persist: persistStreamingMessages },
    {
      writer: "delta",
      persist: (sessionId: string, messages: UIMessage[]) =>
        commitMessageDelta(sessionId, { upserts: messages }),
    },
  ])(
    "keeps the first live timestamp through $writer persistence and reload",
    async ({ persist }) => {
      const sessionId = "live-timestamp"
      await putSession(sessionId)
      const message: UIMessage = {
        id: "timestamp-answer",
        role: "assistant",
        parts: [{ type: "text", text: "partial" }],
        metadata: { createdAt: 1_000 },
      }
      await persist(sessionId, [message])
      expect((await listMessages(sessionId))[0].metadata).toMatchObject({ createdAt: 1_000 })
      // A stale or arbitrary later metadata stamp cannot move an existing row.
      await persist(sessionId, [{ ...message, metadata: { createdAt: 9_000 } }])
      expect((await getDb().messages.get(message.id))?.createdAt).toBe(1_000)
      expect((await listMessages(sessionId))[0].metadata).toMatchObject({ createdAt: 1_000 })
      expect((await getDb().messages.get(message.id))?.metadata ?? {}).not.toHaveProperty(
        "createdAt"
      )
    }
  )

  it.each([undefined, NaN, Infinity, "1000"])(
    "uses the persistence clock for invalid live timestamp %p in full and delta writes",
    async (createdAt) => {
      const clock = jest.spyOn(Date, "now").mockReturnValue(10_000)
      try {
        await putSession("invalid-live-time")
        const message: UIMessage = {
          id: "invalid-full",
          role: "assistant",
          parts: [{ type: "text", text: "answer" }],
          metadata: { createdAt },
        }
        await persistMessages("invalid-live-time", [message])
        await commitMessageDelta("invalid-live-time", {
          upserts: [{ ...message, id: "invalid-delta" }],
        })
        expect((await getDb().messages.get("invalid-full"))?.createdAt).toBe(10_000)
        expect((await getDb().messages.get("invalid-delta"))?.createdAt).toBe(10_000)
      } finally {
        clock.mockRestore()
      }
    }
  )

  it.each(["transaction", "revocation"])(
    "collects transcript media after reopening during %s",
    async (stage) => {
      const db = getDb()
      const sessionId = "s-media-reopen"
      const messageId = "media-reopen"
      const hash = "released-on-retry"
      await putSession(sessionId)
      await db.messageMedia.put({
        hash,
        mediaType: "image/png",
        width: 1,
        height: 1,
        blob: new Blob(["x"], { type: "image/png" }),
        byteSize: 1,
        createdAt: 0,
        lastUsedAt: 0,
      })
      await db.messages.put({
        id: messageId,
        sessionId,
        role: "user",
        parts: [{ type: "file", url: `cognia-media:${hash}`, mediaType: "image/png" }],
        createdAt: 1,
      } as never)
      await db.messageMediaRefs.put({ messageId, sessionId, hash })
      const reopened = new CogniaDB(db.name)
      await reopened.open()
      const mockDb = jest.mocked(getDb)
      const switchConnection = () => {
        db.close()
        mockDb.mockReturnValue(reopened)
      }
      const transaction = jest.spyOn(db, "transaction")
      if (stage === "transaction") {
        transaction.mockImplementationOnce(() => {
          switchConnection()
          throw Object.assign(new Error("Database closed"), { name: "DatabaseClosedError" })
        })
      } else {
        jest.mocked(finishMemoryRevocation).mockImplementationOnce(async () => switchConnection())
      }
      const publish = jest.spyOn(revisionEvents, "publishTranscriptRevision").mockResolvedValue()
      publish.mockClear()
      try {
        await expect(
          replaceSessionTranscript(sessionId, [], { deleteIds: [messageId] })
        ).resolves.toBeUndefined()
        expect(transaction).toHaveBeenCalledTimes(1)
        expect(publish).toHaveBeenCalledTimes(1)
        expect(publish.mock.calls[0]![0]).toBe(sessionId)
        expect(await reopened.messages.get(messageId)).toBeUndefined()
        expect(await reopened.messageMediaRefs.where("hash").equals(hash).count()).toBe(0)
        expect(await reopened.messageMedia.get(hash)).toBeUndefined()
      } finally {
        publish.mockRestore()
        transaction.mockRestore()
        mockDb.mockImplementation(jest.requireActual("./schema").getDb)
        reopened.close()
        await db.open()
      }
    }
  )

  it("rejects an account switch between attachment preparation stages", async () => {
    const db = getDb()
    const mockDb = jest.mocked(getDb)
    jest.mocked(persistMessageSessionAssets).mockImplementationOnce(async (_id, message) => {
      mockDb.mockReturnValue({ name: "another-account" } as ReturnType<typeof getDb>)
      return message
    })
    try {
      await expect(
        persistMessages("scope", [msg("private", "assistant", "private")])
      ).rejects.toThrow("database scope changed")
    } finally {
      mockDb.mockImplementation(jest.requireActual("./schema").getDb)
    }
    expect(await db.messages.get("private")).toBeUndefined()
  })

  it("keeps the streaming path bounded with nine concurrently retained sessions", async () => {
    const lists = Array.from({ length: 9 }, (_, index) => [
      msg(`first-${index}`, "user", "prompt"),
      msg(`last-${index}`, "assistant", "partial"),
    ])
    for (const [index, list] of lists.entries()) await persistMessages(`parallel-${index}`, list)
    const spy = jest.spyOn(getDb().messages, "where")
    try {
      await Promise.all(
        lists.map((list, index) =>
          persistStreamingMessages(`parallel-${index}`, [
            list[0],
            msg(`last-${index}`, "assistant", "finished"),
          ])
        )
      )
      expect(spy).not.toHaveBeenCalledWith("sessionId")
    } finally {
      spy.mockRestore()
    }
  })

  it("preserves a single-message deletion queued behind a stalled checkpoint", async () => {
    const initial = msg("deleted-reply", "assistant", "initial")
    await persistMessages("delete-pending", [initial])
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    jest.mocked(persistMessageSessionAssets).mockImplementationOnce(async (_id, message) => {
      entered()
      await gate
      return message
    })
    const checkpoint = persistStreamingMessages("delete-pending", [
      msg("deleted-reply", "assistant", "partial"),
    ])
    await started
    const deleted = deleteStoredMessage("deleted-reply")
    release()
    await Promise.all([checkpoint, deleted])
    expect(await listMessages("delete-pending")).toEqual([])
  })

  it("rejects duplicate delta ids without modifying durable rows", async () => {
    await expect(
      commitMessageDelta("duplicates", {
        upserts: [msg("same", "assistant", "a"), msg("same", "assistant", "b")],
      })
    ).rejects.toThrow("duplicate upsert ids")
    expect(await listMessages("duplicates")).toEqual([])
  })

  it("keeps a delta in its caller's transaction after a prior queued write", async () => {
    enableOperationRecording()
    const db = getDb()
    await putSession("atomic-delta")
    await commitMessageDelta("atomic-delta", { upserts: [msg("prior", "assistant", "kept")] })
    await expect(
      db.transaction(
        "rw",
        [db.messages, db.messageMedia, db.messageMediaRefs, db.sessions, db.settings, db.projects],
        async () => {
          await commitMessageDelta("atomic-delta", {
            upserts: [msg("rolled-back", "user", "discard")],
          })
          throw new Error("acceptance failed")
        }
      )
    ).rejects.toThrow("acceptance failed")
    expect(await db.messages.get("rolled-back")).toBeUndefined()
    expect(await db.messages.get("prior")).toBeDefined()
  })

  it("publishes a nested delta only after its outer transaction commits", async () => {
    const db = getDb()
    await putSession("atomic-events")
    const publish = jest.spyOn(revisionEvents, "publishTranscriptRevision").mockResolvedValue()
    const tables = [
      db.messages,
      db.messageMedia,
      db.messageMediaRefs,
      db.sessions,
      db.settings,
      db.projects,
    ]
    try {
      await expect(
        db.transaction("rw", tables, async () => {
          await commitMessageDelta("atomic-events", {
            upserts: [msg("aborted-event", "assistant", "discard")],
          })
          expect(publish).not.toHaveBeenCalled()
          throw new Error("rollback")
        })
      ).rejects.toThrow("rollback")
      expect(publish).not.toHaveBeenCalled()
      await db.transaction("rw", tables, async () => {
        await commitMessageDelta("atomic-events", {
          upserts: [msg("committed-event", "assistant", "keep")],
        })
        expect(publish).not.toHaveBeenCalled()
      })
      expect(publish).toHaveBeenCalledTimes(1)
      // An assistant row without a turn key cannot name its turn.
      expect(publish).toHaveBeenCalledWith("atomic-events", 1, undefined, undefined)
    } finally {
      publish.mockRestore()
    }
  })

  // The notice names the turns a write touched, so a paired client reloads
  // those and keeps the rest.
  it("names the changed turns in the revision notice when every row's turn is known", async () => {
    await putSession("named-turns")
    const publish = jest.spyOn(revisionEvents, "publishTranscriptRevision").mockResolvedValue()
    try {
      await commitMessageDelta("named-turns", {
        upserts: [
          msg("q", "user", "question"),
          msg("a", "assistant", "answer", { turnKey: "t-explicit" }),
        ],
      })
      expect(publish).toHaveBeenLastCalledWith("named-turns", 1, undefined, [
        "turn:q",
        "t-explicit",
      ])
      await updateMessageMetadata("named-turns", "a", { pinned: true })
      expect(publish).toHaveBeenLastCalledWith("named-turns", 2, undefined, ["t-explicit"])
      // Removing a key-less user row regroups the rows after it: unnamed.
      await deleteStoredMessage("q")
      expect(publish).toHaveBeenLastCalledWith("named-turns", 3, undefined, undefined)
    } finally {
      publish.mockRestore()
    }
  })

  it("recovers a streaming row deleted out of band and persists its media ledger", async () => {
    const original = msg("missing-tail", "assistant", "partial")
    await persistMessages("missing-stream", [original])
    await getDb().messages.delete(original.id)
    await persistStreamingMessages("missing-stream", [msg(original.id, "assistant", "recovered")])
    expect((await listMessages("missing-stream"))[0]?.parts).toEqual([
      { type: "text", text: "recovered" },
    ])
  })

  it("changes streaming media ownership only when hashes change", async () => {
    const file = (hash: string): UIMessage => ({
      id: "media-tail",
      role: "assistant",
      parts: [{ type: "file", mediaType: "image/png", url: `cognia-media:${hash}` }],
    })
    await persistMessages("refs-stream", [file("old")])
    await persistStreamingMessages("refs-stream", [file("new")])
    expect((await listMessageMediaRefsForSession("refs-stream")).map((row) => row.hash)).toEqual([
      "new",
    ])
    await persistStreamingMessages("refs-stream", [msg("media-tail", "assistant", "text only")])
    expect(await listMessageMediaRefsForSession("refs-stream")).toEqual([])
  })

  it("restores cold streams, empty streams and hoisted sender metadata", async () => {
    await persistStreamingMessages("cold", [msg("cold-message", "assistant", "initial")])
    await persistStreamingMessages("cold", [
      msg("cold-message", "assistant", "updated", {
        senderId: "agent",
        senderKind: "assistant",
        turnKey: "turn-1",
      }),
    ])
    expect(await getDb().messages.get("cold-message")).toMatchObject({
      senderId: "agent",
      senderKind: "assistant",
      turnKey: "turn-1",
    })
    await persistStreamingMessages("cold", [])
    expect(await listMessages("cold")).toEqual([])
  })

  it("refuses a streaming row reassigned out of band to another session", async () => {
    const message = msg("moved", "assistant", "initial")
    await persistMessages("source", [message])
    await getDb().messages.update("moved", { sessionId: "other" })
    await expect(
      persistStreamingMessages("source", [msg("moved", "assistant", "changed")])
    ).rejects.toThrow("cannot move")
    expect((await getDb().messages.get("moved"))?.sessionId).toBe("other")
  })

  it("keeps delta metadata, revisions and media ownership atomic", async () => {
    await putSession("delta-media")
    const message: UIMessage = {
      id: "delta-image",
      role: "assistant",
      metadata: { senderId: "agent", senderKind: "system", turnKey: "turn-1" },
      parts: [{ type: "file", mediaType: "image/png", url: "cognia-media:delta-old" }],
    }
    await commitMessageDelta("delta-media", { upserts: [message], deleteIds: [message.id] })
    expect(await getDb().messages.get(message.id)).toMatchObject({
      senderId: "agent",
      senderKind: "system",
      turnKey: "turn-1",
    })
    await commitMessageDelta("delta-media", { upserts: [msg(message.id, "assistant", "text")] })
    expect(await listMessageMediaRefsForSession("delta-media")).toEqual([])
    expect((await getDb().sessions.get("delta-media"))?.transcriptRevision).toBe(2)
    await commitMessageDelta("delta-media", { deleteIds: ["absent"] })
    expect((await getDb().sessions.get("delta-media"))?.transcriptRevision).toBe(2)
  })

  it("falls back to durable state when weak message references have been collected", async () => {
    const message = msg("weak", "assistant", "preserved")
    await persistMessages("weak-session", [message])
    const spy = jest.spyOn(WeakRef.prototype, "deref").mockReturnValue(undefined)
    try {
      await persistMessages("weak-session", [message])
      await persistMessages("new-session", [msg("new", "assistant", "new")])
    } finally {
      spy.mockRestore()
    }
    expect((await listMessages("weak-session"))[0]?.parts).toEqual(message.parts)
  })

  it("clears after a pending checkpoint without resurrecting it", async () => {
    const checkpoint = persistMessages("clear-pending", [msg("reply", "assistant", "partial")])
    const cleared = clearMessages("clear-pending")
    await Promise.all([checkpoint, cleared])
    expect(await listMessages("clear-pending")).toEqual([])
  })

  it("truncates after a pending checkpoint without restoring its trailing rows", async () => {
    const checkpoint = persistMessages("truncate-pending", [
      msg("anchor", "user", "prompt"),
      msg("reply", "assistant", "partial"),
    ])
    const truncated = truncateThread("truncate-pending", "reply", {}, ["reply"])
    await Promise.all([checkpoint, truncated])
    expect((await listMessages("truncate-pending")).map((message) => message.id)).toEqual([
      "anchor",
    ])
  })

  it("coalesces pending checkpoints under backpressure without crossing a final-write barrier", async () => {
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    const normalize = jest.mocked(persistMessageSessionAssets)
    normalize.mockClear()
    normalize.mockImplementationOnce(async (_sessionId, message) => {
      entered()
      await gate
      return message
    })
    const first = persistMessages("pressure", [msg("reply", "assistant", "initial")])
    await started
    const pending = Array.from({ length: 1000 }, (_, index) =>
      persistStreamingMessages("pressure", [msg("reply", "assistant", `partial-${index}`)])
    )
    expect(new Set(pending).size).toBe(1)
    const final = persistMessages("pressure", [msg("reply", "assistant", "sealed")])
    const next = persistStreamingMessages("pressure", [msg("reply", "assistant", "next turn")])
    expect(next).not.toBe(pending[0])
    release()
    await Promise.all([first, ...pending, final, next])
    expect(normalize).toHaveBeenCalledTimes(4)
    expect(normalize.mock.calls.map((call) => call[1].parts[0])).toEqual([
      { type: "text", text: "initial" },
      { type: "text", text: "partial-999" },
      { type: "text", text: "sealed" },
      { type: "text", text: "next turn" },
    ])
    expect((await listMessages("pressure"))[0]?.parts).toEqual([
      { type: "text", text: "next turn" },
    ])
  })

  it("allows a later checkpoint to retry after a failed write", async () => {
    jest.mocked(persistMessageSessionAssets).mockRejectedValueOnce(new Error("quota exceeded"))
    const failed = persistMessages("retry", [msg("reply", "assistant", "partial")])
    const retry = persistMessages("retry", [msg("reply", "assistant", "recovered")])
    await expect(failed).rejects.toThrow("quota exceeded")
    await retry
    expect((await listMessages("retry"))[0]?.parts).toEqual([{ type: "text", text: "recovered" }])
  })

  it("orders a final write behind an in-flight checkpoint even when normalization stalls", async () => {
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    const normalize = jest.mocked(persistMessageSessionAssets)
    normalize.mockClear()
    normalize.mockImplementationOnce(async (_sessionId, message) => {
      entered()
      await gate
      return message
    })
    const checkpoint = persistMessages("ordered", [msg("reply", "assistant", "partial")])
    await started
    const final = persistMessages("ordered", [msg("reply", "assistant", "complete")])
    try {
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(normalize).toHaveBeenCalledTimes(1)
    } finally {
      release()
      await Promise.all([checkpoint, final])
    }
    expect((await listMessages("ordered"))[0]?.parts).toEqual([{ type: "text", text: "complete" }])
  })

  it("atomically claims message ownership across concurrent session deltas", async () => {
    const results = await Promise.allSettled([
      commitMessageDelta("owner-a", { upserts: [msg("collision", "assistant", "a")] }),
      commitMessageDelta("owner-b", { upserts: [msg("collision", "assistant", "b")] }),
    ])
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1)
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1)
  })

  it("preserves session-owned source files when clearing the transcript", async () => {
    await putSession("s-asset")
    await putSessionAsset({
      sessionId: "s-asset",
      assetId: "a1",
      filename: "notes.txt",
      mediaType: "text/plain",
      blob: new Blob(["source notes"]),
    })
    await persistMessages("s-asset", [msg("u1", "user", "read the attachment")])
    await clearMessages("s-asset")
    await persistMessages("s-asset", [])
    expect(await listMessages("s-asset")).toEqual([])
    expect(await getSessionAsset("s-asset", "a1")).toBeDefined()
  })
  it("keeps omitted history when committing a partial delta", async () => {
    await replaceSessionTranscript("s-delta", [
      msg("old", "user", "old"),
      msg("current", "assistant", "before"),
    ])

    await commitMessageDelta("s-delta", {
      upserts: [msg("current", "assistant", "after"), msg("new", "user", "new")],
    })

    const stored = await listMessages("s-delta")
    expect(stored.map((message) => message.id)).toEqual(["old", "current", "new"])
    expect((stored[1]?.parts[0] as { text?: string }).text).toBe("after")
  })

  it("deletes only explicit ids owned by the target session", async () => {
    await replaceSessionTranscript("s-delta", [msg("a", "user", "a"), msg("b", "assistant", "b")])
    await replaceSessionTranscript("other", [msg("foreign", "user", "foreign")])

    await commitMessageDelta("s-delta", { deleteIds: ["a", "foreign", "missing"] })

    expect((await listMessages("s-delta")).map((message) => message.id)).toEqual(["b"])
    expect((await listMessages("other")).map((message) => message.id)).toEqual(["foreign"])
  })

  it("rejects attempts to move an existing message across sessions", async () => {
    await replaceSessionTranscript("owner", [msg("shared", "user", "owner")])

    await expect(
      commitMessageDelta("other", { upserts: [msg("shared", "assistant", "other")] })
    ).rejects.toThrow("cannot move")
  })

  it("increments the session revision only when the persisted transcript changes", async () => {
    await putSession("s-revision")
    const first = msg("u1", "user", "hello")

    await persistMessages("s-revision", [first])
    expect((await getDb().sessions.get("s-revision"))?.transcriptRevision).toBe(1)

    await persistMessages("s-revision", [first])
    expect((await getDb().sessions.get("s-revision"))?.transcriptRevision).toBe(1)

    await persistMessages("s-revision", [msg("u1", "user", "edited")])
    expect((await getDb().sessions.get("s-revision"))?.transcriptRevision).toBe(2)
  })

  it("ingests image data URLs before persistence and records their references", async () => {
    await persistMessages("s-media", [
      {
        id: "image-message",
        role: "user",
        parts: [
          {
            type: "file",
            url: "data:image/png;base64,aGVsbG8=",
            mediaType: "image/png",
          },
        ],
      } as UIMessage,
    ])

    const stored = await getDb().messages.get("image-message")
    const url = (stored?.parts[0] as { url?: string } | undefined)?.url
    expect(isMediaRef(url)).toBe(true)
    expect(await listMessageMediaRefsForSession("s-media")).toEqual([
      {
        messageId: "image-message",
        sessionId: "s-media",
        hash: url!.slice("cognia-media:".length),
      },
    ])
  })

  it("updates the reference ledger when a persisted message changes media", async () => {
    const first = msg("media", "user", "first")
    first.parts = [
      { type: "file", url: "data:image/png;base64,YQ==", mediaType: "image/png" },
    ] as UIMessage["parts"]
    await persistMessages("s-media", [first])

    const second = msg("media", "user", "second")
    second.parts = [
      { type: "file", url: "data:image/png;base64,Yg==", mediaType: "image/png" },
    ] as UIMessage["parts"]
    await persistMessages("s-media", [second])

    const refs = await listMessageMediaRefsForSession("s-media")
    expect(refs).toHaveLength(1)
    expect(refs[0]?.hash).toBe(
      getDb().messages &&
        ((await getDb().messages.get("media"))?.parts[0] as { url: string }).url.slice(
          "cognia-media:".length
        )
    )
  })

  it("inserts a fresh batch and reads them back in order", async () => {
    await persistMessages("s1", [msg("a", "user", "hello"), msg("b", "assistant", "hi")])
    const list = await listMessages("s1")
    expect(list.map((m) => m.id)).toEqual(["a", "b"])
    expect(list[0].role).toBe("user")
  })

  it("hoists senderId/senderKind from metadata into top-level columns", async () => {
    await persistMessages("s1", [
      msg("x", "assistant", "hey", {
        senderId: "char_42",
        senderKind: "assistant",
        usage: { tokens: 5 },
      }),
    ])
    const stored = await getDb().messages.get("x")
    expect(stored?.senderId).toBe("char_42")
    expect(stored?.senderKind).toBe("assistant")
    // The hoisted keys are stripped from the persisted metadata.
    expect(stored?.metadata).toEqual({ usage: { tokens: 5 } })
    // listMessages reconstructs them onto metadata for the UI layer.
    const list = await listMessages("s1")
    const out = list[0] as UIMessage & { metadata?: Record<string, unknown> }
    expect(out.metadata?.senderId).toBe("char_42")
    expect(out.metadata?.senderKind).toBe("assistant")
  })

  it("surfaces the authoritative shared author in UI metadata", async () => {
    await getDb().messages.put({
      id: "shared-author",
      sessionId: "shared-session",
      role: "user",
      parts: [{ type: "text", text: "hello" }],
      createdAt: 1,
      collaboration: {
        author: { kind: "human", id: "usr_1", displayName: "Ada" },
        sourceEventId: "event",
        eventSequence: 1,
        version: 1,
      },
    })
    const messages = await listMessages("shared-session")
    expect(messages[0].metadata).toMatchObject({
      collaboration: { author: { id: "usr_1", displayName: "Ada" } },
    })
  })

  it("keeps the collaboration author on the column across a persist", async () => {
    // A room runner stamps `metadata.collaboration.author` on a user turn a
    // paired device wrote (ADR-0177). The hoist list strips that key before a
    // write, so unless the row builder puts it back on the column the author
    // is gone after the first persist and the speaker falls back to "You".
    const author = { kind: "human", id: "usr_2", displayName: "Grace", source: "device" }
    await persistMessages("s1", [
      msg("remote-turn", "user", "hello", { senderKind: "user", collaboration: { author } }),
    ])
    const stored = await getDb().messages.get("remote-turn")
    expect(stored?.collaboration).toEqual({ author })
    expect(stored?.metadata).toBeUndefined()
    const [listed] = await listMessages("s1")
    expect(listed.metadata).toMatchObject({ collaboration: { author } })
    // And again through the id-scoped writer.
    await commitMessageDelta("s1", {
      upserts: [msg("delta-turn", "user", "hi", { collaboration: { author } })],
    })
    expect((await getDb().messages.get("delta-turn"))?.collaboration).toEqual({ author })
  })

  it("does not invent a collaboration column from a malformed value", async () => {
    await persistMessages("s1", [msg("bad", "user", "x", { collaboration: "nope" })])
    expect((await getDb().messages.get("bad"))?.collaboration).toBeUndefined()
  })

  it("drops metadata when only routing keys were present", async () => {
    await persistMessages("s1", [
      msg("only-route", "assistant", "hi", { senderId: "c1", senderKind: "assistant" }),
    ])
    const stored = await getDb().messages.get("only-route")
    expect(stored?.metadata).toBeUndefined()
  })

  it("hydrates the createdAt column onto metadata for the UI layer", async () => {
    // The timeline minimap and the message action bar both read
    // `metadata.createdAt`; without this hoist they silently render no time
    // (timeline) or a bogus "now" (renderer fallback).
    await persistMessages("s1", [msg("t1", "user", "when?")])
    const stored = await getDb().messages.get("t1")
    const list = await listMessages("s1")
    const out = list[0] as UIMessage & { metadata?: Record<string, unknown> }
    expect(out.metadata?.createdAt).toBe(stored?.createdAt)
    expect(typeof out.metadata?.createdAt).toBe("number")
  })

  it("does not persist a hydrated createdAt back into the metadata blob", async () => {
    // Round-trip: listMessages hoists createdAt in, persistMessages must strip
    // it back out so the column stays the single source of truth.
    await persistMessages("s1", [msg("t2", "user", "hi", { usage: { tokens: 3 } })])
    const [loaded] = await listMessages("s1")
    await persistMessages("s1", [loaded])
    const stored = await getDb().messages.get("t2")
    expect(stored?.metadata).toEqual({ usage: { tokens: 3 } })
  })

  it("ignores invalid senderKind values", async () => {
    await persistMessages("s1", [msg("bad-kind", "assistant", "hey", { senderKind: "robot" })])
    const stored = await getDb().messages.get("bad-kind")
    expect(stored?.senderKind).toBeUndefined()
  })

  it("preserves createdAt on subsequent persists (no reordering churn)", async () => {
    await persistMessages("s1", [msg("a", "user", "1"), msg("b", "assistant", "2")])
    const first = await getDb().messages.get("a")
    await new Promise((r) => setTimeout(r, 5))
    await persistMessages("s1", [
      msg("a", "user", "1-edited"),
      msg("b", "assistant", "2"),
      msg("c", "user", "3"),
    ])
    const reloadedA = await getDb().messages.get("a")
    expect(reloadedA?.createdAt).toBe(first?.createdAt)
    // 'c' was new — gets a fresh timestamp at or after the persist call.
    const reloadedC = await getDb().messages.get("c")
    expect(reloadedC?.createdAt).toBeGreaterThanOrEqual(first!.createdAt)
  })

  it("deletes messages dropped from the incoming list", async () => {
    await persistMessages("s1", [msg("a", "user", "1"), msg("b", "assistant", "2")])
    await persistMessages("s1", [msg("a", "user", "1")])
    expect(await getDb().messages.get("b")).toBeUndefined()
  })

  it("empty incoming list with existing rows wipes the session", async () => {
    await persistMessages("s1", [msg("a", "user", "1")])
    await persistMessages("s1", [])
    expect((await listMessages("s1")).length).toBe(0)
  })

  it("empty incoming list with no existing rows is a no-op", async () => {
    await persistMessages("s1", [])
    expect((await listMessages("s1")).length).toBe(0)
  })

  it("auto-assigns ids when the caller omits them", async () => {
    const m: UIMessage = { role: "user", parts: [{ type: "text", text: "anon" }] } as UIMessage
    await persistMessages("s1", [m])
    const all = await getDb().messages.toArray()
    expect(all).toHaveLength(1)
    expect(all[0].id).toMatch(/^m_/)
  })

  it("updates only the trailing streaming row without scanning the session index", async () => {
    const first = msg("a", "assistant", "preface")
    const partial = msg("b", "assistant", "partial")
    await persistMessages("s-stream", [first, partial])
    const original = await getDb().messages.get("b")
    const whereSpy = jest.spyOn(getDb().messages, "where")

    await persistStreamingMessages("s-stream", [
      first,
      msg("b", "assistant", "partial response completed"),
    ])

    expect(whereSpy).not.toHaveBeenCalledWith("sessionId")
    whereSpy.mockRestore()
    const stored = await getDb().messages.get("b")
    expect(stored?.parts).toEqual([{ type: "text", text: "partial response completed" }])
    expect(stored?.createdAt).toBe(original?.createdAt)
    expect(await getDb().messages.get("a")).toBeDefined()
  }, 60_000)
})

it.each(["clear", "delete", "truncate"])(
  "removes operation receipt content with %s and preserves other sessions",
  async (kind) => {
    await persistMessages("receipt-session", [
      msg("receipt-user", "user", "Question"),
      msg("receipt-reply", "assistant", "Private answer"),
    ])
    const operation = (sessionId: string) => ({
      version: 1 as const,
      operationId: "operation",
      sessionId,
      requestFingerprint: "digest",
      result: {
        sessionId,
        messageId: "receipt-reply",
        text: "Private answer",
        status: "completed" as const,
      },
    })
    await getDb().sharedRunJournals.bulkPut([
      { id: "receipt", agentTurnOperation: operation("receipt-session") },
      { id: "other-receipt", agentTurnOperation: operation("other-session") },
    ])
    if (kind === "clear") await clearMessages("receipt-session")
    else if (kind === "delete") await deleteStoredMessage("receipt-reply")
    else await truncateThread("receipt-session", "receipt-reply", {}, ["receipt-reply"])
    expect((await getDb().sharedRunJournals.get("receipt"))?.agentTurnOperation).toEqual({
      version: 1,
      operationId: "operation",
      sessionId: "receipt-session",
      requestFingerprint: "digest",
      deleted: true,
    })
    expect(
      (await getDb().sharedRunJournals.get("other-receipt"))?.agentTurnOperation?.result?.text
    ).toBe("Private answer")
  }
)

describe("clearMessages", () => {
  it("resolves the committed clear and retires other siblings when one aside cannot close", async () => {
    await putSession("parent-close-failure")
    await getDb().sessions.bulkPut(
      ["broken-aside", "healthy-aside"].map((id) => ({
        id,
        title: id,
        kind: "resource-workbench" as const,
        surfaceBinding: { kind: "session" as const, sessionId: "parent-close-failure" },
        surfaceBindingKey: "session:parent-close-failure",
        sdkSessionId: `sdk-${id}`,
        createdAt: 1,
        updatedAt: 1,
      }))
    )
    await persistMessages("parent-close-failure", [msg("parent-row", "user", "Old parent")])
    const { subscribeChatLifecycleEvents } = await import("@/lib/chat/lifecycle-events")
    const receive = jest.fn()
    const release = subscribeChatLifecycleEvents(receive)
    const warn = jest.spyOn(loggers.store, "warn").mockImplementation(() => {})
    jest.mocked(revisionEvents.invalidateTranscriptRuntime).mockImplementation(async (id) => {
      if (id === "broken-aside") throw new Error("close failed")
    })
    try {
      await expect(clearMessages("parent-close-failure")).resolves.toBeUndefined()
      expect(await listMessages("parent-close-failure")).toEqual([])
      expect((await getDb().sessions.get("healthy-aside"))?.engineSession?.nativeId).toBeUndefined()
      expect(warn).toHaveBeenCalledWith("session aside context retirement failed after clear", {
        sessionId: "parent-close-failure",
        error: "Error: close failed",
      })
      expect(receive).toHaveBeenCalledWith({
        type: "session-cleared",
        sessionId: "parent-close-failure",
      })
    } finally {
      release()
      warn.mockRestore()
      jest.mocked(revisionEvents.invalidateTranscriptRuntime).mockResolvedValue(undefined)
    }
  })

  it("retires every bound aside's parent memory while keeping its own messages and other asides", async () => {
    await putSession("parent-clear")
    const aside = (id: string, parentId: string) => ({
      id,
      title: id,
      kind: "resource-workbench" as const,
      surfaceBinding: { kind: "session" as const, sessionId: parentId },
      surfaceBindingKey: `session:${parentId}`,
      sdkSessionId: `sdk-${id}`,
      asideContextCursor: {
        sdkSessionId: `sdk-${id}`,
        parentMessageId: "old-parent",
        tailFingerprint: "h",
      },
      createdAt: 1,
      updatedAt: 1,
    })
    await getDb().sessions.bulkPut([
      aside("aside-primary", "parent-clear"),
      aside("aside-extra", "parent-clear"),
      aside("aside-other", "other-parent"),
    ])
    await persistMessages("parent-clear", [msg("old-parent", "user", "Old main context")])
    await persistMessages("aside-primary", [msg("aside-own", "user", "Own aside question")])
    await persistMessages("aside-extra", [msg("extra-own", "assistant", "Own aside answer")])
    const own = await listMessages("aside-primary")
    const extraOwn = await listMessages("aside-extra")
    await clearMessages("parent-clear")
    expect(await listMessages("parent-clear")).toEqual([])
    for (const id of ["aside-primary", "aside-extra"]) {
      const row = await getDb().sessions.get(id)
      expect(row?.asideParentClearedAt).toEqual(expect.any(Number))
      expect(row?.engineSession?.nativeId).toBeUndefined()
      expect(row?.asideContextCursor).toBeUndefined()
      expect(revisionEvents.invalidateTranscriptRuntime).toHaveBeenCalledWith(id)
    }
    expect(await listMessages("aside-primary")).toEqual(own)
    expect(await listMessages("aside-extra")).toEqual(extraOwn)
    expect(await getDb().sessions.get("aside-other")).toEqual(aside("aside-other", "other-parent"))
  })

  it("drops every row in a session", async () => {
    await persistMessages("s1", [msg("a", "user", "1"), msg("b", "assistant", "2")])
    await persistMessages("s2", [msg("c", "user", "x")])
    await clearMessages("s1")
    expect(await listMessages("s1")).toHaveLength(0)
    expect(await listMessages("s2")).toHaveLength(1)
  })

  it("drops the session's media references and collects old orphans", async () => {
    await putMessageMedia({
      hash: "clear-me",
      mediaType: "image/png",
      width: 1,
      height: 1,
      blob: new Blob(["x"], { type: "image/png" }),
      byteSize: 1,
      createdAt: 0,
      lastUsedAt: 0,
    })
    // Storing the bytes claims them for a while; this image was stored long ago.
    await getDb().messageMedia.update("clear-me", { lastUsedAt: 0 })
    await getDb().messages.put({
      id: "media-row",
      sessionId: "s-clear-media",
      role: "user",
      parts: [{ type: "file", url: "cognia-media:clear-me", mediaType: "image/png" }],
      createdAt: 1,
    } as never)
    await getDb().messageMediaRefs.put({
      messageId: "media-row",
      sessionId: "s-clear-media",
      hash: "clear-me",
    })

    await clearMessages("s-clear-media")

    expect(await listMessageMediaRefsForSession("s-clear-media")).toEqual([])
    expect(await getDb().messageMedia.get("clear-me")).toBeUndefined()
  })
})

describe("deleteStoredMessage", () => {
  it("deletes only the requested row", async () => {
    await persistMessages("s1", [msg("a", "user", "1"), msg("b", "assistant", "2")])

    await deleteStoredMessage("a")

    expect((await listMessages("s1")).map((message) => message.id)).toEqual(["b"])
  })

  it("ignores an unknown message id", async () => {
    await expect(deleteStoredMessage("missing")).resolves.toBeNull()
  })
})

describe("deletions a paired client has to hear about", () => {
  const recorded = async () =>
    (await getDb().syncTombstones.where("table").equals("messages").toArray())
      .map((row) => row.id)
      .sort()

  it.each([
    ["deleteStoredMessage", ["b"], () => deleteStoredMessage("b")],
    ["clearMessages", ["a", "b", "c"], () => clearMessages("s-gone")],
    ["truncateThread", ["b", "c"], () => truncateThread("s-gone", "b", {}, ["b", "c"])],
    ["commitMessageDelta", ["c"], () => commitMessageDelta("s-gone", { deleteIds: ["c"] })],
    ["persistMessages", ["b", "c"], () => persistMessages("s-gone", [msg("a", "user", "1")])],
  ] as const)("%s records every message it removes", async (_name, removed, remove) => {
    await persistMessages("s-gone", [
      msg("a", "user", "1"),
      msg("b", "assistant", "2"),
      msg("c", "user", "3"),
    ])
    expect(await recorded()).toEqual([])
    await remove()
    expect(await recorded()).toEqual(removed)
  })

  it("keeps the message when the deletion cannot be recorded", async () => {
    await persistMessages("s-gone", [msg("a", "user", "1")])
    const refused = jest
      .spyOn(getDb().syncTombstones, "bulkPut")
      .mockImplementationOnce(() => Dexie.Promise.reject(new Error("quota")) as never)
    try {
      await expect(deleteStoredMessage("a")).rejects.toThrow("quota")
    } finally {
      refused.mockRestore()
    }
    expect((await listMessages("s-gone")).map((message) => message.id)).toEqual(["a"])
  })
})

describe("updateMessageMetadata", () => {
  it("merges a patch into one row's metadata without touching siblings", async () => {
    await persistMessages("s1", [msg("a", "user", "hi", { foo: 1 }), msg("b", "assistant", "yo")])
    await updateMessageMetadata("s1", "a", { minimapLabel: "Greeting" })
    const stored = await getDb().messages.get("a")
    expect(stored?.metadata).toEqual({ foo: 1, minimapLabel: "Greeting" })
    // Sibling untouched.
    expect(await getDb().messages.get("b")).toBeDefined()
  })

  it("does NOT delete a newer message that arrived after a stale snapshot", async () => {
    // The persist-race scenario: a background task captured [a] then writes a
    // label for it while turn [b] already landed. A whole-array persist would
    // bulkDelete b; the targeted update must not.
    await persistMessages("s1", [msg("a", "user", "first")])
    await persistMessages("s1", [msg("a", "user", "first"), msg("b", "user", "second")])
    await updateMessageMetadata("s1", "a", { minimapLabel: "L" })
    const ids = (await listMessages("s1")).map((m) => m.id)
    expect(ids).toEqual(["a", "b"])
  })

  it("ignores a message id from another session", async () => {
    await persistMessages("s1", [msg("a", "user", "1")])
    await persistMessages("s2", [msg("b", "user", "2")])
    await updateMessageMetadata("s1", "b", { minimapLabel: "x" })
    expect((await getDb().messages.get("b"))?.metadata).toBeUndefined()
  })

  it("strips derived routing keys from the patch", async () => {
    await persistMessages("s1", [msg("a", "user", "1")])
    await updateMessageMetadata("s1", "a", {
      minimapLabel: "L",
      senderId: "leak",
      sessionId: "leak",
    })
    expect(
      await getDb()
        .messages.get("a")
        .then((r) => r?.metadata)
    ).toEqual({ minimapLabel: "L" })
  })

  it("is a no-op for an unknown message id", async () => {
    await updateMessageMetadata("s1", "ghost", { minimapLabel: "x" })
    expect(await getDb().messages.get("ghost")).toBeUndefined()
  })
})

describe("setMessageReaction", () => {
  it("adds, counts, removes, and publishes a revision on each real change", async () => {
    await putSession("s1")
    await getDb().sessions.update("s1", { transcriptRevision: 0 } as never)
    await persistMessages("s1", [msg("a", "user", "hi", { foo: 1 })])
    const first = await setMessageReaction("s1", "a", { emoji: "👍", actorId: "local", add: true })
    expect(first).toEqual([{ emoji: "👍", actorIds: ["local"] }])
    const stored = await getDb().messages.get("a")
    expect(stored?.metadata).toEqual({ foo: 1, reactions: [{ emoji: "👍", actorIds: ["local"] }] })
    await setMessageReaction("s1", "a", { emoji: "👍", actorId: "telegram:9", add: true })
    const removed = await setMessageReaction("s1", "a", {
      emoji: "👍",
      actorId: "local",
      add: false,
    })
    expect(removed).toEqual([{ emoji: "👍", actorIds: ["telegram:9"] }])
    // The UI reads the hoisted metadata, so the reactions must survive a list.
    const [listed] = await listMessages("s1")
    expect(listed.metadata).toMatchObject({
      reactions: [{ emoji: "👍", actorIds: ["telegram:9"] }],
    })
  })

  it("is a no-op for a repeated add, a removal of nothing, and a foreign row", async () => {
    await persistMessages("s1", [msg("a", "user", "1")])
    await persistMessages("s2", [msg("b", "user", "2")])
    expect(await setMessageReaction("s1", "a", { emoji: "🎉", actorId: "x", add: false })).toEqual(
      []
    )
    expect((await getDb().messages.get("a"))?.metadata).toBeUndefined()
    await setMessageReaction("s1", "a", { emoji: "🎉", actorId: "x", add: true })
    const before = await getDb().messages.get("a")
    await setMessageReaction("s1", "a", { emoji: "🎉", actorId: "x", add: true })
    expect(await getDb().messages.get("a")).toEqual(before)
    expect(await setMessageReaction("s1", "b", { emoji: "🎉", actorId: "x", add: true })).toBeNull()
    expect((await getDb().messages.get("b"))?.metadata).toBeUndefined()
  })

  it("survives the next whole-list persist of the same messages", async () => {
    // The persist snapshot claims rows are unchanged unless invalidated; an
    // out-of-band reaction write that forgot to invalidate would be silently
    // undone by the next streamed persist of the identical list.
    const list = [msg("a", "user", "1")]
    await persistMessages("s1", list)
    await setMessageReaction("s1", "a", { emoji: "👀", actorId: "local", add: true })
    await persistMessages("s1", list)
    expect((await getDb().messages.get("a"))?.metadata?.reactions).toBeUndefined()
    // Rewriting from the hoisted list, the way the store does, keeps them.
    const hydrated = await listMessages("s1")
    await setMessageReaction("s1", "a", { emoji: "👀", actorId: "local", add: true })
    await persistMessages("s1", await listMessages("s1"))
    expect((await getDb().messages.get("a"))?.metadata?.reactions).toEqual([
      { emoji: "👀", actorIds: ["local"] },
    ])
    expect(hydrated).toHaveLength(1)
  })
})

describe("truncateThread", () => {
  const text = (value: string) => [{ type: "text" as const, text: value }]
  /** One question asked twice: u1 → a1, and its edit u2 → a2. */
  async function twoVersions() {
    await putSession("s1")
    await getDb().messages.bulkPut(
      [
        ["u1", "user", { branchGroupId: "g", branchIndex: 0 }],
        ["a1", "assistant", { branchOwnerId: "u1" }],
        ["u2", "user", { branchGroupId: "g", branchIndex: 1 }],
        ["a2", "assistant", { branchOwnerId: "u2" }],
      ].map(([id, role, metadata], at) => ({
        id,
        sessionId: "s1",
        role,
        metadata,
        parts: text(`text of ${id}`),
        createdAt: at + 1,
      })) as never
    )
    await getDb().sessions.update("s1", { activeBranchByGroup: { g: "u1" } })
  }
  const stored = async () => (await listMessages("s1")).map((message) => message.id)

  it("leaves the version that is not shown alone, and previews what is left", async () => {
    await twoVersions()
    await expect(readThreadTruncation("s1", "a1", { g: "u1" })).resolves.toMatchObject({
      ids: ["a1"],
    })
    await expect(truncateThread("s1", "a1", { g: "u1" }, ["a1"])).resolves.toEqual({
      status: "deleted",
      ids: ["a1"],
    })
    expect(await stored()).toEqual(["u1", "u2", "a2"])
    // The newest row stored is on the other version.
    expect(await getDb().sessions.get("s1")).toMatchObject({
      lastMessagePreview: "text of u1",
      lastMessageAt: 1,
    })
  })

  it("keeps an earlier message written in the same millisecond", async () => {
    await getDb().messages.bulkPut(
      ["a", "b", "c"].map((id) => ({
        id,
        sessionId: "s1",
        role: "user" as const,
        parts: text(id),
        createdAt: 5,
      }))
    )
    await truncateThread("s1", "b", {}, ["b", "c"])
    expect(await stored()).toEqual(["a"])
  })

  it("deletes nothing when a message arrived after the review", async () => {
    await persistMessages("s1", [msg("a", "user", "1"), msg("b", "assistant", "2")])
    const reviewed = (await readThreadTruncation("s1", "b", {}))!.ids
    await commitMessageDelta("s1", { upserts: [msg("late", "assistant", "3")] })
    await expect(truncateThread("s1", "b", {}, reviewed)).resolves.toMatchObject({
      status: "changed",
      plan: { ids: ["b", "late"] },
    })
    expect(await stored()).toEqual(["a", "b", "late"])
  })

  it("deletes nothing for a message the thread does not hold", async () => {
    await persistMessages("s1", [msg("a", "user", "1")])
    await persistMessages("s2", [msg("b", "user", "x")])
    await expect(truncateThread("s1", "gone", {}, ["gone"])).resolves.toEqual({ status: "missing" })
    await expect(truncateThread("s1", "b", {}, ["b"])).resolves.toEqual({ status: "missing" })
    expect(await stored()).toEqual(["a"])
  })

  it("takes a deleted version's own replies with it", async () => {
    await twoVersions()
    await expect(deleteStoredMessage("u2")).resolves.toEqual({ ids: ["u2", "a2"], adopt: [] })
    expect(await stored()).toEqual(["u1", "a1"])
  })

  it("keeps the replies of an only version in the thread", async () => {
    await twoVersions()
    await deleteStoredMessage("u2")
    await expect(deleteStoredMessage("u1")).resolves.toMatchObject({ adopt: [{ id: "a1" }] })
    expect((await getDb().messages.get("a1"))?.metadata).toEqual({})
  })
})

describe("deleteStoredMessages", () => {
  it("deletes only the named rows of the session", async () => {
    await persistMessages("s1", [msg("a", "user", "1"), msg("b", "assistant", "2")])
    await persistMessages("s2", [msg("x", "user", "1")])
    await expect(deleteStoredMessages("s1", ["b", "x", "gone"])).resolves.toEqual(["b"])
    expect((await listMessages("s1")).map((message) => message.id)).toEqual(["a"])
    expect(await listMessages("s2")).toHaveLength(1)
  })
})

describe("workspace (project) scoping", () => {
  it("stamps each message with the owning session's projectId", async () => {
    await getDb().sessions.put({
      id: "s-scoped",
      projectId: "proj-A",
      title: "a",
      updatedAt: 1,
      createdAt: 1,
    } as never)
    await persistMessages("s-scoped", [msg("m1", "user", "hi")])
    expect((await getDb().messages.get("m1"))?.projectId).toBe("proj-A")
  })
})

describe("last-message preview denormalization", () => {
  it.each(["older tail", "empty snapshot"])(
    "keeps the newest surviving inbound preview through a stale %s",
    async (snapshot) => {
      const sessionId = "preview-inbound"
      await putSession(sessionId)
      const db = getDb()
      const assistant = {
        id: "preview-old-answer",
        sessionId,
        role: "assistant" as const,
        parts: [{ type: "text" as const, text: "old answer" }],
        createdAt: 100,
      }
      await db.messages.bulkPut([
        assistant,
        {
          id: "preview-inbound",
          sessionId,
          role: "user",
          parts: [{ type: "text", text: "new inbound" }],
          metadata: { platformMessage: { platform: "onebot", messageId: "remote-preview" } },
          createdAt: 200,
        } as never,
      ])
      await db.sessions.update(sessionId, { lastMessagePreview: "new inbound", lastMessageAt: 200 })
      await persistMessages(sessionId, snapshot === "older tail" ? [rowToUIMessage(assistant)] : [])
      expect(await db.sessions.get(sessionId)).toMatchObject({
        lastMessagePreview: "new inbound",
        lastMessageAt: 200,
      })
      expect(await db.messages.get("preview-inbound")).toBeDefined()
    }
  )

  it("allows the preview to move back after explicit truncation removes the newer inbound", async () => {
    const sessionId = "preview-truncated"
    await putSession(sessionId)
    const db = getDb()
    const assistant = {
      id: "preview-anchor",
      sessionId,
      role: "assistant" as const,
      parts: [{ type: "text" as const, text: "surviving answer" }],
      createdAt: 100,
    }
    await db.messages.bulkPut([
      assistant,
      {
        id: "preview-removed-inbound",
        sessionId,
        role: "user",
        parts: [{ type: "text", text: "removed inbound" }],
        metadata: { platformMessage: { platform: "onebot", messageId: "remote-truncated" } },
        createdAt: 200,
      } as never,
    ])
    await db.sessions.update(sessionId, {
      lastMessagePreview: "removed inbound",
      lastMessageAt: 200,
    })
    await truncateThread(sessionId, "preview-removed-inbound", {}, ["preview-removed-inbound"])
    await persistMessages(sessionId, [rowToUIMessage(assistant)])
    expect(await db.messages.get("preview-removed-inbound")).toBeUndefined()
    expect(await db.sessions.get(sessionId)).toMatchObject({
      lastMessagePreview: "surviving answer",
      lastMessageAt: 100,
    })
  })

  it("writes a capped preview + timestamp onto the session row", async () => {
    await putSession("s-prev")
    await persistMessages("s-prev", [msg("a", "user", "hello world")])
    const row = await getDb().sessions.get("s-prev")
    expect(row?.lastMessagePreview).toBe("hello world")
    expect(typeof row?.lastMessageAt).toBe("number")
  })

  it("previews the typed text, not the context envelope in front of it", async () => {
    // The sidebar row shows what was said. The envelope opens the text, so the
    // capped preview would otherwise be the tag and framing line for every turn
    // that carried references — and could surface a snapshot in the list.
    const { text } = composeTurnText(
      "typed words",
      [{ kind: "references", text: "SECRET SNAPSHOT" }],
      { nonce: "abcdef0123" }
    )
    await putSession("s-prev")
    await persistMessages("s-prev", [msg("a", "user", text)])
    const row = await getDb().sessions.get("s-prev")
    expect(row?.lastMessagePreview).toBe("typed words")
    expect(row?.lastMessagePreview).not.toContain("SECRET SNAPSHOT")
    expect(row?.lastMessagePreview).not.toContain("cognia_context_")
  })

  it("updates the preview on a new message boundary but not on in-place growth", async () => {
    await putSession("s-prev")
    await persistMessages("s-prev", [msg("a", "user", "hello")])
    await persistMessages("s-prev", [msg("a", "user", "hello"), msg("b", "assistant", "wor")])
    const afterBoundary = await getDb().sessions.get("s-prev")
    expect(afterBoundary?.lastMessagePreview).toBe("wor")
    const atBoundary = afterBoundary?.lastMessageAt

    // Same last message id "b", grown text → boundary unchanged → preview frozen.
    await persistMessages("s-prev", [
      msg("a", "user", "hello"),
      msg("b", "assistant", "wor... a much longer streamed reply"),
    ])
    const afterGrowth = await getDb().sessions.get("s-prev")
    expect(afterGrowth?.lastMessagePreview).toBe("wor")
    expect(afterGrowth?.lastMessageAt).toBe(atBoundary)
  })

  it("skips denormalization when no session row exists", async () => {
    await persistMessages("s-orphan", [msg("a", "user", "hi")])
    expect(await getDb().sessions.get("s-orphan")).toBeUndefined()
  })
})

describe("thread handoff write guard", () => {
  it("does not persist transcript changes while the session is frozen", async () => {
    await getDb().sessions.put({
      id: "handoff-locked",
      projectId: "proj-A",
      title: "Frozen",
      handoffLock: { ticketId: "ticket-1", state: "frozen", at: 1 },
      updatedAt: 1,
      createdAt: 1,
    } as never)

    await expect(
      persistMessages("handoff-locked", [msg("blocked", "user", "must not persist")])
    ).rejects.toMatchObject({ code: "session_handoff_locked" })
    expect(await getDb().messages.where("sessionId").equals("handoff-locked").count()).toBe(0)
  })
})

describe("countMessages", () => {
  it("counts one session's messages without counting another's", async () => {
    await putSession("s-count-a")
    await putSession("s-count-b")
    await replaceSessionTranscript("s-count-a", [
      msg("s-count-a-1", "user", "a"),
      msg("s-count-a-2", "assistant", "b"),
      msg("s-count-a-3", "user", "c"),
    ])
    await replaceSessionTranscript("s-count-b", [msg("s-count-b-1", "user", "x")])
    expect(await countMessages("s-count-a")).toBe(3)
    expect(await countMessages("s-count-b")).toBe(1)
    expect(await countMessages("s-count-none")).toBe(0)
  })
})

describe("listColdHistory", () => {
  it("holds a single consistent snapshot while later writes change the prefix", async () => {
    const db = getDb()
    const sessionId = "concurrent-history"
    await db.messages.bulkPut(
      Array.from({ length: 1060 }, (_, i) => ({
        id: String(i),
        sessionId,
        role: "assistant" as const,
        createdAt: i,
        parts: [{ type: "text" as const, text: String(i) }],
      }))
    )
    let write: Promise<unknown> | undefined
    const messages = await listColdHistory(
      sessionId,
      {},
      () => {
        write = db.messages.delete("1")
      },
      () => true
    )
    await write
    expect(messages?.map((m) => m.id)).toEqual(Array.from({ length: 1060 }, (_, i) => String(i)))
    expect(await db.messages.get("1")).toBeUndefined()
    const short = jest.fn()
    expect(await listColdHistory("empty", {}, short, () => true)).toEqual([])
    expect(short).not.toHaveBeenCalled()
  })
  it("previews only what the version shown holds", async () => {
    await putSession("forked")
    const row = (id: string, createdAt: number, metadata?: Record<string, unknown>) => ({
      id,
      sessionId: "forked",
      role: id.startsWith("u") ? ("user" as const) : ("assistant" as const),
      parts: [{ type: "text" as const, text: id }],
      createdAt,
      ...(metadata ? { metadata } : {}),
    })
    await getDb().messages.bulkPut([
      row("u1", 1, { branchGroupId: "g", branchIndex: 0 }),
      row("u2", 2, { branchGroupId: "g", branchIndex: 1 }),
      // The versions are far above the rows a preview reads.
      ...Array.from({ length: 50 }, (_, i) => row(`a${i}`, i + 3, { branchOwnerId: "u1" })),
      row("other", 60, { branchOwnerId: "u2" }),
    ] as never)
    const previewed = async (picks: Record<string, string>) => {
      const preview = jest.fn()
      const history = await listColdHistory("forked", picks, preview, () => true)
      expect(history).toHaveLength(53)
      return (preview.mock.calls[0]?.[0] as UIMessage[] | undefined)?.map((message) => message.id)
    }
    expect((await previewed({ g: "u1" }))?.at(-1)).toBe("a49")
    expect(await previewed({ g: "u2" })).toEqual(["other"])
    // Nothing says which version is shown without reading what lies between.
    expect(await previewed({})).toBeUndefined()
  })

  it("reads the tail once, then bounded prefix pages without losing timestamp ties", async () => {
    const db = getDb()
    const sessionId = "paged"
    await db.messages.bulkPut(
      Array.from({ length: 1200 }, (_, i) => ({
        id: String(i).padStart(4, "0"),
        sessionId,
        role: "assistant" as const,
        createdAt: i < 40 ? i : 42,
        parts: [{ type: "text" as const, text: String(i) }],
      }))
    )
    const all = await listMessages(sessionId)
    let reads = 0
    const countRead = (row: Parameters<typeof rowToUIMessage>[0]) => {
      reads++
      return row
    }
    db.messages.hook("reading", countRead)
    try {
      const preview = jest.fn((tail: UIMessage[], total: number) => {
        expect(reads).toBe(HISTORY_PREVIEW_TAIL)
        expect(total).toBe(all.length)
        expect(tail).toEqual(all.slice(-HISTORY_PREVIEW_TAIL))
      })
      const pages: number[] = []
      const history = await listColdHistory(sessionId, {}, preview, () => {
        pages.push(reads)
        return true
      })
      expect(history).toEqual(all)
      expect(preview).toHaveBeenCalledTimes(1)
      expect(history?.at(-1)).toBe(preview.mock.calls[0][0].at(-1))
      expect(reads).toBe(all.length)
      expect(pages).toContain(HISTORY_PREVIEW_TAIL + 500)
      reads = 0
      const cancelled = await listColdHistory(
        sessionId,
        {},
        preview,
        () => reads <= HISTORY_PREVIEW_TAIL
      )
      expect(cancelled).toBeUndefined()
      expect(reads).toBe(HISTORY_PREVIEW_TAIL + 500)
    } finally {
      db.messages.hook("reading").unsubscribe(countRead)
    }
  })
})

describe("listRecentMessages", () => {
  // `@chat:` used to call `listMessages` and throw away all but the last 40 —
  // a read of every row of the session WITH its `parts`, where one tool result
  // can be tens of KB.
  // Message ids are the primary key, so they have to be unique ACROSS
  // sessions — reusing `m0` in two sessions moves the row rather than adding
  // one, which is how the leak test below silently emptied its own fixture.
  const id = (sessionId: string, i: number) => `${sessionId}-m${i}`

  async function seed(sessionId: string, count: number): Promise<void> {
    await putSession(sessionId)
    await replaceSessionTranscript(
      sessionId,
      Array.from({ length: count }, (_, i) =>
        msg(id(sessionId, i), i % 2 === 0 ? "user" : "assistant", `t${i}`)
      )
    )
  }

  it("matches the full-history suffix when a timestamp straddles the page boundary", async () => {
    await seed("tie", 4)
    await getDb().messages.where("sessionId").equals("tie").modify({ createdAt: 42 })
    expect(await listRecentMessages("tie", 3)).toEqual((await listMessages("tie")).slice(-3))
  })

  it("reads the reply id, timestamp and preview from the same row, even across ties and user sends", async () => {
    await seed("tie", 5)
    await seed("other", 4)
    await getDb().messages.where("sessionId").equals("tie").modify({ createdAt: 42 })
    expect(await getLatestReplyPreview("tie")).toEqual({ id: id("tie", 3), at: 42, text: "t3" })
    expect(await getLatestReplyPreview("empty")).toBeUndefined()
  })

  it("targets a pet delivery ahead of an older reply without previewing other system or user rows", async () => {
    const sessionId = "pet-unread"
    const source = { kind: "plugin", id: "news", name: "News" }
    await putSession(sessionId)
    await commitMessageDelta(sessionId, {
      upserts: [
        msg("a", "assistant", "old reply", { createdAt: 10 }),
        {
          id: "d",
          role: "system",
          parts: [{ type: "pet-delivery" } as never],
          metadata: {
            createdAt: 20,
            turnKey: "turn:d",
            petDelivery: { source, title: "News title", text: "News body" },
          },
        },
        msg("s", "system", "internal", { createdAt: 30, petDelivery: { text: "missing source" } }),
        msg("u", "user", "hidden trigger", { createdAt: 40 }),
      ],
    })
    expect(await getLatestReplyPreview(sessionId)).toEqual({ id: "d", at: 20, text: "News title" })
    await getDb().messages.update("d", {
      metadata: { petDelivery: { source, text: " News\n  " + "x".repeat(200) } },
    })
    expect(await getLatestReplyPreview(sessionId)).toEqual({
      id: "d",
      at: 20,
      text: "News " + "x".repeat(115),
    })
    await getDb().messages.update("a", { createdAt: 50 })
    expect(await getLatestReplyPreview(sessionId)).toEqual({ id: "a", at: 50, text: "old reply" })
  })

  it("returns the newest messages, still in ascending order", async () => {
    await seed("s-tail", 10)
    const tail = await listRecentMessages("s-tail", 3)
    expect(tail.map((m) => m.id)).toEqual([id("s-tail", 7), id("s-tail", 8), id("s-tail", 9)])
  })

  it("returns everything when the session is shorter than the limit", async () => {
    await seed("s-short", 2)
    expect((await listRecentMessages("s-short", 40)).map((m) => m.id)).toEqual([
      id("s-short", 0),
      id("s-short", 1),
    ])
  })

  it("returns nothing for a non-positive limit rather than reading the table", async () => {
    await seed("s-zero", 3)
    expect(await listRecentMessages("s-zero", 0)).toEqual([])
  })

  it("is empty for a session with no messages", async () => {
    await putSession("s-empty")
    expect(await listRecentMessages("s-empty", 5)).toEqual([])
  })

  it("hoists the same metadata listMessages does", async () => {
    await seed("s-meta", 3)
    const [first] = await listRecentMessages("s-meta", 1)
    const full = await listMessages("s-meta")
    expect(first).toEqual(full[full.length - 1])
    expect((first.metadata as { sessionId?: string }).sessionId).toBe("s-meta")
  })

  it("does not leak another session's messages", async () => {
    await seed("s-a", 3)
    await seed("s-b", 3)
    const tail = await listRecentMessages("s-a", 10)
    expect(tail).toHaveLength(3)
    expect(tail.every((m) => (m.metadata as { sessionId?: string }).sessionId === "s-a")).toBe(true)
  })
})

describe("deletion publishes what it removed, for the memory closure", () => {
  const revokeCitations = jest.mocked(memoryGovernance.revokeMemoryEvidenceForMessages)
  beforeEach(() => {
    revokeCitations.mockClear()
    jest.mocked(finishMemoryRevocation).mockClear()
  })

  it.each(["replace", "delta"] as const)(
    "rejects %s queued before reactivating the same database",
    async (operation) => {
      const sessionId = "queued-replace"
      await putSession(sessionId)
      await persistMessages(sessionId, [msg("keep", "user", "remain")])
      const { activateAccountDatabase, clearAccountDatabaseSelection } = await import("./schema")
      const action =
        operation === "replace"
          ? replaceSessionTranscript(sessionId, [], { deleteIds: ["keep"] })
          : commitMessageDelta(sessionId, { deleteIds: ["keep"] })
      activateAccountDatabase("queued-shift", "web-standalone")
      clearAccountDatabaseSelection()
      await expect(action).rejects.toThrow(/scope changed/i)
      expect(await getDb().messages.get("keep")).toMatchObject({ sessionId })
    }
  )

  it("keeps trailing streams from two activations in separate queues", async () => {
    const sessionId = "stream-activation"
    await putSession(sessionId)
    const { activateAccountDatabase, clearAccountDatabaseSelection } = await import("./schema")
    const first = persistStreamingMessages(sessionId, [msg("old", "assistant", "old")])
    const result = first.catch((error: unknown) => error)
    activateAccountDatabase("stream-shift", "web-standalone")
    clearAccountDatabaseSelection()
    const second = persistStreamingMessages(sessionId, [msg("new", "assistant", "new")])
    await second
    expect(await result).toBeInstanceOf(Error)
    expect(await getDb().messages.get("new")).toMatchObject({ sessionId })
    expect(await getDb().messages.get("old")).toBeUndefined()
  })

  it.each(["clear", "truncate", "delete"] as const)(
    "rejects %s queued under a previous activation of the same account",
    async (operation) => {
      const sessionId = "queued-mutation"
      await putSession(sessionId)
      await persistMessages(sessionId, [
        msg("anchor", "user", "first"),
        msg("keep-me", "assistant", "second"),
      ])
      const { activateAccountDatabase, clearAccountDatabaseSelection } = await import("./schema")
      const request = jest.fn(async (_key: string, run: () => Promise<void>) => {
        activateAccountDatabase("lock-switch", "web-standalone")
        clearAccountDatabaseSelection()
        return run()
      })
      const prior = Object.getOwnPropertyDescriptor(navigator, "locks")
      Object.defineProperty(navigator, "locks", { configurable: true, value: { request } })
      jest.mocked(revisionEvents.invalidateTranscriptRuntime).mockClear()
      try {
        const action =
          operation === "clear"
            ? clearMessages(sessionId)
            : operation === "truncate"
              ? truncateThread(sessionId, "keep-me", {}, ["keep-me"])
              : deleteStoredMessage("keep-me")
        await expect(action).rejects.toThrow(/scope changed/i)
        expect(request).toHaveBeenCalledTimes(1)
        expect(revisionEvents.invalidateTranscriptRuntime).not.toHaveBeenCalled()
        expect(await getDb().messages.get("keep-me")).toMatchObject({ sessionId })
      } finally {
        if (prior) Object.defineProperty(navigator, "locks", prior)
        else Reflect.deleteProperty(navigator, "locks")
      }
    }
  )

  it("does not revoke a message reassigned before the delete transaction", async () => {
    const sessionId = "first-session"
    await putSession(sessionId)
    await putSession("second-session")
    await persistMessages(sessionId, [msg("moved", "user", "preserved")])
    const db = getDb()
    jest.mocked(revisionEvents.invalidateTranscriptRuntime).mockImplementationOnce(async () => {
      await db.messages.update("moved", { sessionId: "second-session" })
    })
    await deleteStoredMessage("moved")
    expect(await db.messages.get("moved")).toMatchObject({ sessionId: "second-session" })
    expect(revokeCitations).not.toHaveBeenCalled()
    expect(await db.syncTombstones.get(["messages", "moved"])).toBeUndefined()
  })

  it.each(["replace", "delta"] as const)(
    "rolls back citation changes when %s fails after revocation",
    async (operation) => {
      const sessionId = "revocation-rollback"
      const messageId = "rejected-delete"
      const db = getDb()
      await putSession(sessionId)
      await persistMessages(sessionId, [msg(messageId, "user", "preserve")])
      const evidence = await memoryGovernance.createMemoryEvidence({
        kind: "message",
        sourceId: messageId,
        sessionId,
        messageId,
        contaminationState: "clean",
        reviewed: false,
      })
      const failure = new Error("transcript storage failed")
      const write = jest.spyOn(db.messages, "bulkDelete").mockRejectedValueOnce(failure)
      try {
        const action =
          operation === "replace"
            ? replaceSessionTranscript(sessionId, [], { deleteIds: [messageId] })
            : commitMessageDelta(sessionId, { deleteIds: [messageId] })
        await expect(action).rejects.toBe(failure)
        expect(write).toHaveBeenCalledTimes(1)
        expect(await db.messages.get(messageId)).toMatchObject({ sessionId })
        expect(await db.memoryEvidence.get(evidence.id)).toEqual(evidence)
        expect(await db.syncTombstones.get(["messages", messageId])).toBeUndefined()
        expect(finishMemoryRevocation).not.toHaveBeenCalled()
      } finally {
        write.mockRestore()
      }
    }
  )

  it.each(["replace", "delta"] as const)(
    "does not revoke the next account's matching message after an asynchronous handoff (%s)",
    async (operation) => {
      const sessionId = "message-switch"
      await putSession(sessionId)
      await persistMessages(sessionId, [msg("same-id", "user", "only in A")])
      const { activateAccountDatabase, clearAccountDatabaseSelection } = await import("./schema")
      const { AccountContentCipher, activateAccountContentCipher } =
        await import("@/lib/accounts/content-cipher")
      const { createMemoryEvidence } = await import("./memory-governance")
      const evidence = await createMemoryEvidence({
        id: "other-account-claim",
        kind: "message",
        messageId: "same-id",
        sessionId,
        sourceId: "same-id",
        contaminationState: "clean",
        reviewed: false,
      })
      const dbName = getDb().name
      const account = "claims-after-message-deletion"
      const real = jest.requireActual<
        typeof import("@/lib/memory/lifecycle/claim-deletion-closure")
      >("@/lib/memory/lifecycle/claim-deletion-closure")
      jest.mocked(finishMemoryRevocation).mockImplementationOnce(async (...args) => {
        activateAccountDatabase(account, "web-standalone")
        const next = getDb()
        activateAccountContentCipher(
          await AccountContentCipher.createForTesting(account, next.name)
        )
        await next.memoryEvidence.put(evidence)
        return real.finishMemoryRevocation(...args)
      })
      try {
        if (operation === "replace")
          await replaceSessionTranscript(sessionId, [], { deleteIds: ["same-id"] })
        else await commitMessageDelta(sessionId, { deleteIds: ["same-id"] })
        expect(finishMemoryRevocation).toHaveBeenCalledTimes(1)
        expect(await getDb().memoryEvidence.get(evidence.id)).toEqual(evidence)
      } finally {
        if (getDb().name !== dbName) await getDb().delete()
        clearAccountDatabaseSelection()
      }
      expect(await getDb().messages.get("same-id")).toBeUndefined()
      expect((await getDb().memoryEvidence.get(evidence.id))?.validationState).toBe("revoked")
    }
  )

  it("publishes the ids a truncate removed", async () => {
    // A claim must not go on citing a message that is gone.
    await putSession("s-trunc")
    await persistMessages("s-trunc", [
      msg("keep", "user", "first"),
      msg("cut1", "assistant", "second"),
      msg("cut2", "user", "third"),
    ])
    await truncateThread("s-trunc", "cut1", {}, ["cut1", "cut2"])
    expect(revokeCitations).toHaveBeenCalledTimes(1)
    expect(new Set(revokeCitations.mock.calls[0]![0])).toEqual(new Set(["cut1", "cut2"]))
  })

  it("publishes nothing when a truncate removed nothing", async () => {
    await putSession("s-trunc-noop")
    await persistMessages("s-trunc-noop", [msg("only", "user", "first")])
    await truncateThread("s-trunc-noop", "gone", {}, ["gone"])
    expect(revokeCitations).not.toHaveBeenCalled()
  })

  it("publishes the single id a message delete removed", async () => {
    await putSession("s-del")
    await persistMessages("s-del", [msg("gone", "user", "bye")])
    await deleteStoredMessage("gone")
    expect(revokeCitations).toHaveBeenCalledWith(["gone"], expect.any(Number), {
      db: getDb(),
      assertActive: expect.any(Function),
    })
  })

  it.each(["delete", "truncate"] as const)(
    "rolls back %s when citation storage fails",
    async (operation) => {
      const db = getDb()
      const sessionId = "atomic-delete"
      await putSession(sessionId)
      await persistMessages(sessionId, [
        msg("first", "user", "keep"),
        msg("tail", "assistant", "needs atomic delete"),
      ])
      const { createMemoryEvidence } = await import("./memory-governance")
      const evidence = await createMemoryEvidence({
        sessionId,
        messageId: "tail",
        kind: "message",
        sourceId: "tail",
        contaminationState: "clean",
        reviewed: false,
      })
      const remove = () =>
        operation === "delete"
          ? deleteStoredMessage("tail")
          : truncateThread(sessionId, "tail", {}, ["tail"])
      const failure = new Error("evidence update refused")
      const write = jest.spyOn(db.memoryEvidence, "bulkPut").mockRejectedValueOnce(failure)
      try {
        await expect(remove()).rejects.toBe(failure)
        expect(await db.messages.get("tail")).toMatchObject({ sessionId })
        expect(await db.memoryEvidence.get(evidence.id)).toEqual(evidence)
        expect(await db.syncTombstones.get(["messages", "tail"])).toBeUndefined()
      } finally {
        write.mockRestore()
      }
      await remove()
      expect(await db.messages.get("tail")).toBeUndefined()
      expect((await db.memoryEvidence.get(evidence.id))?.validationState).toBe("revoked")
      expect(await db.messages.get("first")).toMatchObject({ sessionId })
    }
  )

  it("rolls back a transcript clear when its turn evidence cannot be revoked", async () => {
    const sessionId = "s-clear-rollback"
    await putSession(sessionId)
    await persistMessages(sessionId, [msg("clear-me", "user", "preserve")])
    const { createMemoryEvidence } = await import("./memory-governance")
    const evidence = await createMemoryEvidence({
      sessionId,
      kind: "message",
      sourceId: "turn",
      contaminationState: "clean",
      reviewed: false,
    })
    const db = getDb()
    const failure = new Error("evidence write failed")
    const write = jest.spyOn(db.memoryEvidence, "bulkPut").mockRejectedValueOnce(failure)
    try {
      await expect(clearMessages(sessionId)).rejects.toBe(failure)
      expect(await db.messages.get("clear-me")).toMatchObject({ sessionId })
      expect(await db.memoryEvidence.get(evidence.id)).toEqual(evidence)
      expect(await db.syncTombstones.get(["messages", "clear-me"])).toBeUndefined()
    } finally {
      write.mockRestore()
    }
  })

  it("clears at the session level, so turn-level citations are reached too", async () => {
    await putSession("s-clear-claims")
    await persistMessages("s-clear-claims", [msg("a", "user", "hi")])
    const { createMemoryEvidence, enqueueMemoryJob } = await import("./memory-governance")
    const sessionId = "s-clear-claims"
    const evidence = await createMemoryEvidence({
      sessionId,
      kind: "message",
      sourceId: "turn",
      contaminationState: "clean",
      reviewed: false,
    })
    const job = await enqueueMemoryJob({
      dedupeKey: "turn-job",
      kind: "project-claim-revalidate",
      scope: "workspace",
      provenance: "system",
      sessionId,
      evidenceIds: [evidence.id],
    })
    await clearMessages(sessionId)
    expect(await getDb().memoryEvidence.get(evidence.id)).toMatchObject({
      validationState: "revoked",
    })
    expect(await getDb().memoryJobs.get(job.id)).toMatchObject({ status: "cancelled" })
    expect(revokeCitations).not.toHaveBeenCalled()
  })
})

describe("appendImageEditVersion", () => {
  const SESSION = "s-image-edit"

  async function seedImageMessage(
    parts: unknown[] = [{ type: "file", url: "cognia-media:origin", mediaType: "image/png" }]
  ): Promise<void> {
    await putSession(SESSION)
    await getDb().messages.put({
      id: "m-image",
      sessionId: SESSION,
      role: "assistant",
      parts,
      createdAt: 1,
    } as never)
    await getDb().messageMediaRefs.put({
      messageId: "m-image",
      sessionId: SESSION,
      hash: "origin",
    })
  }

  async function putEditedMedia(hash = "edited"): Promise<void> {
    await putMessageMedia({
      hash,
      mediaType: "image/webp",
      width: 4,
      height: 2,
      blob: new Blob(["edited"], { type: "image/webp" }),
      byteSize: 6,
      createdAt: 0,
      lastUsedAt: 0,
    })
  }

  function version(overrides: Partial<ImageEditVersionV1> = {}): ImageEditVersionV1 {
    return {
      schemaVersion: IMAGE_EDIT_SCHEMA_VERSION,
      lineageId: "cognia-media:origin",
      versionId: "iev_one",
      parentVersionId: null,
      operations: ["crop"],
      editedAt: 4242,
      ...overrides,
    }
  }

  const media = {
    ref: "cognia-media:edited",
    mediaType: "image/webp",
    width: 4,
    height: 2,
    byteSize: 6,
  }

  it("appends the result without touching the original part", async () => {
    await seedImageMessage()
    await putEditedMedia()

    const result = await appendImageEditVersion({
      sessionId: SESSION,
      messageId: "m-image",
      media,
      version: version(),
      filename: "cropped.webp",
    })

    expect(result.appended).toBe(true)
    const row = await getDb().messages.get("m-image")
    expect(row?.parts).toHaveLength(2)
    expect(row?.parts?.[0]).toEqual({
      type: "file",
      url: "cognia-media:origin",
      mediaType: "image/png",
    })
    expect(row?.parts?.[1]).toMatchObject({
      type: "file",
      url: "cognia-media:edited",
      mediaType: "image/webp",
      filename: "cropped.webp",
    })
    expect(readImageEditVersion(row?.parts?.[1])).toEqual(version())
  })

  it("rebuilds the media ref rows so the new blob is protected from collection", async () => {
    await seedImageMessage()
    await putEditedMedia()

    await appendImageEditVersion({
      sessionId: SESSION,
      messageId: "m-image",
      media,
      version: version(),
    })

    const refs = await listMessageMediaRefsForSession(SESSION)
    expect(refs.map((ref) => ref.hash).sort()).toEqual(["edited", "origin"])
  })

  it("bumps the transcript revision so other views refetch", async () => {
    await seedImageMessage()
    await putEditedMedia()
    const before = (await getDb().sessions.get(SESSION))?.transcriptRevision ?? 0

    await appendImageEditVersion({
      sessionId: SESSION,
      messageId: "m-image",
      media,
      version: version(),
    })

    expect((await getDb().sessions.get(SESSION))?.transcriptRevision).toBe(before + 1)
  })

  it("is idempotent on the version id, so a retried save adds one version", async () => {
    await seedImageMessage()
    await putEditedMedia()
    const input = {
      sessionId: SESSION,
      messageId: "m-image",
      media,
      version: version(),
    }

    const first = await appendImageEditVersion(input)
    const second = await appendImageEditVersion(input)

    expect(first.appended).toBe(true)
    expect(second.appended).toBe(false)
    expect((await getDb().messages.get("m-image"))?.parts).toHaveLength(2)
  })

  it("reads the message inside the transaction, keeping a concurrent write", async () => {
    // The workbench stays open across a model round trip. Anything the caller
    // held when it opened is stale by the time it saves.
    await seedImageMessage()
    await putEditedMedia()
    await getDb().messages.update("m-image", {
      parts: [
        { type: "file", url: "cognia-media:origin", mediaType: "image/png" },
        { type: "text", text: "arrived while the editor was open" },
      ],
    } as never)

    await appendImageEditVersion({
      sessionId: SESSION,
      messageId: "m-image",
      media,
      version: version(),
    })

    const parts = (await getDb().messages.get("m-image"))?.parts ?? []
    expect(parts).toHaveLength(3)
    expect(parts[1]).toMatchObject({ type: "text", text: "arrived while the editor was open" })
  })

  it("chains a second edit onto the first", async () => {
    await seedImageMessage()
    await putEditedMedia()
    await putEditedMedia("edited2")

    await appendImageEditVersion({
      sessionId: SESSION,
      messageId: "m-image",
      media,
      version: version(),
    })
    await appendImageEditVersion({
      sessionId: SESSION,
      messageId: "m-image",
      media: { ...media, ref: "cognia-media:edited2" },
      version: version({ versionId: "iev_two", parentVersionId: "iev_one" }),
    })

    const parts = (await getDb().messages.get("m-image"))?.parts ?? []
    expect(parts).toHaveLength(3)
    expect(readImageEditVersion(parts[2])?.parentVersionId).toBe("iev_one")
  })

  it("refuses a message that does not hold the lineage, and reclaims the media", async () => {
    await seedImageMessage([{ type: "text", text: "no images here" }])
    await putEditedMedia()
    // Past the claim that storing the bytes made, which another writer of the
    // same image may still be relying on.
    await getDb().messageMedia.update("edited", { lastUsedAt: 0 })

    await expect(
      appendImageEditVersion({
        sessionId: SESSION,
        messageId: "m-image",
        media,
        version: version(),
      })
    ).rejects.toMatchObject({ code: "lineage-missing" })

    // A refused append must not leave an unreferenced blob in the store.
    expect(await getDb().messageMedia.get("edited")).toBeUndefined()
  })

  it("refuses an unknown message", async () => {
    await putSession(SESSION)
    await putEditedMedia()
    await expect(
      appendImageEditVersion({
        sessionId: SESSION,
        messageId: "nope",
        media,
        version: version(),
      })
    ).rejects.toBeInstanceOf(ImageEditAppendError)
  })

  it("refuses a message that belongs to another session", async () => {
    await seedImageMessage()
    await putSession("s-other")
    await putEditedMedia()

    await expect(
      appendImageEditVersion({
        sessionId: "s-other",
        messageId: "m-image",
        media,
        version: version(),
      })
    ).rejects.toMatchObject({ code: "session-mismatch" })
  })

  it("refuses while the session is handoff-locked", async () => {
    await seedImageMessage()
    await putEditedMedia()
    await getDb().sessions.update(SESSION, {
      handoffLock: { ticketId: "t-1" },
    } as never)

    await expect(
      appendImageEditVersion({
        sessionId: SESSION,
        messageId: "m-image",
        media,
        version: version(),
      })
    ).rejects.toThrow()
  })
})

it("measures message reads and queued writes with only fixed operation names", async () => {
  const recorder = enableOperationRecording()
  const sessionId = "private-performance-session"
  try {
    await putSession(sessionId)
    await persistMessages(sessionId, [
      {
        id: "private-performance-message",
        role: "user",
        parts: [{ type: "text", text: "private performance contents" }],
      },
    ])
    expect(await listMessages(sessionId)).toHaveLength(1)
    expect(await listRecentMessages(sessionId, 1)).toHaveLength(1)
    const duplicate: UIMessage = { id: "private-duplicate", role: "user", parts: [] }
    await expect(
      commitMessageDelta(sessionId, { upserts: [duplicate, duplicate] })
    ).rejects.toThrow("duplicate upsert ids")
    const rows = recorder.getSnapshot().rows
    expect(rows.find((row) => row.name === "storage.messages.write")).toMatchObject({
      count: 2,
      errors: 1,
    })
    expect(rows.find((row) => row.name === "storage.messages.load")).toMatchObject({ count: 2 })
    expect(JSON.stringify(rows)).not.toContain("private-performance")
    expect(JSON.stringify(rows)).not.toContain("private performance contents")
  } finally {
    recorder.updateSettings({ enabled: false })
    recorder.clear()
  }
})

// Use the actual recorder/helper with a browser-capable memory store while
// keeping Dexie tests in their native Node environment.
let operationRecordingSpy: jest.SpyInstance | undefined
function enableOperationRecording() {
  const storage = new Map<string, string>()
  const recorder = createOperationPerformanceRecorder({
    isBrowser: () => true,
    storage: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => {
        storage.set(key, value)
      },
    },
  })
  recorder.updateSettings({ enabled: true })
  operationRecordingSpy = jest
    .spyOn(getOperationPerformanceRecorder(), "begin")
    .mockImplementation(recorder.begin)
  return recorder
}
afterEach(() => {
  operationRecordingSpy?.mockRestore()
  operationRecordingSpy = undefined
})

describe("stampSessionLastMessage", () => {
  // Connector writes (inbound, manual replies, imports, platform edits) bypass
  // `persistMessages`; the Inbox list reads this denormalized pair instead of
  // one message query per conversation, so they stamp it explicitly.
  it("writes the preview for a newer message", async () => {
    await putSession("s-stamp")
    await stampSessionLastMessage("s-stamp", {
      parts: [{ type: "text", text: "  inbound   hello " }],
      createdAt: 50,
    })
    const row = await getDb().sessions.get("s-stamp")
    expect(row?.lastMessagePreview).toBe("inbound hello")
    expect(row?.lastMessageAt).toBe(50)
  })

  it("rewrites the preview for the same message (an edit of the newest)", async () => {
    await putSession("s-stamp")
    await stampSessionLastMessage("s-stamp", {
      parts: [{ type: "text", text: "a" }],
      createdAt: 50,
    })
    await stampSessionLastMessage("s-stamp", {
      parts: [{ type: "text", text: "b" }],
      createdAt: 50,
    })
    expect((await getDb().sessions.get("s-stamp"))?.lastMessagePreview).toBe("b")
  })

  it("never moves the preview backwards", async () => {
    await putSession("s-stamp")
    await stampSessionLastMessage("s-stamp", {
      parts: [{ type: "text", text: "new" }],
      createdAt: 90,
    })
    await stampSessionLastMessage("s-stamp", {
      parts: [{ type: "text", text: "late old" }],
      createdAt: 10,
    })
    const row = await getDb().sessions.get("s-stamp")
    expect(row?.lastMessagePreview).toBe("new")
    expect(row?.lastMessageAt).toBe(90)
  })

  it("is a no-op without a session row", async () => {
    // A bystander row proves the stamp is keyed to the named session, not a
    // write that happens to land somewhere else when its target is missing.
    await putSession("s-other")
    const before = await getDb().sessions.get("s-other")
    const update = jest.spyOn(getDb().sessions, "update")
    try {
      await expect(
        stampSessionLastMessage("s-missing", { parts: [{ type: "text", text: "x" }], createdAt: 1 })
      ).resolves.toBeUndefined()
      expect(update).not.toHaveBeenCalled()
    } finally {
      update.mockRestore()
    }
    expect(await getDb().sessions.get("s-missing")).toBeUndefined()
    expect(await getDb().sessions.get("s-other")).toEqual(before)
  })

  it("swallows a failed session write: the message already committed", async () => {
    await putSession("s-stamp")
    await stampSessionLastMessage("s-stamp", {
      parts: [{ type: "text", text: "kept" }],
      createdAt: 5,
    })
    const update = jest
      .spyOn(getDb().sessions, "update")
      .mockRejectedValueOnce(new Error("QuotaExceededError"))
    try {
      // Best-effort decoration: callers await it right after their own write
      // and must never see that write reported as failed.
      await expect(
        stampSessionLastMessage("s-stamp", {
          parts: [{ type: "text", text: "lost" }],
          createdAt: 9,
        })
      ).resolves.toBeUndefined()
      expect(update).toHaveBeenCalledTimes(1)
    } finally {
      update.mockRestore()
    }
    const row = await getDb().sessions.get("s-stamp")
    expect(row?.lastMessagePreview).toBe("kept")
    expect(row?.lastMessageAt).toBe(5)
  })

  it("swallows an unavailable database", async () => {
    const mockDb = jest.mocked(getDb)
    mockDb.mockImplementationOnce(() => {
      throw new Error("DatabaseClosedError")
    })
    await expect(
      stampSessionLastMessage("s-stamp", { parts: [{ type: "text", text: "x" }], createdAt: 1 })
    ).resolves.toBeUndefined()
  })
})

it("publishes only actual committed message deletions and explicit session clears", async () => {
  const { subscribeChatLifecycleEvents } = await import("@/lib/chat/lifecycle-events")
  const receive = jest.fn()
  const stop = subscribeChatLifecycleEvents(receive)
  try {
    await persistMessages("s1", [msg("hook-a", "user", "1"), msg("hook-b", "assistant", "2")])
    await deleteStoredMessage("missing")
    expect(receive).not.toHaveBeenCalled()
    await commitMessageDelta("s1", { deleteIds: ["hook-a", "missing"] })
    expect(receive).toHaveBeenCalledWith({
      type: "message-deleted",
      sessionId: "s1",
      messageId: "hook-a",
    })
    await deleteStoredMessage("hook-b")
    expect(receive).toHaveBeenCalledWith({
      type: "message-deleted",
      sessionId: "s1",
      messageId: "hook-b",
    })
    await clearMessages("s1")
    expect(receive).toHaveBeenCalledWith({ type: "session-cleared", sessionId: "s1" })
    expect(receive).toHaveBeenCalledTimes(3)
  } finally {
    stop()
  }
})

it("retains personal marks and the marking version across stale full, delta and streaming metadata", async () => {
  await getDb().sessions.put({
    id: "marked-session",
    title: "Bound",
    createdAt: 1,
    updatedAt: 1,
    platformBinding: {
      platform: "lark",
      adapterId: "a",
      conversationKey: "c",
      conversationRef: { platform: "lark", adapterId: "a" },
    },
  })
  const personalMarks = [{ person: { kind: "local-person" }, source: "google-docs", markedAt: 4 }]
  const message: UIMessage = {
    id: "marked-stale",
    role: "assistant",
    parts: [{ type: "text", text: "private" }],
    metadata: { personalMarks, personalMarkVersion: 1 },
  }
  await commitMessageDelta("marked-session", { upserts: [message] })
  const stale = { ...message, metadata: { note: "stale" } }
  await persistMessages("marked-session", [stale])
  await commitMessageDelta("marked-session", { upserts: [{ ...stale }] })
  await persistStreamingMessages("marked-session", [{ ...stale }])
  expect((await getDb().messages.get(message.id))?.metadata).toMatchObject({
    personalMarks,
    personalMarkVersion: 1,
    note: "stale",
  })
})

it.each([undefined, { note: "legacy" }])(
  "does not let full/delta/streaming writes promote a legacy row (%j)",
  async (metadata) => {
    const db = getDb()
    const row = {
      id: "legacy-version",
      sessionId: "legacy-version-session",
      role: "assistant" as const,
      parts: [{ type: "text" as const, text: "old" }],
      createdAt: 1,
      metadata,
    }
    await db.messages.put(row)
    for (const persist of [
      persistMessages,
      async (id: string, messages: UIMessage[]) => commitMessageDelta(id, { upserts: messages }),
      persistStreamingMessages,
    ]) {
      const incoming: UIMessage = {
        id: row.id,
        role: "assistant",
        parts: [{ type: "text", text: "edited" }],
        metadata: { personalMarkVersion: 1 },
      }
      await persist(row.sessionId, [incoming])
      expect((await db.messages.get(row.id))?.metadata ?? {}).not.toHaveProperty(
        "personalMarkVersion"
      )
    }
  }
)
it.each([
  persistMessages,
  async (id: string, messages: UIMessage[]) => commitMessageDelta(id, { upserts: messages }),
])("versions new bound rows using the Host rule", async (persist) => {
  const db = getDb()
  await db.sessions.put({
    id: "new-bound",
    title: "Bound",
    createdAt: 1,
    updatedAt: 1,
    platformBinding: {
      platform: "lark",
      adapterId: "a",
      conversationKey: "c",
      conversationRef: { platform: "lark", adapterId: "a" },
    },
  })
  await persist("new-bound", [msg("new-bound-row", "assistant", "new")])
  expect((await db.messages.get("new-bound-row"))?.metadata?.personalMarkVersion).toBe(1)
})

it("scrubs deleted memory citation titles and excerpts from stored assistant sources while keeping web sources", async () => {
  const db = getDb()
  await db.sessions.put({
    id: "scrub-sess",
    title: "Scrub",
    createdAt: 1,
    updatedAt: 1,
  })
  await db.messages.put({
    id: "reply-with-sources",
    sessionId: "scrub-sess",
    role: "assistant",
    createdAt: 2,
    parts: [
      { type: "text", text: "Answer" },
      {
        type: "sources",
        sources: [
          {
            id: "memory-mem-del",
            title: "Secret memory title",
            snippet: "Secret memory excerpt",
            origin: "memory",
            memoryRef: "mem-del",
          },
          {
            id: "s-web",
            title: "Public web page",
            url: "https://example.com",
            origin: "cognia-web",
          },
        ],
      },
    ],
  } as never)

  await expect(scrubDeletedMemorySourcesFromMessages(["mem-del"])).resolves.toBe(1)
  const scrubbed = await db.messages.get("reply-with-sources")
  expect(JSON.stringify(scrubbed?.parts)).not.toContain("Secret memory")
  expect(scrubbed?.parts[1]).toEqual({
    type: "sources",
    sources: [
      {
        id: "memory-mem-del",
        title: "",
        origin: "memory",
        memoryRef: "mem-del",
      },
      {
        id: "s-web",
        title: "Public web page",
        url: "https://example.com",
        origin: "cognia-web",
      },
    ],
  })
})

describe("repairEndedTurnToolParts (F32)", () => {
  it("never overwrites a concurrently settled tool result and never resurrects a deleted message", async () => {
    const db = getDb()
    await putSession("s-f32")
    await db.messages.bulkPut([
      {
        id: "u1",
        sessionId: "s-f32",
        role: "user",
        parts: [{ type: "text", text: "first" }],
        createdAt: 1,
      },
      {
        id: "a1",
        sessionId: "s-f32",
        role: "assistant",
        parts: [{ type: "tool-Bash", toolCallId: "t1", state: "input-available", input: {} }],
        createdAt: 2,
      },
      {
        id: "a-del",
        sessionId: "s-f32",
        role: "assistant",
        parts: [{ type: "tool-Bash", toolCallId: "t2", state: "input-available", input: {} }],
        createdAt: 3,
      },
      {
        id: "u2",
        sessionId: "s-f32",
        role: "user",
        parts: [{ type: "text", text: "second" }],
        createdAt: 4,
      },
    ] as never[])

    // Simulate concurrent completion of a1's tool call and deletion of a-del before repair runs.
    await db.messages.update("a1", {
      parts: [
        { type: "tool-Bash", toolCallId: "t1", state: "output-available", input: {}, output: "ok" },
      ],
    } as never)
    await db.messages.delete("a-del")

    const repairedCount = await repairEndedTurnToolParts("s-f32", ["a1", "a-del"])
    expect(repairedCount).toBe(0)
    expect((await db.messages.get("a1"))?.parts[0]).toMatchObject({
      state: "output-available",
      output: "ok",
    })
    expect(await db.messages.get("a-del")).toBeUndefined()
  })
})

describe("reconciling a remote answer against a paged transcript", () => {
  const completed = { runId: "recover-a", state: "completed", finalResponse: "complete" }
  async function seedRecovery(sessionId: string, windowSize: number, partial = false) {
    const { useChatStore } = await import("@/stores/chat")
    const { withTurnAdmission } = await import("@/lib/chat/turn-admission")
    const recovery = await import("@/lib/ai/agent/external/runtimes/remote/remote-run-client")
    await putSession(sessionId)
    const rows = [
      msg("first", "user", "history"),
      msg("answer", "assistant", "old"),
      withTurnAdmission(msg("ask", "user", "new"), {
        state: "outcome_unknown",
        runId: completed.runId,
        at: 1,
      }),
      ...(partial ? [msg("partial", "assistant", "com")] : []),
    ]
    await persistMessages(sessionId, rows)
    invalidatePersistSnapshot(sessionId)
    useChatStore.getState().replaceSessionMessages(sessionId, rows.slice(rows.length - windowSize))
    return { ...recovery, useChatStore }
  }

  it.each([0, 1, 3])("retains unloaded messages with %i rows in memory", async (count) => {
    const id = "recover-" + count
    const { applyRecoveredRemoteRunOutcome } = await seedRecovery(id, count)
    expect(await applyRecoveredRemoteRunOutcome(id, completed)).toBe(true)
    const saved = await listMessages(id)
    expect(saved.map((m) => m.id)).toEqual([
      "first",
      "answer",
      "ask",
      "assistant-recovered-recover-a",
    ])
    expect(saved[2].metadata).not.toHaveProperty("turnAdmission")
  })
  it("replaces partial text for this run and leaves unrelated replies alone", async () => {
    const id = "recover-partial"
    const { applyRecoveredRemoteRunOutcome } = await seedRecovery(id, 2, true)
    expect(await applyRecoveredRemoteRunOutcome(id, completed)).toBe(true)
    const saved = await listMessages(id)
    expect(saved.map((m) => m.id)).toEqual(["first", "answer", "ask", "partial"])
    expect(saved[3].parts).toEqual([expect.objectContaining({ text: "complete" })])
  })
  it("closes an unanswered Host question from storage even when the in-memory registry is empty", async () => {
    const id = "recover-form"
    const { applyRecoveredRemoteRunOutcome } = await seedRecovery(id, 0, true)
    const card = {
      type: "data-async-questions" as const,
      data: { requestId: "chat-1", responseRequestId: "wire-1", answers: { os: "Mac" } },
    }
    await commitMessageDelta(id, { upserts: [{ id: "partial", role: "assistant", parts: [card] }] })
    expect(await applyRecoveredRemoteRunOutcome(id, completed)).toBe(true)
    expect((await listMessages(id))[3].parts[0]).toMatchObject({
      data: { answers: { os: "Mac" }, closed: true },
    })
  })
  it.each([
    ["completed", "external_agent_response_too_large"],
    ["unknown", "external_agent_run_interrupted"],
  ])("keeps the local reply and explains incomplete Host state %s", async (state, detail) => {
    const id = "recover-incomplete-" + state
    const { applyRecoveredRemoteRunOutcome, useChatStore } = await seedRecovery(id, 2, true)
    expect(
      await applyRecoveredRemoteRunOutcome(id, {
        ...completed,
        state,
        finalResponse: "clipped",
        finalResponseTruncated: state === "completed",
        error: state === "unknown" ? detail : undefined,
      })
    ).toBe(true)
    const saved = await listMessages(id)
    expect(saved[3].parts[0]).toMatchObject({ text: "com" })
    const marker = { turnAdmission: { state: "outcome_unknown", detail, runId: "recover-a" } }
    expect(saved[2].metadata).toMatchObject(marker)
    expect(useChatStore.getState().sessions[id].messages[0].metadata).toMatchObject(marker)
  })
  it("never inserts a late reply past a newer user turn", async () => {
    const id = "recover-newer"
    const { applyRecoveredRemoteRunOutcome, recordPendingRemoteRun, clearPendingRemoteRun } =
      await seedRecovery(id, 1)
    recordPendingRemoteRun({
      chatSessionId: id,
      runId: completed.runId,
      agentId: "a",
      startedAt: 1,
      userMessageId: "ask",
      assistantMessageId: "new-answer",
      origin: { kind: "local" },
      stamp: { configId: "a", revision: "r1", lifecycleGeneration: 1 },
    })
    await commitMessageDelta(id, { upserts: [msg("next", "user", "B")] })
    try {
      await expect(applyRecoveredRemoteRunOutcome(id, completed)).rejects.toThrow("newer turn")
      expect((await listMessages(id)).map((m) => m.id)).toEqual(["first", "answer", "ask", "next"])
    } finally {
      clearPendingRemoteRun(id, completed.runId)
    }
  })
  it("does not attach an unrelated answer to the current question", async () => {
    const id = "recover-stale"
    const { applyRecoveredRemoteRunOutcome, useChatStore } = await seedRecovery(id, 1)
    expect(await applyRecoveredRemoteRunOutcome(id, { ...completed, runId: "old-run" })).toBe(false)
    expect(useChatStore.getState().sessions[id].messages.map((m) => m.id)).toEqual(["ask"])
    expect(await countMessages(id)).toBe(3)
  })
  it("retains the unresolved state on persistence failure", async () => {
    const id = "recover-quota"
    const { applyRecoveredRemoteRunOutcome, useChatStore } = await seedRecovery(id, 1)
    jest.mocked(persistMessageSessionAssets).mockRejectedValueOnce(new Error("quota exceeded"))
    await expect(applyRecoveredRemoteRunOutcome(id, completed)).rejects.toThrow("quota exceeded")
    expect(useChatStore.getState().sessions[id].messages).toHaveLength(1)
    expect(await countMessages(id)).toBe(3)
  })
})
