jest.mock("@/lib/data/import-registry", () => ({
  applyImported: jest.fn(async () => ({ sessions: 1, messages: 3 })),
}))
jest.mock("@/lib/memory/external/home", () => ({
  resolveHome: jest.fn(async () => "/home/u"),
  detectPlatform: jest.fn(() => "linux"),
}))

import { applyImported } from "@/lib/data/import-registry"
import {
  __resetDynamicSessionSourcesForTesting,
  attributePickedFiles,
  detectSourceForFiles,
  detectSourcesForFiles,
  getSessionSource,
  importSessions,
  listAllSessions,
  listSessionsForSource,
  listSource,
  parseSessions,
  registerSessionSource,
  resolveScanInput,
  scanAllSources,
} from "./index"
import type { AgentSessionSourceAdapter, SessionScanInput } from "./types"

const applyImportedMock = applyImported as jest.MockedFunction<typeof applyImported>

const fs = {
  exists: async () => false,
  readDir: async () => [],
  stat: async () => ({ size: 0, isFile: true }),
  readTextFile: async () => "",
}
const input: SessionScanInput = { fs, home: "" }

function source(id: string, summaries: number): AgentSessionSourceAdapter {
  return {
    id,
    displayName: id,
    labelKey: id,
    acceptedExtensions: [],
    scanRoots: () => [],
    detect: () => "no",
    listSessions: async () =>
      Array.from({ length: summaries }, (_, i) => ({
        ref: { sourceId: id, originalSessionId: `${id}-${i}`, locator: `${id}-${i}` },
        title: `${id} ${i}`,
        sourceId: id,
        messageCount: 2,
        updatedAt: i,
      })),
    parseSession: async (ref) => ({
      session: { id: ref.originalSessionId, title: "t", createdAt: 0, updatedAt: 0 } as never,
      messages: [
        {
          id: "m",
          sessionId: ref.originalSessionId,
          role: "user",
          parts: [],
          createdAt: 0,
        } as never,
      ],
    }),
  }
}

afterEach(() => {
  __resetDynamicSessionSourcesForTesting()
  applyImportedMock.mockClear()
})

