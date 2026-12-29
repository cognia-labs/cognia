import { createDbTestFixture } from "@/lib/db/test-fixture"
import {
  createMemory,
  getMemory,
  listActiveForReader,
  listMemories,
  updateMemory,
} from "@/lib/db/memories"
import { isProjectClaim } from "@cognia/memory/types"
import { listMemoryAuditEvents } from "@/lib/db/memory-governance"
import { manageMemory, type ImportedMemory } from "./manage"
import { parseManageMemoryCommand } from "./command-wire"

const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
beforeEach(fixture.restore)
afterAll(fixture.dispose)

const entry = (over: Partial<ImportedMemory> = {}) => ({
  kind: "import" as const,
  id: "mem_1",
  text: "Uses pnpm",
  type: "semantic" as const,
  importance: 6,
  tags: ["tooling"],
  scope: "global" as const,
  reviewStatus: "unreviewed" as const,
  trustState: "untrusted" as const,
  ...over,
})

describe("importing a reviewed memory", () => {
  it("stores it exactly, next to a near-identical one, for the user to review", async () => {
    await createMemory({
      id: "near",
      text: "Uses pnpm everywhere",
      scope: "global",
      type: "semantic",
      importance: 5,
      provenance: "user",
    })
    await expect(manageMemory(entry())).resolves.toMatchObject({ ok: true, memoryId: "mem_1" })
    expect(await getMemory("mem_1")).toMatchObject({
      text: "Uses pnpm",
      tags: ["tooling"],
      status: "active",
      reviewStatus: "unreviewed",
      trustState: "untrusted",
    })
    expect((await getMemory("near"))?.text).toBe("Uses pnpm everywhere")
  })

  it("keeps a project fact a project fact", async () => {
    await manageMemory(
      entry({
        scope: "workspace",
        projectId: "p1",
        projectMemoryKind: "decision",
        observedAt: 1_650_000_000_000,
      })
    )
    expect((await listActiveForReader({ projectId: "p1" })).filter(isProjectClaim)).toEqual([
      expect.objectContaining({
        id: "mem_1",
        projectMemoryKind: "decision",
        observedAt: 1_650_000_000_000,
      }),
    ])
  })

  it("keeps an archived memory out of recall", async () => {
    await manageMemory(entry({ archived: true }))
    expect(await listActiveForReader({})).toEqual([])
    expect(await listMemories({ status: "invalidated" })).toEqual([
      expect.objectContaining({ id: "mem_1", invalidatedAt: expect.any(Number) }),
    ])
  })

  it("holds a contradicting entry back, naming what it contradicts", async () => {
    await createMemory({
      id: "current",
      text: "Uses npm",
      scope: "global",
      type: "semantic",
      importance: 5,
      provenance: "user",
    })
    await manageMemory(entry({ conflictWithIds: ["current"] }))
    expect(await getMemory("mem_1")).toMatchObject({
      reviewStatus: "conflict",
      conflictWithIds: ["current"],
    })
    expect((await listActiveForReader({})).map((memory) => memory.id)).toEqual(["current"])
  })

  it("cannot store the same entry twice when an answer was lost", async () => {
    await manageMemory(entry())
    await expect(manageMemory(entry())).rejects.toThrow()
    expect(await listMemories()).toHaveLength(1)
  })
})

describe("editing from a version", () => {
  beforeEach(async () => {
    await createMemory({
      id: "m1",
      text: "Uses npm",
      scope: "global",
      type: "semantic",
      importance: 5,
      provenance: "user",
    })
  })
  const edit = (expectedVersion?: number) =>
    manageMemory({ kind: "update", id: "m1", expectedVersion, patch: { text: "Uses pnpm" } })

  it("applies while the memory still is that version", async () => {
    await expect(edit(1)).resolves.toMatchObject({ ok: true })
    expect(await getMemory("m1")).toMatchObject({ text: "Uses pnpm", version: 2 })
  })

  it("changes nothing, and records nothing, once someone else edited it", async () => {
    await updateMemory("m1", { text: "Uses bun", bumpVersion: true })
    const events = await listMemoryAuditEvents({ memoryId: "m1" })
    await expect(edit(1)).resolves.toEqual({ ok: false, reason: "version_conflict" })
    expect(await getMemory("m1")).toMatchObject({ text: "Uses bun", version: 2 })
    expect(await listMemoryAuditEvents({ memoryId: "m1" })).toEqual(events)
    await expect(edit(2)).resolves.toMatchObject({ ok: true })
  })
})

describe("over the wire", () => {
  it("accepts every field an import carries and rejects a malformed one", () => {
    const full = entry({
      scope: "workspace",
      projectId: "p1",
      key: "pm",
      branch: "main",
      pathPattern: "src",
      projectMemoryKind: "decision",
      observedAt: 1,
      archived: true,
      conflictWithIds: ["current"],
      sensitivity: "normal",
    })
    expect(parseManageMemoryCommand(full)).toEqual(full)
    for (const bad of [
      { id: "" },
      { scope: "team" },
      { projectMemoryKind: "rumour" },
      { observedAt: "yesterday" },
      { archived: "yes" },
      { conflictWithIds: "current" },
      { trustState: "trusted" },
    ]) {
      expect(parseManageMemoryCommand({ ...full, ...bad })).toBeNull()
    }
  })

  it("carries the version an edit was made from", () => {
    const edit = { kind: "update", id: "m1", expectedVersion: 3, patch: { text: "x" } }
    expect(parseManageMemoryCommand(edit)).toEqual(edit)
    expect(parseManageMemoryCommand({ ...edit, expectedVersion: "3" })).toBeNull()
  })
})
