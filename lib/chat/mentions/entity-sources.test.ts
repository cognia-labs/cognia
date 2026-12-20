import globalSearchMessages from "@/i18n/messages/en/globalSearch.json"
jest.mock("@/lib/i18n/runtime-translator", () => ({
  getRuntimeTranslator:
    async () => (key: keyof typeof globalSearchMessages, values: { title: string }) =>
      String(globalSearchMessages[key]).replace("{title}", values.title),
}))
import enMessages from "@/i18n/messages/en/chat.json"
import zhMessages from "@/i18n/messages/zh-CN/chat.json"

import {
  ENTITY_MENTION_MAX_PAGES,
  ENTITY_MENTION_RESULT_LIMIT,
  captureEntitySnapshot,
  historyPeriodBounds,
  refinedPageCount,
  entityMentionShortcuts,
  searchEntityMentionCandidates,
  MAX_ENTITY_SNAPSHOT_CHARS,
  __resetEntityMentionSourcesForTests,
  clampEntitySnapshot,
  isCutSnapshot,
  entityMentionPrefixes,
  entitySelectionFrom,
  entitySnapshotBody,
  getEntityMentionSource,
  getEntityMentionSourceByPrefix,
  listEntityMentionSources,
  registerEntityMentionSource,
  unregisterEntityMentionSource,
  type EntityMentionCandidate,
  type EntityMentionSource,
} from "./entity-sources"
import { invalidateEntityMentionCaches } from "./entity-cache"
import { __setHostHistoryReferenceClientForTests } from "./host-references"
import type { EntitySelectionKind } from "@cognia/plugin-contract/types/artifact/artifact"
import {
  preparePersonalDerivedHistory,
  prepareOwnerDerivedHistory,
} from "@/lib/execution/personal-visibility"
jest.mock("@/lib/execution/personal-visibility", () => {
  const owner = jest.fn(async (messages: unknown[], _options?: unknown) => ({
    messages,
    readers: [],
    withheldMessageIds: [],
    visibilityDigest: "owner",
  }))
  const personal = jest.fn(
    async <T extends { id: string }>(
      _sessionId: string | undefined,
      messages: readonly T[],
      _options?: unknown
    ) => ({
      messages: [...messages],
      readers: [],
      withheldMessageIds: [],
      visibilityDigest: "test",
    })
  )
  return {
    prepareOwnerDerivedHistory: owner,
    preparePersonalDerivedHistory: personal,
    // The two views in one read, as the real one derives them: exactly what the
    // two separate preparations with `legacyOwnerArtifact: true` give.
    prepareDerivedHistoryViews: jest.fn(
      async (messages: { id: string }[], source: { sessionId?: string } = {}) => {
        const views = { ...source, legacyOwnerArtifact: true as const }
        return {
          owner: await owner(messages, views as never),
          personal: await personal(undefined, messages, views as never),
        }
      }
    ),
  }
})

/** Withhold these conversations' titles from one view, by id rather than by call order. */
function withholdTitles(view: "owner" | "personal", ids: readonly string[]): void {
  const fn =
    view === "owner"
      ? jest.mocked(prepareOwnerDerivedHistory)
      : jest.mocked(preparePersonalDerivedHistory)
  const hidden = "[Withheld: personal content of Host owner]"
  fn.mockImplementation((async (...args: unknown[]) => {
    const messages = (view === "owner" ? args[0] : args[1]) as { id: string; text: string }[]
    const withheld = messages.filter((m) => ids.includes(m.id)).map((m) => m.id)
    return {
      messages: messages.map((m) => (withheld.includes(m.id) ? { ...m, text: hidden } : m)),
      readers: [],
      withheldMessageIds: withheld,
      visibilityDigest: withheld.length ? "private" : view,
    }
  }) as never)
}

// The `@chat:` source reaches these through `await import(...)`, so the mocks
// keep Dexie out of this suite while still exercising the real `load()` body —
// which is where the exposure filter and the self-exclusion live.
const listSessionsMock = jest.fn()
jest.mock("@/lib/db/sessions", () => ({ listSessions: () => listSessionsMock() }))

// The agent-team store, so `@teammate:` exercises its real `load` body.
const agentTeamState = {
  teams: {} as Record<string, unknown>,
  teammates: {} as Record<string, unknown>,
}
jest.mock("@/stores/squads/agent-team-store/store", () => ({
  useAgentTeamStore: { getState: () => agentTeamState },
}))

// The artifact store, so `@artifact:` / `@canvas:` exercise their real bodies.
const artifactState = {
  artifacts: {} as Record<string, unknown>,
  canvasDocuments: {} as Record<string, unknown>,
}
jest.mock("@/stores/artifact/artifact-store", () => ({
  useArtifactStore: { getState: () => artifactState },
}))

// The stored message rows `@msg:` reads the referable body from. Each row the
// index scan or the engine hands out is stored with its text as the body,
// unless a test stores something else under the same id.
const storedMessages = new Map<string, { id: string; sessionId: string; parts: unknown[] }>()
function storeIndexedMessage(row: { messageId: string; sessionId: string; text?: string }) {
  if (storedMessages.has(row.messageId)) return
  storedMessages.set(row.messageId, {
    id: row.messageId,
    sessionId: row.sessionId,
    parts: [{ type: "text", text: row.text ?? "" }],
  })
}

// Same for `@msg:`, which reaches the ADR-0099 engine rather than a table.
const searchChatHistoryMock = jest.fn()
jest.mock("@/lib/chat/search/engine", () => ({
  searchChatHistory: async (...args: unknown[]) => {
    const outcome = await searchChatHistoryMock(...args)
    for (const hit of outcome?.results ?? [])
      storeIndexedMessage({ ...hit, text: hit.snippet?.text })
    return outcome
  },
}))
// The search index's rows, newest first, walked through the real cursor rule.
const loadNewestMock = jest.fn()
let searchIndexComplete = true
jest.mock("@/lib/db/chat-search-text", () => ({
  getChatSearchState: async () => ({ complete: searchIndexComplete }),
  scanOlderChatSearchText: async (
    before: number | { createdAt: number; messageId: string },
    visit: (row: { messageId: string; createdAt: number }) => boolean
  ) => {
    const rows = [...((await loadNewestMock(Number.MAX_SAFE_INTEGER)) ?? [])] as {
      messageId: string
      sessionId: string
      createdAt: number
      text: string
    }[]
    rows.sort((a, b) => b.createdAt - a.createdAt || (a.messageId < b.messageId ? 1 : -1))
    const [at, id] =
      typeof before === "number" ? [before, ""] : [before.createdAt, before.messageId]
    for (const row of rows) {
      if (row.createdAt > at || (row.createdAt === at && row.messageId >= id)) continue
      storeIndexedMessage(row)
      if (visit(row) === false) return
    }
  },
  // One conversation's range of the same rows, newest first.
  readSessionChatSearchText: async (
    sessionId: string,
    range: { after?: number; before?: number; offset?: number; limit: number }
  ) => {
    const rows = [...((await loadNewestMock(Number.MAX_SAFE_INTEGER)) ?? [])] as {
      messageId: string
      sessionId: string
      createdAt: number
      text: string
    }[]
    sessionRangeReads.push({ sessionId, ...range })
    const inRange = rows
      .filter(
        (row) =>
          row.sessionId === sessionId &&
          (range.after === undefined || row.createdAt >= range.after) &&
          (range.before === undefined || row.createdAt < range.before)
      )
      .sort((a, b) => b.createdAt - a.createdAt || (a.messageId < b.messageId ? 1 : -1))
      .slice(range.offset ?? 0, (range.offset ?? 0) + range.limit)
    inRange.forEach(storeIndexedMessage)
    return inRange
  },
}))
const sessionRangeReads: {
  sessionId: string
  after?: number
  before?: number
  offset?: number
  limit: number
}[] = []
const bulkGetMock = jest.fn()
jest.mock("@/lib/db/schema", () => ({
  getDb: () => ({
    sessions: { bulkGet: (ids: string[]) => bulkGetMock(ids) },
    messages: { bulkGet: async (ids: string[]) => ids.map((id) => storedMessages.get(id)) },
  }),
}))
jest.mock("@/lib/chat/search/pending-rows", () => ({ pendingSearchRows: () => [] }))
const drainMock = jest.fn(async (..._args: unknown[]) => ({}))
jest.mock("@/lib/chat/search/indexer", () => ({
  drainSearchIndex: (...args: unknown[]) => drainMock(...args),
}))

// `@prompt:` owns its reads in `prompt-reference.ts`, whose suite runs them
// against Dexie. Here only the source's own half: the floor, the flush, and
// that it hands over to that module.
const searchOwnPromptsMock = jest.fn()
const promptReferenceTextMock = jest.fn()
const promptFingerprintMock = jest.fn()
jest.mock("./prompt-reference", () => ({
  searchOwnPrompts: (...args: unknown[]) => searchOwnPromptsMock(...args),
  promptReferenceText: (id: string) => promptReferenceTextMock(id),
  promptFingerprint: (id: string) => promptFingerprintMock(id),
}))

