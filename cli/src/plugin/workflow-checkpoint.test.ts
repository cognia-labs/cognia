import { createWorkspaceCheckpoint } from "./workflow-checkpoint"
import { digest, type Entry, type WorkspaceJournal } from "./workflow-journal"
import type { WorkspaceClient } from "./workflow-transport"

const request = {
  action: "apply" as const,
  spaceId: "2113",
  runId: "1",
  workflowId: "wf",
  headOid: "a".repeat(40),
  sessionId: "s",
  root: "/root",
  path: "flow",
  proposalId: "p",
  reviewId: "unique",
  before: "base",
  after: "updated",
  beforeSha256: digest("base"),
  afterSha256: digest("updated"),
}
function setup() {
  let entry: Entry | null = null
  const journal = {
    get entry() {
      return entry
    },
    save: (next: Entry | null) => {
      entry = next
    },
    directory: ".private",
    resource: "resource",
    close: () => {},
  }
  const files = new Map<string, string>()
  const write = jest.fn(
    async ({ path, content, overwrite }: { path: string; content: string; overwrite: boolean }) => {
      if (overwrite || files.has(path)) throw Error("already exists")
      files.set(path, content)
    }
  )
  const rpc = {
    workspaceFileWrite: write,
    workspaceFileRead: async ({ root, path }: { root: string; path: string }) => {
      const content = files.get(path)!
      return {
        path,
        root,
        content,
        encoding: "utf8",
        kind: "text",
        bytes: content.length,
        sha256: digest(content),
        truncated: false,
      }
    },
    workspaceFileList: async ({ root, path }: { root: string; path: string }) => ({
      root,
      path,
      entries: [...files.keys()].map((path) => ({ path, kind: "file" })),
      truncated: false,
    }),
  } as unknown as WorkspaceClient
  return {
    files,
    write,
    journal,
    rpc,
    make: (j: WorkspaceJournal = journal) =>
      createWorkspaceCheckpoint(j, request, () => Promise.resolve(rpc)),
  }
}
it("blocks another writer, recovers the approved digest and retires only on rollback", async () => {
  const { files, write, make } = setup()
  const a = make()
  await a.prepare(request)
  a.issue(request)
  await expect(make(setup().journal).prepare({ ...request, reviewId: "another" })).rejects.toThrow(
    "occupied"
  )
  files.set("flow", "base")
  await expect(make().inspect()).rejects.toThrow("unconfirmed")
  files.set("flow", "third")
  await expect(make().inspect()).rejects.toThrow("conflict")
  files.set("flow", "updated")
  expect((await make().inspect()).digest).toBe(request.afterSha256)
  await a.confirm()
  expect(write).toHaveBeenCalledTimes(1)
  const undo = { ...request, action: "rollback" as const, reviewId: "undo" }
  await a.prepare(undo)
  a.issue(undo)
  files.set("flow", "base")
  expect((await make().inspect()).digest).toBe(request.beforeSha256)
  await a.confirm()
  expect(write).toHaveBeenCalledTimes(2)
  expect(write.mock.calls.every(([v]) => !v.overwrite && v.path.startsWith(".private/"))).toBe(true)
  await make(setup().journal).prepare({ ...request, reviewId: "next" })
})

it("finishes only the abandoned reservation before releasing its token", async () => {
  const { journal, make, write } = setup()
  journal.save({ slot: 1, phase: "reserving", apply: request })
  await make().inspect()
  expect(write).toHaveBeenCalledTimes(2)
  expect(write.mock.calls.every(([arg]) => arg.path.startsWith(".private/"))).toBe(true)
  expect(journal.entry).toBeNull()
})
it("redacts SDK errors on metadata reads", async () => {
  const { rpc, make } = setup()
  rpc.workspaceFileList = async () => {
    throw Error("wss://example.invalid?token=private")
  }
  await expect(make().prepare(request)).rejects.toThrow(/^Remote recovery unconfirmed$/)
})

