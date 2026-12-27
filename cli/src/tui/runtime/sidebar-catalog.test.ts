/** @jest-environment node */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { createSessionStore } from "../../agent/session-store/store"
import { appendTranscript, realTranscriptFs, sessionTranscriptPath } from "../../agent/transcript"
import {
  __resetSessionBodyIndexForTesting,
  __sessionBodyCacheCharsForTesting,
} from "./session-body-index"
import { createSidebarCatalog, type SidebarSession } from "./sidebar-catalog"

let home: string
const live: SidebarSession = {
  sessionId: "id:1",
  status: "working",
  title: "Build",
  workspace: "/repo",
  branch: "dev",
  updatedAt: 20,
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "sidebar-"))
})
afterEach(() => {
  jest.restoreAllMocks()
  fs.rmSync(home, { recursive: true, force: true })
})

it("reads only changed transcripts and drops deleted or malformed files", async () => {
  const catalog = createSidebarCatalog(home)
  const read = jest.spyOn(realTranscriptFs, "read")
  appendTranscript(home, "id:1", { role: "user", content: "one", ts: 1 })
  appendTranscript(home, "id:2", { role: "user", content: "two", ts: 2 })
  fs.writeFileSync(path.join(home, "sessions", "bad%.jsonl"), "")
  expect((await catalog.refresh()).map((s) => s.title)).toEqual(["two", "one"])
  expect(read).toHaveBeenCalledTimes(2)
  await catalog.refresh()
  expect(read).toHaveBeenCalledTimes(2)
  appendTranscript(home, "id:1", { role: "assistant", content: "reply", ts: 3 })
  fs.unlinkSync(sessionTranscriptPath(home, "id:2"))
  expect(await catalog.refresh()).toEqual([expect.objectContaining({ title: "one", updatedAt: 3 })])
  expect(read).toHaveBeenCalledTimes(3)
  catalog.close()
})

it("projects live status across instances and preserves sidebar edits without rewriting history", async () => {
  appendTranscript(home, live.sessionId, { role: "user", content: "Prompt" })
  const owner = createSidebarCatalog(home)
  const viewer = createSidebarCatalog(home)
  owner.publish(live)
  expect(await viewer.refresh()).toEqual([expect.objectContaining({ ...live, remote: true })])
  viewer.edit(live.sessionId, { title: "Release", pinned: true })
  owner.publish({ ...live, status: "needsYou", updatedAt: 41 })
  expect((await owner.refresh())[0]).toMatchObject({
    title: "Release",
    pinned: true,
    status: "needsYou",
  })
  expect((await owner.refresh())[0].remote).toBeFalsy()
  expect((await viewer.refresh())[0]).toMatchObject({ status: "needsYou", updatedAt: 41 })
  owner.remove(live.sessionId)
  expect((await viewer.refresh())[0]).toMatchObject({
    status: "inactive",
    workspace: "/repo",
    branch: "dev",
    title: "Release",
    pinned: true,
  })
  viewer.edit(live.sessionId, { archived: true })
  owner.publish(live)
  owner.close()
  expect((await viewer.refresh())[0]).toMatchObject({
    status: "inactive",
    archived: true,
    pinned: true,
  })
  expect(fs.readFileSync(sessionTranscriptPath(home, live.sessionId), "utf8")).toContain("Prompt")
  viewer.close()
})

it("respects the canonical workspace and live writer lease for resumable transcripts", async () => {
  const catalog = createSidebarCatalog(home)
  const store = createSessionStore({ home, heartbeatMs: 0 })
  const session = store.create("native", { cwd: "/example", name: "Saved" })
  if (!session.ok) throw new Error(session.error.message)
  expect(await catalog.refresh()).toEqual([])
  appendTranscript(home, "native", { role: "user", content: "old title" })
  expect((await catalog.refresh())[0]).toMatchObject({
    workspace: "/example",
    title: "Saved",
    status: "locked",
  })
  session.value.close()
  expect((await catalog.refresh())[0].status).toBe("inactive")
  catalog.close()
})