// Which shell this is. The history sources ask a paired host instead of this
// database on the two companion profiles; everything else here is the host.
let hostProfile = "web-standalone"
jest.mock("@/lib/platform/capabilities", () => ({ detectHostProfile: () => hostProfile }))

// The result index's rows, newest first, behind a reader that keeps the real
// one's contract: needle, then the caller's `accept`, then the limit.
const loadNewestResultsMock = jest.fn()
const resultPageQueries: { needle?: string; limit: number }[] = []
const resultPageOptions: Record<string, unknown>[] = []
jest.mock("@/lib/db/chat-result-index", () => ({
  RESULT_SCAN_LIMIT: 5_000,
  searchChatResultPage: async (query: {
    needle?: string
    limit: number
    after?: number
    before?: { createdAt: number; resultId: string }
    sessionId?: string
    scanLimit?: number
    accept?: (rows: { searchText: string }[]) => unknown
  }) => {
    resultPageQueries.push({ needle: query.needle, limit: query.limit })
    const {
      accept: _accept,
      signal: _signal,
      ...options
    } = query as typeof query & {
      signal?: AbortSignal
    }
    resultPageOptions.push(options)
    const all = ((await loadNewestResultsMock()) ?? []) as {
      searchText: string
      sessionId: string
      createdAt: number
    }[]
    const needle = (query.needle ?? "").toLowerCase()
    const matched = all.filter(
      (r) =>
        (!needle || r.searchText.includes(needle)) &&
        (!query.sessionId || r.sessionId === query.sessionId) &&
        (query.after === undefined || r.createdAt >= query.after) &&
        (!query.before || r.createdAt < query.before.createdAt)
    )
    const kept = (query.accept ? await query.accept(matched) : matched) as unknown[]
    return { rows: kept.slice(0, query.limit) }
  },
}))

const EXPECTED_PREFIXES: Record<EntitySelectionKind, string> = {
  memory: "memory:",
  issue: "issue:",
  plan: "plan:",
  session: "chat:",
  message: "msg:",
  prompt: "prompt:",
  result: "result:",
  artifact: "artifact:",
  canvas: "canvas:",
  teammate: "teammate:",
}

function fakeSource(kind: string, prefix: string): EntityMentionSource {
  return {
    entityKind: kind as EntitySelectionKind,
    prefix,
    search: async () => [],
    snapshot: async () => null,
  }
}

/** The candidates of one search, for the assertions that are only about them. */
async function searchCandidates(
  ...args: Parameters<typeof searchEntityMentionCandidates>
): Promise<EntityMentionCandidate[]> {
  return (await searchEntityMentionCandidates(...args)).candidates
}

function candidate(over: Partial<EntityMentionCandidate> = {}): EntityMentionCandidate {
  return {
    entityKind: "memory",
    id: "mem_1",
    title: "Prefers pnpm",
    searchText: "prefers pnpm",
    ...over,
  }
}

beforeEach(() => {
  __resetEntityMentionSourcesForTests()
  // Also drops the title views read by an earlier test.
  invalidateEntityMentionCaches()
  storedMessages.clear()
  searchIndexComplete = true
  resultPageQueries.length = 0
  resultPageOptions.length = 0
  sessionRangeReads.length = 0
  withholdTitles("owner", [])
  withholdTitles("personal", [])
  jest.mocked(preparePersonalDerivedHistory).mockClear()
  jest.mocked(prepareOwnerDerivedHistory).mockClear()
})

it("strips private titles and tool subtitles when a staged body is withheld", () => {
  const placeholder = "[Withheld: personal content of Host owner]"
  const selection = entitySelectionFrom(
    candidate({
      entityKind: "result",
      title: "private title",
      subtitle: "PrivateTool · private snippet",
    }),
    placeholder
  )
  expect(selection.title).toBe(placeholder)
  expect(selection).not.toHaveProperty("subtitle")
  expect(JSON.stringify(selection)).not.toMatch(/private title|PrivateTool|private snippet/)
})

// A01: the owner reads their own conversation's title — the picker is labelled
// and searched by it — while what a staged reference carries is the view a
// model that was never admitted to it may read.
it("labels a conversation by its owner's view and stages the model's view", async () => {
  listSessionsMock.mockResolvedValue([
    { id: "private-session", title: "private title", updatedAt: 1 },
  ])
  withholdTitles("personal", ["private-session"])
  const source = getEntityMentionSourceByPrefix("chat:")!
  const [row] = await searchCandidates(source, "private", {})
  expect(row.title).toBe("private title")
  const staged = entitySelectionFrom(row, "body")
  expect(staged.title).toBe("[Withheld: personal content of Host owner]")
  expect(JSON.stringify(staged)).not.toContain("private title")
  expect(preparePersonalDerivedHistory).toHaveBeenCalledWith(
    undefined,
    [{ id: "private-session", text: "private title" }],
    { sessionId: "private-session", legacyOwnerArtifact: true }
  )
})

it("never shows a title withheld even from its owner", async () => {
  listSessionsMock.mockResolvedValue([
    { id: "foreign", title: "someone else's", updatedAt: 1 },
    { id: "plain", title: "mine", updatedAt: 1 },
  ])
  // Withheld from the owner means withheld from any model too.
  withholdTitles("owner", ["foreign"])
  withholdTitles("personal", ["foreign"])
  const source = getEntityMentionSourceByPrefix("chat:")!
  const rows = await searchCandidates(source, "", {})
  expect(JSON.stringify(rows)).not.toContain("someone else's")
  expect(rows.map((r) => r.title)).toContain("mine")
})

// F01: a title costs a read of the conversation's whole history, so a list
// reads titles only for the rows it shows, and once per conversation.
it("reads titles only for the conversations it shows, once each", async () => {
  listSessionsMock.mockResolvedValue(
    Array.from({ length: 40 }, (_, i) => ({ id: `s${i}`, title: `T${i}`, updatedAt: i }))
  )
  const source = getEntityMentionSourceByPrefix("chat:")!
  await searchCandidates(source, "", {})
  await searchCandidates(source, "", {})
  expect(jest.mocked(prepareOwnerDerivedHistory).mock.calls.length).toBe(
    ENTITY_MENTION_RESULT_LIMIT
  )
})

describe("entity mention registry", () => {
  it("registers exactly the built-in sources", () => {
    const kinds = listEntityMentionSources().map((s) => s.entityKind)
    expect(kinds.sort()).toEqual(Object.keys(EXPECTED_PREFIXES).sort())
  })

  it("claims the documented prefix for each kind", () => {
    for (const [kind, prefix] of Object.entries(EXPECTED_PREFIXES)) {
      expect(getEntityMentionSource(kind as EntitySelectionKind)?.prefix).toBe(prefix)
      expect(getEntityMentionSourceByPrefix(prefix)?.entityKind).toBe(kind)
    }
  })

  it("exposes prefixes for the trigger detector", () => {
    expect(entityMentionPrefixes()).toEqual(
      expect.arrayContaining([{ prefix: "issue:", entityKind: "issue" }])
    )
  })

  it("refuses a duplicate kind", () => {
    expect(() => registerEntityMentionSource(fakeSource("memory", "mem2:"))).toThrow(
      /already registered/
    )
  })

  it("refuses a prefix already claimed by another kind", () => {
    expect(() => registerEntityMentionSource(fakeSource("custom", "issue:"))).toThrow(
      /already used by "issue"/
    )
  })

  it("refuses a prefix without a trailing colon", () => {
    // Without it `detectTrigger`'s `startsWith` would swallow every bare `@`
    // token beginning with those letters.
    expect(() => registerEntityMentionSource(fakeSource("custom", "custom"))).toThrow(
      /must end with ":"/
    )
  })

  it("supports registering and removing a dynamic source", () => {
    registerEntityMentionSource(fakeSource("custom", "custom:"))
    expect(getEntityMentionSourceByPrefix("custom:")).toBeDefined()
    expect(unregisterEntityMentionSource("custom" as EntitySelectionKind)).toBe(true)
    expect(getEntityMentionSourceByPrefix("custom:")).toBeUndefined()
  })

  it("re-seeds only the built-ins on reset", () => {
    registerEntityMentionSource(fakeSource("custom", "custom:"))
    __resetEntityMentionSourcesForTests()
    expect(listEntityMentionSources()).toHaveLength(Object.keys(EXPECTED_PREFIXES).length)
  })
})

describe("captureEntitySnapshot", () => {
  // B05: body first and version second paired an old body with the new version
  // whenever an edit landed between the two reads — a chip that then read
  // "current" forever. Version first can only err towards stale.
  it("reads the version before the body", async () => {
    const order: string[] = []
    const source: EntityMentionSource = {
      entityKind: "memory",
      prefix: "memory:",
      search: async () => [],
      snapshot: async () => {
        order.push("snapshot")
        return "body"
      },
      fingerprint: async () => {
        order.push("fingerprint")
        return "v1"
      },
    }
    await expect(captureEntitySnapshot(source, candidate())).resolves.toEqual({
      body: "body",
      fingerprint: "v1",
    })
    expect(order).toEqual(["fingerprint", "snapshot"])
  })

  it("leaves the version out when it cannot be read, rather than failing the pick", async () => {
    const source: EntityMentionSource = {
      entityKind: "memory",
      prefix: "memory:",
      search: async () => [],
      snapshot: async () => "body",
      fingerprint: async () => {
        throw new Error("offline")
      },
    }
    await expect(captureEntitySnapshot(source, candidate())).resolves.toEqual({ body: "body" })
  })

  it("uses the source's own capture when it has one", async () => {
    const snapshot = jest.fn(async () => "separate")
    const source: EntityMentionSource = {
      entityKind: "memory",
      prefix: "memory:",
      search: async () => [],
      snapshot,
      capture: async () => ({ body: "together", fingerprint: "v9" }),
    }
    await expect(captureEntitySnapshot(source, candidate())).resolves.toEqual({
      body: "together",
      fingerprint: "v9",
    })
    expect(snapshot).not.toHaveBeenCalled()
  })
})

