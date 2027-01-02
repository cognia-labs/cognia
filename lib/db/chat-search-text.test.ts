// Coverage for the chat-history search-text store: idempotent projection writes,
// the delete paths that keep stale hits from surviving, and the descending lazy
// backfill's watermark. Uses fake-indexeddb so the real Dexie query path runs.

import type { StoredMessage } from "@cognia/agent-config-types"
import {
  BACKFILL_BATCH_SIZE,
  DEFAULT_CHAT_SEARCH_STATE,
  backfillChatSearchTextStep,
  clearSearchProjections,
  countChatSearchText,
  deleteChatSearchTextForMessages,
  deleteChatSearchTextForSession,
  getChatSearchState,
  getLastIndexDrainAt,
  listSessionIdsUpdatedSince,
  loadNewestChatSearchText,
  mentionAwareSearchText,
  projectMessageToSearchRow,
  putChatSearchText,
  reprojectMessages,
  reprojectSession,
  readSessionChatSearchText,
  removeMessageProjections,
  removeSessionProjections,
  scanOlderChatSearchText,
  setChatSearchState,
  type ChatSearchTextRow,
} from "./chat-search-text"
import { getChatResultIndexState, searchChatResultPage } from "./chat-result-index"
import { getMentionLinkState, listMentionLinksFor } from "./mention-links"
import {
  activateAccountDatabase,
  activeDatabaseName,
  clearAccountDatabaseSelection,
  getDb,
} from "./schema"
import {
  AccountContentCipher,
  activateAccountContentCipher,
  lockAccountContentCipher,
} from "@/lib/accounts/content-cipher"
import { createRecreatedDbTestFixture } from "./test-fixture"
import { __resetSearchIndexerForTesting, drainSearchIndex } from "@/lib/chat/search/indexer"
import { invalidateResidentCorpus, searchChatHistory } from "@/lib/chat/search/engine"
import { purgeRevokedSharedSession } from "@/lib/collab/shared-chat-sync"
import {
  clearMessages,
  commitMessageDelta,
  deleteStoredMessage,
  refreshDeletedMessageProjections,
  replaceSessionTranscript,
  truncateThread,
} from "./messages"
import { deleteProjectCascade } from "./project-scope"
import { clearResourceWorkbenchSession } from "./resource-workbench-sessions"
import { bulkDeleteSessions } from "./sessions"
import { sweepExpiredThreadHandoffTickets } from "./thread-handoff-tickets"

async function loadNewestChatResults(limit: number) {
  return (await searchChatResultPage({ limit })).rows
}

// A cold open of the full schema chain crosses Jest's default 5s hook timeout
// under coverage instrumentation. Mirrors the repo pattern for high-version
// tables.
jest.setTimeout(30_000)

const dbFixture = createRecreatedDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

function message(over: Partial<StoredMessage> = {}): StoredMessage {
  return {
    id: over.id ?? "m1",
    sessionId: over.sessionId ?? "s1",
    role: over.role ?? "user",
    parts: over.parts ?? [{ type: "text", text: "hello world" }],
    createdAt: over.createdAt ?? 1_000,
    ...(over.projectId !== undefined ? { projectId: over.projectId } : {}),
    // Carried explicitly: the search projection reads `metadata.mentions` for
    // the citations that leave no token in `parts`.
    ...(over.metadata !== undefined ? { metadata: over.metadata } : {}),
  } as StoredMessage
}

function row(over: Partial<ChatSearchTextRow> = {}): ChatSearchTextRow {
  return {
    messageId: over.messageId ?? "m1",
    sessionId: over.sessionId ?? "s1",
    projectId: over.projectId ?? "p1",
    role: over.role ?? "user",
    createdAt: over.createdAt ?? 1_000,
    text: over.text ?? "hello world",
  }
}

async function seedMessages(messages: StoredMessage[]): Promise<void> {
  await getDb().messages.bulkAdd(messages)
}

describe("mentionAwareSearchText", () => {
  it("accepts a live message projection without a stored timestamp or project", () => {
    expect(
      mentionAwareSearchText({
        parts: [],
        metadata: { mentions: [{ kind: "doc", id: "lark:d1", label: "Release plan" }] },
      })
    ).toBe("Release plan lark:d1")
  })

  // Half of what an `@` pick cites is not in the message body at all: staging a
  // memory, an issue or a Feishu document leaves NO token behind, so searching
  // for what you attached used to find nothing. `metadata.mentions` is the only
  // record of those, and this is the read that makes them findable.
  it("returns the plain body when nothing was cited", () => {
    expect(mentionAwareSearchText(message())).toBe("hello world")
  })

  it("folds in the label and the token of each citation", () => {
    const text = mentionAwareSearchText(
      message({
        metadata: {
          mentions: [
            { kind: "entity", id: "issue:i1", label: "Fix the broker race", raw: "@issue:i1" },
          ],
        },
      })
    )
    expect(text).toContain("hello world")
    expect(text).toContain("Fix the broker race")
    expect(text).toContain("@issue:i1")
  })

  it("makes a citation findable even when the body is empty", () => {
    const text = mentionAwareSearchText(
      message({
        parts: [],
        metadata: { mentions: [{ kind: "doc", id: "lark:d1", label: "Release plan" }] },
      } as Partial<StoredMessage>)
    )
    expect(text).toContain("Release plan")
  })

  it("falls back to the id when a citation carries no raw token", () => {
    const text = mentionAwareSearchText(
      message({ metadata: { mentions: [{ kind: "file", id: "src/app.ts" }] } })
    )
    expect(text).toContain("src/app.ts")
  })

  it("ignores malformed entries rather than indexing junk", () => {
    const text = mentionAwareSearchText(
      message({ metadata: { mentions: [{ kind: "nope", id: "x" }, "garbage"] } })
    )
    expect(text).toBe("hello world")
  })
})