it("keeps a transient catalog entirely in memory", () => {
  const catalog = createSidebarCatalog(home, false)
  catalog.publish(live)
  catalog.edit(live.sessionId, { title: "Private" })
  expect(catalog.list()[0].title).toBe("Private")
  catalog.remove(live.sessionId)
  expect(catalog.list()).toEqual([])
  catalog.close()
  expect(fs.readdirSync(home)).toEqual([])
})

it("keeps empty sessions ephemeral and pins older sessions first", async () => {
  const catalog = createSidebarCatalog(home)
  catalog.publish(live)
  catalog.publish({ ...live, sessionId: "newer", updatedAt: 100 })
  const dir = path.join(home, "tui-sidebar")
  const peerDir = path.join(dir, os.hostname())
  const file = path.join(peerDir, fs.readdirSync(peerDir)[0])
  expect(fs.statSync(file).mode & 0o077).toBe(0)
  expect(fs.existsSync(path.join(dir, "sessions.json"))).toBe(false)
  catalog.edit(live.sessionId, { pinned: true })
  expect((await catalog.refresh()).map((row) => row.sessionId)).toEqual([live.sessionId, "newer"])
  catalog.close()
  expect(fs.existsSync(file)).toBe(false)
})

it("ignores malformed and dead peers and never confuses stale status with a lock", async () => {
  const viewer = createSidebarCatalog(home)
  const dir = path.join(home, "tui-sidebar", os.hostname())
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, "broken.json"), "{")
  fs.writeFileSync(
    path.join(dir, "stale.json"),
    JSON.stringify({ pid: 2147483646, sessions: [live] })
  )
  appendTranscript(home, live.sessionId, { role: "user", content: "local" })
  expect(await viewer.refresh()).toEqual([
    expect.objectContaining({ status: "inactive", title: "local" }),
  ])
  expect(fs.existsSync(path.join(dir, "stale.json"))).toBe(false)
  viewer.close()
})

it("keeps local sessions and edits available when sidebar storage cannot be created", async () => {
  fs.writeFileSync(path.join(home, "tui-sidebar"), "file instead of directory")
  const catalog = createSidebarCatalog(home)
  catalog.publish(live)
  catalog.edit(live.sessionId, { title: "Latest" })
  expect((await catalog.refresh())[0].title).toBe("Latest")
  catalog.close()
})

it("keeps unread markers local and forgets them when a session is removed", async () => {
  const owner = createSidebarCatalog(home)
  const peer = createSidebarCatalog(home)
  owner.publish(live)
  owner.setUnread(live.sessionId, true)
  owner.publish({ ...live, status: "ready" })
  expect((await owner.refresh())[0].unread).toBe(true)
  expect((await peer.refresh())[0].unread).toBe(false)
  owner.remove(live.sessionId)
  owner.publish(live)
  expect((await owner.refresh())[0].unread).toBe(false)
  owner.close()
  peer.close()
})

describe("lookup", () => {
  it("answers for one session from presence, lease and metadata without reading history", async () => {
    appendTranscript(home, "mine", { role: "user", content: "mine" })
    appendTranscript(home, live.sessionId, { role: "user", content: "theirs" })
    const owner = createSidebarCatalog(home)
    const viewer = createSidebarCatalog(home)
    owner.publish(live)
    viewer.edit("mine", { title: "Renamed" })
    owner.publish({ ...live, sessionId: "elsewhere", workspace: "/other" })
    owner.remove("elsewhere")
    const read = jest.spyOn(realTranscriptFs, "read")
    expect(viewer.lookup(live.sessionId)).toEqual({ held: true, workspace: "/repo" })
    expect(viewer.lookup("mine")).toEqual({ held: false })
    expect(read).not.toHaveBeenCalled()
    owner.close()
    expect(viewer.lookup(live.sessionId)).toEqual({ held: false, workspace: "/repo" })
    viewer.close()
  })

  it("treats a live canonical writer lease as held", async () => {
    const catalog = createSidebarCatalog(home)
    const store = createSessionStore({ home, heartbeatMs: 0 })
    const session = store.create("native", { cwd: "/example" })
    if (!session.ok) throw new Error(session.error.message)
    expect(catalog.lookup("native")).toEqual({ held: true, workspace: "/example" })
    session.value.close()
    expect(catalog.lookup("native")).toEqual({ held: false, workspace: "/example" })
    catalog.close()
  })
})