describe("snapshot clamping", () => {
  it("leaves a body under the cap untouched", () => {
    expect(clampEntitySnapshot("short")).toBe("short")
  })

  it("marks the cut visibly rather than truncating silently", () => {
    const clamped = clampEntitySnapshot("x".repeat(MAX_ENTITY_SNAPSHOT_CHARS + 50))
    expect(clamped).toContain("Truncated by Cognia")
    expect(clamped.startsWith("x".repeat(MAX_ENTITY_SNAPSHOT_CHARS))).toBe(true)
  })

  // G04: a count of cut references, read off the note every cutter leaves.
  it("recognizes a body cut by any of the cutters a reference goes through", async () => {
    const { projectToolOutputText } = await import("./tool-output-text")
    const { clampDocText } = await import("@/lib/docs-providers/limits")
    expect(isCutSnapshot(clampEntitySnapshot("x".repeat(MAX_ENTITY_SNAPSHOT_CHARS + 1)))).toBe(true)
    expect(
      isCutSnapshot(
        projectToolOutputText({ state: "output-available", output: "y".repeat(50) }, 10)
      )
    ).toBe(true)
    expect(isCutSnapshot(clampDocText("z".repeat(10)).text)).toBe(false)
    expect(isCutSnapshot("a whole record")).toBe(false)
  })

  it("caps far below the remote-document ceiling", () => {
    // This text is inlined into the prompt body, not staged as an attachment,
    // so it cannot inherit `MAX_DOC_CHARS` (200k).
    expect(MAX_ENTITY_SNAPSHOT_CHARS).toBeLessThan(200_000)
  })
})

describe("untrusted-content wrapping", () => {
  it("wraps the kinds that can carry someone else's text", () => {
    // An issue can mirror GitHub or be filed from an IM thread; a conversation
    // can contain inbound platform messages and text a tool read off the web.
    // A memory is on this side too: bodies are distilled from transcripts that
    // can include `web_fetch` output, and the twin ingests URLs straight into
    // them, so "the user saved it" is not the same as "the user wrote it".
    for (const kind of ["issue", "session", "memory"] as const) {
      expect(entitySnapshotBody(kind, "body")).not.toBe("body")
      expect(entitySnapshotBody(kind, "body")).toContain("body")
    }
  })

  it("does not wrap the user's own material", () => {
    // A plan prefixed with "treat as data, not instructions" fights exactly
    // what the user handed it over to have done.
    for (const kind of ["plan", "artifact", "canvas"] as const) {
      expect(entitySnapshotBody(kind, "body")).toBe("body")
    }
  })

  // Unwrapped only because the source refuses anyone else's `user` row before
  // it can become a prompt — `prompt-reference.test.ts` pins that half.
  it("does not wrap the words the user typed", () => {
    expect(entitySnapshotBody("prompt", "body")).toBe("body")
  })
})

describe("entitySelectionFrom", () => {
  it("produces a staged selection carrying the record's identity", () => {
    expect(
      entitySelectionFrom(candidate({ subtitle: "semantic · global" }), "body", {
        capturedAt: 1_700_000_000_000,
      })
    ).toEqual({
      kind: "entity",
      entityKind: "memory",
      entityId: "mem_1",
      title: "Prefers pnpm",
      // Wrapped: a memory body is often distilled from a transcript that
      // included fetched web text, so it is not necessarily the user's own
      // words (see the untrusted-content block above).
      snapshot: entitySnapshotBody("memory", "body"),
      comment: "",
      // Stamped so the prompt block can say WHEN the copy was taken once the
      // record moves on underneath it.
      capturedAt: 1_700_000_000_000,
      subtitle: "semantic · global",
    })
  })

  it("records the source's fingerprint when there is one", () => {
    const selection = entitySelectionFrom(candidate(), "body", { fingerprint: "v7" })
    expect(selection.fingerprint).toBe("v7")
  })

  // Absent, not null: `undefined` is what `checkEntitySelection` reads as
  // "this chip predates fingerprints and cannot be checked".
  it("omits the fingerprint when the source has none", () => {
    expect("fingerprint" in entitySelectionFrom(candidate(), "body")).toBe(false)
    expect("fingerprint" in entitySelectionFrom(candidate(), "body", { fingerprint: null })).toBe(
      false
    )
  })

  it("omits the optional fields rather than storing undefined", () => {
    const selection = entitySelectionFrom(candidate(), "body")
    expect("subtitle" in selection).toBe(false)
    expect("href" in selection).toBe(false)
  })

  it("clamps and wraps through the same path as a direct call", () => {
    const long = "y".repeat(MAX_ENTITY_SNAPSHOT_CHARS + 10)
    const selection = entitySelectionFrom(candidate({ entityKind: "issue" }), long)
    expect(selection.snapshot).toContain("Truncated by Cognia")
    expect(selection.snapshot).not.toBe(long)
  })
})

describe("result bounding", () => {
  it("caps a source's offered rows", () => {
    expect(ENTITY_MENTION_RESULT_LIMIT).toBeGreaterThan(0)
    expect(ENTITY_MENTION_RESULT_LIMIT).toBeLessThanOrEqual(50)
  })
})

describe("i18n catalogue coverage", () => {
  // The popover and the chip both read `entityKinds.<kind>` as a DYNAMIC key
  // (`t(`entityKinds.${kind}`)`), which `pnpm lint:i18n` cannot see. Without
  // this, adding a sixth source would ship a row labelled with its raw key.
  const kinds = Object.keys(EXPECTED_PREFIXES) as EntitySelectionKind[]

  it.each(["en", "zh-CN"])("has a %s label for every registered kind", (locale) => {
    const messages = locale === "en" ? enMessages : zhMessages
    const catalogue = (
      messages as unknown as {
        composer: { popover: { entityKinds: Record<string, string> } }
      }
    ).composer.popover.entityKinds
    for (const kind of kinds) {
      expect(typeof catalogue[kind]).toBe("string")
      expect(catalogue[kind].length).toBeGreaterThan(0)
    }
  })

  it("has no label for a kind that is not registered", () => {
    const catalogue = (
      enMessages as unknown as {
        composer: { popover: { entityKinds: Record<string, string> } }
      }
    ).composer.popover.entityKinds
    expect(Object.keys(catalogue).sort()).toEqual([...kinds].sort())
  })
})

describe("searchEntityMentionCandidates", () => {
  beforeEach(() => {
    invalidateEntityMentionCaches()
  })

  function listSource(rows: EntityMentionCandidate[]): EntityMentionSource & { calls: number } {
    const source = {
      calls: 0,
      entityKind: "memory" as EntitySelectionKind,
      prefix: "memory:",
      async load() {
        source.calls++
        return rows
      },
      async snapshot() {
        return null
      },
    }
    return source
  }

  it("filters the cached list instead of re-reading per keystroke", async () => {
    const source = listSource([
      candidate({ id: "1", title: "alpha", searchText: "alpha" }),
      candidate({ id: "2", title: "beta", searchText: "beta" }),
    ])
    expect((await searchCandidates(source, "al", {})).map((c) => c.id)).toEqual(["1"])
    expect((await searchCandidates(source, "alp", {})).map((c) => c.id)).toEqual(["1"])
    expect((await searchCandidates(source, "be", {})).map((c) => c.id)).toEqual(["2"])
    expect(source.calls).toBe(1)
  })

  it("returns everything for an empty query", async () => {
    const source = listSource([candidate({ id: "1" }), candidate({ id: "2" })])
    expect(await searchCandidates(source, "", {})).toHaveLength(2)
  })

  it("matches case-insensitively", async () => {
    const source = listSource([candidate({ id: "1", searchText: "readme notes" })])
    expect(await searchCandidates(source, "README", {})).toHaveLength(1)
  })

  it("caps the offered rows at the shared limit", async () => {
    const rows = Array.from({ length: ENTITY_MENTION_RESULT_LIMIT + 5 }, (_, i) =>
      candidate({ id: String(i), searchText: "x" })
    )
    expect(await searchCandidates(listSource(rows), "x", {})).toHaveLength(
      ENTITY_MENTION_RESULT_LIMIT
    )
  })

  it("lets a query-driven source own its own query", async () => {
    const search = jest.fn(async () => [candidate({ id: "engine" })])
    const source: EntityMentionSource = {
      entityKind: "memory",
      prefix: "memory:",
      search,
      snapshot: async () => null,
    }
    expect((await searchCandidates(source, "q", {})).map((c) => c.id)).toEqual(["engine"])
    expect(search).toHaveBeenCalledWith("q", {})
  })

  it("keeps what a source says about where its answer came from", async () => {
    const source: EntityMentionSource = {
      entityKind: "message",
      prefix: "msg:",
      search: async () => ({ candidates: [candidate({ id: "copy" })], reach: "device-copy" }),
      snapshot: async () => null,
    }
    await expect(searchEntityMentionCandidates(source, "q", {})).resolves.toEqual({
      candidates: [candidate({ id: "copy" })],
      reach: "device-copy",
    })
    // A bare list and a load-backed source carry no such claim.
    const bare: EntityMentionSource = { ...source, search: async () => [candidate()] }
    expect(await searchEntityMentionCandidates(bare, "q", {})).toEqual({
      candidates: [candidate()],
    })
    expect(
      await searchEntityMentionCandidates(listSource([candidate({ searchText: "q" })]), "q", {})
    ).toEqual({ candidates: [candidate({ searchText: "q" })] })
  })
})

