/** @jest-environment jsdom */
import Dexie from "dexie"
import { createRecreatedDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import { saveSettings } from "@/lib/db/settings"
import { buildBackupPackage } from "./build-package"
import { buildBackupSections } from "./build-stream"
import { exportScope, holdSection, releaseSection, withExportSnapshot } from "./export-snapshot"
import type { SnapshotStorage } from "./snapshots/types"
import type { ExportOptions } from "./types"

const dbFixture = createRecreatedDbTestFixture()
beforeAll(dbFixture.initialize)
afterAll(dbFixture.dispose)
beforeEach(dbFixture.restore)

type Payload = Record<string, unknown[] | Record<string, unknown> | undefined>

function memoryStorage(values: Record<string, string>): SnapshotStorage {
  const map = new Map(Object.entries(values))
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
    removeItem: (key) => void map.delete(key),
  }
}

const WRITERS: [string, (options: ExportOptions, storage?: SnapshotStorage) => Promise<Payload>][] =
  [
    [
      "package",
      async (options, storage) =>
        (await buildBackupPackage(options, { storage: storage ?? null })).payload as Payload,
    ],
    [
      "stream",
      async (options, storage) => {
        const payload: Payload = {}
        for await (const { section, rows } of buildBackupSections(options, {
          storage: storage ?? null,
          pageSize: 100,
        })) {
          if (section === "localStorageSnapshots") {
            const [{ key, snapshot }] = rows as { key: string; snapshot: unknown }[]
            payload[section] = { ...payload[section], [key]: snapshot }
          } else {
            payload[section] = [...((payload[section] as unknown[]) ?? []), ...rows]
          }
        }
        return payload
      },
    ],
  ]

const NOTHING: ExportOptions = {
  includeSessions: false,
  includeApiKey: false,
  includeSettings: false,
  includeCoreData: false,
  includePlugins: false,
  includeLocalStorage: false,
}

const rowsOf = <T>(payload: Payload, section: string) => (payload[section] ?? []) as T[]