describe("session-import runner", () => {
  it("resolves the scan input with real home when not overridden", async () => {
    const resolved = await resolveScanInput({ fs })
    expect(resolved.home).toBe("/home/u")
    // The vendor roots come along so adapters honour $CODEX_HOME & friends.
    expect(resolved.roots?.codexHome).toBe("/home/u/.codex")
  })

  it("keeps explicitly passed vendor roots", async () => {
    const roots = {
      claudeConfigDir: "/relocated/claude",
      codexHome: "/relocated/codex",
      opencodeConfigDir: "",
      opencodeDataDir: "",
      piAgentDir: "",
      piSessionDir: "",
      geminiDir: "",
      continueDir: "",
      cursorDir: "",
    }
    const resolved = await resolveScanInput({ fs, roots })
    expect(resolved.roots).toBe(roots)
  })

  it("adds the session directory of Pi's own settings, for a scan only (EA92)", async () => {
    const reading = {
      ...fs,
      readTextFile: async (path: string) => {
        if (path !== "/home/u/.pi/agent/settings.json") throw new Error("ENOENT")
        return JSON.stringify({ sessionDir: "/data/pi" })
      },
    }
    const resolved = await resolveScanInput({ fs: reading })
    expect(resolved.roots?.piConfiguredSessionDir).toBe("/data/pi")
    expect(getSessionSource("pi")!.scanRoots(resolved.home, resolved.roots)).toEqual([
      "/data/pi",
      "/home/u/.pi/agent/sessions",
    ])
    const picked = await resolveScanInput({ fs: reading, pickedFiles: [] })
    expect(picked.roots?.piConfiguredSessionDir).toBeUndefined()
  })

  it("lists sessions for a single source and across all sources", async () => {
    registerSessionSource(source("plug", 2), { pluginId: "p" })
    expect(await listSessionsForSource("p:plug", input)).toHaveLength(2)
    const all = await listAllSessions(input)
    // built-ins return [] with empty home; plugin returns 2.
    expect(all.length).toBeGreaterThanOrEqual(2)
  })

  it("parses refs, stamps projectId, and persists via applyImported", async () => {
    registerSessionSource(source("plug", 1), { pluginId: "p" })
    const refs = [{ sourceId: "p:plug", originalSessionId: "x", locator: "x" }]
    const parsed = await parseSessions(refs, input, "proj-9")
    expect(parsed[0].session.projectId).toBe("proj-9")
    expect(parsed[0].messages[0].projectId).toBe("proj-9")

    const counts = await importSessions(refs, input, "proj-9")
    expect(applyImportedMock).toHaveBeenCalledTimes(1)
    expect(counts).toMatchObject({ sessions: 1, messages: 3 })
    expect(counts.lossBySource["p:plug"]).toMatchObject({
      fidelity: "summary-only",
      losses: [expect.objectContaining({ path: "graph.relationships", kind: "summarized" })],
    })
  })

  it("scanAllSources collects per-source failures instead of swallowing them", async () => {
    const good = source("good", 1)
    const bad: AgentSessionSourceAdapter = {
      ...source("bad", 0),
      id: "bad",
      listSessions: async () => {
        throw new Error("db locked")
      },
    }
    registerSessionSource(good, { pluginId: "p" })
    registerSessionSource(bad, { pluginId: "p" })
    const { summaries, errors } = await scanAllSources(input)
    expect(summaries.length).toBeGreaterThanOrEqual(1)
    expect(errors).toContainEqual({ sourceId: "p:bad", message: "db locked" })
  })

  it("skips refs whose source is unknown", async () => {
    const parsed = await parseSessions(
      [{ sourceId: "ghost", originalSessionId: "x", locator: "x" }],
      input
    )
    expect(parsed).toEqual([])
  })

  describe("listSource", () => {
    const reading: AgentSessionSourceAdapter = {
      ...source("files", 0),
      scanRoots: () => ["/logs"],
      listSessions: async (scan) => {
        const content = await scan.fs.readTextFile("/logs/a.jsonl").catch(() => null)
        return content === null ? [] : source("files", 1).listSessions(scan)
      },
    }

    it("is complete only when everything behind the source was read (EA90)", async () => {
      const present = { ...fs, exists: async () => true }
      const locked = {
        ...present,
        readTextFile: async () => {
          throw new Error("EBUSY")
        },
      }
      expect(await listSource(reading, { fs: present, home: "" })).toMatchObject({
        summaries: [{ title: "files 0" }],
        complete: true,
      })
      expect(await listSource(reading, { fs: locked, home: "" })).toEqual({
        summaries: [],
        complete: false,
        missing: [],
      })
    })

    it("names a root that is not there", async () => {
      expect(await listSource(reading, { fs, home: "" })).toMatchObject({ missing: ["/logs"] })
    })

    it("never calls a hand-picked selection complete", async () => {
      const picked = { name: "a.jsonl", path: "/a.jsonl", content: "" }
      expect(
        await listSource(source("files", 1), { fs, home: "", pickedFiles: [picked] })
      ).toMatchObject({ summaries: [{ title: "files 0" }], complete: false })
    })

    it("travels with a scan of every source, and is absent for one that threw", async () => {
      registerSessionSource(source("good", 1), { pluginId: "p" })
      registerSessionSource(
        {
          ...source("bad", 0),
          listSessions: async () => {
            throw new Error("db locked")
          },
        },
        { pluginId: "p" }
      )
      const { listings } = await scanAllSources(input)
      expect(listings.get("p:good")).toMatchObject({ complete: true })
      expect(listings.has("p:bad")).toBe(false)
    })
  })

  it("remembers where each scanned session was read, never a picked file (EA48)", async () => {
    const id = (native: string) => `import:p:plug:${native}`
    registerSessionSource(
      {
        ...source("plug", 0),
        parseSession: async (ref, scan) => {
          const parsed = await source("plug", 0).parseSession(ref, scan)
          parsed.session.id = id(ref.originalSessionId || "from-header")
          parsed.nested = [
            await source("plug", 0).parseSession({ ...ref, originalSessionId: "nested" }, scan),
          ]
          return parsed
        },
      },
      { pluginId: "p" }
    )
    const persisted = () =>
      applyImportedMock.mock.calls
        .splice(0)
        .flatMap(([batch]) =>
          batch.map(({ session }) => [session.id, session.importLocator] as const)
        )
    const ref = { sourceId: "p:plug", originalSessionId: "x", locator: "/logs/x.jsonl" }

    await importSessions([ref], input)
    expect(persisted()).toEqual([
      [id("x"), "/logs/x.jsonl"],
      ["nested", undefined],
    ])
    // The watch parses a changed file before it knows whose it is.
    await importSessions([{ ...ref, originalSessionId: "" }], input, undefined, {
      singleFile: true,
    })
    expect(persisted()[0]).toEqual([id("from-header"), "/logs/x.jsonl"])

    await importSessions([ref], { ...input, pickedFiles: [] })
    expect(persisted()[0]).toEqual([id("x"), undefined])
  })

  it("returns the failed ref and parse reason without losing successful imports", async () => {
    registerSessionSource(source("ok", 0), { pluginId: "p" })
    registerSessionSource(
      {
        ...source("bad", 0),
        parseSession: async () => {
          throw new Error("corrupt transcript")
        },
      },
      { pluginId: "p" }
    )
    const badRef = { sourceId: "p:bad", originalSessionId: "bad", locator: "/bad.jsonl" }
    const result = await importSessions(
      [{ sourceId: "p:ok", originalSessionId: "ok", locator: "ok" }, badRef],
      input
    )
    expect(result.sessions).toBe(1)
    expect(result.failures).toEqual([
      { ref: badRef, code: "parse-failed", message: "corrupt transcript" },
    ])
  })

  it("flattens nested subagent conversations and stamps their projectId", async () => {
    const nesting: AgentSessionSourceAdapter = {
      ...source("nest", 1),
      id: "nest",
      parseSession: async (ref) => ({
        session: { id: ref.originalSessionId, title: "main", createdAt: 0, updatedAt: 0 } as never,
        messages: [
          {
            id: "m0",
            sessionId: ref.originalSessionId,
            role: "user",
            parts: [],
            createdAt: 0,
          } as never,
        ],
        nested: [
          {
            session: {
              id: `${ref.originalSessionId}:sub:a`,
              title: "sub",
              kind: "subagent",
              createdAt: 0,
              updatedAt: 0,
            } as never,
            messages: [
              {
                id: "n0",
                sessionId: `${ref.originalSessionId}:sub:a`,
                role: "user",
                parts: [],
                createdAt: 0,
              } as never,
            ],
          },
        ],
      }),
    }
    registerSessionSource(nesting, { pluginId: "p" })
    const refs = [{ sourceId: "p:nest", originalSessionId: "x", locator: "x" }]
    const parsed = await parseSessions(refs, input, "proj-Z")
    // Main + the nested subagent transcript are both top-level, both stamped.
    expect(parsed).toHaveLength(2)
    expect(parsed[1].session.id).toBe("x:sub:a")
    expect(parsed[1].session.projectId).toBe("proj-Z")
    expect(parsed[1].messages[0].projectId).toBe("proj-Z")
  })

  it("prefers a rich graph parse and projects every related session without legacy flattening", async () => {
    const { conversationToCanonical } = jest.requireActual("./codec-types")
    const rootConversation = {
      session: { id: "root", title: "root", createdAt: 1, updatedAt: 2 } as never,
      messages: [
        { id: "root-m", sessionId: "root", role: "user", parts: [], createdAt: 1 } as never,
      ],
    }
    const childConversation = {
      session: {
        id: "child",
        title: "child",
        kind: "subagent",
        parentSessionId: "root",
        createdAt: 1,
        updatedAt: 2,
      } as never,
      messages: [
        { id: "child-m", sessionId: "child", role: "assistant", parts: [], createdAt: 2 } as never,
      ],
    }
    const rootCanonical = conversationToCanonical(rootConversation, {
      sourceRuntime: "graph",
      importFidelity: "structured",
    })
    const childCanonical = conversationToCanonical(childConversation, {
      sourceRuntime: "graph",
      importFidelity: "structured",
    })
    childCanonical.session.header.lineage = {
      kind: "subagent",
      parentCanonicalSessionId: rootCanonical.session.header.canonicalSessionId,
      parentNativeSessionId: "root",
    }

    const graphSource: AgentSessionSourceAdapter = {
      ...source("graph", 1),
      parseSession: async () => {
        throw new Error("legacy parser must not run")
      },
      parseGraph: async () => ({
        rootCanonicalSessionId: rootCanonical.session.header.canonicalSessionId,
        sourceRevision: "sha256:revision",
        sourceVersion: "1.2.3",
        nodes: [
          { conversation: rootConversation, ...rootCanonical },
          { conversation: childConversation, ...childCanonical },
        ],
      }),
    }
    registerSessionSource(graphSource)

    const parsed = await parseSessions(
      [{ sourceId: "graph", originalSessionId: "root", locator: "root" }],
      input,
      "project-rich"
    )

    expect(parsed.map((conversation) => conversation.session.id)).toEqual(["root", "child"])
    expect(parsed[1].session).toMatchObject({
      projectId: "project-rich",
      importSource: "graph",
      importSourceVersion: "1.2.3",
      importSourceRevision: "sha256:revision",
      parentSessionId: "root",
      kind: "subagent",
    })
  })

  it("retains message-less background children as attached sessions with canonical state", async () => {
    const { conversationToCanonical } = jest.requireActual("./codec-types")
    const rootConversation = {
      session: { id: "root-bg", title: "root", createdAt: 1, updatedAt: 2 } as never,
      messages: [
        { id: "root-bg-m", sessionId: "root-bg", role: "user", parts: [], createdAt: 1 } as never,
      ],
    }
    const childConversation = {
      session: { id: "child-bg", title: "background", createdAt: 1, updatedAt: 2 } as never,
      messages: [],
    }
    const rootCanonical = conversationToCanonical(rootConversation, {
      sourceRuntime: "graph-bg",
      importFidelity: "structured",
    })
    const childCanonical = conversationToCanonical(childConversation, {
      sourceRuntime: "graph-bg",
      importFidelity: "structured",
    })
    childCanonical.session.header.lineage = {
      kind: "background",
      parentCanonicalSessionId: rootCanonical.session.header.canonicalSessionId,
      taskId: "task-bg",
    }
    childCanonical.session.header.lifecycle = {
      status: "completed",
      background: true,
      startedAt: "2026-08-29T00:00:00.000Z",
      endedAt: "2026-08-29T00:01:00.000Z",
    }
    childCanonical.session.tasks = [
      { taskId: "task-bg", status: "completed", summary: "Background research complete" },
    ]
    childCanonical.session.plans = [{ planId: "plan-bg", steps: ["inspect", "report"] }]
    childCanonical.session.permissions = [
      { toolCallId: "danger", toolName: "Bash", decision: "allow_always" },
    ]
    childCanonical.session.goals = [{ goalId: "goal-bg", description: "Complete the audit" }]
    childCanonical.session.checkpoints = [
      { checkpointId: "cp-bg", afterTurnId: "turn-1", note: "Reviewed source" },
    ]

    childCanonical.session.interAgentMessages = [
      { messageId: "iam-1", fromSessionId: "child-bg", text: "done" },
    ]

    registerSessionSource({
      ...source("graph-bg", 1),
      parseGraph: async () => ({
        rootCanonicalSessionId: rootCanonical.session.header.canonicalSessionId,
        nodes: [
          { conversation: rootConversation, ...rootCanonical },
          { conversation: childConversation, ...childCanonical },
        ],
      }),
    })

    const parsed = await parseSessions(
      [{ sourceId: "graph-bg", originalSessionId: "root-bg", locator: "root-bg" }],
      input
    )

    expect(parsed).toHaveLength(2)
    expect(parsed[1].session.branchSeed?.content).toContain("Background research complete")
    expect(parsed[1].session.branchSeed?.content).toContain("Complete the audit")
    expect(parsed[1].session.branchSeed?.content).toContain("Reviewed source")
    expect(parsed[1].session.branchSeed?.content).toContain("not authorization")
    expect(parsed[1].session.branchSeed?.content).not.toContain("allow_always")
    expect(parsed[1]).toMatchObject({
      session: {
        parentSessionId: "root-bg",
        kind: "resource-workbench",
        visibility: "embedded",
        surfaceBinding: { kind: "session", sessionId: "root-bg" },
        attachedChild: {
          parentSessionId: "root-bg",
          lifecycleOwnerSessionId: "root-bg",
          status: "completed",
          result: { summary: "Background research complete" },
        },
        importCanonicalState: {
          tasks: [{ taskId: "task-bg" }],
          plans: [{ planId: "plan-bg" }],
          interAgentMessages: [{ messageId: "iam-1" }],
        },
        importLossReport: { fidelity: "structured", losses: [] },
      },
      messages: [],
    })
  })

  const manyRefs = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      sourceId: "p:plug",
      originalSessionId: `x${i}`,
      locator: `x${i}`,
    }))

  it("flushes in chunks instead of one giant transaction", async () => {
    registerSessionSource(source("plug", 0), { pluginId: "p" })
    const counts = await importSessions(manyRefs(5), input, undefined, { chunkSize: 2 })
    // 5 refs @ chunk 2 → flushes at 2, 4, and final 5 = 3 writes.
    expect(applyImportedMock).toHaveBeenCalledTimes(3)
    expect(counts).toMatchObject({ sessions: 3, messages: 9 }) // 3 × mock {1,3}
    expect(counts.lossBySource["p:plug"].losses).toHaveLength(5)
  })

  it("reports parsing then writing progress", async () => {
    registerSessionSource(source("plug", 0), { pluginId: "p" })
    const ticks: Array<{ phase: string; done: number; total: number }> = []
    await importSessions(manyRefs(3), input, undefined, {
      chunkSize: 2,
      onProgress: (p) => ticks.push({ ...p }),
    })
    expect(ticks.filter((t) => t.phase === "parsing").map((t) => t.done)).toEqual([1, 2, 3])
    expect(ticks.at(-1)).toEqual({ phase: "writing", done: 3, total: 3 })
  })

  it("stops on abort but keeps work already parsed", async () => {
    registerSessionSource(source("plug", 0), { pluginId: "p" })
    const controller = new AbortController()
    let seen = 0
    const counts = await importSessions(manyRefs(10), input, undefined, {
      chunkSize: 100, // no mid-loop flush; only the final flush persists the buffer
      signal: controller.signal,
      onProgress: (p) => {
        if (p.phase === "parsing") {
          seen = p.done
          if (p.done === 3) controller.abort()
        }
      },
    })
    expect(seen).toBe(3) // parsing halted after the 3rd ref
    // The 3 buffered conversations are still flushed once on the way out.
    expect(applyImportedMock).toHaveBeenCalledTimes(1)
    expect(counts).toMatchObject({ sessions: 1, messages: 3 })
    expect(counts.lossBySource["p:plug"].losses).toHaveLength(3)
  })

  it("reports per-source loss and session details for codec-declaring sources (ADR-0090 P8)", async () => {
    const { conversationToCanonical } = jest.requireActual("./codec-types")
    const withCodec: AgentSessionSourceAdapter = {
      ...source("codecful", 1),
      codec: {
        importFidelity: "structured",
        toCanonical: (conversation: never) =>
          conversationToCanonical(conversation, {
            sourceRuntime: "codecful",
            importFidelity: "structured",
          }),
      } as never,
    }
    registerSessionSource(withCodec)
    const counts = await importSessions(
      [{ sourceId: "codecful", originalSessionId: "codecful-0", locator: "codecful-0" }],
      input
    )
    expect(counts.lossBySource.codecful).toMatchObject({
      fidelity: "contextual",
      losses: [expect.objectContaining({ path: "graph.relationships", kind: "summarized" })],
    })
    expect(counts.details[0]).toMatchObject({
      sourceId: "codecful",
      canonicalSessionId: "canon:codecful:codecful-0",
      loss: { fidelity: "contextual" },
    })
  })

  it("persists nothing when aborted before the first ref", async () => {
    registerSessionSource(source("plug", 0), { pluginId: "p" })
    const controller = new AbortController()
    controller.abort()
    const counts = await importSessions(manyRefs(4), input, undefined, {
      signal: controller.signal,
    })
    expect(applyImportedMock).not.toHaveBeenCalled()
    expect(counts).toEqual({ sessions: 0, messages: 0, lossBySource: {}, details: [] })
  })

  it("discards an in-flight parse that finishes after abort instead of committing it (A12)", async () => {
    let releaseParse!: () => void
    registerSessionSource(
      {
        ...source("slow", 0),
        parseSession: async (ref) => {
          await new Promise<void>((resolve) => {
            releaseParse = resolve
          })
          return {
            session: { id: ref.originalSessionId, title: "t", createdAt: 0, updatedAt: 0 } as never,
            messages: [
              {
                id: "m0",
                sessionId: ref.originalSessionId,
                role: "user",
                parts: [],
                createdAt: 0,
              } as never,
            ],
          }
        },
      },
      { pluginId: "p" }
    )
    const controller = new AbortController()
    const run = importSessions(
      [{ sourceId: "p:slow", originalSessionId: "x0", locator: "x0" }],
      input,
      undefined,
      { signal: controller.signal }
    )
    await new Promise((r) => setTimeout(r, 0))
    controller.abort()
    releaseParse()
    const counts = await run
    expect(applyImportedMock).not.toHaveBeenCalled()
    expect(counts.sessions).toBe(0)
  })

  it("reports empty-transcript failure when a selected ref yields no importable conversations (A14)", async () => {
    registerSessionSource(
      {
        ...source("empty", 0),
        parseSession: async (ref) => ({
          session: {
            id: ref.originalSessionId,
            title: "empty",
            createdAt: 0,
            updatedAt: 0,
          } as never,
          messages: [],
        }),
      },
      { pluginId: "p" }
    )
    const emptyRef = { sourceId: "p:empty", originalSessionId: "e1", locator: "/e1.jsonl" }
    const counts = await importSessions([emptyRef], input)
    expect(counts.sessions).toBe(0)
    expect(counts.failures).toEqual([{ ref: emptyRef, code: "empty-transcript" }])
  })

  it("flushes early when buffered messages exceed maxMessagesPerChunk (A24)", async () => {
    registerSessionSource(
      {
        ...source("heavy", 0),
        parseSession: async (ref) => ({
          session: {
            id: ref.originalSessionId,
            title: "heavy",
            createdAt: 0,
            updatedAt: 0,
          } as never,
          messages: Array.from({ length: 6 }, (_, i) => ({
            id: `${ref.originalSessionId}:m${i}`,
            sessionId: ref.originalSessionId,
            role: "user",
            parts: [{ type: "text", text: "msg" }],
            createdAt: i,
          })) as never,
        }),
      },
      { pluginId: "p" }
    )
    await importSessions(
      [
        { sourceId: "p:heavy", originalSessionId: "h1", locator: "h1" },
        { sourceId: "p:heavy", originalSessionId: "h2", locator: "h2" },
      ],
      input,
      undefined,
      { chunkSize: 25, maxMessagesPerChunk: 5 }
    )
    expect(applyImportedMock).toHaveBeenCalledTimes(2)
  })

  it("streams per-source summaries progressively via onSourceComplete (A21)", async () => {
    registerSessionSource(source("prog-a", 1), { pluginId: "p" })
    registerSessionSource(source("prog-b", 1), { pluginId: "p" })
    const seen: string[] = []
    await scanAllSources(input, {
      onSourceComplete: ({ sourceId }) => seen.push(sourceId),
    })
    expect(seen).toEqual(expect.arrayContaining(["p:prog-a", "p:prog-b"]))
  })

  describe("provenance stamping", () => {
    it("stamps the source id and display name onto every parsed conversation", async () => {
      const adapter = source("acme", 1)
      adapter.displayName = "Cursor (Acme)"
      registerSessionSource(adapter, { pluginId: "acme" })

      const [conv] = await parseSessions(
        [{ sourceId: "acme:acme", originalSessionId: "s", locator: "s" }],
        input
      )
      // The session id encodes the source, but a plugin id may itself contain a
      // colon — `import:acme:acme:s` cannot be split back apart, so the fields
      // are what let the UI name the origin.
      expect(conv.session.importSource).toBe("acme:acme")
      expect(conv.session.importSourceLabel).toBe("Cursor (Acme)")
    })

    it("stamps nested subagent transcripts with the same origin", async () => {
      const adapter = source("nested-src", 1)
      adapter.parseSession = async () => ({
        session: { id: "root", title: "t", createdAt: 0, updatedAt: 0 } as never,
        messages: [{ id: "m", sessionId: "root", role: "user", parts: [], createdAt: 0 } as never],
        nested: [
          {
            session: { id: "child", title: "c", createdAt: 0, updatedAt: 0 } as never,
            messages: [
              { id: "m2", sessionId: "child", role: "user", parts: [], createdAt: 0 } as never,
            ],
          },
        ],
      })
      registerSessionSource(adapter)

      const convs = await parseSessions(
        [{ sourceId: "nested-src", originalSessionId: "root", locator: "root" }],
        input
      )
      expect(convs.map((c) => c.session.importSource)).toEqual(["nested-src", "nested-src"])
    })
  })
})