describe("source registration contract", () => {
  afterEach(() => {
    __resetEntityMentionSourcesForTests()
  })

  it("refuses a source that can neither list nor search", () => {
    expect(() =>
      registerEntityMentionSource({
        entityKind: "custom" as EntitySelectionKind,
        prefix: "custom:",
        snapshot: async () => null,
      })
    ).toThrow(/load\(\) or search\(\)/)
  })
})

describe("@chat: candidates", () => {
  beforeEach(() => {
    invalidateEntityMentionCaches()
    listSessionsMock.mockReset()
  })

  const session = (over: Record<string, unknown>) => ({
    id: "s",
    title: "T",
    updatedAt: 0,
    ...over,
  })

  async function chatCandidates(ctx: Parameters<typeof searchEntityMentionCandidates>[2]) {
    const source = getEntityMentionSourceByPrefix("chat:")!
    return searchCandidates(source, "", ctx)
  }

  // A subagent's inner transcript, a workbench aside and a workflow-editor
  // session are reachable from the turn that owns them, never from a list.
  // Offering them here made the panel disagree with every other surface.
  it.each([
    ["subagent", { kind: "subagent" }],
    ["resource-workbench aside", { kind: "resource-workbench" }],
    ["workflow-editor", { kind: "workflow-editor" }],
    ["embedded", { visibility: "embedded" }],
  ])("never offers a %s session", async (_label, over) => {
    listSessionsMock.mockResolvedValue([
      session({ id: "hidden", ...over }),
      session({ id: "plain" }),
    ])
    expect((await chatCandidates({})).map((c) => c.id)).toEqual(["plain"])
  })

  it("never offers the conversation being composed in", async () => {
    listSessionsMock.mockResolvedValue([session({ id: "here" }), session({ id: "other" })])
    expect((await chatCandidates({ sessionId: "here" })).map((c) => c.id)).toEqual(["other"])
  })

  it("keeps a session with no workspace stamp when a workspace is active", async () => {
    listSessionsMock.mockResolvedValue([
      session({ id: "legacy" }),
      session({ id: "mine", projectId: "p" }),
      session({ id: "theirs", projectId: "q" }),
    ])
    expect((await chatCandidates({ projectId: "p" })).map((c) => c.id)).toEqual(["legacy", "mine"])
  })
})

describe("@teammate: candidates", () => {
  const source = () => getEntityMentionSourceByPrefix("teammate:")!

  const squad = (over: Record<string, unknown> = {}) => ({
    id: "sq1",
    name: "Review Crew",
    projectId: "p",
    ...over,
  })
  const mate = (over: Record<string, unknown> = {}) => ({
    id: "m1",
    teamId: "sq1",
    name: "Reviewer",
    role: "teammate",
    description: "reads every diff",
    config: { specialization: "security" },
    ...over,
  })

  beforeEach(() => {
    invalidateEntityMentionCaches()
    agentTeamState.teams = { sq1: squad() }
    agentTeamState.teammates = { m1: mate() }
  })

  /**
   * The registry's rule is that a mention must produce text a model can read.
   * A teammate is a role with a description, a specialization and a spawn
   * prompt, so `@teammate:Reviewer` means "answer the way the reviewer would".
   */
  it("offers the roster with its Squad on the second line", async () => {
    const rows = await searchCandidates(source(), "", { projectId: "p" })
    expect(rows).toEqual([
      expect.objectContaining({
        entityKind: "teammate",
        id: "m1",
        title: "Reviewer",
        // Two Squads routinely both have a "Reviewer".
        subtitle: "Review Crew · security",
        href: "/squads?id=sq1",
      }),
    ])
  })

  it("keeps a Squad that names no workspace, and drops another workspace's", async () => {
    agentTeamState.teams = {
      sq1: squad(),
      shared: squad({ id: "shared", name: "Shared", projectId: undefined }),
      other: squad({ id: "other", name: "Other", projectId: "q" }),
    }
    agentTeamState.teammates = {
      m1: mate(),
      m2: mate({ id: "m2", teamId: "shared" }),
      m3: mate({ id: "m3", teamId: "other" }),
    }
    const rows = await searchCandidates(source(), "", { projectId: "p" })
    expect(rows.map((r) => r.id).sort()).toEqual(["m1", "m2"])
  })

  it("drops a teammate whose Squad is gone", async () => {
    agentTeamState.teams = {}
    expect(await searchCandidates(source(), "", {})).toEqual([])
  })

  it("snapshots what the teammate is, longest field last", async () => {
    agentTeamState.teammates = { m1: mate({ spawnPrompt: "Be exacting." }) }
    const body = await source().snapshot({
      entityKind: "teammate",
      id: "m1",
      title: "Reviewer",
      searchText: "",
    })
    expect(body).toBe("Reviewer (security)\n\nreads every diff\n\nBe exacting.")
  })

  it("reports a deleted teammate as gone rather than empty", async () => {
    agentTeamState.teammates = {}
    const candidate = { entityKind: "teammate" as const, id: "m1", title: "R", searchText: "" }
    expect(await source().snapshot(candidate)).toBeNull()
    expect(await source().fingerprint!(candidate)).toBeNull()
  })

  /**
   * A teammate row carries no `updatedAt`, so the fingerprint is the body
   * itself: the fields a snapshot reads are exactly the ones whose change must
   * make a staged chip stale.
   */
  it("goes stale when the prompt changes", async () => {
    const candidate = { entityKind: "teammate" as const, id: "m1", title: "R", searchText: "" }
    const before = await source().fingerprint!(candidate)
    agentTeamState.teammates = { m1: mate({ spawnPrompt: "Now be lenient." }) }
    expect(await source().fingerprint!(candidate)).not.toBe(before)
  })
})