describe("delete", () => {
  it("refuses a session another terminal shows, keeping its history and metadata", async () => {
    appendTranscript(home, live.sessionId, { role: "user", content: "Prompt" })
    const owner = createSidebarCatalog(home)
    const viewer = createSidebarCatalog(home)
    owner.publish(live)
    viewer.edit(live.sessionId, { title: "Keep" })
    expect(viewer.delete(live.sessionId)).toEqual({ ok: false, reason: "in-use" })
    expect(fs.existsSync(sessionTranscriptPath(home, live.sessionId))).toBe(true)
    expect((await viewer.refresh())[0]).toMatchObject({ title: "Keep" })
    owner.close()
    viewer.close()
  })

  it("refuses a session a live writer holds", async () => {
    const catalog = createSidebarCatalog(home)
    const store = createSessionStore({ home, heartbeatMs: 0 })
    const session = store.create("native", { cwd: "/example" })
    if (!session.ok) throw new Error(session.error.message)
    appendTranscript(home, "native", { role: "user", content: "busy" })
    expect(catalog.delete("native")).toEqual({ ok: false, reason: "in-use" })
    expect(fs.existsSync(sessionTranscriptPath(home, "native"))).toBe(true)
    session.value.close()
    catalog.close()
  })

  it("removes everything keyed by the session once nobody holds it", async () => {
    const catalog = createSidebarCatalog(home)
    const store = createSessionStore({ home, heartbeatMs: 0 })
    const session = store.create("gone", { cwd: "/example" })
    if (!session.ok) throw new Error(session.error.message)
    session.value.close()
    appendTranscript(home, "gone", { role: "user", content: "bye" })
    fs.writeFileSync(path.join(home, "sessions", "gone.external.json"), "{}")
    fs.mkdirSync(path.join(home, "checkpoints", "gone", "0"), { recursive: true })
    fs.writeFileSync(path.join(home, "checkpoints", "gone", "0", "meta.json"), "{}")
    catalog.edit("gone", { title: "Old" })
    catalog.edit("kept", { title: "Other" })
    expect(catalog.delete("gone")).toEqual({ ok: true })
    expect(fs.existsSync(sessionTranscriptPath(home, "gone"))).toBe(false)
    expect(fs.existsSync(path.join(home, "sessions", "gone.external.json"))).toBe(false)
    expect(fs.existsSync(path.join(home, "sessions", "gone"))).toBe(false)
    expect(fs.existsSync(path.join(home, "checkpoints", "gone"))).toBe(false)
    expect([...catalog.presentation().keys()]).toEqual(["kept"])
    expect(await catalog.refresh()).toEqual([])
    catalog.close()
  })
})

it("shares renamed titles and archive state with every session list", async () => {
  const catalog = createSidebarCatalog(home)
  catalog.edit("a", { title: "Release" })
  catalog.edit("b", { archived: true, pinned: true })
  expect(Object.fromEntries(createSidebarCatalog(home).presentation())).toEqual({
    a: { title: "Release" },
    b: { archived: true, pinned: true },
  })
  catalog.close()
})

it("lists without reading and rescans only in the background (B03, B05)", async () => {
  appendTranscript(home, "a", { role: "user", content: "first", ts: 1 })
  appendTranscript(home, "b", { role: "user", content: "second", ts: 2 })
  const catalog = createSidebarCatalog(home)
  catalog.edit("a", { title: "Renamed", pinned: true })
  const read = jest.spyOn(realTranscriptFs, "read")
  // Nothing scanned yet: the panel paints what it already knows.
  expect(catalog.list()).toEqual([])
  expect(read).not.toHaveBeenCalled()
  const rows = await catalog.refresh()
  expect(rows.map((row) => row.title)).toEqual(["Renamed", "second"])
  expect(catalog.list()).toEqual(rows)
  const controller = new AbortController()
  controller.abort()
  await expect(catalog.refresh(controller.signal)).rejects.toThrow()
  catalog.close()
})