describe("mixed picked corpus attribution", () => {
  it("keeps portable source summaries and graph nodes isolated through import", async () => {
    const make = (vendor: string, source: string) => ({
      name: "history.json",
      path: `/home/u/.${vendor}/${vendor === "qwen" ? "sessions" : "session-state"}/history.json`,
      content: JSON.stringify({
        id: source,
        title: source,
        messages: [{ role: "user", content: source }],
      }),
    })
    const picked: SessionScanInput = {
      ...input,
      pickedFiles: [make("qwen", "qwen-only"), make("copilot", "copilot-only")],
    }
    attributePickedFiles(picked, ["copilot-cli", "qwen-code"])
    const copilot = await listSessionsForSource("copilot-cli", picked)
    const qwen = await listSessionsForSource("qwen-code", picked)
    expect(copilot.map((s) => s.ref.originalSessionId)).toEqual(["copilot-only"])
    expect(qwen.map((s) => s.ref.originalSessionId)).toEqual(["qwen-only"])
    const conversations = await parseSessions(
      [...copilot, ...qwen].map((s) => s.ref),
      picked
    )
    expect(conversations.map((c) => [c.session.importSource, c.messages[0].parts[0]])).toEqual([
      ["copilot-cli", { state: "done", type: "text", text: "copilot-only" }],
      ["qwen-code", { state: "done", type: "text", text: "qwen-only" }],
    ])
  })

  it("retains unrecognized auxiliary artifacts for a forced single source", async () => {
    const picked: SessionScanInput = {
      ...input,
      pickedFiles: [{ name: "unknown.json", path: "/teams/t/config.json", content: "{}" }],
    }
    const adapter = source("forced", 0)
    adapter.listSessions = jest.fn(async (received) => {
      expect(received).toBe(picked)
      return []
    })
    registerSessionSource(adapter)
    attributePickedFiles(picked, ["forced"])
    await listSessionsForSource("forced", picked)
    expect(adapter.listSessions).toHaveBeenCalledTimes(1)
  })
})