describe("@msg: candidates", () => {
  const source = () => getEntityMentionSourceByPrefix("msg:")!

  beforeEach(() => {
    invalidateEntityMentionCaches()
    searchChatHistoryMock.mockReset()
    loadNewestMock.mockReset()
    bulkGetMock.mockReset()
    searchChatHistoryMock.mockResolvedValue({
      results: [],
      moreOlderHistory: false,
      indexIncomplete: false,
    })
    loadNewestMock.mockResolvedValue([])
    bulkGetMock.mockImplementation(async (ids: string[]) =>
      ids.map((id) => ({ id, title: id, projectId: "p" }))
    )
  })

  const hit = (over: Record<string, unknown> = {}) => ({
    messageId: "m1",
    sessionId: "s1",
    sessionTitle: "Restacking",
    projectId: "p",
    role: "assistant",
    createdAt: Date.UTC(2026, 7, 20),
    count: 1,
    at: 0,
    snippet: { text: "run /stack restack", positions: [] },
    score: 1,
    archived: false,
    otherBranchCount: 0,
    ...over,
  })

  // The point of the source: `@chat:` could only ever match a conversation by
  // its TITLE, and the tuned cross-conversation index was already there.
  it("searches message CONTENT through the ADR-0099 engine", async () => {
    searchChatHistoryMock.mockResolvedValue({ results: [hit()], moreOlderHistory: false })
    const rows = await searchCandidates(source(), "restack", { projectId: "p" })
    expect(searchChatHistoryMock).toHaveBeenCalledWith(
      expect.objectContaining({ query: "restack", projectId: "p", collapseBySession: false }),
      expect.objectContaining({ pendingRows: expect.any(Function) })
    )
    expect(rows).toHaveLength(1)
  })

  it("identifies a candidate by conversation AND message", async () => {
    searchChatHistoryMock.mockResolvedValue({ results: [hit()], moreOlderHistory: false })
    const [row] = await searchCandidates(source(), "restack", {})
    expect(row.id).toBe("s1#m1")
    expect(row.entityKind).toBe("message")
  })

  it("titles the row by conversation and subtitles it with the excerpt", async () => {
    bulkGetMock.mockResolvedValue([{ id: "s1", title: "Canonical restacking", updatedAt: 1 }])
    searchChatHistoryMock.mockResolvedValue({ results: [hit()], moreOlderHistory: false })
    const [row] = await searchCandidates(source(), "restack", {})
    expect(row.title).toBe("Canonical restacking")
    expect(row.subtitle).toContain("assistant")
    expect(row.subtitle).toContain("run /stack restack")
  })

  // A conversation link would land on the tail; the reference is to one turn.
  it("links to the message permalink, not to the conversation", async () => {
    searchChatHistoryMock.mockResolvedValue({ results: [hit()], moreOlderHistory: false })
    const [row] = await searchCandidates(source(), "restack", {})
    expect(row.href).toBe("/?session=s1&message=m1")
  })

  // Below the floor the engine would scan the whole resident haystack for one
  // letter — the same floor ⌘K applies.
  it("does not reach the engine for a one-character query", async () => {
    expect(await searchCandidates(source(), "r", {})).toEqual([])
    expect(searchChatHistoryMock).not.toHaveBeenCalled()
  })

  // `searchChatHistory` returns nothing for an empty query by design, so
  // "recent messages" has to come from the index directly.
  it("offers the newest messages for an empty query", async () => {
    loadNewestMock.mockResolvedValue([
      { messageId: "m9", sessionId: "s9", projectId: "p", role: "user", createdAt: 0, text: "hi" },
    ])
    bulkGetMock.mockResolvedValue([{ id: "s9", title: "Nine" }])
    const rows = await searchCandidates(source(), "", {})
    expect(searchChatHistoryMock).not.toHaveBeenCalled()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ id: "s9#m9", title: "Nine" })
  })

  it("keeps the newest list inside the active workspace", async () => {
    loadNewestMock.mockResolvedValue([
      { messageId: "a", sessionId: "sa", projectId: "p", role: "user", createdAt: 3, text: "x" },
      { messageId: "b", sessionId: "sb", projectId: "q", role: "user", createdAt: 2, text: "x" },
      // Pre-isolation rows carry no workspace stamp and must stay reachable.
      { messageId: "c", sessionId: "sc", projectId: "", role: "user", createdAt: 1, text: "x" },
    ])
    bulkGetMock.mockImplementation(async (ids: string[]) =>
      ids.map((id) => ({
        id,
        title: id,
        projectId: id === "sb" ? "q" : id === "sa" ? "p" : undefined,
      }))
    )
    const rows = await searchCandidates(source(), "", { projectId: "p" })
    expect(rows.map((r) => r.id)).toEqual(["sa#a", "sc#c"])
  })

  it("falls back to the session id when a conversation has no title", async () => {
    loadNewestMock.mockResolvedValue([
      { messageId: "m", sessionId: "s", projectId: "", role: "user", createdAt: 0, text: "x" },
    ])
    bulkGetMock.mockResolvedValue([{ id: "s", title: "" }])
    const [row] = await searchCandidates(source(), "", {})
    expect(row.title).toBe("s")
  })

  // The index rows know nothing about exposure or archiving; the same rule
  // `@chat:` and the engine apply has to be applied here too.
  it("leaves out conversations that are gone, embedded, or archived", async () => {
    loadNewestMock.mockResolvedValue(
      ["live", "gone", "aside", "old"].map((sessionId) => ({
        messageId: `m-${sessionId}`,
        sessionId,
        projectId: "",
        role: "user",
        createdAt: 0,
        text: "x",
      }))
    )
    bulkGetMock.mockResolvedValue([
      { id: "live", title: "Live" },
      undefined,
      { id: "aside", title: "Aside", kind: "subagent", parentSessionId: "live" },
      { id: "old", title: "Old", archivedAt: 5 },
    ])
    const rows = await searchCandidates(source(), "", {})
    expect(rows.map((r) => r.id)).toEqual(["live#m-live"])
  })

  // What `^` and `@msg:` read trails persistence by an idle drain; the message
  // the user just saw must be pickable now.
  it("flushes the index queue, without a backfill step, before reading", async () => {
    await searchCandidates(source(), "", {})
    expect(drainMock).toHaveBeenCalledWith(undefined, { backfill: false })
  })

  it("carries the owning conversation onto the candidate", async () => {
    searchChatHistoryMock.mockResolvedValue({ results: [hit()], moreOlderHistory: false })
    const [row] = await searchCandidates(source(), "restack", {})
    expect(row.sourceSessionId).toBe("s1")
  })

  it("caps the offered rows", async () => {
    searchChatHistoryMock.mockResolvedValue({
      results: Array.from({ length: 30 }, (_, i) => hit({ messageId: `m${i}` })),
      moreOlderHistory: false,
    })
    const rows = await searchCandidates(source(), "restack", {})
    // Twice the page, plus the one row that says whether another page has more.
    expect(searchChatHistoryMock.mock.calls[0][0].limit).toBe((ENTITY_MENTION_RESULT_LIMIT + 1) * 2)
    expect(rows).toHaveLength(ENTITY_MENTION_RESULT_LIMIT)
  })

  // A03: the conversation being composed in is left out by the engine, before
  // its limit, so a busy one cannot take every slot.
  it("leaves the current conversation out inside the engine's query", async () => {
    await searchCandidates(source(), "restack", { sessionId: "here", projectId: "p" })
    expect(searchChatHistoryMock).toHaveBeenCalledWith(
      expect.objectContaining({ excludeSessionIds: ["here"], includeUnscoped: true }),
      expect.anything()
    )
  })

  // A08: the index also matches a turn's reasoning and the labels of what it
  // referenced; a reference stages neither.
  it("offers only messages whose referable content holds the words searched for", async () => {
    storedMessages.set("reasoning-only", {
      id: "reasoning-only",
      sessionId: "s1",
      parts: [{ type: "reasoning", text: "restack plan" }],
    })
    storedMessages.set("mixed", {
      id: "mixed",
      sessionId: "s1",
      parts: [
        { type: "reasoning", text: "restack plan" },
        { type: "text", text: "Done." },
      ],
    })
    storedMessages.set("said", {
      id: "said",
      sessionId: "s1",
      parts: [{ type: "text", text: "We should RESTACK the\nbranch." }],
    })
    searchChatHistoryMock.mockResolvedValue({
      results: ["reasoning-only", "mixed", "said"].map((messageId) => hit({ messageId })),
      moreOlderHistory: false,
    })
    const rows = await searchCandidates(source(), "restack", {})
    expect(rows.map((r) => r.id)).toEqual(["s1#said"])
    expect(rows[0].subtitle).toContain("RESTACK the branch")
  })

  it("leaves a reasoning-only turn out of the newest list", async () => {
    loadNewestMock.mockResolvedValue([
      {
        messageId: "think",
        sessionId: "s1",
        projectId: "",
        role: "assistant",
        createdAt: 2,
        text: "x",
      },
      {
        messageId: "say",
        sessionId: "s1",
        projectId: "",
        role: "assistant",
        createdAt: 1,
        text: "x",
      },
    ])
    storedMessages.set("think", {
      id: "think",
      sessionId: "s1",
      parts: [{ type: "reasoning", text: "x" }],
    })
    const rows = await searchCandidates(source(), "", {})
    expect(rows.map((r) => r.id)).toEqual(["s1#say"])
  })

  // A04: the newest rows can all belong to conversations the list never offers.
  it("pages the newest list past rows it cannot offer", async () => {
    loadNewestMock.mockResolvedValue([
      ...Array.from({ length: 100 }, (_, i) => ({
        messageId: `other${String(i).padStart(3, "0")}`,
        sessionId: "elsewhere",
        projectId: "q",
        role: "user",
        createdAt: 100 + i,
        text: "x",
      })),
      { messageId: "mine", sessionId: "s1", projectId: "p", role: "user", createdAt: 1, text: "x" },
    ])
    bulkGetMock.mockImplementation(async (ids: string[]) =>
      ids.map((id) => ({ id, title: id, projectId: id === "elsewhere" ? "q" : "p" }))
    )
    const page = await searchEntityMentionCandidates(source(), "", { projectId: "p" })
    expect(page.candidates.map((r) => r.id)).toEqual(["s1#mine"])
    expect(page.coverage).toBeUndefined()
  })

  // A07: an empty or short list drawn from a half-built index says so.
  it("says the newest list was drawn from an index still being built", async () => {
    searchIndexComplete = false
    const page = await searchEntityMentionCandidates(source(), "", {})
    expect(page.coverage).toBe("indexing")
    searchChatHistoryMock.mockResolvedValue({
      results: [],
      moreOlderHistory: false,
      indexIncomplete: true,
    })
    expect((await searchEntityMentionCandidates(source(), "restack", {})).coverage).toBe("indexing")
  })
})