describe("projectMessageToSearchRow", () => {
  it("carries citations into the stored row", () => {
    const row = projectMessageToSearchRow(
      message({
        metadata: { mentions: [{ kind: "entity", id: "memory:m1", label: "Prefers pnpm" }] },
      })
    )
    expect(row?.text).toContain("Prefers pnpm")
  })

  it("projects a message into a lean row", () => {
    expect(
      projectMessageToSearchRow(
        message({ id: "m9", sessionId: "s9", projectId: "p9", createdAt: 42 })
      )
    ).toEqual({
      messageId: "m9",
      sessionId: "s9",
      projectId: "p9",
      role: "user",
      createdAt: 42,
      text: "hello world",
    })
  })

  it("substitutes an empty projectId for pre-isolation rows so the compound index stays total", () => {
    // Dexie omits a row from a compound index when any component key is absent,
    // so a legacy message with no projectId would be invisible to
    // `[projectId+createdAt]` — and therefore unsearchable.
    const projected = projectMessageToSearchRow(message({ projectId: undefined }))
    expect(projected?.projectId).toBe("")
  })

  it("returns null for a message whose projection is empty", () => {
    // Nothing to match against — storing it would only cost space.
    expect(projectMessageToSearchRow(message({ parts: [] }))).toBeNull()
    expect(
      projectMessageToSearchRow(message({ parts: [{ type: "text", text: "   " }] }))
    ).toBeNull()
  })

  it("projects reasoning and tool parts, not just text", () => {
    const projected = projectMessageToSearchRow(
      message({
        parts: [
          { type: "reasoning", text: "thinking about it" },
          { type: "tool-Bash", input: { command: "pnpm typecheck" } },
        ],
      } as Partial<StoredMessage>)
    )
    expect(projected?.text).toContain("thinking about it")
    expect(projected?.text).toContain("pnpm typecheck")
  })
})

describe("putChatSearchText", () => {
  it("stores rows and counts them", async () => {
    await putChatSearchText([row({ messageId: "a" }), row({ messageId: "b" })])
    expect(await countChatSearchText()).toBe(2)
  })

  it("is idempotent — re-writing the same messageId overwrites rather than duplicates", async () => {
    // This is what makes concurrent indexing across Tauri's several WebViews
    // safe without a leader election.
    await putChatSearchText([row({ messageId: "a", text: "first" })])
    await putChatSearchText([row({ messageId: "a", text: "second" })])
    expect(await countChatSearchText()).toBe(1)
    expect((await getDb().chatSearchText.get("a"))?.text).toBe("second")
  })

  it("tolerates an empty batch", async () => {
    await expect(putChatSearchText([])).resolves.toBeUndefined()
    expect(await countChatSearchText()).toBe(0)
  })
})

describe("delete paths", () => {
  it("deletes rows for the given message ids", async () => {
    await putChatSearchText([row({ messageId: "a" }), row({ messageId: "b" })])
    await deleteChatSearchTextForMessages(["a"])
    expect(await countChatSearchText()).toBe(1)
  })

  it("tolerates deleting ids that were never indexed", async () => {
    await expect(deleteChatSearchTextForMessages(["nope"])).resolves.toBeUndefined()
  })

  it("tolerates an empty id list", async () => {
    await putChatSearchText([row({ messageId: "a" })])
    await deleteChatSearchTextForMessages([])
    expect(await countChatSearchText()).toBe(1)
  })

  it("deletes every row of a session", async () => {
    await putChatSearchText([
      row({ messageId: "a", sessionId: "s1" }),
      row({ messageId: "b", sessionId: "s1" }),
      row({ messageId: "c", sessionId: "s2" }),
    ])
    await deleteChatSearchTextForSession("s1")
    expect(await countChatSearchText()).toBe(1)
    expect((await getDb().chatSearchText.toArray())[0].sessionId).toBe("s2")
  })
})

