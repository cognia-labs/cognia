import { CollabClient } from "@/lib/collab/client"

import { TeamFilesClient, grantTransport, tokenTransport } from "../client"
import { FakeTeamFilesServer } from "./fake-team-files-server"

const ORG = "org_acme00000000000000000"
const WS = "ws_design"

function setup() {
  const server = new FakeTeamFilesServer({
    orgId: ORG,
    workspaces: [
      { id: WS, name: "Design" },
      { id: "ws_ops", name: "Ops" },
    ],
    partSize: 4,
  })
  return {
    server,
    client: new TeamFilesClient({ transport: server.personTransport(), orgId: ORG }),
  }
}

describe("FakeTeamFilesServer", () => {
  it("answers a reused idempotency key with its old upload, whatever its state", async () => {
    const { server, client } = setup()
    const input = {
      path: "a.txt",
      byteLength: 3,
      sha256: "0".repeat(64),
      mediaType: "text/plain",
      idempotencyKey: "k",
      precondition: { kind: "mustNotExist" } as const,
    }
    const first = await client.reserve(WS, input)
    await client.abortUpload(WS, first.upload.id)
    const again = await client.reserve(WS, input)
    expect(again.upload).toMatchObject({ id: first.upload.id, status: "aborted" })
    expect(server.uploads.size).toBe(1)
  })

  it("refuses a write without exactly one base, and a stale base", async () => {
    const { server, client } = setup()
    server.seed(WS, "Docs/a.txt", new Uint8Array([1]))
    const reserve = (fields: object) =>
      client
        .reserve(WS, {
          path: "docs/A.txt",
          byteLength: 1,
          sha256: "0".repeat(64),
          mediaType: "text/plain",
          idempotencyKey: JSON.stringify(fields),
          precondition: fields as never,
        })
        .catch((error: unknown) => error)
    expect(await reserve({ kind: "mustNotExist" })).toMatchObject({
      kind: "conflict",
      reason: "exists",
    })
    expect(await reserve({ kind: "baseVersion", versionId: "tfv_old" })).toMatchObject({
      reason: "version_mismatch",
    })
    expect(
      await client
        .move(WS, server.live(WS, "docs/a.txt")!.id, "b.txt", { baseRevision: 9 })
        .catch((error: unknown) => error)
    ).toMatchObject({ reason: "revision_mismatch" })
  })

  it("checks each part's digest and the whole file's at completion", async () => {
    const { client } = setup()
    const view = await client.reserve(WS, {
      path: "a.txt",
      byteLength: 2,
      sha256: "f".repeat(64),
      mediaType: "text/plain",
      idempotencyKey: "k2",
      precondition: { kind: "force" },
    })
    await expect(
      client.putPart(WS, view.upload.id, 1, new Uint8Array([1, 2]), "0".repeat(64))
    ).rejects.toMatchObject({ kind: "invalid" })
    await expect(client.complete(WS, view.upload.id)).rejects.toMatchObject({ kind: "invalid" })
  })

  it("serves a byte range and refuses one past the end", async () => {
    const { server, client } = setup()
    const entry = server.seed(WS, "a.txt", new TextEncoder().encode("abcdef"))
    const partial = await client.download(WS, entry.id, { fromByte: 2 })
    expect(partial.status).toBe(206)
    expect(partial.headers.get("content-range")).toBe("bytes 2-5/6")
    expect(await partial.text()).toBe("cdef")
    await expect(client.download(WS, entry.id, { fromByte: 6 })).rejects.toMatchObject({
      kind: "range",
    })
  })

  it("lists one level with derived folders, or everything, paged", async () => {
    const { server, client } = setup()
    for (const path of ["readme.md", "Docs/a.md", "Docs/deep/b.md", "images/c.png"]) {
      server.seed(WS, path, new Uint8Array([1]))
    }
    const root = await client.list(WS)
    expect(root.items.map((item) => `${item.kind}:${item.path}`)).toEqual([
      "folder:Docs",
      "folder:images",
      "file:readme.md",
    ])
    const first = await client.list(WS, { recursive: true, limit: 3 })
    expect(first.items).toHaveLength(3)
    const rest = await client.list(WS, { recursive: true, cursor: first.nextCursor })
    expect(rest.items.map((item) => item.path)).toEqual(["readme.md"])
  })

  it("scopes a token to its workspace and refuses writes to a read token", async () => {
    const { server } = setup()
    const read = server.issueToken(WS, "read")
    const client = new TeamFilesClient({
      transport: tokenTransport({
        baseUrl: "https://collab.fake",
        token: read.secret,
        fetchImpl: server.fetch,
      }),
      orgId: ORG,
    })
    expect(await client.tokenSelf()).toMatchObject({
      workspaceName: "Design",
      effectiveScope: "read",
    })
    expect(await client.list(WS)).toMatchObject({ items: [] })
    await expect(client.list("ws_ops")).rejects.toMatchObject({ kind: "unauthorized" })
    await expect(client.trashFolder(WS, "x")).rejects.toMatchObject({ reason: "token_scope" })
    await expect(client.tokens(WS)).rejects.toMatchObject({ kind: "forbidden" })
    read.token.revokedAt = 1
    await expect(client.list(WS)).rejects.toMatchObject({ kind: "unauthorized" })
    const person = new TeamFilesClient({ transport: server.personTransport(), orgId: ORG })
    await expect(person.tokenSelf()).rejects.toMatchObject({ reason: "token_required" })
  })

  it("leases pins, lets a read token pin and refuses a purge while a pin holds (ADR-0262 S6)", async () => {
    let now = 1_000
    const server = new FakeTeamFilesServer({
      orgId: ORG,
      workspaces: [{ id: WS, name: "Design" }],
      now: () => now,
    })
    const person = new TeamFilesClient({ transport: server.personTransport(), orgId: ORG })
    const seeded = server.seed(WS, "in.csv", new Uint8Array([1]))
    const version = seeded.currentVersion.id
    const pinned = await person.pin(WS, version, "run_1", { ttlMs: 60_000 })
    expect(pinned).toMatchObject({ holderId: "run_1", expiresAt: 61_000 })
    // A renewal moves the lease on, and never earlier.
    now = 2_000
    expect((await person.pin(WS, version, "run_1", { ttlMs: 60_000 })).expiresAt).toBe(62_000)
    now = 1_500
    expect((await person.pin(WS, version, "run_1", { ttlMs: 60_000 })).expiresAt).toBe(62_000)
    now = 2_000
    await expect(person.pin(WS, version, "run_2", { ttlMs: 10 })).rejects.toMatchObject({
      kind: "invalid",
    })
    await expect(person.purge(WS, seeded.id)).rejects.toMatchObject({ reason: "not_trashed" })
    await person.trash(WS, seeded.id, { force: true })
    await expect(person.purge(WS, seeded.id)).rejects.toMatchObject({ reason: "pinned" })
    expect((await person.versions(WS, seeded.id))[0]!.pins).toHaveLength(1)
    // A lapsed lease no longer holds anything.
    now = 62_001
    expect((await person.versions(WS, seeded.id))[0]!.pins).toEqual([])
    const read = server.issueToken(WS, "read")
    const reader = new TeamFilesClient({
      transport: tokenTransport({
        baseUrl: "https://collab.fake",
        token: read.secret,
        fetchImpl: server.fetch,
      }),
      orgId: ORG,
    })
    await expect(reader.pin(WS, version, "run_r")).resolves.toMatchObject({ holderId: "run_r" })
    await reader.unpin(WS, version, "run_r")
    await expect(reader.unpin(WS, version, "run_r")).rejects.toMatchObject({ kind: "not_found" })
    await expect(person.purge(WS, seeded.id)).resolves.toBeUndefined()
  })

  it("keeps an agent upload's source with its version", async () => {
    const { server, client } = setup()
    const bytes = new TextEncoder().encode("hi")
    const { uploadTeamFile, blobByteSource } = await import("../upload")
    const uploaded = await uploadTeamFile({
      client,
      workspaceId: WS,
      path: "agent.txt",
      source: blobByteSource(new Blob([bytes])),
      mediaType: "text/plain",
      precondition: { kind: "mustNotExist" },
      origin: { method: "agent", sessionId: "sess_1", runId: "run_1" },
      retryDelayMs: 0,
    })
    expect(server.versions.get(uploaded.committed.version.id)).toMatchObject({
      uploadMethod: "agent",
      sourceSessionId: "sess_1",
      sourceRunId: "run_1",
    })
  })

  it("answers a signed-in person's collaboration context", async () => {
    const { server } = setup()
    const context = server.collabContext()
    expect(context).toMatchObject({
      orgId: ORG,
      userId: server.userId,
      localAccountId: "acct_fake",
    })
    expect(
      (await context.client.listWorkspaces(ORG)).map((workspace) => workspace.id)
    ).toHaveLength(2)
  })

  it("filters a listing by view on the current version, as the server does", async () => {
    const { server, client } = setup()
    server.seed(WS, "mine.txt", new Uint8Array([1]))
    server.seed(WS, "theirs.txt", new Uint8Array([2]), "text/plain", { userId: "usr_other" })
    server.seed(WS, "agent.txt", new Uint8Array([3]), "text/plain", { method: "agent" })
    const names = async (view: "all" | "mine" | "others" | "agent") =>
      (await client.list(WS, { view })).items.map((item) => item.name)
    expect(await names("all")).toEqual(["agent.txt", "mine.txt", "theirs.txt"])
    expect(await names("mine")).toEqual(["mine.txt"])
    expect(await names("others")).toEqual(["theirs.txt"])
    expect(await names("agent")).toEqual(["agent.txt"])
  })

  it("purges an entry and promotes an older version against the current one", async () => {
    const { server, client } = setup()
    const first = server.seed(WS, "a.txt", new Uint8Array([1]))
    server.seed(WS, "a.txt", new Uint8Array([2]))
    const current = server.live(WS, "a.txt")!.currentVersion.id
    await expect(
      client.promote(WS, first.id, first.currentVersion.id, {
        baseVersionId: first.currentVersion.id,
      })
    ).rejects.toMatchObject({ kind: "conflict", reason: "version_mismatch" })
    const promoted = await client.promote(WS, first.id, first.currentVersion.id, {
      baseVersionId: current,
    })
    expect(promoted.version.promotedFromVersionId).toBe(first.currentVersion.id)
    expect([...server.read(WS, "a.txt")!]).toEqual([1])
    await expect(client.purge(WS, first.id)).rejects.toMatchObject({ reason: "not_trashed" })
    await client.trash(WS, first.id, { force: true })
    await client.purge(WS, first.id)
    expect(server.live(WS, "a.txt")).toBeNull()
  })

  it("exchanges an accepted access token for a grant and lists workspaces, as the collaboration server does", async () => {
    const { server } = setup()
    server.acceptedAccessTokens.add("logto-at")
    const collab = new CollabClient({
      baseUrl: "https://collab.fake",
      accessToken: async () => "logto-at",
      fetchImpl: server.collabFetch,
    })
    expect((await collab.listWorkspaces(ORG)).map((workspace) => workspace.name)).toEqual([
      "Design",
      "Ops",
    ])
    const client = new TeamFilesClient({
      transport: grantTransport(collab, ORG, "https://collab.fake"),
      orgId: ORG,
    })
    server.seed(WS, "a.txt", new Uint8Array([1]))
    expect((await client.list(WS)).items.map((item) => item.path)).toEqual(["a.txt"])
    expect(server.requests.filter((request) => request.includes("/grants"))).toHaveLength(1)

    server.acceptedAccessTokens.clear()
    const signedOut = new TeamFilesClient({
      transport: grantTransport(
        new CollabClient({
          baseUrl: "https://collab.fake",
          accessToken: async () => "logto-at",
          fetchImpl: server.collabFetch,
        }),
        ORG,
        "https://collab.fake"
      ),
      orgId: ORG,
    })
    await expect(signedOut.list(WS)).rejects.toMatchObject({ kind: "unauthorized" })
  })

  it("counts the whole Trash and empties only what was in it at that moment", async () => {
    const { server, client } = setup()
    server.workspaces[0]!.role = "maintainer"
    server.seed(WS, "Docs/a.txt", new Uint8Array([1]))
    server.seed(WS, "Docs/Old/b.txt", new Uint8Array([2]))
    const held = server.seed(WS, "held.txt", new Uint8Array([3]))
    await client.pin(WS, held.currentVersion.id, "run_1")
    await client.trash(WS, held.id, { baseRevision: 1 })
    await client.trashFolderById(WS, server.liveFolder(WS, "Docs")!.id)

    const listed = (await client.trashList(WS)).folders!
    expect(listed.map((f) => [f.path, f.entryCount, f.folderCount])).toEqual(
      expect.arrayContaining([
        ["Docs", 2, 1],
        ["Docs/Old", 1, 0],
      ])
    )
    const summary = await client.trashSummary(WS)
    expect(summary).toMatchObject({ files: 3, folders: 2, pinned: 1 })

    const late = server.seed(WS, "late.txt", new Uint8Array([4]))
    await client.trash(WS, late.id, { baseRevision: 1 })
    expect(await client.emptyTrash(WS, summary.asOf)).toEqual({
      purged: 2,
      purgedFolders: 2,
      skippedPinned: 1,
    })
    expect((await client.trashList(WS)).items.map((entry) => entry.path)).toEqual([
      "late.txt",
      "held.txt",
    ])
  })

  it("restores a file only as it was seen in the Trash", async () => {
    const { server, client } = setup()
    const entry = server.seed(WS, "a.txt", new Uint8Array([1]))
    const trashed = await client.trash(WS, entry.id, { baseRevision: entry.revision })
    await expect(
      client.restore(WS, entry.id, { baseRevision: entry.revision })
    ).rejects.toMatchObject({ kind: "conflict", reason: "revision_mismatch" })
    await client.restore(WS, entry.id, { baseRevision: trashed.revision })
    expect(server.live(WS, "a.txt")).not.toBeNull()
  })

  it("answers a listing with the folder it is of, and nothing where there is none", async () => {
    const { server, client } = setup()
    const empty = server.seedFolder(WS, "Empty")
    expect((await client.list(WS, { prefix: "empty" })).folder).toMatchObject({
      id: empty.id,
      path: "Empty",
      access: "write",
    })
    expect(await client.list(WS, { prefix: "Nowhere" })).not.toHaveProperty("folder")
    expect(await client.list(WS)).not.toHaveProperty("folder")
  })

  it("tells what gives somebody else access, and only to who may share it", async () => {
    const { server, client } = setup()
    server.workspaces[0]!.members = { usr_bob: "viewer" }
    const file = server.seed(WS, "Docs/Plans/a.txt", new Uint8Array([1]))
    const target = { resourceKind: "entry", resourceId: file.id } as const
    const docs = server.liveFolder(WS, "Docs")!
    const grant = await client.upsertGrant(WS, {
      resourceKind: "folder",
      resourceId: docs.id,
      granteeUserId: "usr_bob",
      permission: "write",
    })
    expect(await client.personAccess(WS, "usr_bob", target)).toEqual({
      userId: "usr_bob",
      access: "write",
      sources: [
        {
          via: "grant",
          grantId: grant.id,
          resourceKind: "folder",
          resourceId: docs.id,
          path: "Docs",
          access: "write",
        },
        { via: "workspace", role: "viewer", access: "read" },
      ],
    })
    expect(await client.personAccess(WS, "usr_gone", target)).toEqual({
      userId: "usr_gone",
      access: "none",
      sources: [],
    })
    // A restriction below the grant cuts what was inherited.
    server.liveFolder(WS, "Docs/Plans")!.restricted = true
    server.workspaces[0]!.role = "maintainer"
    expect(await client.personAccess(WS, "usr_bob", target)).toMatchObject({ access: "none" })
    server.workspaces[0]!.role = "viewer"
    server.liveFolder(WS, "Docs/Plans")!.restricted = false
    await expect(client.personAccess(WS, "usr_bob", target)).rejects.toMatchObject({
      reason: "maintainer_required",
    })
  })

  it("lists the trash newest first, paged, and restores from it", async () => {
    const { server, client } = setup()
    const a = server.seed(WS, "a.txt", new Uint8Array([1]))
    const b = server.seed(WS, "b.txt", new Uint8Array([2]))
    await client.trash(WS, a.id, { baseRevision: a.revision })
    await client.trash(WS, b.id, { baseRevision: b.revision })
    const first = await client.trashList(WS, { limit: 1 })
    expect(first.items.map((item) => item.path)).toEqual(["b.txt"])
    const rest = await client.trashList(WS, { cursor: first.nextCursor })
    expect(rest).toEqual({ items: [expect.objectContaining({ path: "a.txt" })] })
    await client.restore(WS, a.id, { baseRevision: a.revision + 1 })
    expect((await client.trashList(WS)).items.map((item) => item.path)).toEqual(["b.txt"])
  })

  it("fails injected requests, matching ones only when asked", async () => {
    const { server, client } = setup()
    server.failNext(1, 503, /settings/)
    await expect(client.list(WS)).resolves.toMatchObject({ items: [] })
    server.failNext(1, 500)
    await expect(client.list(WS)).rejects.toMatchObject({ kind: "unavailable" })
  })

  it("keeps each deletion of one path apart", async () => {
    const { server, client } = setup()
    server.seed(WS, "Plans/first.txt", new Uint8Array([1]))
    const first = await client.trashFolder(WS, "Plans")
    server.seed(WS, "Plans/second.txt", new Uint8Array([2]))
    const second = await client.trashFolder(WS, "plans")
    expect((await client.purgeFolder(WS, first.folderId!)).purgedEntries).toBe(1)
    expect((await client.restoreFolder(WS, second.folderId!)).restoredEntries).toBe(1)
    expect(server.live(WS, "Plans/second.txt")).not.toBeNull()
    await expect(client.trashFolder(WS, "Nothing")).rejects.toMatchObject({ kind: "not_found" })
  })

  it("supports persistent folders CRUD, whole-folder restore, restricted ACL, grants, search & shared-with-me", async () => {
    const { server, client } = setup()
    server.recipients.push({ userId: "usr_alice", displayName: "Alice" })

    const created = await client.createFolder(WS, { path: "Docs/Specs" })
    expect(created.path).toBe("Docs/Specs")
    const listedRoot = await client.list(WS)
    expect(listedRoot.items).toContainEqual(
      expect.objectContaining({ kind: "folder", path: "Docs", canAccess: true })
    )

    server.seed(WS, "Docs/Specs/plan.md", new Uint8Array([1, 2, 3]))
    const trashed = await client.trashFolderById(WS, created.id, {
      baseRevision: created.revision,
    })
    expect(trashed.trashed).toBe(1)
    expect(trashed.folderId).toBe(created.id)
    const trash = await client.trashList(WS)
    expect(trash.folders?.map((f) => f.id)).toContain(created.id)

    const restored = await client.restoreFolder(WS, created.id)
    expect(restored.restoredEntries).toBe(1)
    expect(server.live(WS, "Docs/Specs/plan.md")).not.toBeNull()

    const secret = await client.createFolder(WS, { path: "Restricted", restricted: true })
    server.seed(WS, "Restricted/salary.csv", new Uint8Array([9]))
    await expect(client.list(WS, { prefix: "Restricted" })).rejects.toMatchObject({
      kind: "forbidden",
      reason: "restricted_folder",
      resourceKind: "folder",
      resourceId: secret.id,
      canRequestAccess: true,
    })
    expect((await client.searchWorkspace(WS, { q: "salary" })).items).toHaveLength(0)

    const req = await client.createAccessRequest(WS, {
      resourceKind: "folder",
      resourceId: secret.id,
      requestedPermission: "read",
      reason: "Need budget review",
    })
    const reviewed = await client.reviewAccessRequest(WS, req.id, { decision: "approve" })
    expect(reviewed.request.status).toBe("approved")
    expect(reviewed.grant?.resourceId).toBe(secret.id)

    expect((await client.list(WS, { prefix: "Restricted" })).items).toHaveLength(1)
    expect((await client.searchOrg({ q: "salary" })).items).toHaveLength(1)
    const shared = await client.sharedWithMe()
    expect(shared.items.map((i) => i.folder?.id)).toContain(secret.id)
    expect(await client.listRecipients({ q: "ali" })).toEqual([
      { userId: "usr_alice", displayName: "Alice" },
    ])

    const updatedSettings = await client.putSettings(WS, {
      quotaBytes: 1024 * 1024,
      retentionMode: "days",
      retentionValue: 30,
      baseRevision: 1,
    })
    expect(updatedSettings.revision).toBe(2)
    const ctx = server.collabContext()
    const events = await ctx.client.listAuthorizationAudit(ORG, 20, {
      workspaceId: WS,
      actionPrefix: "workspace.teamFiles.",
    })
    expect(events.some((e) => e.action === "workspace.teamFiles.settings.update")).toBe(true)
  })
})