it("keeps Gemini child artifacts when another source is selected alongside them", async () => {
  const jsonl = (rows: unknown[]) => rows.map((row) => JSON.stringify(row)).join("\n")
  const picked: SessionScanInput = {
    ...input,
    pickedFiles: [
      {
        name: "main.jsonl",
        path: "/picked/chats/main.jsonl",
        content: jsonl([
          { sessionId: "parent", projectHash: "p" },
          { id: "u", type: "user", content: [{ text: "main" }] },
        ]),
      },
      {
        name: "child.jsonl",
        path: "/picked/chats/parent/child.jsonl",
        content: jsonl([
          { sessionId: "child", kind: "subagent" },
          { id: "c", type: "user", content: [{ text: "research" }] },
        ]),
      },
      {
        name: "other.json",
        path: "/u/.copilot/session-state/other.json",
        content: JSON.stringify({ id: "other", messages: [{ role: "user", content: "other" }] }),
      },
    ],
  }
  attributePickedFiles(picked, ["copilot-cli", "gemini-cli"])
  const list = await listSessionsForSource("gemini-cli", picked)
  expect(list).toHaveLength(1)
  const conversations = await parseSessions(
    list.map((s) => s.ref),
    picked
  )
  expect(conversations.map((c) => c.session.id)).toEqual([
    "import:gemini-cli:parent",
    "import:gemini-cli:child",
  ])
})