describe("reprojectSession", () => {
  it("projects every message of the session", async () => {
    await seedMessages([
      message({ id: "a", sessionId: "s1", createdAt: 1 }),
      message({ id: "b", sessionId: "s1", createdAt: 2 }),
      message({ id: "c", sessionId: "s2", createdAt: 3 }),
    ])
    const { written, removed } = await reprojectSession("s1")
    expect(written.map((r) => r.messageId).sort()).toEqual(["a", "b"])
    expect(removed).toEqual([])
    expect(await countChatSearchText()).toBe(2)
  })

  it("drops projections for messages that were truncated away", async () => {
    // `truncateThread` removes rows. An append-only indexer would leave the
    // projection behind, so search would keep offering a jump to a message the
    // list no longer renders.
    await putChatSearchText([
      row({ messageId: "stale", sessionId: "s1" }),
      row({ messageId: "kept", sessionId: "s1" }),
    ])
    await seedMessages([message({ id: "kept", sessionId: "s1", createdAt: 1 })])

    const { removed } = await reprojectSession("s1")
    expect(removed).toEqual(["stale"])
    expect((await getDb().chatSearchText.toArray()).map((r) => r.messageId)).toEqual(["kept"])
  })

  it("drops a projection whose message no longer projects to anything", async () => {
    await putChatSearchText([row({ messageId: "emptied", sessionId: "s1" })])
    await seedMessages([message({ id: "emptied", sessionId: "s1", parts: [] })])
    const { written, removed } = await reprojectSession("s1")
    expect(written).toEqual([])
    expect(removed).toEqual(["emptied"])
    expect(await countChatSearchText()).toBe(0)
  })

  it("leaves other sessions' projections alone", async () => {
    await putChatSearchText([row({ messageId: "other", sessionId: "s2" })])
    await seedMessages([message({ id: "a", sessionId: "s1", createdAt: 1 })])
    await reprojectSession("s1")
    expect(await getDb().chatSearchText.get("other")).toBeDefined()
  })

  it("is idempotent", async () => {
    await seedMessages([message({ id: "a", sessionId: "s1", createdAt: 1 })])
    await reprojectSession("s1")
    await reprojectSession("s1")
    expect(await countChatSearchText()).toBe(1)
  })

  it("handles a session with no messages", async () => {
    await putChatSearchText([row({ messageId: "orphan", sessionId: "s1" })])
    const { written, removed } = await reprojectSession("s1")
    expect(written).toEqual([])
    expect(removed).toEqual(["orphan"])
  })
})

describe("chat search state", () => {
  it("returns a default state when nothing was ever written", async () => {
    expect(await getChatSearchState()).toEqual(DEFAULT_CHAT_SEARCH_STATE)
  })

  it("round-trips a written state", async () => {
    await setChatSearchState({ oldestProjectedAt: 500, complete: false })
    const state = await getChatSearchState()
    expect(state.oldestProjectedAt).toBe(500)
    expect(state.complete).toBe(false)
    expect(state.updatedAt).toBeGreaterThan(0)
  })

  it("keeps a single row across repeated writes", async () => {
    await setChatSearchState({ oldestProjectedAt: 500, complete: false })
    await setChatSearchState({ oldestProjectedAt: 100, complete: true })
    expect(await getDb().chatSearchState.count()).toBe(1)
    expect((await getChatSearchState()).complete).toBe(true)
  })
})

