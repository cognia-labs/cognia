/** @jest-environment jsdom */
// When Live Sync may say that a source deleted a session (EA48, EA90): real
// sources, the real importer and a real database over an in-memory disk.

jest.mock("./index", () => ({
  ...jest.requireActual<typeof import("./index")>("./index"),
  resolveScanInput: jest.fn(),
}))

import { getDb } from "@/lib/db/schema"
import { createRecreatedDbTestFixture } from "@/lib/db/test-fixture"
import { recordFailedReads } from "./fs"
import {
  __resetDynamicSessionSourcesForTesting,
  importSessions,
  registerSessionSource,
  resolveScanInput,
} from "./index"
import type { AgentSessionSourceAdapter, SessionScanInput } from "./types"
import { __resetWatchWatermarksForTesting, runWatchImport } from "./watch-import"

const dbFixture = createRecreatedDbTestFixture()
beforeAll(dbFixture.initialize)
afterAll(dbFixture.dispose)

const CODEX = "/home/u/.codex/sessions"
const ARCHIVED = "/home/u/.codex/archived_sessions"
const CONTINUE = "/home/u/.continue/sessions"

const files = new Map<string, string>()
/** Paths that are there and refuse to be read. */
const locked = new Set<string>()
/** Directories on a drive that is not mounted. */
const offline = new Set<string>()

const isOffline = (path: string) =>
  [...offline].some((dir) => path === dir || path.startsWith(`${dir}/`))
const childrenOf = (dir: string) => [
  ...new Set(
    [...files.keys()]
      .filter((path) => path.startsWith(`${dir}/`))
      .map((path) => path.slice(dir.length + 1).split("/")[0]!)
  ),
]
/** A root outlives the last session in it. */
const isDirectory = (path: string) =>
  [CODEX, CONTINUE].includes(path) || childrenOf(path).length > 0

const disk: SessionScanInput["fs"] = {
  exists: async (path) => !isOffline(path) && (files.has(path) || isDirectory(path)),
  readDir: async (path) => {
    if (isOffline(path) || !isDirectory(path)) throw new Error("ENOENT")
    if (locked.has(path)) throw new Error("EACCES")
    return childrenOf(path)
  },
  stat: async (path) => {
    if (isOffline(path) || !(files.has(path) || isDirectory(path))) throw new Error("ENOENT")
    return { size: files.get(path)?.length ?? 0, isFile: files.has(path) }
  },
  readTextFile: async (path) => {
    if (isOffline(path) || !files.has(path)) throw new Error("ENOENT")
    if (locked.has(path)) throw new Error("EBUSY")
    return files.get(path)!
  },
}

const rollout = (id: string) =>
  [
    { timestamp: "2026-01-01T00:00:00Z", type: "session_meta", payload: { id, cwd: "/repo" } },
    {
      timestamp: "2026-01-01T00:00:01Z",
      type: "response_item",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: id }] },
    },
  ]
    .map((row) => JSON.stringify(row))
    .join("\n")
const codexPath = (id: string, root = `${CODEX}/2026/01/01`) =>
  `${root}/rollout-2026-01-01T00-00-00-${id}.jsonl`
const continuePath = (id: string) => `${CONTINUE}/${id}.json`
const continueSession = (id: string) =>
  JSON.stringify({
    sessionId: id,
    title: id,
    workspaceDirectory: "/repo",
    history: [{ message: { role: "user", content: id } }],
  })

const row = (id: string) => getDb().sessions.get(id)
const deleted = async (id: string) => (await row(id))?.importLifecycle?.error === "source-deleted"

/** What a process that starts now remembers of the earlier ones. */
const restart = __resetWatchWatermarksForTesting

beforeEach(async () => {
  await dbFixture.restore()
  __resetDynamicSessionSourcesForTesting()
  restart()
  files.clear()
  locked.clear()
  offline.clear()
  jest
    .mocked(resolveScanInput)
    .mockImplementation(async () => ({ fs: recordFailedReads(disk), home: "/home/u" }))
})

describe("a transcript deleted while Cognia was closed", () => {
  beforeEach(async () => {
    files.set(codexPath("gone"), rollout("gone"))
    files.set(codexPath("kept"), rollout("kept"))
    await runWatchImport()
    expect(await row("import:codex:gone")).toBeDefined()
    restart()
  })

  it("is found by the scan at start", async () => {
    files.delete(codexPath("gone"))
    await runWatchImport()
    expect(await deleted("import:codex:gone")).toBe(true)
    expect(await deleted("import:codex:kept")).toBe(false)
  })

  it("is found when its deletion is the first event of the process", async () => {
    files.delete(codexPath("gone"))
    await runWatchImport({ changedPath: codexPath("gone") })
    expect(await deleted("import:codex:gone")).toBe(true)
    expect(await deleted("import:codex:kept")).toBe(false)
  })

  it("is found even when it was the last one", async () => {
    files.clear()
    await runWatchImport()
    expect(await deleted("import:codex:gone")).toBe(true)
    expect(await deleted("import:codex:kept")).toBe(true)
  })

  it("is not concluded while another transcript cannot be read", async () => {
    // Codex moves a rollout when it archives it, so the locked file may be it.
    files.delete(codexPath("gone"))
    locked.add(codexPath("kept"))
    await runWatchImport()
    expect(await deleted("import:codex:gone")).toBe(false)

    locked.clear()
    await runWatchImport()
    expect(await deleted("import:codex:gone")).toBe(true)
  })

  it("is not concluded while its directory cannot be read", async () => {
    files.delete(codexPath("gone"))
    locked.add(`${CODEX}/2026/01/01`)
    await runWatchImport()
    expect(await deleted("import:codex:gone")).toBe(false)
  })
})