describe("@prompt: source", () => {
  const source = () => getEntityMentionSourceByPrefix("prompt:")!
  const ctx = { projectId: "p", sessionId: "s9" }

  beforeEach(() => {
    searchOwnPromptsMock.mockReset().mockResolvedValue([])
    promptReferenceTextMock.mockReset()
    promptFingerprintMock.mockReset()
    drainMock.mockClear()
  })

  it("hands the query and the composer's place to the prompt module", async () => {
    const row = candidate({ entityKind: "prompt", id: "s1#m1", insertText: "ship it" })
    searchOwnPromptsMock.mockResolvedValue([row])
    await expect(source().search!("deploy", ctx)).resolves.toEqual({ candidates: [row] })
    expect(searchOwnPromptsMock).toHaveBeenCalledWith("deploy", ctx)
  })

  it("flushes the index queue, without a backfill step, before reading", async () => {
    await source().search!("", ctx)
    expect(drainMock).toHaveBeenCalledWith(undefined, { backfill: false })
    expect(searchOwnPromptsMock).toHaveBeenCalledWith("", ctx)
  })

  it("does not search on a one-character query", async () => {
    await expect(source().search!("d", ctx)).resolves.toEqual({ candidates: [] })
    expect(searchOwnPromptsMock).not.toHaveBeenCalled()
    expect(drainMock).not.toHaveBeenCalled()
  })

  it("reads the body and the version by reference id", async () => {
    promptReferenceTextMock.mockResolvedValue("ship it")
    promptFingerprintMock.mockResolvedValue("1:abc")
    const row = candidate({ entityKind: "prompt", id: "s1#m1" })
    await expect(source().snapshot(row)).resolves.toBe("ship it")
    await expect(source().fingerprint!(row)).resolves.toBe("1:abc")
    expect(promptReferenceTextMock).toHaveBeenCalledWith("s1#m1")
    expect(promptFingerprintMock).toHaveBeenCalledWith("s1#m1")
  })

  it("never copies the insertable words onto a staged chip", () => {
    const selection = entitySelectionFrom(
      candidate({ entityKind: "prompt", id: "s1#m1", insertText: "ship it" }),
      "ship it"
    )
    expect("insertText" in selection).toBe(false)
  })
})

describe("untrusted wrapping for a message", () => {
  // A `@msg:` body deliberately carries the tool OUTPUT the transcript snapshot
  // drops — the part most likely to be text the web wrote.
  it("wraps a referenced message", () => {
    expect(entitySnapshotBody("message", "whatever a tool returned")).toContain(
      "whatever a tool returned"
    )
    expect(entitySnapshotBody("message", "x")).not.toBe("x")
  })
})

describe("@result: candidates", () => {
  const source = () => getEntityMentionSourceByPrefix("result:")!

  const resultRow = (over: Record<string, unknown> = {}) => ({
    resultId: "m1:1",
    messageId: "m1",
    sessionId: "s1",
    projectId: "p",
    createdAt: 1_000,
    kind: "tool",
    toolName: "Read",
    title: "/tmp/a.txt",
    preview: "the file body",
    bytes: 2_400,
    searchText: "read /tmp/a.txt the file body",
    ...over,
  })

  beforeEach(() => {
    invalidateEntityMentionCaches()
    loadNewestResultsMock.mockReset().mockResolvedValue([])
    bulkGetMock
      .mockReset()
      .mockImplementation(async (ids: string[]) => ids.map((id) => ({ id, title: id })))
  })

  it("leaves out results from embedded or archived conversations", async () => {
    loadNewestResultsMock.mockResolvedValue([
      resultRow({ resultId: "keep", sessionId: "s1" }),
      resultRow({ resultId: "sub", sessionId: "s2" }),
      resultRow({ resultId: "arch", sessionId: "s3" }),
    ])
    bulkGetMock.mockResolvedValue([
      { id: "s1", title: "One" },
      { id: "s2", title: "Two", kind: "subagent", parentSessionId: "s1" },
      { id: "s3", title: "Three", archivedAt: 1 },
    ])
    const rows = await searchCandidates(source(), "", {})
    expect(rows.map((r) => r.id)).toEqual(["keep"])
    expect(rows[0].sourceSessionId).toBe("s1")
  })

  // The empty query IS the `^` case: the most recent results, by index walk.
  it("lists the newest results for an empty query", async () => {
    loadNewestResultsMock.mockResolvedValue([resultRow()])
    const rows = await searchCandidates(source(), "", {})
    expect(resultPageQueries).toEqual([{ needle: "", limit: ENTITY_MENTION_RESULT_LIMIT + 1 }])
    expect(rows[0]).toMatchObject({ entityKind: "result", id: "m1:1", title: "/tmp/a.txt" })
  })

  it("searches the index for a non-empty query", async () => {
    loadNewestResultsMock.mockResolvedValue([resultRow()])
    await searchCandidates(source(), "grep", {})
    expect(resultPageQueries).toEqual([{ needle: "grep", limit: ENTITY_MENTION_RESULT_LIMIT + 1 }])
  })

  // A04: what the list may offer is decided inside the index walk, so newer
  // results from another workspace cannot fill the read.
  it("lets the index walk decide the workspace and the conversations offered", async () => {
    loadNewestResultsMock.mockResolvedValue([
      ...Array.from({ length: 40 }, (_, i) => resultRow({ resultId: `q${i}`, projectId: "q" })),
      resultRow({ resultId: "mine", projectId: "p" }),
    ])
    const rows = await searchCandidates(source(), "", { projectId: "p" })
    expect(rows.map((r) => r.id)).toEqual(["mine"])
  })

  // A row says what it is about to inline; a 2 MB file read and a one-line
  // command look identical without it.
  it("says the tool, the size and the excerpt on the row", async () => {
    loadNewestResultsMock.mockResolvedValue([resultRow()])
    const [row] = await searchCandidates(source(), "", {})
    expect(row.subtitle).toContain("Read")
    expect(row.subtitle).toContain("2.4 kB")
    expect(row.subtitle).toContain("the file body")
  })

  it("links back to the message that produced it", async () => {
    loadNewestResultsMock.mockResolvedValue([resultRow()])
    const [row] = await searchCandidates(source(), "", {})
    expect(row.href).toBe("/?session=s1&message=m1")
  })

  it("keeps the list inside the active workspace, sparing pre-isolation rows", async () => {
    loadNewestResultsMock.mockResolvedValue([
      resultRow({ resultId: "a", projectId: "p" }),
      resultRow({ resultId: "b", projectId: "q" }),
      resultRow({ resultId: "c", projectId: "" }),
    ])
    const rows = await searchCandidates(source(), "", { projectId: "p" })
    expect(rows.map((r) => r.id)).toEqual(["a", "c"])
  })

  it("caps the offered rows", async () => {
    loadNewestResultsMock.mockResolvedValue(
      Array.from({ length: 40 }, (_, i) => resultRow({ resultId: `r${i}` }))
    )
    expect(await searchCandidates(source(), "", {})).toHaveLength(ENTITY_MENTION_RESULT_LIMIT)
  })
})