describe("backfillChatSearchTextStep", () => {
  it("reports complete immediately when there are no messages", async () => {
    const result = await backfillChatSearchTextStep()
    expect(result).toEqual({ projected: 0, complete: true })
    expect((await getChatSearchState()).complete).toBe(true)
  })

  it.each(["empty", "existing", "partial"])(
    "recovers the first reply on reload with an index in the %s state",
    async (start) => {
      __resetSearchIndexerForTesting()
      invalidateResidentCorpus()
      try {
        if (start === "existing") {
          await setChatSearchState({ complete: true })
        } else {
          if (start === "partial") await seedMessages([message({ id: "older", sessionId: "old" })])
          await backfillChatSearchTextStep({ batchSize: 1 })
        }
        const now = Date.now()
        await getDb().sessions.put({
          id: "s1",
          title: "First conversation",
          createdAt: now,
          updatedAt: now,
          lastMessageAt: now,
        } as never)
        await seedMessages([message({ id: "reply", role: "assistant", createdAt: now })])
        expect(await countChatSearchText()).toBe(start === "partial" ? 1 : 0)

        __resetSearchIndexerForTesting()
        await drainSearchIndex({ schedule: () => {} }, { backfill: false })

        const hits = await searchChatHistory({ query: "hello world" })
        expect(hits.results.map((hit) => hit.messageId)).toEqual(["reply"])
      } finally {
        __resetSearchIndexerForTesting()
        invalidateResidentCorpus()
      }
    }
  )

  it("repairs a message missed between old checkpoints in bounded newest-first batches", async () => {
    await seedMessages([
      message({ id: "older", createdAt: 10 }),
      message({ id: "missed", createdAt: 20 }),
    ])
    await getDb().chatSearchState.put({
      id: "singleton",
      complete: true,
      oldestProjectedAt: 10,
      oldestProjectedId: "older",
      updatedAt: 30,
    })
    await putChatSearchText([row({ messageId: "older", createdAt: 10 })])

    expect(await backfillChatSearchTextStep({ batchSize: 1 })).toEqual({
      projected: 1,
      complete: false,
    })
    expect(await getDb().chatSearchText.get("missed")).toBeDefined()
    expect(await getDb().chatSearchText.get("older")).toBeDefined()
    expect((await getChatSearchState()).oldestProjectedId).toBe("missed")
    await backfillChatSearchTextStep()
    expect((await getChatSearchState()).complete).toBe(true)
  })

  it("keeps the initial recovery time across backfill batches and preserves an explicit drain", async () => {
    await seedMessages([message()])
    expect(await getLastIndexDrainAt()).toBeNull()
    const before = Date.now()
    await backfillChatSearchTextStep({ batchSize: 1 })
    const initial = (await getChatSearchState()).lastDrainAt
    expect(initial).toBeGreaterThanOrEqual(before)
    await backfillChatSearchTextStep()
    expect(await getLastIndexDrainAt()).toBe(initial)
    await setChatSearchState({ lastDrainAt: 50, complete: false })
    await backfillChatSearchTextStep()
    expect(await getLastIndexDrainAt()).toBe(50)
  })

  it("walks newest-first so recent history becomes searchable first", async () => {
    await seedMessages([
      message({ id: "old", createdAt: 1, parts: [{ type: "text", text: "oldest" }] }),
      message({ id: "mid", createdAt: 2, parts: [{ type: "text", text: "middle" }] }),
      message({ id: "new", createdAt: 3, parts: [{ type: "text", text: "newest" }] }),
    ])

    const first = await backfillChatSearchTextStep({ batchSize: 2 })
    expect(first.projected).toBe(2)
    expect(first.complete).toBe(false)
    const ids = (await getDb().chatSearchText.toArray()).map((r) => r.messageId).sort()
    expect(ids).toEqual(["mid", "new"])
  })

  it("resumes from the watermark and finishes", async () => {
    await seedMessages([
      message({ id: "old", createdAt: 1 }),
      message({ id: "mid", createdAt: 2 }),
      message({ id: "new", createdAt: 3 }),
    ])
    await backfillChatSearchTextStep({ batchSize: 2 })
    const second = await backfillChatSearchTextStep({ batchSize: 2 })
    expect(second.projected).toBe(1)
    expect(second.complete).toBe(true)
    expect(await countChatSearchText()).toBe(3)
  })

  it("is a no-op once complete", async () => {
    await seedMessages([message({ id: "only", createdAt: 1 })])
    await backfillChatSearchTextStep()
    const again = await backfillChatSearchTextStep()
    expect(again).toEqual({ projected: 0, complete: true })
  })

  it("advances the watermark past messages whose projection is empty", async () => {
    // A poison row must not wedge the walk on the same batch forever — the same
    // failure `backfillStyleSampleEmbeddings` guards against.
    await seedMessages([
      message({ id: "blank", createdAt: 3, parts: [] }),
      message({ id: "real", createdAt: 2 }),
    ])
    const result = await backfillChatSearchTextStep({ batchSize: 1 })
    expect(result.projected).toBe(0)
    expect(result.complete).toBe(false)
    // Watermark moved even though nothing was stored, so the next step looks
    // at `real` rather than re-reading `blank`.
    const next = await backfillChatSearchTextStep({ batchSize: 1 })
    expect(next.projected).toBe(1)
  })

  it("defaults to BACKFILL_BATCH_SIZE", async () => {
    await seedMessages(
      Array.from({ length: BACKFILL_BATCH_SIZE + 5 }, (_, i) =>
        message({ id: `m${i}`, createdAt: i + 1 })
      )
    )
    const result = await backfillChatSearchTextStep()
    expect(result.projected).toBe(BACKFILL_BATCH_SIZE)
    expect(result.complete).toBe(false)
  })

  it("indexes messages that share a createdAt millisecond", async () => {
    // The walk is ordered by `[createdAt+id]`, so ties must not stall it.
    await seedMessages([
      message({ id: "a", createdAt: 5 }),
      message({ id: "b", createdAt: 5 }),
      message({ id: "c", createdAt: 5 }),
    ])
    await backfillChatSearchTextStep({ batchSize: 2 })
    await backfillChatSearchTextStep({ batchSize: 2 })
    expect(await countChatSearchText()).toBe(3)
  })
})

describe("loadNewestChatSearchText", () => {
  it("returns the newest rows first", async () => {
    await putChatSearchText([
      row({ messageId: "a", createdAt: 1 }),
      row({ messageId: "b", createdAt: 2 }),
      row({ messageId: "c", createdAt: 3 }),
    ])
    const rows = await loadNewestChatSearchText(2)
    expect(rows.map((r) => r.messageId)).toEqual(["c", "b"])
  })

  it("returns everything when the limit exceeds the row count", async () => {
    await putChatSearchText([row({ messageId: "a", createdAt: 1 })])
    expect(await loadNewestChatSearchText(100)).toHaveLength(1)
  })

  it("returns nothing for a non-positive limit", async () => {
    await putChatSearchText([row({ messageId: "a", createdAt: 1 })])
    expect(await loadNewestChatSearchText(0)).toEqual([])
  })
})

describe("scanOlderChatSearchText", () => {
  it("visits rows older than the cutoff, newest-first", async () => {
    await putChatSearchText([
      row({ messageId: "a", createdAt: 1 }),
      row({ messageId: "b", createdAt: 2 }),
      row({ messageId: "c", createdAt: 3 }),
    ])
    const seen: string[] = []
    await scanOlderChatSearchText(3, (r) => {
      seen.push(r.messageId)
      return true
    })
    expect(seen).toEqual(["b", "a"])
  })

  it("stops early when the visitor returns false", async () => {
    await putChatSearchText([
      row({ messageId: "a", createdAt: 1 }),
      row({ messageId: "b", createdAt: 2 }),
      row({ messageId: "c", createdAt: 3 }),
    ])
    const seen: string[] = []
    await scanOlderChatSearchText(4, (r) => {
      seen.push(r.messageId)
      return seen.length < 2
    })
    expect(seen).toEqual(["c", "b"])
  })

  it("visits nothing when no row is older than the cutoff", async () => {
    await putChatSearchText([row({ messageId: "a", createdAt: 10 })])
    const seen: string[] = []
    await scanOlderChatSearchText(10, (r) => {
      seen.push(r.messageId)
      return true
    })
    expect(seen).toEqual([])
  })
})