describe.each(WRITERS)("the %s writer", (_name, write) => {
  it("never pairs a conversation with messages from after a later edit", async () => {
    const db = getDb()
    const messages = (revision: number) =>
      Array.from({ length: 1100 }, (_, index) => ({
        id: `m-${String(index).padStart(4, "0")}`,
        sessionId: "s",
        role: "user" as const,
        parts: [{ type: "text" as const, text: `revision ${revision}` }],
        createdAt: index,
      }))
    const session = (revision: number) => ({
      id: "s",
      kind: "direct" as const,
      title: `revision ${revision}`,
      createdAt: 1,
      updatedAt: revision,
    })
    const store = (revision: number) =>
      db.transaction("rw", [db.sessions, db.messages], async () => {
        await db.sessions.put(session(revision))
        await db.messages.bulkPut(messages(revision))
      })
    await store(1)

    // The edit is asked for while the first page of messages is being read.
    let edit: Promise<unknown> | undefined
    const editOnce = (row: unknown) => {
      if ((row as { sessionId?: string } | undefined)?.sessionId === "s")
        edit ??= Dexie.ignoreTransaction(() => store(2))
      return row
    }
    // The size check in front of the package writer reads messages too.
    const scoped = { ...NOTHING, includeSessions: true }
    db.sessions.hook("reading", armOnSecondRead)
    let sessionReads = 0
    function armOnSecondRead(row: unknown) {
      sessionReads += 1
      if (sessionReads === (_name === "package" ? 2 : 1)) db.messages.hook("reading", editOnce)
      return row
    }
    let payload: Payload
    try {
      payload = await write(scoped)
      await edit
    } finally {
      db.sessions.hook("reading").unsubscribe(armOnSecondRead)
      db.messages.hook("reading").unsubscribe(editOnce)
    }

    expect(edit).toBeDefined()
    expect(rowsOf<{ title: string }>(payload, "sessions").map((row) => row.title)).toEqual([
      "revision 1",
    ])
    const texts = rowsOf<{ parts: { text: string }[] }>(payload, "messages").map(
      (row) => row.parts[0].text
    )
    expect(texts).toHaveLength(1100)
    expect(new Set(texts)).toEqual(new Set(["revision 1"]))
    expect((await db.sessions.get("s"))?.title).toBe("revision 2")
  })

  it.each([
    ["sessions", { includeSessions: true }],
    ["settings", { includeSettings: true }],
    ["core data", { includeCoreData: true }],
    ["core data without memories", { includeCoreData: true, includeMemories: false }],
    ["artifacts", { includeArtifacts: true }],
    ["plugins", { includePlugins: true }],
    ["local state", { includeLocalStorage: true }],
    ["nothing", {}],
  ] satisfies [string, Partial<ExportOptions>][])("exports %s alone", async (_part, selection) => {
    await expect(write({ ...NOTHING, ...selection })).resolves.toEqual(expect.any(Object))
  })

  describe("artifacts", () => {
    const storage = () =>
      memoryStorage({
        "cognia-artifacts": JSON.stringify({
          state: { artifacts: { a: { id: "a" } } },
          version: 1,
        }),
      })
    const comment = (id: string, resourceKind: "artifact" | "project-file") => ({
      id,
      resourceKind,
      resourceId: "a",
      resourceTitle: "Resource",
      content: "Looks right",
      author: "me",
      position: null,
      status: "open" as const,
      agentWaiting: false,
      createdAt: 1,
      updatedAt: 1,
    })

    beforeEach(async () => {
      const db = getDb()
      await Promise.all([
        db.table("artifacts").put({
          id: "a",
          sessionId: "s",
          messageId: "m",
          type: "code",
          title: "Artifact",
          content: "x",
          language: "ts",
          version: 1,
          createdAt: 1,
          updatedAt: 1,
        }),
        db.table("artifactVersions").put({
          id: "av",
          artifactId: "a",
          version: 1,
          content: "x",
          title: "Artifact",
          createdAt: 1,
        }),
        db
          .table("contextComments")
          .bulkPut([comment("on-artifact", "artifact"), comment("on-file", "project-file")]),
        db.table("libraryItems").bulkPut([
          { key: "artifact:a", kind: "artifact", refId: "a", createdAt: 1, updatedAt: 1 },
          { key: "media:h", kind: "media", refId: "h", createdAt: 1, updatedAt: 1 },
        ]),
      ])
    })

    const carried = (payload: Payload) => ({
      tables: [
        ...rowsOf<{ id: string }>(payload, "artifacts"),
        ...rowsOf<{ id: string }>(payload, "artifactVersions"),
      ].map((row) => row.id),
      snapshot: "cognia-artifacts" in (payload.localStorageSnapshots ?? {}),
      comments: rowsOf<{ id: string }>(payload, "contextComments").map((row) => row.id),
      files: rowsOf<{ key: string }>(payload, "libraryItems").map((row) => row.key),
    })

    it("leaves out every trace of them when they are not chosen", async () => {
      const payload = await write(
        {
          ...NOTHING,
          includeCoreData: true,
          includeLocalStorage: true,
          includeArtifacts: false,
        },
        storage()
      )
      expect(carried(payload)).toEqual({
        tables: [],
        snapshot: false,
        comments: ["on-file"],
        files: ["media:h"],
      })
    })

    it("carries them without the other database content when only they are chosen", async () => {
      const payload = await write(
        { ...NOTHING, includeLocalStorage: true, includeArtifacts: true },
        storage()
      )
      expect(carried(payload)).toEqual({
        tables: ["a", "av"],
        snapshot: true,
        comments: ["on-artifact"],
        files: [],
      })
    })

    it("follows the other database content when nothing is said about them", async () => {
      const withCore = await write(
        { ...NOTHING, includeCoreData: true, includeLocalStorage: true },
        storage()
      )
      expect(carried(withCore)).toEqual({
        tables: ["a", "av"],
        snapshot: true,
        comments: ["on-artifact", "on-file"],
        files: ["artifact:a", "media:h"],
      })
      const withoutCore = await write(
        { ...NOTHING, includeSessions: true, includeLocalStorage: true },
        storage()
      )
      expect(carried(withoutCore)).toEqual({
        tables: [],
        snapshot: false,
        comments: [],
        files: [],
      })
    })
  })
})

describe("withExportSnapshot", () => {
  const settingsOnly = exportScope({ ...NOTHING, includeSettings: true })

  it("reads again when the settings changed after they were joined with their secrets", async () => {
    await saveSettings({ theme: "light" })
    const seen: unknown[] = []
    const theme = await withExportSnapshot(getDb(), settingsOnly, async (_snapshot, settings) => {
      seen.push(settings?.theme)
      return settings?.theme
    })
    expect(theme).toBe("light")
    expect(seen).toEqual(["light"])

    seen.length = 0
    const get = getDb().settings.get.bind(getDb().settings)
    let first = true
    const spy = jest.spyOn(getDb().settings, "get").mockImplementation((async (
      key: "singleton"
    ) => {
      const row = await get(key)
      if (first) {
        first = false
        await getDb().settings.update("singleton", { theme: "dark" })
      }
      return row
    }) as never)
    try {
      const reread = await withExportSnapshot(
        getDb(),
        settingsOnly,
        async (_snapshot, settings) => {
          seen.push(settings?.theme)
          return settings?.theme
        }
      )
      expect(reread).toBe("dark")
      expect(seen).toHaveLength(2)
    } finally {
      spy.mockRestore()
    }
  })

  it("refuses a table the selection does not name", async () => {
    await expect(
      withExportSnapshot(getDb(), settingsOnly, async (snapshot) => snapshot.messages.toArray())
    ).rejects.toThrow()
  })
})

it("holds a section's rows unchanged until the writer asks for them", async () => {
  const section = {
    section: "skills",
    rows: [
      { id: "a", name: "名字" },
      { id: "b", tags: [1, 2] },
    ],
  }
  expect(await releaseSection(holdSection(section))).toEqual(section)
})