// G01: a history list narrowed by conversation, speaker and period, and paged.
describe("narrowing a history list", () => {
  const msg = () => getEntityMentionSourceByPrefix("msg:")!
  const results = () => getEntityMentionSourceByPrefix("result:")!
  const NOW = new Date(2026, 11, 13, 15, 0).getTime()
  const DAY = 86_400_000
  let nowSpy: jest.SpyInstance<number, []>

  const row = (
    messageId: string,
    sessionId: string,
    createdAt: number,
    over: Record<string, unknown> = {}
  ) => ({
    messageId,
    sessionId,
    projectId: "p",
    role: "user",
    createdAt,
    text: `note ${messageId}`,
    ...over,
  })
  const ids = (page: { candidates: readonly EntityMentionCandidate[] }) =>
    page.candidates.map((c) => c.id)

  beforeEach(() => {
    nowSpy = jest.spyOn(Date, "now").mockReturnValue(NOW)
    invalidateEntityMentionCaches()
    searchChatHistoryMock.mockReset().mockResolvedValue({
      results: [],
      moreOlderHistory: false,
      indexIncomplete: false,
    })
    loadNewestMock.mockReset().mockResolvedValue([])
    loadNewestResultsMock.mockReset().mockResolvedValue([])
    // Every conversation has the same title: the scope must be by id.
    bulkGetMock
      .mockReset()
      .mockImplementation(async (sessionIds: string[]) =>
        sessionIds.map((id) => ({ id, title: "Plan", projectId: "p" }))
      )
  })

  afterEach(() => nowSpy.mockRestore())

  it("reads a period from the start of a local day", () => {
    const back = (days: number) => {
      const day = new Date(NOW)
      day.setHours(0, 0, 0, 0)
      day.setDate(day.getDate() - days)
      return day.getTime()
    }
    expect(historyPeriodBounds(undefined, NOW)).toEqual({})
    expect(historyPeriodBounds("week", NOW)).toEqual({ after: back(7) })
    expect(historyPeriodBounds("month", NOW)).toEqual({ after: back(30) })
    expect(historyPeriodBounds("year", NOW)).toEqual({ after: back(365) })
    expect(historyPeriodBounds("older", NOW)).toEqual({ before: back(365) })
  })

  it("asks for one page at least and the cap at most", () => {
    expect(refinedPageCount({})).toBe(1)
    expect(refinedPageCount({ refine: { pages: 0 } })).toBe(1)
    expect(refinedPageCount({ refine: { pages: 3 } })).toBe(3)
    expect(refinedPageCount({ refine: { pages: 99 } })).toBe(ENTITY_MENTION_MAX_PAGES)
    expect(refinedPageCount({ refine: { pages: Number.NaN } })).toBe(1)
  })

  it("keeps the conversation the list was narrowed to, though another shares its title", async () => {
    loadNewestMock.mockResolvedValue([row("a1", "sa", 5), row("b1", "sb", 4), row("a2", "sa", 3)])
    const page = await searchEntityMentionCandidates(msg(), "", {
      refine: { sourceSessionId: "sb" },
    })
    expect(ids(page)).toEqual(["sb#b1"])
    expect(sessionRangeReads[0]).toMatchObject({ sessionId: "sb", offset: 0 })
  })

  it("searches inside one conversation by what a reference would stage, not the engine", async () => {
    loadNewestMock.mockResolvedValue([
      row("a1", "sa", 5, { text: "deploy the plan" }),
      row("a2", "sa", 4, { text: "lunch" }),
      row("b1", "sb", 3, { text: "deploy the plan" }),
    ])
    const page = await searchEntityMentionCandidates(msg(), "deploy", {
      refine: { sourceSessionId: "sa" },
    })
    expect(searchChatHistoryMock).not.toHaveBeenCalled()
    expect(ids(page)).toEqual(["sa#a1"])
    expect(page.candidates[0].subtitle).toContain("deploy the plan")
  })

  it("keeps one speaker's messages", async () => {
    loadNewestMock.mockResolvedValue([row("u", "s", 3), row("a", "s", 2, { role: "assistant" })])
    expect(
      ids(await searchEntityMentionCandidates(msg(), "", { refine: { speaker: "assistant" } }))
    ).toEqual(["s#a"])
  })

  it("keeps the messages inside the chosen period, across months", async () => {
    loadNewestMock.mockResolvedValue([
      row("new", "s", NOW - 2 * DAY),
      row("mid", "s", NOW - 60 * DAY),
      row("old", "s", NOW - 400 * DAY),
    ])
    expect(
      ids(await searchEntityMentionCandidates(msg(), "", { refine: { period: "month" } }))
    ).toEqual(["s#new"])
    expect(
      ids(await searchEntityMentionCandidates(msg(), "", { refine: { period: "year" } }))
    ).toEqual(["s#new", "s#mid"])
    expect(
      ids(await searchEntityMentionCandidates(msg(), "", { refine: { period: "older" } }))
    ).toEqual(["s#old"])
  })

  it("hands the speaker and the period to the engine, before its limit", async () => {
    await searchEntityMentionCandidates(msg(), "deploy", {
      refine: { speaker: "user", period: "week" },
    })
    expect(searchChatHistoryMock.mock.calls[0][0]).toMatchObject({
      roles: ["user"],
      after: historyPeriodBounds("week", NOW).after,
    })
  })

  it("lists a further page when asked, and says while there is one", async () => {
    loadNewestMock.mockResolvedValue(
      Array.from({ length: 30 }, (_, i) => row(`m${String(i).padStart(2, "0")}`, "s", 100 - i))
    )
    const first = await searchEntityMentionCandidates(msg(), "", {})
    expect(first.candidates).toHaveLength(ENTITY_MENTION_RESULT_LIMIT)
    expect(first.more).toBe(true)
    const second = await searchEntityMentionCandidates(msg(), "", { refine: { pages: 2 } })
    expect(second.candidates).toHaveLength(ENTITY_MENTION_RESULT_LIMIT * 2)
    expect(ids(second).slice(0, ENTITY_MENTION_RESULT_LIMIT)).toEqual(ids(first))
    expect(second.more).toBe(true)
    const third = await searchEntityMentionCandidates(msg(), "", { refine: { pages: 3 } })
    expect(third.candidates).toHaveLength(30)
    expect(third.more).toBeUndefined()
  })

  it("offers no further page when this one holds every match", async () => {
    loadNewestMock.mockResolvedValue(
      Array.from({ length: ENTITY_MENTION_RESULT_LIMIT }, (_, i) => row(`m${i}`, "s", 100 - i))
    )
    const page = await searchEntityMentionCandidates(msg(), "", {})
    expect(page.candidates).toHaveLength(ENTITY_MENTION_RESULT_LIMIT)
    expect(page.more).toBeUndefined()
  })

  it("asks the engine for the pages wanted, and offers more while it stopped early", async () => {
    searchChatHistoryMock.mockResolvedValue({
      results: [],
      moreOlderHistory: true,
      indexIncomplete: false,
    })
    const page = await searchEntityMentionCandidates(msg(), "deploy", { refine: { pages: 2 } })
    expect(searchChatHistoryMock.mock.calls[0][0].limit).toBe(
      (ENTITY_MENTION_RESULT_LIMIT * 2 + 1) * 2
    )
    expect(page.more).toBe(true)
  })

  it("narrows `^` to one conversation and a period, and pages it", async () => {
    loadNewestResultsMock.mockResolvedValue(
      Array.from({ length: 15 }, (_, i) => ({
        resultId: `m${i}:0`,
        messageId: `m${i}`,
        sessionId: i % 2 ? "sb" : "sa",
        projectId: "p",
        createdAt: NOW - i * DAY,
        kind: "tool",
        toolName: "Read",
        title: `file ${i}`,
        preview: "body",
        bytes: 4,
        searchText: "read body",
      }))
    )
    const page = await searchEntityMentionCandidates(results(), "", {
      refine: { sourceSessionId: "sa", period: "month" },
    })
    expect(resultPageOptions[0]).toMatchObject({
      sessionId: "sa",
      after: historyPeriodBounds("month", NOW).after,
      limit: ENTITY_MENTION_RESULT_LIMIT + 1,
      scanLimit: 5_000,
    })
    expect(page.candidates.every((c) => c.sourceSessionId === "sa")).toBe(true)
    expect(page.more).toBeUndefined()
    const older = await searchEntityMentionCandidates(results(), "", {
      refine: { period: "older", pages: 2 },
    })
    expect(resultPageOptions[1]).toMatchObject({
      before: { createdAt: historyPeriodBounds("older", NOW).before, resultId: "" },
      limit: ENTITY_MENTION_RESULT_LIMIT * 2 + 1,
      scanLimit: 10_000,
    })
    expect(older.candidates).toEqual([])
    const all = await searchEntityMentionCandidates(results(), "", {})
    expect(all.candidates).toHaveLength(ENTITY_MENTION_RESULT_LIMIT)
    expect(all.more).toBe(true)
  })

  it("offers its refinements only where the history is this device's own", async () => {
    expect(await msg().refinements?.()).toEqual(["source", "speaker", "period"])
    expect(await getEntityMentionSourceByPrefix("prompt:")!.refinements?.()).toEqual([
      "source",
      "period",
    ])
    expect(await results().refinements?.()).toEqual(["source", "period"])
    // A paired device's search is the host's, which takes no refinement yet.
    hostProfile = "mobile-companion"
    try {
      expect(await msg().refinements?.()).toEqual([])
      expect(await results().refinements?.()).toEqual([])
    } finally {
      hostProfile = "web-standalone"
    }
  })
})

describe("shortcut characters", () => {
  afterEach(() => {
    __resetEntityMentionSourcesForTests()
  })

  it("exposes the result source's shortcut to the trigger detector", () => {
    expect(entityMentionShortcuts()).toEqual([
      { shortcut: "^", prefix: "result:", entityKind: "result" },
    ])
  })

  it("refuses a shortcut that is not one character", () => {
    expect(() =>
      registerEntityMentionSource({
        ...fakeSource("custom", "custom:"),
        shortcut: "^^",
      })
    ).toThrow(/one character/)
  })

  // `@` is the namespace root; `!` and `#` are first-line modes that claim
  // their whole line and would swallow the shortcut's query.
  it.each([["@"], ["!"], ["#"], ["/"]])("refuses the reserved character %s", (char) => {
    expect(() =>
      registerEntityMentionSource({ ...fakeSource("custom", "custom:"), shortcut: char })
    ).toThrow(/one character/)
  })

  it("refuses a shortcut another source already claims", () => {
    expect(() =>
      registerEntityMentionSource({ ...fakeSource("custom", "custom:"), shortcut: "^" })
    ).toThrow(/already used by "result"/)
  })

  it("allows a source with no shortcut at all", () => {
    expect(() => registerEntityMentionSource(fakeSource("custom", "custom:"))).not.toThrow()
  })
})