it("searches what saved sessions said, and forgets a deleted session's text (G02)", async () => {
  appendTranscript(home, "kept", { role: "user", content: "deploy is green", ts: 1 })
  appendTranscript(home, "gone", { role: "user", content: "the build died with ENOSPC", ts: 2 })
  const catalog = createSidebarCatalog(home)
  try {
    const found = await catalog.searchBodies!("enospc", ["gone"])
    expect(found.matches.map((match) => match.sessionId)).toEqual(["gone"])
    expect(__sessionBodyCacheCharsForTesting(home)).toBeGreaterThan(0)

    expect(catalog.delete("gone")).toEqual({ ok: true })
    // The deleted conversation's text does not linger in memory either.
    expect(__sessionBodyCacheCharsForTesting(home)).toBe(0)
    expect((await catalog.searchBodies!("enospc", ["kept", "gone"])).matches).toEqual([])
    // A home that keeps no sessions offers no message-text search.
    expect(createSidebarCatalog(home, false).searchBodies).toBeUndefined()
  } finally {
    catalog.close()
    __resetSessionBodyIndexForTesting()
  }
})

it("atomically grants a single writer even before a pane publishes presence (S05)", () => {
  const left = createSidebarCatalog(home)
  const right = createSidebarCatalog(home)
  appendTranscript(home, "shared", { role: "user", content: "held" })
  expect(left.lookup("shared").held).toBe(false)
  expect(right.lookup("shared").held).toBe(false)
  expect(left.claimWriter("shared", "pane-0")).toBe(true)
  expect(right.claimWriter("shared", "pane-0")).toBe(false)
  expect(right.delete("shared")).toEqual({ ok: false, reason: "in-use" })
  expect(left.claimWriter("shared", "pane-0")).toBe(true)
  expect(left.claimWriter("shared", "pane-1")).toBe(false)
  left.close()
  expect(right.claimWriter("shared", "pane-0")).toBe(true)
  right.close()
})

it("invalidates the in-memory and persisted title on delete, before another scan (S06)", async () => {
  const catalog = createSidebarCatalog(home)
  appendTranscript(home, "gone", { role: "user", content: "secret summary" })
  appendTranscript(home, "keep", { role: "user", content: "other summary" })
  await catalog.refresh()
  expect(catalog.delete("gone")).toEqual({ ok: true })
  expect(catalog.list().map((x) => x.sessionId)).toEqual(["keep"])
  const cache = fs.readFileSync(path.join(home, "sessions", ".summaries.json"), "utf8")
  expect(cache).not.toContain("secret summary")
  expect(cache).toContain("other summary")
  catalog.close()
})

it("does not re-adopt a completed scan after deleting a session before its promise settles", async () => {
  jest.spyOn(performance, "now").mockReturnValue(0)
  const catalog = createSidebarCatalog(home)
  try {
    appendTranscript(home, "gone", { role: "user", content: "old title" })
    appendTranscript(home, "kept", { role: "user", content: "kept title" })
    const refresh = catalog.refresh()
    expect(catalog.delete("gone")).toEqual({ ok: true })
    expect((await refresh).map((row) => row.title)).toEqual(["kept title"])
    expect(catalog.list().map((row) => row.title)).toEqual(["kept title"])
    appendTranscript(home, "gone", { role: "user", content: "new title" })
    expect((await catalog.refresh()).map((row) => row.title).sort()).toEqual([
      "kept title",
      "new title",
    ])
  } finally {
    catalog.close()
  }
})

it("removes a corrupt, disposable summary when deleting its underlying transcript", () => {
  const catalog = createSidebarCatalog(home)
  appendTranscript(home, "gone", { role: "user", content: "discard" })
  const index = path.join(home, "sessions", ".summaries.json")
  fs.writeFileSync(index, '{"gone.jsonl":{"title":"discard"')
  try {
    expect(catalog.delete("gone")).toEqual({ ok: true })
    expect(fs.existsSync(index)).toBe(false)
  } finally {
    catalog.close()
  }
})