// G01: a history list narrowed to one conversation reads its range of the
// index, not every newer row down to it.
describe("readSessionChatSearchText", () => {
  it("reads one conversation newest first, inside a period, a page at a time", async () => {
    await putChatSearchText([
      row({ messageId: "a1", sessionId: "a", createdAt: 1 }),
      row({ messageId: "a2", sessionId: "a", createdAt: 5 }),
      row({ messageId: "a3", sessionId: "a", createdAt: 9 }),
      row({ messageId: "b1", sessionId: "b", createdAt: 6 }),
    ])
    const ids = (rows: readonly ChatSearchTextRow[]) => rows.map((r) => r.messageId)
    expect(ids(await readSessionChatSearchText("a", { limit: 10 }))).toEqual(["a3", "a2", "a1"])
    expect(ids(await readSessionChatSearchText("a", { after: 5, before: 9, limit: 10 }))).toEqual([
      "a2",
    ])
    expect(ids(await readSessionChatSearchText("a", { offset: 1, limit: 1 }))).toEqual(["a2"])
    expect(await readSessionChatSearchText("a", { limit: 0 })).toEqual([])
  })
})

describe("the result index rides the same walk", () => {
  // Reading `messages` WITH their `parts` is the expensive half of indexing.
  // The result index shares that read rather than opening a second one.
  // `as never` for the same reason `message-renderer.tsx` casts: the AI SDK's
  // `UIMessagePart` union does not describe a concrete `tool-<name>` part's
  // `input` / `output`.
  const tool = (name: string, input: unknown, output: unknown) =>
    ({
      type: `tool-${name}`,
      state: "output-available",
      input,
      output,
    }) as never

  it("emits result rows when a session is re-projected", async () => {
    await seedMessages([
      message({
        id: "r1",
        sessionId: "s-res",
        parts: [
          { type: "text", text: "reading" },
          tool("Read", { file_path: "/tmp/a" }, "contents"),
        ],
      }),
    ])
    await reprojectSession("s-res")
    const rows = await loadNewestChatResults(10)
    expect(rows.map((r) => r.resultId)).toEqual(["r1:1"])
    expect(rows[0].preview).toBe("contents")
  })

  it("drops result rows for a message that is gone from the session", async () => {
    await seedMessages([
      message({ id: "r1", sessionId: "s-res", parts: [tool("Read", { path: "/a" }, "one")] }),
    ])
    await reprojectSession("s-res")
    await getDb().messages.delete("r1")
    await reprojectSession("s-res")
    expect(await loadNewestChatResults(10)).toEqual([])
  })

  it("emits result rows from a backfill batch too", async () => {
    await seedMessages([
      message({ id: "b1", sessionId: "s-b", parts: [tool("Bash", { command: "ls" }, "a.txt")] }),
    ])
    await backfillChatSearchTextStep({ batchSize: 10 })
    expect((await loadNewestChatResults(10)).map((r) => r.title)).toEqual(["ls"])
  })

  it("advances the result watermark with the search one", async () => {
    await seedMessages([
      message({ id: "b1", sessionId: "s-b", parts: [{ type: "text", text: "x" }] }),
    ])
    await backfillChatSearchTextStep({ batchSize: 10 })
    const [search, results] = await Promise.all([getChatSearchState(), getChatResultIndexState()])
    expect(results.oldestProjectedAt).toBe(search.oldestProjectedAt)
    expect(results.complete).toBe(search.complete)
  })

  // A stale search projection produces a hit that jumps nowhere; a stale result
  // row gets INLINED into a prompt as though the message still said it.
  it("drops result rows when the message projections are dropped", async () => {
    await seedMessages([
      message({ id: "r1", sessionId: "s-res", parts: [tool("Read", { path: "/a" }, "one")] }),
    ])
    await reprojectSession("s-res")
    await deleteChatSearchTextForMessages(["r1"])
    expect(await loadNewestChatResults(10)).toEqual([])
  })

  it("drops result rows when a whole session's projections are dropped", async () => {
    await seedMessages([
      message({ id: "r1", sessionId: "s-res", parts: [tool("Read", { path: "/a" }, "one")] }),
    ])
    await reprojectSession("s-res")
    await deleteChatSearchTextForSession("s-res")
    expect(await loadNewestChatResults(10)).toEqual([])
  })
})