it("reserves space for the release marker before accepting a claim", async () => {
  const { rpc, make, write } = setup()
  rpc.workspaceFileList = async ({ root, path }) => ({
    root,
    path,
    truncated: false,
    entries: Array.from({ length: 999 }, (_, i) => ({ path: String(i), kind: "file" })),
  })
  await expect(make().prepare(request)).rejects.toThrow("occupied")
  expect(write).not.toHaveBeenCalled()
})
async function guardedFixture() {
  const f = setup()
  const apply = { ...request, reviewId: crypto.randomUUID() }
  const make = () =>
    createWorkspaceCheckpoint(f.journal, { ...request, guardedWrites: true }, async () => f.rpc)
  const c = make()
  await c.prepare(apply)
  c.issue(apply)
  f.files.set(request.path, request.before)
  const calls = jest.fn()
  f.rpc.workspaceFileWriteGuarded = calls
  const reply = (state: string) =>
    calls.mockImplementationOnce(async (input) => ({ ...input, state }))
  return { ...f, c, make, apply, calls, reply }
}
it("uses a UUID and digest-bound status to recover a lost guarded acknowledgement", async () => {
  const { apply, c, files, calls, reply, journal } = await guardedFixture()
  calls.mockRejectedValueOnce(Error("ack lost"))
  reply("committed")
  files.set(request.path, apply.after)
  const operation = c.guarded!(apply, jest.fn())
  await expect(operation.resolve(true)).resolves.toBe("reconciled")
  expect(calls.mock.calls.map(([v]) => v.action)).toEqual(["write", "status"])
  expect(calls.mock.calls[0][0]).toEqual({
    action: "write",
    root: apply.root,
    path: apply.path,
    operationId: apply.reviewId,
    expectedSha256: apply.beforeSha256,
    sha256: apply.afterSha256,
    content: apply.after,
  })
  expect(calls.mock.calls[1][0]).not.toHaveProperty("content")
  await expect(operation.resolve(true)).rejects.toThrow("conflict")
  await c.confirm()
  expect(journal.entry?.phase).toBe("applied")
})
it("retains pending and mismatched receipts even if another writer produced identical bytes", async () => {
  const { apply, make, files, calls, reply, journal } = await guardedFixture()
  files.set(request.path, apply.after)
  reply("pending")
  await expect(make().inspect()).rejects.toThrow("unconfirmed")
  calls.mockImplementationOnce(async (input) => ({
    ...input,
    operationId: crypto.randomUUID(),
    state: "committed",
  }))
  await expect(make().inspect()).rejects.toThrow()
  reply("unknown")
  await expect(make().inspect()).rejects.toThrow()
  expect(calls.mock.calls.map(([v]) => v.action)).toEqual(["status", "status", "status"])
  expect(journal.entry?.phase).toBe("apply")
})
it("requires a terminal fence before releasing an unknown apply and keeps rollback permission if rollback is fenced", async () => {
  const { apply, make, files, reply, journal, calls } = await guardedFixture()
  reply("unknown")
  reply("pending")
  await expect(make().inspect()).rejects.toThrow("unconfirmed")
  expect(journal.entry?.phase).toBe("apply")
  reply("unknown")
  reply("fenced")
  const recovery = make()
  await recovery.inspect()
  expect(journal.entry?.phase).toBe("apply")
  await recovery.confirm()
  expect(journal.entry).toBeNull()
  const newApply = { ...apply, reviewId: crypto.randomUUID() }
  const next = make()
  await next.prepare(newApply)
  next.issue(newApply)
  files.set(request.path, apply.after)
  reply("committed")
  await next.inspect()
  await next.confirm()
  const undo = {
    ...newApply,
    action: "rollback" as const,
    reviewId: crypto.randomUUID(),
    before: apply.after,
    after: apply.before,
    beforeSha256: apply.afterSha256,
    afterSha256: apply.beforeSha256,
  }
  await next.prepare(undo)
  next.issue(undo)
  reply("unknown")
  reply("fenced")
  const reopen = make()
  await expect(reopen.inspect()).resolves.toMatchObject({
    digest: apply.afterSha256,
    action: "apply",
    id: newApply.reviewId,
  })
  expect(calls.mock.calls.at(-1)![0]).toMatchObject({
    action: "fence",
    operationId: undo.reviewId,
    expectedSha256: apply.afterSha256,
    sha256: apply.beforeSha256,
  })
  await reopen.confirm()
  expect(reopen.applied).toEqual(newApply)
  expect(journal.entry?.rollbackId).toBeUndefined()
})
it("honours a late commit winning a fence and never fences a previously applied graph", async () => {
  const { apply, make, files, calls, reply, journal } = await guardedFixture()
  reply("unknown")
  calls.mockImplementationOnce(async (input) => {
    files.set(request.path, apply.after)
    return { ...input, state: "committed" }
  })
  const recovery = make()
  await expect(recovery.inspect()).resolves.toMatchObject({
    action: "apply",
    digest: apply.afterSha256,
    id: apply.reviewId,
  })
  await recovery.confirm()
  expect(journal.entry?.phase).toBe("applied")
  reply("unknown")
  await expect(make().inspect()).rejects.toThrow("unconfirmed")
  expect(calls.mock.calls.map(([v]) => v.action)).toEqual(["status", "fence", "status"])
  expect(journal.entry?.phase).toBe("applied")
})
it("never contacts the guarded endpoint for another session's approval", async () => {
  const { apply, c, calls, journal } = await guardedFixture()
  const bad = c.guarded!({ ...apply, sessionId: "foreign" }, jest.fn())
  await expect(bad.resolve(true)).rejects.toThrow("conflict")
  await expect(c.confirm()).rejects.toThrow("unconfirmed")
  expect(calls).not.toHaveBeenCalled()
  expect(journal.entry?.phase).toBe("apply")
})