it("keeps Claude task dependencies ahead of weak vendor words in mixed picks", async () => {
  const task = {
    name: "1.json",
    path: "/picked/tasks/team/1.json",
    content: JSON.stringify({ id: "1", subject: "compare copilot and qwen", owner: "researcher" }),
  }
  const picked: SessionScanInput = {
    ...input,
    pickedFiles: [
      task,
      {
        name: "c.json",
        path: "/u/.copilot/session-state/c.json",
        content: JSON.stringify({ id: "c", messages: [{ role: "user", content: "hi" }] }),
      },
    ],
  }
  const spy = jest.spyOn(getSessionSource("claude-code")!, "listSessions").mockResolvedValue([])
  try {
    attributePickedFiles(picked, ["copilot-cli", "claude-code"])
    await listSessionsForSource("claude-code", picked)
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ pickedFiles: [task] }))
    expect(
      (await listSessionsForSource("copilot-cli", picked)).map((s) => s.ref.originalSessionId)
    ).toEqual(["c"])
  } finally {
    spy.mockRestore()
  }
})

it("attributes OMP-marked transcripts to oh-my-pi, deduplicates shared Pi/OMP session dirs, excludes pre-/clear seed text, and drops empty init-only sessions", async () => {
  const { vendorRootsFromEnv } = await import("@/lib/agent-roots")
  const header = {
    type: "session",
    version: 3,
    id: "omp-shared-1",
    cwd: "/work",
    timestamp: "2026-11-18T10:00:00.000Z",
  }
  const ompMarked = [
    JSON.stringify(header),
    JSON.stringify({
      type: "message",
      id: "m1",
      parentId: null,
      timestamp: "2026-11-18T10:00:01.000Z",
      message: { role: "user", content: "Old before clear" },
    }),
    JSON.stringify({
      type: "reset_boundary",
      id: "r1",
      parentId: "m1",
      timestamp: "2026-11-18T10:00:02.000Z",
    }),
    JSON.stringify({
      type: "message",
      id: "m2",
      parentId: "r1",
      timestamp: "2026-11-18T10:00:03.000Z",
      message: { role: "user", content: "Fresh after clear" },
    }),
    JSON.stringify({
      type: "mode_change",
      id: "mc",
      parentId: "m2",
      timestamp: "2026-11-18T10:00:04.000Z",
      mode: "plan",
    }),
  ].join("\n")

  const pickedFiles = [{ name: "test.jsonl", path: "/picked/test.jsonl", content: ompMarked }]
  expect(detectSourceForFiles(pickedFiles)).toBe("oh-my-pi")
  const pickedInput: SessionScanInput = {
    home: "/home/u",
    fs: {
      exists: async () => false,
      readDir: async () => [],
      readTextFile: async () => "",
      stat: async () => ({ size: 0, isFile: false }),
    },
    pickedFiles,
  }
  const candidates = detectSourcesForFiles(pickedFiles)
  attributePickedFiles(pickedInput, candidates)
  const summaries = (
    await Promise.all(candidates.map((id) => listSessionsForSource(id, pickedInput)))
  ).flat()
  expect(summaries.map((s) => s.sourceId)).toEqual(["oh-my-pi"])

  const [imported] = await parseSessions(
    summaries.map((s) => s.ref),
    pickedInput
  )
  expect(imported?.session.branchSeed?.content).not.toContain("Old before clear")
  expect(imported?.session.branchSeed?.content).toContain("Fresh after clear")
  expect(imported?.session.importLossReport?.losses).toContainEqual(
    expect.objectContaining({ path: "entries.reset_boundary" })
  )

  // Shared explicit session dir: plain Pi file is listed only by `pi`, never duplicated by `oh-my-pi`.
  const sharedRoots = vendorRootsFromEnv("/home/u", {
    PI_CODING_AGENT_SESSION_DIR: "/shared-sessions",
  })
  const plainPi = [
    JSON.stringify({ ...header, id: "pi-plain" }),
    JSON.stringify({
      type: "message",
      id: "p1",
      parentId: null,
      timestamp: "2026-11-18T10:00:01.000Z",
      message: { role: "user", content: "Plain Pi" },
    }),
  ].join("\n")
  const sharedInput: SessionScanInput = {
    home: "/home/u",
    roots: sharedRoots,
    fs: {
      exists: async (p) => p === "/shared-sessions",
      readDir: async (p) => (p === "/shared-sessions" ? ["plain.jsonl"] : []),
      readDirEntries: async (p) =>
        p === "/shared-sessions" ? [{ name: "plain.jsonl", isFile: true }] : [],
      readTextFile: async () => plainPi,
      stat: async () => ({ size: plainPi.length, isFile: true }),
    },
  }
  const sharedListed = (
    await Promise.all(["pi", "oh-my-pi"].map((id) => listSessionsForSource(id, sharedInput)))
  ).flat()
  expect(sharedListed.map((s) => s.sourceId)).toEqual(["pi"])

  // Empty init/mode-only OMP transcript produces no 0-message imported conversation.
  const emptyOmp = [
    JSON.stringify({ ...header, id: "omp-empty" }),
    JSON.stringify({ type: "session_init", id: "init", parentId: null, task: "child" }),
    JSON.stringify({ type: "mode_change", id: "mode", parentId: "init", mode: "plan" }),
  ].join("\n")
  const emptyParsed = await parseSessions(
    [{ sourceId: "oh-my-pi", originalSessionId: "omp-empty", locator: "/omp/empty.jsonl" }],
    {
      home: "/home/u",
      fs: {
        exists: async () => false,
        readDir: async () => [],
        readTextFile: async () => emptyOmp,
        stat: async () => ({ size: emptyOmp.length, isFile: true }),
      },
      pickedFiles: [{ name: "empty.jsonl", path: "/omp/empty.jsonl", content: emptyOmp }],
    }
  )
  expect(emptyParsed).toEqual([])
})
