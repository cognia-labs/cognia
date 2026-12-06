/**
 * Adversarial checks for Team Files with a fake service, jsdom and temporary files.
 * Run from the repository root with bun docs/evidence/2026-12-02-cloud-drive-adversarial.probes.mjs.
 */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { localDownloadTarget } from "../../cli/src/team-files/local-files"
import { TeamFilesClient } from "../../lib/team-files/client"
import { downloadTeamFile } from "../../lib/team-files/download"
import { createTeamFilesOps } from "../../lib/team-files/files-ops"
import { forgetTeamWorkspaces, loadTeamWorkspaces } from "../../lib/team-files/session"
import { FakeTeamFilesServer } from "../../lib/team-files/testing/fake-team-files-server"
import { notifyCollabScopeChanged } from "../../lib/collab/scope-events"

const orgId = "org_acme00000000000000000"
const workspaceId = "ws_design"
const workspaces = [{ id: workspaceId, name: "Design" }]
const encode = (value) => new TextEncoder().encode(value)
const decode = (value) => new TextDecoder().decode(value)
const hash = (value) => createHash("sha256").update(value).digest("hex")
const outcome = (name, evidence) => console.log(JSON.stringify({ name, ...evidence }))
const section = { kind: "team", workspaceId, path: "" }
const available = (workspaceRole = "member") => ({
  status: "ready",
  capabilities: { features: { "team-files": { state: "available" } }, standing: { workspaceRole } },
})
const makeServer = (options = {}) => new FakeTeamFilesServer({ orgId, workspaces, ...options })
const makeClient = (server, request) => {
  const transport = server.personTransport()
  return new TeamFilesClient({
    orgId,
    transport: request
      ? { ...transport, request: (path, init) => request(transport.request, path, init) }
      : transport,
  })
}

async function staleWorkspaceRefresh() {
  forgetTeamWorkspaces()
  const context = makeServer().collabContext()
  const older = Promise.withResolvers()
  const oldStarted = Promise.withResolvers()
  const oldRead = loadTeamWorkspaces(context, {
    fetchCapabilities: async () => {
      oldStarted.resolve()
      return older.promise
    },
  })
  await oldStarted.promise
  forgetTeamWorkspaces()
  const newRead = await loadTeamWorkspaces(context, {
    fetchCapabilities: async () => available("viewer"),
  })
  older.resolve(available("member"))
  await oldRead
  const cache = await loadTeamWorkspaces(context, {
    fetchCapabilities: async () => assert.fail("expected a cached answer"),
  })
  assert.equal(newRead[0].role, "viewer")
  assert.equal(cache[0].role, "member")
  outcome("same-scope invalidation", {
    recentRole: newRead[0].role,
    subsequentlyCached: cache[0].role,
  })
  forgetTeamWorkspaces()
}

async function lostCommitThenEdit() {
  const server = makeServer()
  let dropCommitReplies = true
  let commits = 0
  const client = makeClient(server, async (send, path, init) => {
    const response = await send(path, init)
    if (path.endsWith("/complete") && dropCommitReplies) {
      commits++
      assert.ok(response.ok)
      throw new TypeError("synthetic lost reply after commit")
    }
    return response
  })
  const ops = createTeamFilesOps({
    client,
    workspaceId,
    workspaceName: "Design",
    capabilities: { open: "preview", write: true },
    pending: { has: () => false, add: () => {}, remove: () => {}, settle: () => {} },
    onChanged: () => {},
  })
  const file = new File(["first upload"], "report.txt")
  await assert.rejects(() => ops.upload(file, {}))
  const first = server.live(workspaceId, file.name)
  assert.ok(first)
  dropCommitReplies = false
  const teammate = server.seed(workspaceId, file.name, encode("teammate edit"))
  await ops.upload(file, {})
  const retried = server.live(workspaceId, file.name)
  assert.equal(decode(server.read(workspaceId, file.name)), "first upload")
  assert.notEqual(retried.currentVersion.id, first.currentVersion.id)
  assert.notEqual(retried.currentVersion.id, teammate.currentVersion.id)
  const versionCount = (await client.versions(workspaceId, retried.id)).length
  assert.equal(versionCount, 3)
  outcome("lost upload response, concurrent edit, task retry", {
    completeAttemptsBeforeRetry: commits,
    versionCount,
    currentContent: decode(server.read(workspaceId, file.name)),
  })
}

