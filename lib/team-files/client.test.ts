import {
  TEAM_FILES_PROTOCOL_VERSION,
  TeamFilesClient,
  grantTransport,
  normalizeTeamFilesServerUrl,
  retryingTransport,
  tokenTransport,
  type TeamFilesTransport,
} from "./client"
import { CollabError } from "@/lib/collab/client"

import { TeamFilesError } from "./errors"

const ORG = "org_acme00000000000000000"
const WS = "ws 1"
const BASE = `/v1/orgs/${ORG}/workspaces/ws%201/team-files`

interface Sent {
  path: string
  init: RequestInit
}

function json(body: unknown, status = 200): Response {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

/** A transport that answers each request with the next queued response. */
function recording(...answers: Response[]) {
  const sent: Sent[] = []
  const transport: TeamFilesTransport = {
    baseUrl: "https://collab.test",
    kind: "person",
    request: async (path, init = {}) => {
      sent.push({ path, init })
      return answers.shift() ?? json({})
    },
  }
  return { sent, client: new TeamFilesClient({ transport, orgId: ORG }) }
}

function bodyOf(sent: Sent): unknown {
  return sent.init.body === undefined ? undefined : JSON.parse(String(sent.init.body))
}

describe("TeamFilesClient routes", () => {
  it.each<{
    name: string
    call: (client: TeamFilesClient) => Promise<unknown>
    method: string
    path: string
    body?: unknown
    answer?: unknown
    status?: number
  }>([
    {
      name: "list (root, defaults left to the server)",
      call: (c) => c.list(WS),
      method: "GET",
      path: BASE,
    },
    {
      name: "list with every option",
      call: (c) =>
        c.list(WS, { prefix: "Docs/A", recursive: true, view: "agent", cursor: "c1", limit: 5 }),
      method: "GET",
      path: `${BASE}?prefix=Docs%2FA&recursive=true&view=agent&cursor=c1&limit=5`,
    },
    {
      name: "list drops the all view",
      call: (c) => c.list(WS, { view: "all", recursive: false }),
      method: "GET",
      path: BASE,
    },
    {
      name: "entry",
      call: (c) => c.entry(WS, "tfe 1"),
      method: "GET",
      path: `${BASE}/entries/tfe%201`,
    },
    {
      name: "reserve with a base version and a source",
      call: (c) =>
        c.reserve(WS, {
          path: "a.txt",
          byteLength: 3,
          sha256: "ab",
          mediaType: "text/plain",
          idempotencyKey: "k",
          precondition: { kind: "baseVersion", versionId: "tfv_1" },
          source: { method: "agent", runId: "run_1" },
        }),
      method: "POST",
      path: `${BASE}/uploads`,
      body: {
        path: "a.txt",
        byteLength: 3,
        sha256: "ab",
        mediaType: "text/plain",
        idempotencyKey: "k",
        baseVersionId: "tfv_1",
        source: { method: "agent", runId: "run_1" },
      },
    },
    {
      name: "upload status",
      call: (c) => c.upload(WS, "up_1"),
      method: "GET",
      path: `${BASE}/uploads/up_1`,
    },
    {
      name: "complete as reserved",
      call: (c) => c.complete(WS, "up_1"),
      method: "POST",
      path: `${BASE}/uploads/up_1/complete`,
      body: {},
    },
    {
      name: "complete at another path, must not exist",
      call: (c) =>
        c.complete(WS, "up_1", { path: "b.txt", precondition: { kind: "mustNotExist" } }),
      method: "POST",
      path: `${BASE}/uploads/up_1/complete`,
      body: { path: "b.txt", mustNotExist: true },
    },
    {
      name: "abort",
      call: (c) => c.abortUpload(WS, "up_1"),
      method: "DELETE",
      path: `${BASE}/uploads/up_1`,
      status: 204,
    },
    {
      name: "move on a revision",
      call: (c) => c.move(WS, "tfe_1", "x/y.txt", { baseRevision: 3 }),
      method: "POST",
      path: `${BASE}/entries/tfe_1/move`,
      body: { path: "x/y.txt", baseRevision: 3 },
    },
    {
      name: "move folder",
      call: (c) => c.moveFolder(WS, "a", "b"),
      method: "POST",
      path: `${BASE}/folders/move`,
      body: { from: "a", to: "b" },
    },
    {
      name: "trash, forced",
      call: (c) => c.trash(WS, "tfe_1", { force: true }),
      method: "POST",
      path: `${BASE}/entries/tfe_1/trash`,
      body: { force: true },
    },
    {
      name: "restore to its own path",
      call: (c) => c.restore(WS, "tfe_1", { baseRevision: 4 }),
      method: "POST",
      path: `${BASE}/entries/tfe_1/restore`,
      body: { baseRevision: 4 },
    },
    {
      name: "restore elsewhere",
      call: (c) => c.restore(WS, "tfe_1", { path: "old.txt", baseRevision: 4 }),
      method: "POST",
      path: `${BASE}/entries/tfe_1/restore`,
      body: { path: "old.txt", baseRevision: 4 },
    },
    {
      name: "purge",
      call: (c) => c.purge(WS, "tfe_1"),
      method: "DELETE",
      path: `${BASE}/entries/tfe_1`,
      status: 204,
    },
    {
      name: "promote on a base",
      call: (c) => c.promote(WS, "tfe_1", "tfv_1", { baseVersionId: "tfv_3" }),
      method: "POST",
      path: `${BASE}/entries/tfe_1/versions/tfv_1/promote`,
      body: { baseVersionId: "tfv_3" },
    },
    {
      name: "trash list",
      call: (c) => c.trashList(WS, { cursor: "c", limit: 2 }),
      method: "GET",
      path: `${BASE}/trash?cursor=c&limit=2`,
    },
    {
      name: "trash summary",
      call: (c) => c.trashSummary(WS),
      method: "GET",
      path: `${BASE}/trash/summary`,
    },
    {
      name: "empty trash",
      call: (c) => c.emptyTrash(WS, 1_700_000_000_000),
      method: "DELETE",
      path: `${BASE}/trash?trashedBefore=1700000000000`,
    },
    {
      name: "another person's access",
      call: (c) => c.personAccess(WS, "usr_1", { resourceKind: "folder", resourceId: "tff_1" }),
      method: "GET",
      path: `${BASE}/access/people/usr_1?resourceKind=folder&resourceId=tff_1`,
    },
    {
      name: "settings",
      call: (c) => c.settings(WS),
      method: "GET",
      path: `${BASE}/settings`,
    },
    {
      name: "put settings",
      call: (c) =>
        c.putSettings(WS, {
          quotaBytes: null,
          retentionMode: "versions",
          retentionValue: 5,
          baseRevision: 1,
        }),
      method: "PUT",
      path: `${BASE}/settings`,
      body: { quotaBytes: null, retentionMode: "versions", retentionValue: 5, baseRevision: 1 },
    },
    {
      name: "issue a token",
      call: (c) => c.issueToken(WS, { name: "ci", scope: "read", expiresAt: 99 }),
      method: "POST",
      path: `${BASE}/tokens`,
      body: { name: "ci", scope: "read", expiresAt: 99 },
    },
    {
      name: "revoke a token",
      call: (c) => c.revokeToken(WS, "tft_1"),
      method: "DELETE",
      path: `${BASE}/tokens/tft_1`,
    },
    {
      name: "token self",
      call: (c) => c.tokenSelf(),
      method: "GET",
      path: `/v1/orgs/${ORG}/team-files/token`,
    },
    {
      name: "pin",
      call: (c) => c.pin(WS, "tfv_1", "run_1"),
      method: "POST",
      path: `${BASE}/versions/tfv_1/pins`,
      body: { holderKind: "run", holderId: "run_1" },
    },
    {
      name: "pin with a lease",
      call: (c) => c.pin(WS, "tfv_1", "run_1", { ttlMs: 600_000 }),
      method: "POST",
      path: `${BASE}/versions/tfv_1/pins`,
      body: { holderKind: "run", holderId: "run_1", ttlMs: 600_000 },
    },
    {
      name: "unpin",
      call: (c) => c.unpin(WS, "tfv_1", "run 1"),
      method: "DELETE",
      path: `${BASE}/versions/tfv_1/pins/run/run%201`,
      status: 204,
    },
  ])("$name", async ({ call, method, path, body, status }) => {
    const { sent, client } = recording(json({ ok: true }, status ?? 200))
    await call(client)
    expect(sent).toHaveLength(1)
    expect(sent[0].path).toBe(path)
    expect(sent[0].init.method ?? "GET").toBe(method)
    expect(bodyOf(sent[0])).toEqual(body)
  })

  it("unwraps the version and token lists", async () => {
    const { client } = recording(
      json({ versions: [{ id: "tfv_1" }] }),
      json({ tokens: [{ id: "tft_1" }] })
    )
    expect(await client.versions(WS, "tfe_1")).toEqual([{ id: "tfv_1" }])
    expect(await client.tokens(WS)).toEqual([{ id: "tft_1" }])
  })

  it("sends a part as raw bytes with its digest", async () => {
    const { sent, client } = recording(json({ partNumber: 2 }))
    const bytes = new Uint8Array([1, 2])
    await client.putPart(WS, "up_1", 2, bytes, "beef")
    expect(sent[0].path).toBe(`${BASE}/uploads/up_1/parts/2`)
    expect(sent[0].init).toMatchObject({
      method: "PUT",
      headers: { "content-type": "application/octet-stream", "x-cognia-sha256": "beef" },
    })
    expect(sent[0].init.body).toBe(bytes)
  })

  it("downloads a version from a byte on, unread", async () => {
    const { sent, client } = recording(new Response("tail", { status: 206 }))
    const response = await client.download(WS, "tfe_1", { versionId: "tfv_2", fromByte: 6 })
    expect(await response.text()).toBe("tail")
    expect(sent[0].path).toBe(`${BASE}/entries/tfe_1/content?version=tfv_2`)
    expect(sent[0].init.headers).toEqual({ range: "bytes=6-" })
    const whole = recording(new Response("all"))
    await whole.client.download(WS, "tfe_1", { fromByte: 0 })
    expect(whole.sent[0].init.headers).toEqual({})
  })

  it("answers a lookup with the entry, or null when nothing lives at the path", async () => {
    const { sent, client } = recording(json({ id: "tfe_1" }), json({ error: "not found" }, 404))
    expect(await client.lookup(WS, "Docs/A b.txt")).toEqual({ id: "tfe_1" })
    expect(sent[0].path).toBe(`${BASE}/lookup?path=Docs%2FA+b.txt`)
    expect(await client.lookup(WS, "missing.txt")).toBeNull()
    const failing = recording(json({ error: "unauthorized" }, 401))
    await expect(failing.client.lookup(WS, "a")).rejects.toMatchObject({ kind: "unauthorized" })
  })

  it("asks what the caller may do, and takes a server that cannot say for unknown", async () => {
    const access = { access: "write", canShare: true, canManage: false }
    const { sent, client } = recording(json(access), json({ error: "not found" }, 404))
    const target = { resourceKind: "entry" as const, resourceId: "tfe_1" }
    expect(await client.resourceAccess(WS, target)).toEqual(access)
    expect(sent[0].path).toBe(`${BASE}/access?resourceKind=entry&resourceId=tfe_1`)
    expect(await client.resourceAccess(WS, target)).toBeNull()
    const failing = recording(json({ error: "busy" }, 503))
    await expect(failing.client.resourceAccess(WS, target)).rejects.toMatchObject({
      kind: "unavailable",
    })
  })

  it("walks every page of a listing", async () => {
    const { sent, client } = recording(
      json({ items: [{ kind: "folder", name: "a", path: "a" }], nextCursor: "c1" }),
      json({ items: [{ kind: "folder", name: "b", path: "b" }] })
    )
    const items = []
    for await (const item of client.listAll(WS, { recursive: true })) items.push(item.path)
    expect(items).toEqual(["a", "b"])
    expect(sent.map((s) => s.path)).toEqual([
      `${BASE}?recursive=true`,
      `${BASE}?recursive=true&cursor=c1`,
    ])
  })

  it("turns a refusal into a typed error", async () => {
    const { client } = recording(json({ error: "conflict", reason: "exists" }, 409))
    const error = await client.move(WS, "tfe_1", "b", { force: true }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(TeamFilesError)
    expect(error).toMatchObject({ kind: "conflict", reason: "exists" })
  })
})

describe("transports", () => {
  it("sends an access token with the protocol header and the JSON type for JSON bodies", async () => {
    const calls: { url: string; init?: RequestInit }[] = []
    const transport = tokenTransport({
      baseUrl: "https://collab.test/prefix/",
      token: " cgtf_secret \n",
      fetchImpl: async (url, init) => {
        calls.push({ url, init })
        return json({})
      },
    })
    expect(transport).toMatchObject({ baseUrl: "https://collab.test/prefix", kind: "token" })
    await transport.request("/v1/orgs/o/team-files/token")
    await transport.request("/v1/x", {
      method: "PUT",
      headers: { "content-type": "application/octet-stream" },
      body: new Uint8Array([1]) as unknown as BodyInit,
    })
    await transport.request("/v1/y", { method: "POST", body: "{}" })
    expect(calls[0].url).toBe("https://collab.test/prefix/v1/orgs/o/team-files/token")
    expect(calls[0].init?.headers).toEqual({
      "x-cognia-collab-protocol": TEAM_FILES_PROTOCOL_VERSION,
      authorization: "Bearer cgtf_secret",
    })
    expect((calls[1].init?.headers as Record<string, string>)["content-type"]).toBe(
      "application/octet-stream"
    )
    expect((calls[2].init?.headers as Record<string, string>)["content-type"]).toBe(
      "application/json"
    )
  })

  it("refuses something that is not an access token", () => {
    expect(() =>
      tokenTransport({ baseUrl: "https://c.test", token: "eyJhbGciOi", fetchImpl: fetch })
    ).toThrow("cgtf_")
  })

  it("routes a person's requests through the collaboration client's grant", async () => {
    const authorizedRequest = jest.fn(async () => json({ items: [] }))
    const transport = grantTransport({ authorizedRequest }, ORG, "collab.test/")
    expect(transport).toMatchObject({ baseUrl: "https://collab.test", kind: "person" })
    await new TeamFilesClient({ transport, orgId: ORG }).list("w")
    expect(authorizedRequest).toHaveBeenCalledWith(
      ORG,
      `/v1/orgs/${ORG}/workspaces/w/team-files`,
      {}
    )
  })

  it("reads a refused grant exchange as the server's answer, and lets a network failure throw", async () => {
    const authorizedRequest = jest
      .fn()
      .mockRejectedValueOnce(new CollabError(401, "not signed in"))
      .mockRejectedValueOnce(new CollabError(403, "not a member", "not_member"))
      .mockRejectedValueOnce(new CollabError(503, "grant store down"))
      .mockRejectedValueOnce(new TypeError("fetch failed"))
    const client = new TeamFilesClient({
      transport: grantTransport({ authorizedRequest }, ORG, "https://collab.test"),
      orgId: ORG,
    })
    await expect(client.list("w")).rejects.toMatchObject({
      kind: "unauthorized",
      message: "not signed in",
    })
    await expect(client.list("w")).rejects.toMatchObject({
      kind: "forbidden",
      reason: "not_member",
    })
    await expect(client.list("w")).rejects.toMatchObject({ kind: "unavailable", status: 503 })
    await expect(client.list("w")).rejects.toThrow("fetch failed")
  })

  it("retries a transient grant failure but not a refusal", async () => {
    const authorizedRequest = jest
      .fn()
      .mockRejectedValueOnce(new CollabError(503, "busy"))
      .mockResolvedValueOnce(json({ items: [] }))
      .mockRejectedValueOnce(new CollabError(401, "not signed in"))
    const client = new TeamFilesClient({
      transport: retryingTransport(
        grantTransport({ authorizedRequest }, ORG, "https://collab.test"),
        { retryDelayMs: 0 }
      ),
      orgId: ORG,
    })
    await expect(client.list("w")).resolves.toEqual({ items: [] })
    await expect(client.list("w")).rejects.toMatchObject({ kind: "unauthorized" })
    expect(authorizedRequest).toHaveBeenCalledTimes(3)
  })
})

describe("normalizeTeamFilesServerUrl", () => {
  it("keeps the path prefix and drops the rest", () => {
    expect(normalizeTeamFilesServerUrl(" http://h:8080/collab/?x=1#y ")).toBe(
      "http://h:8080/collab"
    )
    expect(normalizeTeamFilesServerUrl("collab.example.org")).toBe("https://collab.example.org")
  })

  it("refuses an empty or non-http URL", () => {
    expect(() => normalizeTeamFilesServerUrl("  ")).toThrow("required")
    expect(() => normalizeTeamFilesServerUrl("ftp://h")).toThrow("http or https")
  })
})

describe("retryingTransport", () => {
  it("keeps the transport's identity and retries transient answers", async () => {
    let calls = 0
    const transport = retryingTransport(
      {
        baseUrl: "https://c.test",
        kind: "token",
        request: async () => new Response(null, { status: ++calls < 3 ? 502 : 204 }),
      },
      { retryDelayMs: 0 }
    )
    expect(transport).toMatchObject({ baseUrl: "https://c.test", kind: "token" })
    expect((await transport.request("/v1/x")).status).toBe(204)
    expect(calls).toBe(3)
  })
})