describe("a transcript that is only out of reach", () => {
  beforeEach(async () => {
    files.set(codexPath("a"), rollout("a"))
    files.set(continuePath("c"), continueSession("c"))
    await runWatchImport()
    restart()
  })

  it.each([
    ["the whole source", CODEX],
    ["one linked directory of it", `${CODEX}/2026`],
  ])("survives %s being offline", async (_label, dir) => {
    offline.add(dir)
    // The link itself is still listed by the directory that holds it.
    await runWatchImport()
    expect(await deleted("import:codex:a")).toBe(false)
  })

  it("survives an unmount that the watch reports as a deletion", async () => {
    offline.add(CODEX)
    await runWatchImport({ changedPath: codexPath("a") })
    expect(await deleted("import:codex:a")).toBe(false)
  })

  it("follows a rollout into the archive", async () => {
    files.delete(codexPath("a"))
    files.set(codexPath("a", ARCHIVED), rollout("a"))
    await runWatchImport()
    await runWatchImport({ changedPath: codexPath("a") })
    expect(await deleted("import:codex:a")).toBe(false)
    expect((await row("import:codex:a"))?.importLocator).toBe(codexPath("a", ARCHIVED))
  })

  it("follows a rollout that Codex compressed in place", async () => {
    files.delete(codexPath("a"))
    files.set(`${codexPath("a")}.zst`, rollout("a"))
    await runWatchImport({ changedPath: codexPath("a") })
    expect(await deleted("import:codex:a")).toBe(false)
    expect((await row("import:codex:a"))?.importLocator).toBe(`${codexPath("a")}.zst`)
  })

  it("tells a locked Continue session from a removed one, and revives it (EA90)", async () => {
    const event = () => runWatchImport({ changedPath: continuePath("other") })

    locked.add(continuePath("c"))
    await event()
    expect(await deleted("import:continue-dev:c")).toBe(false)

    locked.clear()
    await event()
    expect(await deleted("import:continue-dev:c")).toBe(false)

    files.delete(continuePath("c"))
    await event()
    expect(await deleted("import:continue-dev:c")).toBe(true)

    // The same file again, unchanged: a restored backup.
    files.set(continuePath("c"), continueSession("c"))
    await event()
    expect(await deleted("import:continue-dev:c")).toBe(false)
    expect((await row("import:continue-dev:c"))?.importTombstonedAt).toBeUndefined()
  })
})

it("knows the file of a source whose refs name only the session", async () => {
  const task = (id: string) => `/home/u/.cline/data/tasks/${id}/api_conversation_history.json`
  const history = (id: string) =>
    JSON.stringify({ sessionId: id, messages: [{ role: "user", content: id }] })
  for (const id of ["one", "two"]) files.set(task(id), history(id))
  const event = () => runWatchImport({ changedPath: task("two") })
  await event()
  expect((await row("import:cline:one"))?.importLocator).toBe(task("one"))

  locked.add(task("one"))
  await event()
  expect(await deleted("import:cline:one")).toBe(false)

  locked.clear()
  files.delete(task("one"))
  await event()
  expect(await deleted("import:cline:one")).toBe(true)
})

it("never concludes from a file the user picked", async () => {
  await importSessions(
    [{ sourceId: "codex", originalSessionId: "picked", locator: "/downloads/a.jsonl" }],
    {
      fs: disk,
      home: "",
      pickedFiles: [{ name: "a.jsonl", path: "/downloads/a.jsonl", content: rollout("picked") }],
    }
  )
  expect(await row("import:codex:picked")).toBeDefined()
  files.set(codexPath("kept"), rollout("kept"))
  await runWatchImport()
  expect(await deleted("import:codex:picked")).toBe(false)
})

describe("a session kept in the agent's own store", () => {
  let stored: string[] = []
  let whileListing = async () => {}
  const store: AgentSessionSourceAdapter = {
    id: "store",
    displayName: "Store",
    labelKey: "store",
    acceptedExtensions: [".db"],
    scanRoots: () => ["/store"],
    detect: () => "no",
    listSessions: async () => {
      const listed = stored.map((id) => ({
        ref: { sourceId: "p:store", originalSessionId: id, locator: id },
        title: id,
        sourceId: "p:store",
        messageCount: 1,
        updatedAt: 1,
      }))
      await whileListing()
      return listed
    },
    parseSession: async (ref) => ({
      session: {
        id: `import:p:store:${ref.originalSessionId}`,
        title: "t",
        kind: "direct",
        createdAt: 0,
        updatedAt: 0,
      },
      messages: [
        {
          id: `import:p:store:${ref.originalSessionId}:m0`,
          sessionId: `import:p:store:${ref.originalSessionId}`,
          role: "user",
          parts: [{ type: "text", text: "hi" }],
          createdAt: 0,
        },
      ],
    }),
  }
  const event = () => runWatchImport({ changedPath: "/store/agent.db" })

  beforeEach(async () => {
    registerSessionSource(store, { pluginId: "p" })
    stored = ["a", "b"]
    whileListing = async () => {}
    await event()
  })

  it("is deleted when the store lists the others without it", async () => {
    stored = ["b"]
    await event()
    expect(await deleted("import:p:store:a")).toBe(true)
    expect(await deleted("import:p:store:b")).toBe(false)
  })

  it("is not deleted when it arrived while the store was being listed", async () => {
    whileListing = async () => {
      const ref = { sourceId: "p:store", originalSessionId: "new", locator: "new" }
      await importSessions([ref], { fs: disk, home: "/home/u" })
    }
    await event()
    expect(await row("import:p:store:new")).toBeDefined()
    expect(await deleted("import:p:store:new")).toBe(false)
  })

  it("is not deleted when the store lists nothing", async () => {
    stored = []
    await event()
    expect(await deleted("import:p:store:a")).toBe(false)
  })
})