describe("the backlink index rides the same walk", () => {
  const cited = { mentions: [{ kind: "entity", id: "memory:mem_1", label: "Prefers pnpm" }] }

  it("emits link rows when a session is re-projected", async () => {
    await seedMessages([message({ id: "L1", sessionId: "s-links", metadata: cited })])
    await reprojectSession("s-links")
    expect((await listMentionLinksFor("entity", "memory:mem_1")).length).toBe(1)
  })

  it("emits link rows from a backfill batch too", async () => {
    await seedMessages([message({ id: "L2", sessionId: "s-links", metadata: cited })])
    await backfillChatSearchTextStep({ batchSize: 10 })
    expect((await listMentionLinksFor("entity", "memory:mem_1")).length).toBe(1)
  })

  it("advances all three watermarks together", async () => {
    await seedMessages([message({ id: "L3", sessionId: "s-links" })])
    await backfillChatSearchTextStep({ batchSize: 10 })
    const [search, results, links] = await Promise.all([
      getChatSearchState(),
      getChatResultIndexState(),
      getMentionLinkState(),
    ])
    expect(links.oldestProjectedAt).toBe(search.oldestProjectedAt)
    expect(links.oldestProjectedAt).toBe(results.oldestProjectedAt)
  })

  // An edited turn REMOVES citations; a surviving row would keep claiming the
  // record is referenced by a message that no longer mentions it.
  it("drops a citation the turn no longer makes", async () => {
    await seedMessages([message({ id: "L4", sessionId: "s-links", metadata: cited })])
    await reprojectSession("s-links")
    await getDb().messages.update("L4", { metadata: {} })
    await reprojectSession("s-links")
    expect((await listMentionLinksFor("entity", "memory:mem_1")).length).toBe(0)
  })

  it("drops link rows when the message projections are dropped", async () => {
    await seedMessages([message({ id: "L5", sessionId: "s-links", metadata: cited })])
    await reprojectSession("s-links")
    await deleteChatSearchTextForMessages(["L5"])
    expect((await listMentionLinksFor("entity", "memory:mem_1")).length).toBe(0)
  })

  it("drops link rows when a whole session's projections are dropped", async () => {
    await seedMessages([message({ id: "L6", sessionId: "s-links", metadata: cited })])
    await reprojectSession("s-links")
    await deleteChatSearchTextForSession("s-links")
    expect((await listMentionLinksFor("entity", "memory:mem_1")).length).toBe(0)
  })
})

describe("reprojectMessages (incremental)", () => {
  const tool = (name: string, input: unknown, output: unknown) =>
    ({
      type: `tool-${name}`,
      state: "output-available",
      input,
      output,
    }) as never

  it("projects only the specified message ids without scanning sibling messages", async () => {
    await seedMessages([
      message({
        id: "m-old",
        sessionId: "s-inc",
        createdAt: 1,
        parts: [{ type: "text", text: "untouched" }],
      }),
      message({
        id: "m-new",
        sessionId: "s-inc",
        createdAt: 2,
        parts: [{ type: "text", text: "fresh turn" }, tool("Read", { path: "/x" }, "out")],
        metadata: { mentions: [{ kind: "entity", id: "memory:inc_1", label: "Note" }] },
      }),
    ])
    const { written, removed } = await reprojectMessages(["m-new"])
    expect(written.map((r) => r.messageId)).toEqual(["m-new"])
    expect(removed).toEqual([])
    expect(await getDb().chatSearchText.get("m-new")).toBeDefined()
    expect(await getDb().chatSearchText.get("m-old")).toBeUndefined()
    expect((await loadNewestChatResults(10)).map((r) => r.messageId)).toEqual(["m-new"])
    expect((await listMentionLinksFor("entity", "memory:inc_1")).length).toBe(1)
  })

  it("removes stale search, result, and mention projections when a mutated message disappears or empties", async () => {
    await seedMessages([
      message({
        id: "m-keep",
        sessionId: "s-inc",
        createdAt: 1,
        parts: [{ type: "text", text: "stay" }],
      }),
      message({
        id: "m-edit",
        sessionId: "s-inc",
        createdAt: 2,
        parts: [{ type: "text", text: "before" }, tool("Bash", { command: "ls" }, "files")],
        metadata: { mentions: [{ kind: "entity", id: "memory:inc_2", label: "Old" }] },
      }),
    ])
    await reprojectSession("s-inc")
    await getDb().messages.update("m-edit", { parts: [], metadata: {} })
    const { written, removed } = await reprojectMessages(["m-edit", "m-missing"])
    expect(written).toEqual([])
    expect(removed.sort()).toEqual(["m-edit", "m-missing"])
    expect(await getDb().chatSearchText.get("m-keep")).toBeDefined()
    expect(await getDb().chatSearchText.get("m-edit")).toBeUndefined()
    expect(await loadNewestChatResults(10)).toEqual([])
    expect((await listMentionLinksFor("entity", "memory:inc_2")).length).toBe(0)
  })

  it("lists sessions updated at or after a timestamp via either updatedAt or lastMessageAt", async () => {
    await getDb().sessions.bulkPut([
      { id: "s-eq", title: "Same", createdAt: 1, updatedAt: 25, lastMessageAt: 10 } as never,
      { id: "s-at", title: "Message", createdAt: 1, updatedAt: 10, lastMessageAt: 25 } as never,
      { id: "s-old", title: "Old", createdAt: 1, updatedAt: 10, lastMessageAt: 10 } as never,
      { id: "s-upd", title: "Upd", createdAt: 1, updatedAt: 50, lastMessageAt: 10 } as never,
      { id: "s-msg", title: "Msg", createdAt: 1, updatedAt: 10, lastMessageAt: 60 } as never,
    ])
    const ids = await listSessionIdsUpdatedSince(25)
    expect(ids.sort()).toEqual(["s-at", "s-eq", "s-msg", "s-upd"])
  })

  it("scans same-millisecond siblings below a composite (createdAt, messageId) boundary (F14)", async () => {
    await putChatSearchText([
      row({ messageId: "m-c", createdAt: 100, text: "needle c" }),
      row({ messageId: "m-b", createdAt: 100, text: "needle b" }),
      row({ messageId: "m-a", createdAt: 100, text: "needle a" }),
      row({ messageId: "m-0", createdAt: 99, text: "needle 0" }),
    ])
    const visited: string[] = []
    await scanOlderChatSearchText({ createdAt: 100, messageId: "m-c" }, (r) => {
      visited.push(r.messageId)
      return true
    })
    expect(visited).toEqual(["m-b", "m-a", "m-0"])
  })

  it("populates an empty resident corpus when backfill runs after an early search (F13)", async () => {
    invalidateResidentCorpus()
    await getDb().sessions.put({
      id: "s-bf",
      title: "Backfill chat",
      createdAt: 10,
      updatedAt: 20,
    } as never)
    await seedMessages([
      message({
        id: "m-bf",
        sessionId: "s-bf",
        createdAt: 15,
        parts: [{ type: "text", text: "alpha backfill needle" }],
      }),
    ])

    // Search before backfill populates chatSearchText: returns 0 and indexIncomplete = true.
    const before = await searchChatHistory({ query: "alpha backfill needle" })
    expect(before.results).toEqual([])
    expect(before.indexIncomplete).toBe(true)

    // Backfill completes; repeating the exact same search must find the row without manual invalidation.
    const step = await backfillChatSearchTextStep()
    expect(step).toEqual({ projected: 1, complete: true })

    const after = await searchChatHistory({ query: "alpha backfill needle" })
    expect(after.results.map((r) => r.messageId)).toEqual(["m-bf"])
    expect(after.indexIncomplete).toBe(false)
  })

  it("invalidates resident search corpus across runtime-target database switches (F12)", async () => {
    invalidateResidentCorpus()
    try {
      activateAccountDatabase("acct-f12", "target-a")
      activateAccountContentCipher(
        await AccountContentCipher.createForTesting("acct-f12", activeDatabaseName())
      )
      await getDb().sessions.put({
        id: "shared-session",
        title: "Target A session",
        createdAt: 10,
        updatedAt: 20,
      } as never)
      await putChatSearchText([
        row({
          messageId: "m-a",
          sessionId: "shared-session",
          createdAt: 20,
          text: "only in target alpha",
        }),
      ])
      await setChatSearchState({ complete: true })

      const hitA = await searchChatHistory({ query: "only in target alpha" })
      expect(hitA.results.map((r) => r.messageId)).toEqual(["m-a"])

      activateAccountDatabase("acct-f12", "target-b")
      activateAccountContentCipher(
        await AccountContentCipher.createForTesting("acct-f12", activeDatabaseName())
      )
      await getDb().sessions.put({
        id: "shared-session",
        title: "Target B session",
        createdAt: 10,
        updatedAt: 30,
      } as never)
      await putChatSearchText([
        row({
          messageId: "m-b",
          sessionId: "shared-session",
          createdAt: 30,
          text: "only in target beta",
        }),
      ])
      await setChatSearchState({ complete: true })

      // Switching target must not return target A hits or attach A's snippet to B's shared session id.
      const staleFromA = await searchChatHistory({ query: "only in target alpha" })
      expect(staleFromA.results).toEqual([])
      const hitB = await searchChatHistory({ query: "only in target beta" })
      expect(hitB.results.map((r) => r.messageId)).toEqual(["m-b"])
      expect(hitB.results[0].sessionTitle).toBe("Target B session")
    } finally {
      lockAccountContentCipher()
      clearAccountDatabaseSelection()
      invalidateResidentCorpus()
    }
  })
})

