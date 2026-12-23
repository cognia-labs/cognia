import { createFakeMeetingHost } from "./meeting.test-helpers"
import { MeetingStore } from "./store"
import type { MeetingOperation, MeetingPage, MeetingSession } from "./types"

function sampleSession(overrides: Partial<MeetingSession> = {}): MeetingSession {
  return {
    id: "mtg_1",
    schemaVersion: 1,
    requestId: "req_1",
    mode: "participant-bot",
    provider: "feishu",
    ref: {
      provider: "feishu",
      connectionRef: "conn_feishu_bot_1",
      principalKind: "bot",
      issuer: "https://accounts.feishu.cn",
      number: "123456789",
      instanceId: "7453201511283036672",
    },
    connectionRef: "conn_feishu_bot_1",
    attendance: "joined",
    capture: "live",
    artifact: "none",
    personalEvidence: "none",
    controlRevision: 2,
    contentRevision: 0,
    generation: 1,
    deadlineAt: 10_000_000,
    coverage: {
      segmentCount: 0,
      unknownSpeakerCount: 0,
      rawBytes: 0,
      gaps: [],
      sharedDocuments: [],
    },
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  }
}

function sampleOp(sessionId = "mtg_1"): MeetingOperation {
  return {
    operationId: "op_1",
    sessionId,
    requestId: "req_1",
    kind: "create",
    generation: 1,
    status: "succeeded",
    createdAt: 1_000,
    updatedAt: 1_000,
  }
}