describe("history sources on a paired device", () => {
  const host = {
    search: jest.fn(),
    read: jest.fn(),
    fingerprint: jest.fn(),
  }

  beforeEach(() => {
    hostProfile = "mobile-companion"
    host.search
      .mockReset()
      .mockImplementation(async (kind: string) => [
        candidate({ entityKind: kind as EntitySelectionKind, id: `host-${kind}` }),
      ])
    host.read.mockReset().mockImplementation(async (_kind: string, id: string) => ({
      id,
      fingerprint: "host-fp",
      body: `host body of ${id}`,
    }))
    host.fingerprint.mockReset().mockResolvedValue("host-fp")
    __setHostHistoryReferenceClientForTests(host)
    searchChatHistoryMock.mockReset()
    searchOwnPromptsMock.mockReset()
    loadNewestMock.mockReset()
    loadNewestResultsMock.mockReset()
    promptReferenceTextMock.mockReset()
    promptFingerprintMock.mockReset()
  })

  afterEach(() => {
    hostProfile = "web-standalone"
    __setHostHistoryReferenceClientForTests(null)
  })

  // The fragment a phone syncs is not where `@msg:` has to look; the host is.
  it.each([
    ["msg:", "message"],
    ["prompt:", "prompt"],
    ["result:", "result"],
  ] as const)("%s asks the host and never reads the copy", async (prefix, kind) => {
    const source = getEntityMentionSourceByPrefix(prefix)!
    const ctx = { projectId: "p", sessionId: "s" }
    await expect(searchEntityMentionCandidates(source, "deploy", ctx)).resolves.toEqual({
      candidates: [
        candidate({
          entityKind: kind,
          id: `host-${kind}`,
          ...(kind === "message" ? { referenceTitle: "Prefers pnpm" } : {}),
        }),
      ],
    })
    expect(host.search).toHaveBeenCalledWith(kind, "deploy", ctx)

    const picked = candidate({ entityKind: kind, id: "s1#m1" })
    await expect(source.snapshot(picked)).resolves.toBe("host body of s1#m1")
    await expect(source.fingerprint!(picked)).resolves.toBe("host-fp")
    expect(host.read).toHaveBeenCalledWith(kind, "s1#m1")
    expect(host.fingerprint).toHaveBeenCalledWith(kind, "s1#m1")

    expect(searchChatHistoryMock).not.toHaveBeenCalled()
    expect(searchOwnPromptsMock).not.toHaveBeenCalled()
    expect(resultPageQueries).toEqual([])
    expect(loadNewestMock).not.toHaveBeenCalled()
    expect(loadNewestResultsMock).not.toHaveBeenCalled()
    expect(promptReferenceTextMock).not.toHaveBeenCalled()
    expect(promptFingerprintMock).not.toHaveBeenCalled()
  })

  // B05: one host read answers body and version together — no second round
  // trip, and the two cannot describe different instants.
  it.each([
    ["msg:", "message"],
    ["prompt:", "prompt"],
    ["result:", "result"],
  ] as const)("%s captures body and version in one host read", async (prefix, kind) => {
    const source = getEntityMentionSourceByPrefix(prefix)!
    const picked = candidate({ entityKind: kind, id: "s1#m1" })
    await expect(captureEntitySnapshot(source, picked)).resolves.toEqual({
      body: "host body of s1#m1",
      fingerprint: "host-fp",
    })
    expect(host.read).toHaveBeenCalledTimes(1)
    expect(host.fingerprint).not.toHaveBeenCalled()
  })

  // A body from this device's copy cannot vouch for the host's version, so it
  // carries none: the chip is un-checkable, never falsely current.
  it("captures from the copy without a version when the host cannot answer", async () => {
    host.read.mockRejectedValue(new Error("offline"))
    promptReferenceTextMock.mockResolvedValue("copy body")
    const source = getEntityMentionSourceByPrefix("prompt:")!
    const capture = await captureEntitySnapshot(
      source,
      candidate({ entityKind: "prompt", id: "s1#m1" })
    )
    expect(capture).toEqual({ body: "copy body" })
    expect(promptFingerprintMock).not.toHaveBeenCalled()
  })

  it("marks a list read from the copy when the host cannot answer", async () => {
    host.search.mockRejectedValue(new Error("offline"))
    const row = candidate({ entityKind: "prompt", id: "s1#m1" })
    searchOwnPromptsMock.mockResolvedValue([row])
    await expect(
      searchEntityMentionCandidates(getEntityMentionSourceByPrefix("prompt:")!, "deploy", {})
    ).resolves.toEqual({ candidates: [row], reach: "device-copy" })
  })

  it("leaves every other source on this device's database", async () => {
    listSessionsMock.mockResolvedValue([{ id: "s", title: "T", updatedAt: 0 }])
    await searchEntityMentionCandidates(getEntityMentionSourceByPrefix("chat:")!, "", {})
    expect(listSessionsMock).toHaveBeenCalled()
    expect(host.search).not.toHaveBeenCalled()
  })
})

describe("@canvas: source", () => {
  beforeEach(() => {
    artifactState.canvasDocuments = {
      c1: {
        id: "c1",
        title: "Spec",
        content: "# Spec body",
        language: "markdown",
        type: "text",
        projectId: "p1",
        updatedAt: new Date(2_000),
      },
      c2: {
        id: "c2",
        title: "Script",
        content: "print(1)",
        language: "python",
        type: "code",
        updatedAt: new Date(3_000),
      },
      c3: {
        id: "c3",
        title: "Other",
        content: "x",
        language: "markdown",
        type: "text",
        projectId: "p2",
        updatedAt: new Date(1_000),
      },
    }
  })

  it("lists workspace and shared documents, newest first", async () => {
    const source = getEntityMentionSource("canvas")!
    const rows = await source.load!({ projectId: "p1" })
    expect(rows.map((row) => row.id)).toEqual(["c2", "c1"])
    expect(rows[1]).toMatchObject({
      entityKind: "canvas",
      title: "Spec",
      subtitle: "text · markdown",
    })
  })

  it("snapshots the document body and fingerprints its update time", async () => {
    const source = getEntityMentionSource("canvas")!
    const candidate = { entityKind: "canvas" as const, id: "c1", title: "Spec", searchText: "" }
    await expect(source.snapshot(candidate)).resolves.toBe("# Spec body")
    await expect(source.fingerprint!(candidate)).resolves.toBe("2000")
    await expect(source.snapshot({ ...candidate, id: "gone" })).resolves.toBeNull()
    await expect(source.fingerprint!({ ...candidate, id: "gone" })).resolves.toBeNull()
  })
})

describe("scoped aside mention discovery", () => {
  const parent = { id: "parent", title: "Research", updatedAt: 1, projectId: "p" }
  const aside = {
    id: "aside",
    title: "Counterexample",
    updatedAt: 2,
    kind: "resource-workbench",
    surfaceBinding: { kind: "session", sessionId: "parent" },
  }
  const msg = {
    messageId: "m-aside",
    sessionId: "aside",
    projectId: "",
    role: "assistant",
    createdAt: 1,
    text: "needle",
  }
  beforeEach(() => {
    invalidateEntityMentionCaches()
    loadNewestMock.mockResolvedValue([msg])
    searchChatHistoryMock.mockResolvedValue({
      results: [
        { ...msg, sessionTitle: "Counterexample", snippet: { text: "needle", positions: [] } },
      ],
    })
  })
  async function offer(rows: unknown[], prefix: "chat:" | "msg:", query = "", ctx = {}) {
    listSessionsMock.mockResolvedValue(rows)
    bulkGetMock.mockImplementation(async (ids: string[]) =>
      ids.map((id) => rows.find((s) => (s as { id: string }).id === id))
    )
    return searchCandidates(getEntityMentionSourceByPrefix(prefix)!, query, ctx)
  }
  it.each(["chat:", "msg:"] as const)(
    "offers labelled scoped asides through %s",
    async (prefix) => {
      const result = await offer([parent, aside], prefix, "", {
        projectId: "p",
        sessionId: "parent",
      })
      expect(result).toHaveLength(1)
      expect(result[0].title).toContain("Counterexample")
      expect(result[0].title).toContain("Side chat of “Research”")
      expect(result[0].href).toContain("session=aside")
      expect(await offer([parent, aside], prefix, "", { sessionId: "aside" })).not.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: prefix === "chat:" ? "aside" : "aside#m-aside" }),
        ])
      )
    }
  )
  it.each(["chat:", "msg:"] as const)("inherits parent eligibility in %s", async (prefix) => {
    for (const excluded of [
      undefined,
      { ...parent, archivedAt: 1 },
      { ...parent, projectId: "other" },
      { ...parent, platformBinding: { conversationKey: "im" } },
    ]) {
      invalidateEntityMentionCaches()
      const result = await offer([aside, ...(excluded ? [excluded] : [])], prefix, "", {
        projectId: "p",
      })
      expect(result).toEqual([])
    }
  })
  it("filters current, missing and out-of-scope aside content hits instead of falling back to raw titles", async () => {
    expect(await offer([aside], "msg:", "needle")).toEqual([])
    expect(await offer([parent, aside], "msg:", "needle", { sessionId: "aside" })).toEqual([])
    const results = await offer([parent, aside], "msg:", "needle", { projectId: "p" })
    expect(results[0].title).toContain("Side chat of “Research”")
    expect(searchChatHistoryMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ includeScopedAsides: true }),
      expect.anything()
    )
  })
  it.each(["chat:", "msg:"] as const)(
    "matches owner-visible aside titles in %s while independently filtering the staged title",
    async (prefix) => {
      const hidden = "[Withheld: personal content of Host owner]"
      withholdTitles("personal", ["parent", "aside"])
      const results = await offer(
        [parent, aside],
        prefix,
        prefix === "chat:" ? "counterexample" : ""
      )
      expect(results).toHaveLength(1)
      expect(results[0].title).toContain("Counterexample")
      expect(results[0].title).toContain("Research")
      const staged = entitySelectionFrom(
        results[0],
        "public excerpt outside the private title's provenance"
      )
      expect(staged.title).toBe(hidden)
      expect(JSON.stringify(staged)).not.toMatch(/Counterexample|Research/)
    }
  )

  it("keeps an aside out when its parent's derived title is withheld", async () => {
    withholdTitles("owner", ["parent"])
    const results = await offer([parent, aside], "chat:")
    expect(results.map((c) => c.id)).not.toContain("aside")
  })
})