// Every removal has to happen in the commit that deletes the message: the
// indexer's queue is lost when the process ends, so it takes no part here.
jest.mock("@/lib/chat/search/indexer", () => ({
  ...jest.requireActual<typeof import("@/lib/chat/search/indexer")>("@/lib/chat/search/indexer"),
  markMessagesRemoved: jest.fn(),
  markSessionRemoved: jest.fn(),
  markSessionDirty: jest.fn(),
  markMessagesDirty: jest.fn(),
}))

describe("projections and the messages they came from (S01-S03)", () => {
  /** A message that has a row in all three projections. */
  const indexed = (id: string, sessionId = "s1", createdAt = 1) =>
    message({
      id,
      sessionId,
      createdAt,
      parts: [
        { type: "text", text: `needle ${id}` },
        {
          type: "tool-search",
          toolCallId: `call-${id}`,
          state: "output-available",
          input: {},
          output: `output ${id}`,
        },
      ] as never,
      metadata: { mentions: [{ kind: "entity", id: `issue:${id}`, label: id }] } as never,
    })
  async function indexedIds() {
    const db = getDb()
    return {
      text: ((await db.chatSearchText.toCollection().primaryKeys()) as string[]).sort(),
      results: [
        ...new Set((await db.chatResultIndex.toArray()).map((row) => row.messageId)),
      ].sort(),
      links: [...new Set((await db.mentionLinks.toArray()).map((row) => row.messageId))].sort(),
    }
  }
  const all = (...ids: string[]) => ({ text: ids, results: ids, links: ids })
  /** What a deletion path does: the message and its projections in one commit. */
  const deleteMessage = (id: string) => {
    const db = getDb()
    return db.transaction("rw", db.tables, async () => {
      await db.messages.delete(id)
      await removeMessageProjections(db, [id])
    })
  }

  beforeEach(async () => {
    const db = getDb()
    await db.messages.bulkPut([indexed("m1", "s1", 1), indexed("m2", "s2", 2)] as never)
    await reprojectSession("s1")
    await reprojectSession("s2")
    expect(await indexedIds()).toEqual(all("m1", "m2"))
  })

  it.each([
    ["clearing a conversation", "s1", () => clearMessages("s1")],
    ["deleting a message", "s1", () => deleteStoredMessage("m1")],
    ["truncating at a message", "s1", () => truncateThread("s1", "m1", {}, ["m1"])],
    ["a delta that deletes it", "s1", () => commitMessageDelta("s1", { deleteIds: ["m1"] })],
    ["a transcript that omits it", "s1", () => replaceSessionTranscript("s1", [])],
    ["deleting a conversation", "s1", () => bulkDeleteSessions(["s1"])],
    ["clearing an aside", "s1", () => clearResourceWorkbenchSession("s1")],
    ["deleting a workspace", "s1", () => deleteProjectCascade("p-gone")],
    ["an expired handoff copy", "s1", () => sweepExpiredThreadHandoffTickets(2)],
    ["a revoked shared conversation", "s1", () => purgeRevokedSharedSession("remote-1", "org-1")],
    [
      "a page of a storage cleanup",
      "s1",
      () => {
        const db = getDb()
        return db.transaction("rw", db.tables, async () => {
          const row = (await db.messages.get("m1"))!
          await db.messages.delete("m1")
          await refreshDeletedMessageProjections(db, [row])
        })
      },
    ],
  ] as const)("%s takes all three with the message", async (path, sessionId, run) => {
    const db = getDb()
    await db.sessions.put({
      id: sessionId,
      title: "Doomed",
      projectId: "p-gone",
      createdAt: 1,
      updatedAt: 1,
      ...(path === "an expired handoff copy"
        ? { handoffLock: { ticketId: "t", state: "frozen", targetHostRef: "h", at: 1 } }
        : {}),
      ...(path === "a revoked shared conversation"
        ? { collaboration: { sessionId: "remote-1", orgId: "org-1" } }
        : {}),
    } as never)
    await db.threadHandoffTickets.put({
      ticketId: "t",
      role: "target",
      state: "preparing",
      target: { sessionId },
      history: [],
      expiresAt: 1,
    } as never)
    await run()
    expect(await db.messages.get("m1")).toBeUndefined()
    expect(await indexedIds()).toEqual(all("m2"))
    if (path !== "a page of a storage cleanup")
      expect(await db.syncTombstones.get(["messages", "m1"])).toBeDefined()
  })

  it("removes all three by message, by session, and all at once with the checkpoints", async () => {
    const db = getDb()
    await removeMessageProjections(db, ["m1"])
    expect(await indexedIds()).toEqual(all("m2"))
    await removeSessionProjections(db, ["s2"])
    expect(await indexedIds()).toEqual(all())
    await backfillChatSearchTextStep()
    expect(await indexedIds()).toEqual(all("m1", "m2"))
    await clearSearchProjections(db)
    expect(await indexedIds()).toEqual(all())
    expect(await getChatSearchState()).toEqual(DEFAULT_CHAT_SEARCH_STATE)
    expect((await getChatResultIndexState()).complete).toBe(false)
    expect((await getMentionLinkState()).complete).toBe(false)
  })

  it("does not index a message again that was deleted while it was being projected", async () => {
    const db = getDb()
    const read = db.messages.bulkGet.bind(db.messages)
    const spy = jest.spyOn(db.messages, "bulkGet").mockImplementationOnce((async (
      ids: string[]
    ) => {
      const rows = await read(ids)
      await deleteMessage("m1")
      return rows
    }) as never)
    expect(await reprojectMessages(["m1", "m2"])).toMatchObject({
      written: [{ messageId: "m2" }],
      removed: ["m1"],
    })
    spy.mockRestore()
    expect(await indexedIds()).toEqual(all("m2"))
  })

  it("does not index it again from a whole-session or a backfill pass either", async () => {
    const db = getDb()
    /** Runs `between` once a pass has read its messages and before it writes. */
    const afterRead = (between: () => Promise<unknown>) => {
      const transaction = db.transaction.bind(db) as (...args: unknown[]) => Promise<unknown>
      return jest.spyOn(db, "transaction").mockImplementationOnce((async (...args: unknown[]) => {
        await between()
        return transaction(...args)
      }) as never)
    }
    afterRead(() => deleteMessage("m1"))
    expect(await reprojectSession("s1")).toEqual({ written: [], removed: [] })
    expect(await indexedIds()).toEqual(all("m2"))

    afterRead(() => deleteMessage("m2"))
    expect(await backfillChatSearchTextStep()).toEqual({ projected: 0, complete: true })
    expect(await indexedIds()).toEqual(all())
    jest.restoreAllMocks()
  })

  it("drops a backfill step whose walk was restarted underneath it", async () => {
    const db = getDb()
    const transaction = db.transaction.bind(db) as (...args: unknown[]) => Promise<unknown>
    await setChatSearchState({ oldestProjectedAt: 9, oldestProjectedId: "old", complete: false })
    jest.spyOn(db, "transaction").mockImplementationOnce((async (...args: unknown[]) => {
      await clearSearchProjections(db)
      return transaction(...args)
    }) as never)
    expect(await backfillChatSearchTextStep()).toEqual({ projected: 0, complete: false })
    jest.restoreAllMocks()
    expect(await getChatSearchState()).toEqual(DEFAULT_CHAT_SEARCH_STATE)
    expect(await backfillChatSearchTextStep()).toEqual({ projected: 2, complete: true })
  })
})