describe("MeetingStore: transactional page commit, stop race fence, caps, retention", () => {
  it("recovers a crashed publisher and rejects late acknowledgements from the old lease", async () => {
    const host = createFakeMeetingHost()
    let now = 1_000
    const first = new MeetingStore(host.ctx.dexie!, () => now)
    const second = new MeetingStore(host.ctx.dexie!, () => now)
    const session = sampleSession()
    session.ref.accountId = host.accounts[0]!.id
    await first.createSession(session, sampleOp())
    const [claim, competing] = await Promise.all([
      first.claimEvent(session.id, "old"),
      second.claimEvent(session.id, "competing"),
    ])
    expect(claim?.event.payload.attendance).toBe("joined")
    expect(competing).toBeUndefined()
    now += 60_000
    const retry = await second.claimEvent(session.id, "replacement")
    expect(retry).toEqual(claim)
    await first.finishEvent(session.id, "old", true)
    expect(await second.ownsEvent(session.id, "replacement")).toBe(true)
    await second.finishEvent(session.id, "replacement", true)
    expect(await first.dueEventSessions()).toEqual([])
  })

  it("prunes outstanding artifact notifications without removing status events", async () => {
    const host = createFakeMeetingHost()
    const store = new MeetingStore(host.ctx.dexie!, () => 100_000_000)
    const session = sampleSession({ attendance: "left" })
    session.ref.accountId = host.accounts[0]!.id
    await store.createSession(session, sampleOp())
    await store.saveArtifact({
      id: "art_private",
      sessionId: session.id,
      kind: "summary",
      coverageRevision: 1,
      title: "Private",
      markdown: "Private content",
      citations: [],
      privateOnly: true,
      coverageSummary: {
        segmentCount: 1,
        unknownSpeakerCount: 0,
        gapCount: 0,
        sharedDocMissingCount: 0,
        partialReasons: [],
      },
      createdAt: 1_000,
      updatedAt: 1_000,
    })
    const queues = await host.ctx.dexie!.table("eventOutbox").toArray()
    expect(queues).toMatchObject([
      {
        events: [
          { eventType: "meeting.session.status" },
          {
            eventType: "meeting.artifact.ready",
            payload: { artifactId: "art_private", kind: "summary" },
          },
        ],
      },
    ])
    expect(JSON.stringify(queues)).not.toContain("Private")
    const result = await store.pruneExpiredData({
      rawRetentionHours: 1,
      transcriptRetentionDays: 1,
      summaryRetentionDays: 1,
    })
    expect(result.prunedArtifacts).toBe(1)
    expect((await store.claimEvent(session.id, "status"))?.event.payload.attendance).toBe("left")
    expect(await store.finishEvent(session.id, "status", true)).toBe(false)
    expect(await store.dueEventSessions()).toEqual([])
  })

  it("replays the original join request but rejects a competing join without a revision", async () => {
    const store = new MeetingStore(createFakeMeetingHost().ctx.dexie!)
    await store.createSession(sampleSession({ attendance: "prepared" }), sampleOp())
    const args = { sessionId: "mtg_1", requestId: "join", operationId: "op_join" }
    const first = await store.commitJoinIntent(args)
    const replay = await store.commitJoinIntent({ ...args, operationId: "op_replay" })
    expect(replay.duplicate).toBe(true)
    expect(replay.operation).toEqual(first.operation)
    await expect(
      store.commitJoinIntent({ ...args, requestId: "other", operationId: "op_other" })
    ).rejects.toMatchObject({ code: "revision-conflict" })
    expect(await store.listOperations(args.sessionId)).toHaveLength(2)
  })

  it("allows only the matching pending join to dispatch once at the reserved generation", async () => {
    const store = new MeetingStore(createFakeMeetingHost().ctx.dexie!)
    await store.createSession(sampleSession({ attendance: "prepared" }), sampleOp())
    const { session, operation } = await store.commitJoinIntent({
      sessionId: "mtg_1",
      requestId: "join",
      operationId: "op_join",
    })
    await expect(
      store.markJoinDispatched(session.id, "op_1", session.generation)
    ).rejects.toMatchObject({
      code: "revision-conflict",
    })
    await expect(
      store.markJoinDispatched(session.id, operation.operationId, session.generation + 1)
    ).rejects.toMatchObject({ code: "revision-conflict" })
    expect((await store.getSession(session.id))?.joinDispatched).toBe(false)
    const dispatch = () =>
      store.markJoinDispatched(session.id, operation.operationId, session.generation)
    await expect(dispatch()).resolves.toMatchObject({ dispatched: true })
    await expect(dispatch()).resolves.toMatchObject({ dispatched: false })
  })

  it("fences late page commits when generation was bumped by stop (stop vs page-commit race)", async () => {
    const host = createFakeMeetingHost()
    const store = new MeetingStore(host.ctx.dexie!, () => 2_000)
    await store.createSession(sampleSession(), sampleOp())

    // Stop fences generation 1 -> 2.
    await store.fenceSessionForStop({
      sessionId: "mtg_1",
      requestId: "stop_1",
      operationId: "op_stop",
      reason: "user-stop",
    })

    const page: MeetingPage = {
      items: [
        {
          providerEventId: "ev_late",
          eventType: "transcript_received",
          displayName: "Alice",
          speakerId: "ou_alice",
          text: "Late text after stop",
          finality: "final",
          raw: { text: "Late text after stop" },
        },
      ],
      nextCursor: "tok_late",
      hasMore: false,
      observedAt: 2_000,
      rawBytes: 128,
    }

    const res = await store.commitPage({
      sessionId: "mtg_1",
      expectedGeneration: 1,
      page,
      maxRawBytes: 50_000_000,
    })
    expect(res.committed).toBe(false)
    expect(res.reason).toBe("fenced")
    expect(await store.listSegments("mtg_1")).toHaveLength(0)
    expect((await store.getSession("mtg_1"))?.cursor).toBeUndefined()
  })

  it("deduplicates pages, never overwrites distinct observations for same speaker+time, and leaves controlRevision untouched", async () => {
    const host = createFakeMeetingHost()
    const store = new MeetingStore(host.ctx.dexie!, () => 3_000)
    await store.createSession(sampleSession(), sampleOp())

    const page: MeetingPage = {
      items: [
        {
          providerEventId: "ev_1",
          itemKey: "seg_key_1",
          providerRevision: "1",
          eventType: "transcript_received",
          speakerId: "ou_a",
          displayName: "Alice",
          startTimeMs: 5_000,
          text: "Initial draft",
          finality: "provisional",
          raw: { id: "ev_1" },
        },
        {
          providerEventId: "ev_2",
          eventType: "transcript_received",
          displayName: "Alice",
          startTimeMs: 5_000,
          text: "Second distinct utterance without revision key",
          finality: "unknown",
          raw: { id: "ev_2" },
        },
      ],
      nextCursor: "tok_1",
      hasMore: false,
      observedAt: 3_000,
      rawBytes: 256,
    }

    const r1 = await store.commitPage({
      sessionId: "mtg_1",
      expectedGeneration: 1,
      page,
      maxRawBytes: 50_000_000,
    })
    expect(r1.committed).toBe(true)
    expect(r1.insertedSegments).toBe(2)
    expect(r1.session?.controlRevision).toBe(2) // unchanged by pagination
    expect(r1.session?.contentRevision).toBe(1)

    // Replay same page -> 0 duplicates inserted.
    const r2 = await store.commitPage({
      sessionId: "mtg_1",
      expectedGeneration: 1,
      page,
      maxRawBytes: 50_000_000,
    })
    expect(r2.insertedEvents).toBe(0)
    expect(r2.insertedSegments).toBe(0)

    // Revised version with explicit itemKey + providerRevision updates seg_key_1 cleanly.
    const r3 = await store.commitPage({
      sessionId: "mtg_1",
      expectedGeneration: 1,
      page: {
        items: [
          {
            providerEventId: "ev_3",
            itemKey: "seg_key_1",
            providerRevision: "2",
            eventType: "transcript_received",
            speakerId: "ou_a",
            displayName: "Alice",
            startTimeMs: 5_000,
            text: "Revised final text",
            finality: "final",
            raw: { id: "ev_3" },
          },
        ],
        nextCursor: "tok_2",
        hasMore: false,
        observedAt: 4_000,
        rawBytes: 128,
      },
      maxRawBytes: 50_000_000,
    })
    expect(r3.updatedSegments).toBe(1)
    const segs = await store.listSegments("mtg_1")
    expect(segs).toHaveLength(2)
    expect(segs.some((s) => s.text === "Revised final text" && s.finality === "final")).toBe(true)
    expect(segs.some((s) => s.text === "Second distinct utterance without revision key")).toBe(true)
  })

  it("enforces raw byte cap cleanly, blocks quarantined bot creation, and prunes only expired terminal data", async () => {
    let clock = 1_000
    const host = createFakeMeetingHost()
    const store = new MeetingStore(host.ctx.dexie!, () => clock)
    await store.createSession(sampleSession(), sampleOp())

    const capped = await store.commitPage({
      sessionId: "mtg_1",
      expectedGeneration: 1,
      page: {
        items: [],
        hasMore: false,
        observedAt: 1_000,
        rawBytes: 2_000,
      },
      maxRawBytes: 1_000,
    })
    expect(capped.committed).toBe(false)
    expect(capped.reason).toBe("cap-reached")
    expect(capped.session?.coverage.truncatedByCap).toBe(true)
    expect(capped.session?.capture).toBe("stopped")

    // Refuse non-force delete while active; allow after transition to left.
    await expect(store.deleteSessionCascade("mtg_1")).rejects.toMatchObject({
      code: "owner-conflict",
    })

    // Quarantined session blocks new session on same connectionRef.
    await store.createSession(
      sampleSession({
        id: "mtg_q",
        requestId: "req_q",
        attendance: "join_unknown",
        capture: "idle",
      }),
      sampleOp("mtg_q")
    )
    await expect(
      store.createSession(
        sampleSession({ id: "mtg_new", requestId: "req_new", attendance: "prepared" }),
        sampleOp("mtg_new")
      )
    ).rejects.toMatchObject({ code: "owner-conflict" })

    // Terminal session raw events get pruned after rawRetentionHours; active ones stay intact.
    await store.createSession(
      sampleSession({
        id: "mtg_done",
        requestId: "req_done",
        connectionRef: "conn_other",
        attendance: "joined",
      }),
      sampleOp("mtg_done")
    )
    await store.commitPage({
      sessionId: "mtg_done",
      expectedGeneration: 1,
      page: {
        items: [
          {
            providerEventId: "ev_old",
            eventType: "transcript_received",
            displayName: "Bob",
            text: "Hello",
            finality: "final",
            raw: { text: "Hello" },
          },
        ],
        hasMore: false,
        observedAt: 1_000,
        rawBytes: 64,
      },
      maxRawBytes: 50_000_000,
    })
    await store.transitionSession({ sessionId: "mtg_done", toAttendance: "stopping" })
    await store.transitionSession({ sessionId: "mtg_done", toAttendance: "left" })

    clock = 1_000 + 25 * 60 * 60 * 1000 // +25 hours
    const pruned = await store.pruneExpiredData({
      rawRetentionHours: 24,
      transcriptRetentionDays: 7,
      summaryRetentionDays: 30,
    })
    expect(pruned.prunedSourceEvents).toBe(1)
    expect(pruned.prunedSegments).toBe(0)
  })

  it("P0-2: commitPage uses O(pageSize) PK .get() lookups and never calls toArray() on sourceEvents or segments", async () => {
    const host = createFakeMeetingHost()
    let toArrayCalls = 0
    const origTable = host.ctx.dexie!.table.bind(host.ctx.dexie!)
    const wrappedDexie = {
      ...host.ctx.dexie!,
      table<T, K>(name: string) {
        const tbl = origTable<T, K>(name)
        if (name === "sourceEvents" || name === "transcriptSegments") {
          return {
            ...tbl,
            toArray: async () => {
              toArrayCalls += 1
              return tbl.toArray()
            },
            where: (field: string) => {
              const w = tbl.where(field)
              return {
                equals: (val: Parameters<typeof w.equals>[0]) => {
                  const eq = w.equals(val)
                  return {
                    ...eq,
                    toArray: async () => {
                      toArrayCalls += 1
                      return eq.toArray()
                    },
                  }
                },
              }
            },
          }
        }
        return tbl
      },
    } as NonNullable<typeof host.ctx.dexie>

    const store = new MeetingStore(wrappedDexie, () => 5_000)
    await store.createSession(sampleSession(), sampleOp())

    const page: MeetingPage = {
      items: [
        {
          providerEventId: "ev_fast_1",
          itemKey: "k_fast",
          providerRevision: "1",
          eventType: "transcript_received",
          speakerId: "ou_1",
          displayName: "Alice",
          text: "First pass",
          finality: "provisional",
          raw: { id: "ev_fast_1" },
        },
      ],
      nextCursor: "c1",
      hasMore: false,
      observedAt: 5_000,
      rawBytes: 120,
    }

    const r1 = await store.commitPage({
      sessionId: "mtg_1",
      expectedGeneration: 1,
      page,
      maxRawBytes: 50_000_000,
    })
    const r2 = await store.commitPage({
      sessionId: "mtg_1",
      expectedGeneration: 1,
      page,
      maxRawBytes: 50_000_000,
    })
    const r3 = await store.commitPage({
      sessionId: "mtg_1",
      expectedGeneration: 1,
      page: {
        ...page,
        items: [
          {
            ...page.items[0]!,
            providerEventId: "ev_fast_2",
            providerRevision: "2",
            text: "Revised final",
            finality: "final",
            raw: { id: "ev_fast_2" },
          },
        ],
      },
      maxRawBytes: 50_000_000,
    })

    expect(toArrayCalls).toBe(0)
    expect(r1.insertedSegments).toBe(1)
    expect(r2.insertedEvents).toBe(0)
    expect(r3.updatedSegments).toBe(1)
  })

  it("supports speaker renaming, cross-meeting transcript search, and structured action item CRUD", async () => {
    const host = createFakeMeetingHost()
    const store = new MeetingStore(host.ctx.dexie!, () => 10_000)
    await store.createSession(sampleSession({ id: "mtg_a", requestId: "req_a" }), sampleOp("mtg_a"))
    await store.commitPage({
      sessionId: "mtg_a",
      expectedGeneration: 1,
      page: {
        items: [
          {
            providerEventId: "ev_u1",
            eventType: "transcript_received",
            displayName: "Unknown speaker",
            text: "We should optimize Dexie decryption cost.",
            finality: "final",
            raw: { id: "ev_u1" },
          },
        ],
        hasMore: false,
        observedAt: 10_000,
        rawBytes: 100,
      },
      maxRawBytes: 50_000_000,
    })

    const renamed = await store.renameSpeaker(
      "mtg_a",
      { currentDisplayName: "Unknown speaker" },
      "Carol",
      {
        operationId: "op_rename",
        sessionId: "mtg_a",
        requestId: "req_rename",
        kind: "rename-speaker",
        generation: 1,
        status: "succeeded",
        createdAt: 10_000,
        updatedAt: 10_000,
      }
    )
    expect(renamed.updatedCount).toBe(1)
    expect(renamed.session.coverage.unknownSpeakerCount).toBe(0)

    const hits = await store.searchTranscripts("dexie decryption")
    expect(hits).toHaveLength(1)
    expect(hits[0]).toMatchObject({ sessionId: "mtg_a", displayName: "Carol" })

    const { item } = await store.addActionItem("mtg_a", {
      text: "Benchmark page commit",
      owner: "Carol",
      dueDate: "Tomorrow",
    })
    const merged = await store.setActionItems("mtg_a", [
      { ...item, id: "dup_id", text: "benchmark page commit" }, // case-insensitive dup ignored
      { id: "act_2", text: "Ship release", done: false, createdAt: 10_000, updatedAt: 10_000 },
    ])
    expect(merged.actionItems).toHaveLength(2)

    const toggled = await store.toggleActionItem("mtg_a", item.id)
    expect(toggled.actionItems?.find((a) => a.id === item.id)?.done).toBe(true)

    const afterDelete = await store.deleteActionItem("mtg_a", item.id)
    expect(afterDelete.actionItems).toHaveLength(1)
  })

  /** A host whose reads of `tables` are counted, whole-table reads apart. */
  function countingHost(tables: readonly string[]) {
    const host = createFakeMeetingHost()
    const reads = { largest: 0, wholeTables: 0 }
    const table = host.ctx.dexie!.table.bind(host.ctx.dexie!)
    const counted = (name: string) => {
      const real = table(name)
      if (!tables.includes(name)) return real
      const note = <T>(rows: T[]) => {
        reads.largest = Math.max(reads.largest, rows.length)
        return rows
      }
      return {
        ...real,
        toArray: async () => {
          reads.wholeTables += 1
          return note(await real.toArray())
        },
        where: (field: string) => {
          const where = real.where(field)
          return {
            ...where,
            above: (bound: string) => ({
              limit: (count: number) => ({
                toArray: async () => note(await where.above(bound).limit(count).toArray()),
              }),
            }),
          }
        },
      }
    }
    const dexie = { ...host.ctx.dexie!, table: counted } as unknown as typeof host.ctx.dexie
    return { host, dexie: dexie!, reads }
  }

  const segment = (id: string, receivedAt: number, extra: object = {}) => ({
    ...{ id, sessionId: "mtg_1", displayName: "Ann", text: "budget", receivedAt },
    ...extra,
  })

  it("searches page by page and keeps the newest hits, whichever page they are on (P08)", async () => {
    const { host, dexie, reads } = countingHost(["transcriptSegments"])
    const store = new MeetingStore(dexie, () => 1_000)
    await store.createSession(sampleSession(), sampleOp())
    const segments = host.ctx.dexie!.table("transcriptSegments")
    for (let index = 0; index < 1_200; index++) {
      const id = `seg_${String(index).padStart(5, "0")}`
      await segments.put(segment(id, index, index % 2 ? {} : { text: "weather" }))
    }
    // The newest is first by id: spoken last, received long ago.
    await segments.put(segment("seg_", 0, { startTimeMs: 9_000 }))
    await segments.put(segment("seg_orphan", 9_999, { sessionId: "gone" }))

    const hits = await store.searchTranscripts("budget", 3)
    expect(hits.map((hit) => hit.segmentId)).toEqual(["seg_", "seg_01199", "seg_01197"])
    expect(reads).toEqual({ largest: 500, wholeTables: 0 })
  })

  it("reads only expired rows when it prunes, and leaves a running meeting alone (P08)", async () => {
    const names = ["sourceEvents", "transcriptSegments", "artifacts"]
    const { host, dexie, reads } = countingHost(names)
    const hour = 3_600_000
    const now = 100 * 24 * hour
    const store = new MeetingStore(dexie, () => now)
    await store.createSession(sampleSession({ attendance: "left" }), sampleOp())
    await store.createSession(
      sampleSession({ id: "mtg_live", requestId: "req_live", connectionRef: "conn_2" }),
      { ...sampleOp("mtg_live"), operationId: "op_live" }
    )
    for (const name of names) {
      const at = (time: number) => ({ receivedAt: time, updatedAt: time })
      const table = host.ctx.dexie!.table(name)
      await table.put({ id: "old", sessionId: "mtg_1", ...at(1) })
      await table.put({ id: "new", sessionId: "mtg_1", ...at(now) })
      await table.put({ id: "live", sessionId: "mtg_live", ...at(1) })
    }
    const policy = { rawRetentionHours: 1, transcriptRetentionDays: 1, summaryRetentionDays: 1 }
    expect(await store.pruneExpiredData(policy)).toEqual({
      prunedSourceEvents: 1,
      prunedSegments: 1,
      prunedArtifacts: 1,
    })
    expect(reads).toEqual({ largest: 0, wholeTables: 0 })
    for (const name of names) {
      const rows = await host.ctx.dexie!.table<{ id: string }>(name).toArray()
      expect(rows.map((row) => row.id).sort()).toEqual(["live", "new"])
    }
  })
})