async function destinationWriteError() {
  const payload = encode("ordinary file bytes")
  const server = makeServer()
  const entry = server.seed(workspaceId, "download.txt", payload)
  const ranges = []
  const client = makeClient(server, (send, path, init) => {
    ranges.push(init?.headers?.range ?? "whole")
    return send(path, init)
  })
  let rejectsFirstWrite = true
  let writes = 0
  let resets = 0
  const sink = {
    held: async () => 0,
    readHeld: async function* () {},
    append: async (chunk) => {
      if (rejectsFirstWrite) {
        rejectsFirstWrite = false
        throw new Error("synthetic I/O failure before writing")
      }
      assert.deepEqual(chunk, payload)
      writes++
    },
    reset: async () => {
      resets++
    },
  }
  await assert.rejects(
    () =>
      downloadTeamFile({
        client,
        workspaceId,
        entryId: entry.id,
        version: entry.currentVersion,
        sink,
        retryDelayMs: 0,
      }),
    { name: "TeamFileIntegrityError" }
  )
  assert.deepEqual(ranges, ["whole", "whole"])
  assert.equal(writes, 1)
  assert.equal(resets, 1)
  outcome("sink error before append", {
    ranges,
    successfulWrites: writes,
    resets,
    error: "integrity",
  })
}

async function sameCliDestination() {
  const dir = await mkdtemp(join(tmpdir(), "cognia-team-audit-"))
  try {
    const dest = join(dir, "report.txt")
    const server = makeServer()
    const first = server.seed(workspaceId, "one.txt", encode("alpha"))
    const second = server.seed(workspaceId, "two.txt", encode("bravo"))
    const client = makeClient(server)
    const prepare = async (entry) => {
      const version = entry.currentVersion
      const target = await localDownloadTarget(dest, {
        entryId: entry.id,
        versionId: version.id,
        byteLength: version.byteLength,
        sha256: version.sha256,
      })
      const verified = await downloadTeamFile({
        client,
        workspaceId,
        entryId: entry.id,
        version,
        sink: target.sink,
      })
      return { target, verified }
    }
    const runOne = await prepare(first)
    const runTwo = await prepare(second)
    await runOne.target.commit()
    const published = await readFile(dest, "utf8")
    assert.equal(runOne.verified.sha256, hash("alpha"))
    assert.equal(published, "bravo")
    await assert.rejects(() => runTwo.target.commit(), { code: "ENOENT" })
    outcome("two CLI downloads to the same destination", {
      firstVerified: "alpha",
      firstPublished: published,
      secondCommit: "ENOENT",
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function browserChecks() {
  const require = createRequire(join(process.cwd(), "package.json"))
  const { JSDOM } = createRequire(require.resolve("jest-environment-jsdom"))("jsdom")
  const dom = new JSDOM("<!doctype html><html><body></body></html>", {
    url: "https://cognia.test/",
    pretendToBeVisual: true,
  })
  const globals = [
    "window",
    "document",
    "navigator",
    "HTMLElement",
    "Node",
    "Event",
    "MutationObserver",
    "sessionStorage",
    "localStorage",
    "location",
  ]
  for (const name of globals) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      value: name === "window" ? dom.window : dom.window[name],
    })
  }
  const { act, renderHook, waitFor, cleanup } = await import("@testing-library/react")
  const { useTeamFilesBackend } = await import("../../hooks/team-files/use-team-files-backend")
  const { runTeamSave } = await import("../../components/team-files/run-team-save")
  const { useFilesTransferStore } = await import("../../stores/files-library/files-transfer-store")
  const reset = () => {
    cleanup()
    forgetTeamWorkspaces()
  }
  const makeDeps = (resolveContext) => ({
    resolveContext,
    fetchCapabilities: async () => available(),
    phone: false,
    refreshIntervalMs: 100_000,
  })
  try {
    // Keep the second identity's resolution pending until the old read comes back.
    const server = makeServer()
    server.seed(workspaceId, "initial.txt", encode("content is synthetic"))
    const context = server.collabContext()
    const nextContext = Promise.withResolvers()
    const oldReadEntered = Promise.withResolvers()
    const releaseOldRead = Promise.withResolvers()
    const request = context.client.authorizedRequest.bind(context.client)
    let holdNextList = false
    context.client.authorizedRequest = async (...args) => {
      if (holdNextList && args[1].includes("team-files?")) {
        oldReadEntered.resolve()
        await releaseOldRead.promise
      }
      return request(...args)
    }
    let switching = false
    const deps = makeDeps(async () => (switching ? nextContext.promise : context))
    const { result } = renderHook(() => useTeamFilesBackend(section, "suggested", deps))
    await waitFor(() => assert.equal(result.current.source.entries?.length, 1))
    holdNextList = true
    let refreshing
    act(() => {
      refreshing = result.current.source.refresh()
    })
    await oldReadEntered.promise
    switching = true
    act(() => notifyCollabScopeChanged())
    assert.equal(result.current.source.entries?.length, 1)
    server.seed(workspaceId, "late.txt", encode("synthetic"))
    await act(async () => {
      releaseOldRead.resolve()
      await refreshing
    })
    assert.deepEqual(
      result.current.source.entries.map((entry) => entry.title),
      ["initial.txt", "late.txt"]
    )
    await act(async () => nextContext.resolve(null))
    assert.equal(result.current.source.entries, undefined)
    outcome("scope switch while an earlier listing is pending", {
      shownDuringSwitch: ["initial.txt", "late.txt"],
      signedOutCleared: true,
    })
    reset()

    // Model API page sizes without attributing the mock's CPU time to the server.
    const large = makeServer()
    const template = large.seed(workspaceId, "name.txt", encode("a"))
    const activeContext = large.collabContext()
    let requests = 0
    let signalled = 0
    const total = 10_001
    const baseRequest = activeContext.client.authorizedRequest.bind(activeContext.client)
    activeContext.client.authorizedRequest = async (...args) => {
      if (!args[1].includes("team-files?")) return baseRequest(...args)
      requests++
      if (args[2]?.signal) signalled++
      const query = new URL(args[1], "https://collab.fake").searchParams
      const start = Number(query.get("cursor") ?? 0)
      const limit = Number(query.get("limit"))
      const end = Math.min(start + limit, total)
      return Response.json({
        items: Array.from({ length: end - start }, (_, offset) => {
          const name = "file-" + (start + offset).toString().padStart(5, "0") + ".txt"
          return { ...template, id: name, name, path: name, pathKey: name, kind: "file" }
        }),
        ...(end < total ? { nextCursor: String(end) } : {}),
      })
    }
    const largeDeps = makeDeps(async () => activeContext)
    const listing = renderHook(() => useTeamFilesBackend(section, "suggested", largeDeps))
    await waitFor(() => assert.equal(listing.result.current.source.entries?.length, total), {
      timeout: 4_000,
    })
    assert.equal(requests, 21)
    await act(async () => {
      const refresh = listing.result.current.source.refresh
      await Promise.all([refresh(), refresh(), refresh()])
    })
    assert.equal(requests, 84)
    assert.equal(signalled, 0)
    outcome("10,001 item folder with three simultaneous refresh triggers", {
      initialRequests: 21,
      threeRefreshRequests: requests - 21,
      abortSignals: signalled,
    })
    reset()

    // Cancellation once the server has received Complete.
    const uploaded = makeServer()
    const completeEntered = Promise.withResolvers()
    const releaseComplete = Promise.withResolvers()
    let completeHasSignal
    const delayed = makeClient(uploaded, async (send, path, init) => {
      if (path.endsWith("/complete")) {
        completeHasSignal = Boolean(init.signal)
        completeEntered.resolve()
        await releaseComplete.promise
      }
      return send(path, init)
    })
    const writing = runTeamSave({
      client: delayed,
      workspaceId,
      workspaceName: "Design",
      path: "cancel.txt",
      choice: "new-file",
      source: { name: "cancel.txt", read: async () => new Blob(["finished"]) },
      t: (key) => key,
      errorMessage: (code) => code,
      open: () => {},
    })
    await completeEntered.promise
    const task = useFilesTransferStore.getState().tasks.at(-1)
    useFilesTransferStore.getState().cancelTask(task.id)
    assert.equal(useFilesTransferStore.getState().tasks.at(-1).status, "cancelled")
    releaseComplete.resolve()
    assert.equal(await writing, true)
    assert.equal(useFilesTransferStore.getState().tasks.at(-1).status, "completed")
    assert.equal(completeHasSignal, false)
    assert.equal(decode(uploaded.read(workspaceId, "cancel.txt")), "finished")
    outcome("cancel during upload finalization", {
      status: ["running", "cancelled", "completed"],
      versionPublished: true,
      completeHasSignal,
    })
  } finally {
    reset()
    dom.window.close()
  }
}

await staleWorkspaceRefresh()
await lostCommitThenEdit()
await destinationWriteError()
await sameCliDestination()
await browserChecks()
