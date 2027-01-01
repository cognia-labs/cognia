import {
  CollabClient,
  CollabConflictError,
  readFieldClashes,
  CollabError,
  SHARED_CHAT_PROTOCOL_VERSION,
  encodeReasonHeader,
  readSharedSessionStreamMessage,
} from "./client"

const ORG = "org_acme00000000000000000"
const ADA = "usr_aaaaaaaaaaaaaaaaaaaaaaaa"

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

interface Call {
  url: string
  init?: RequestInit
}

/** A fetch double that answers grant exchanges and records everything. */
function harness(
  options: {
    grantExpiresAt?: number
    issues?: unknown[]
    issueStatuses?: number[]
  } = {}
) {
  const calls: Call[] = []
  const statuses = [...(options.issueStatuses ?? [])]
  let exchanges = 0

  const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({ url, init })
    if (url.endsWith("/grants")) {
      exchanges += 1
      return jsonResponse({
        grant: `grant-${exchanges}`,
        userId: ADA,
        orgId: ORG,
        expiresAt: options.grantExpiresAt ?? 1_000,
      })
    }
    const status = statuses.shift() ?? 200
    if (status !== 200) return jsonResponse({ error: "nope" }, status)
    return jsonResponse(options.issues ?? [])
  }

  return { calls, fetchImpl, exchanges: () => exchanges }
}

function grantHeader(call: Call): string | undefined {
  return (call.init?.headers as Record<string, string> | undefined)?.authorization
}

describe("CollabClient", () => {
  it("reads and saves a personal reminder window and confirms only the displayed directory plan", async () => {
    const { calls, fetchImpl } = harness()
    const client = new CollabClient({
      baseUrl: "https://collab.test",
      accessToken: async () => "test",
      now: () => 0,
      fetchImpl: async (url, init) => {
        const response = await fetchImpl(url, init)
        return url.endsWith("seat-reminders") ? jsonResponse({ days: 14 }) : response
      },
    })
    await expect(client.seatReminderDays(ORG)).resolves.toBe(14)
    await client.seatReminderDays(ORG, 14)
    await client.reviewDirectory(ORG)
    await client.reviewDirectory(ORG, "displayed")
    const writes = calls.filter(({ url }) => !url.endsWith("/grants"))
    expect(writes.map((c) => c.init?.method)).toEqual(["GET", "PUT", "GET", "POST"])
    expect(writes[1].init?.body).toBe(JSON.stringify({ days: 14 }))
    expect(writes[3].url).toContain(`/orgs/${ORG}/directory/reconciliation`)
    expect(writes[3].init?.body).toBe(JSON.stringify({ plan: "displayed" }))
  })
  it("authorizes exports on the server without caching the decision", async () => {
    const { calls, fetchImpl } = harness()
    const client = new CollabClient({
      baseUrl: "https://collab.test",
      accessToken: async () => "logto-token",
      fetchImpl: async (url, init) => {
        const response = await fetchImpl(url, init)
        return url.endsWith("/export-authorization")
          ? new Response(null, { status: 204 })
          : response
      },
      now: () => 0,
    })
    await expect(client.authorizeSessionExport(ORG, "session / one")).resolves.toBeUndefined()
    expect(calls[1].url).toBe(
      `https://collab.test/v1/orgs/${ORG}/chat-sessions/session%20%2F%20one/export-authorization`
    )
    expect(calls[1].init?.cache).toBe("no-store")
    expect(grantHeader(calls[1])).toBe("Bearer grant-1")
    const denied = harness({ issueStatuses: [403] })
    const deniedClient = new CollabClient({
      baseUrl: "https://collab.test",
      accessToken: async () => "token",
      fetchImpl: denied.fetchImpl,
      now: () => 0,
    })
    await expect(deniedClient.authorizeSessionExport(ORG, "session")).rejects.toMatchObject({
      status: 403,
    })
  })

  it("imports a batch in one request and answers its events in order", async () => {
    const { calls, fetchImpl } = harness()
    const stored = [{ id: "e1" }, { id: "e2" }]
    const client = new CollabClient({
      baseUrl: "https://collab.test",
      accessToken: async () => "token",
      fetchImpl: async (url, init) => {
        const response = await fetchImpl(url, init)
        return url.endsWith("/import") ? jsonResponse(stored) : response
      },
      now: () => 0,
    })
    const events = ["m1", "m2"].map((messageId) => ({
      kind: "message.created" as const,
      operationId: `import:${messageId}`,
      payload: { messageId },
    }))
    await expect(client.importSessionEvents(ORG, "s/1", events)).resolves.toEqual(stored)
    expect(calls.at(-1)).toMatchObject({
      url: `https://collab.test/v1/orgs/${ORG}/chat-sessions/s%2F1/import`,
      init: { method: "POST", body: JSON.stringify({ events }) },
    })
  })

  it("sends only the changed member field, a role with the one it replaces (C06)", async () => {
    const { calls, fetchImpl } = harness()
    const client = new CollabClient({
      baseUrl: "https://collab.test",
      accessToken: async () => "token",
      fetchImpl,
      now: () => 0,
    })
    await client.updateSessionMember(ORG, "s", ADA, { approver: true })
    await client.updateSessionMember(ORG, "s", ADA, { role: "member", expectedRole: "viewer" })
    const bodies = calls
      .filter((call) => call.init?.method === "PATCH")
      .map((call) => JSON.parse(String(call.init?.body)) as unknown)
    expect(bodies).toEqual([{ approver: true }, { role: "member", expectedRole: "viewer" }])
  })

  it("sends invitation filters and cursors, and audit filters, to the server (F37, F05)", async () => {
    const { calls, fetchImpl } = harness()
    const client = new CollabClient({
      baseUrl: "https://collab.test",
      accessToken: async () => "logto-token",
      fetchImpl,
      now: () => 0,
    })
    await client.listInvitations(ORG)
    expect(calls.at(-1)!.url).toBe(`https://collab.test/v1/orgs/${ORG}/invitations`)
    await client.listInvitations(ORG, {
      workspaceId: "ws 1",
      state: "pending",
      createdBy: ADA,
      before: { createdAt: 7, id: "inv_9" },
      limit: 999,
    })
    const invitations = new URL(calls.at(-1)!.url)
    expect(Object.fromEntries(invitations.searchParams)).toEqual({
      workspaceId: "ws 1",
      state: "pending",
      createdBy: ADA,
      beforeCreatedAt: "7",
      beforeId: "inv_9",
      limit: "200",
    })

    await client.listAuthorizationAudit(ORG, 50, {
      actions: ["invitation.created", "org.member.changed"],
      personUserId: ADA,
      since: 1,
      until: 2,
      before: { createdAt: 5, id: "aud_1" },
    })
    const audit = new URL(calls.at(-1)!.url)
    expect(audit.pathname).toBe(`/v1/orgs/${ORG}/audit-events`)
    expect(Object.fromEntries(audit.searchParams)).toEqual({
      actions: "invitation.created,org.member.changed",
      personUserId: ADA,
      since: "1",
      until: "2",
      limit: "50",
      beforeCreatedAt: "5",
      beforeId: "aud_1",
    })
  })

  it("downloads an audit export with its name and truncation flag", async () => {
    const { calls, fetchImpl } = harness()
    const client = new CollabClient({
      baseUrl: "https://collab.test",
      accessToken: async () => "logto-token",
      fetchImpl: async (url, init) => {
        const response = await fetchImpl(url, init)
        return url.includes("/audit-events/export")
          ? new Response("createdAt,id\r\n", {
              status: 200,
              headers: {
                "content-type": "text/csv",
                "content-disposition": 'attachment; filename="cognia-audit-x.csv"',
                "x-cognia-audit-truncated": "true",
              },
            })
          : response
      },
      now: () => 0,
    })
    const file = await client.exportAuthorizationAudit(ORG, "csv", { workspaceId: "ws_1" })
    expect(file.filename).toBe("cognia-audit-x.csv")
    expect(file.truncated).toBe(true)
    expect(await file.blob.text()).toBe("createdAt,id\r\n")
    const url = new URL(calls.at(-1)!.url)
    expect(Object.fromEntries(url.searchParams)).toEqual({ workspaceId: "ws_1", format: "csv" })
    expect(calls.at(-1)!.init?.cache).toBe("no-store")

    const denied = harness({ issueStatuses: [403] })
    const deniedClient = new CollabClient({
      baseUrl: "https://collab.test",
      accessToken: async () => "token",
      fetchImpl: denied.fetchImpl,
      now: () => 0,
    })
    await expect(deniedClient.exportAuthorizationAudit(ORG, "json")).rejects.toMatchObject({
      status: 403,
    })
  })

  it("lists and ends a conversation's emergency grants (A09)", async () => {
    const { calls, fetchImpl } = harness()
    const client = new CollabClient({
      baseUrl: "https://collab.test",
      accessToken: async () => "logto-token",
      fetchImpl,
      now: () => 0,
    })
    await client.listSessionBreakGlassGrants(ORG, "s/1")
    expect(calls.at(-1)!.url).toBe(
      `https://collab.test/v1/orgs/${ORG}/chat-sessions/s%2F1/break-glass`
    )
    await client.revokeSessionBreakGlassGrant(ORG, "s/1", "bg_1", "done")
    expect(calls.at(-1)!.url).toBe(
      `https://collab.test/v1/orgs/${ORG}/chat-sessions/s%2F1/break-glass/bg_1/revoke`
    )
    expect(calls.at(-1)!.init?.method).toBe("POST")
    expect(calls.at(-1)!.init?.body).toBe(JSON.stringify({ reason: "done" }))
    await client.revokeSessionBreakGlassGrant(ORG, "s/1", "bg_1")
    expect(calls.at(-1)!.init?.body).toBe("{}")
  })

  it("authorizes a file share with the files scope and reads the policy revision", async () => {
    const { calls, fetchImpl } = harness()
    const client = new CollabClient({
      baseUrl: "https://collab.test",
      accessToken: async () => "logto-token",
      fetchImpl: async (url, init) => {
        const response = await fetchImpl(url, init)
        return url.includes("/export-authorization")
          ? new Response(null, {
              status: 204,
              headers: { "x-cognia-file-policy-revision": "4" },
            })
          : response
      },
      now: () => 0,
    })
    await expect(client.authorizeSessionFileShare(ORG, "s/1")).resolves.toEqual({
      policyRevision: 4,
    })
    expect(calls[1].url).toBe(
      `https://collab.test/v1/orgs/${ORG}/chat-sessions/s%2F1/export-authorization?scope=files`
    )
    expect(calls[1].init?.cache).toBe("no-store")

    const denied = harness({ issueStatuses: [403] })
    const deniedClient = new CollabClient({
      baseUrl: "https://collab.test",
      accessToken: async () => "token",
      fetchImpl: denied.fetchImpl,
      now: () => 0,
    })
    await expect(deniedClient.authorizeSessionFileShare(ORG, "s")).rejects.toMatchObject({
      status: 403,
    })
  })

  it.each([
    ["live", "files-live"],
    ["credentials", "files-credentials"],
  ] as const)("asks about %s sharing by its own scope", async (use, scope) => {
    const answer = async (statuses: Record<string, number>) => {
      const asked: string[] = []
      const { fetchImpl } = harness()
      const client = new CollabClient({
        baseUrl: "https://collab.test",
        accessToken: async () => "logto-token",
        fetchImpl: async (url, init) => {
          const sent = new URL(url).searchParams.get("scope")
          if (!sent) return fetchImpl(url, init)
          asked.push(sent)
          return statuses[sent] === 204
            ? new Response(null, { status: 204 })
            : jsonResponse({ error: "no" }, statuses[sent])
        },
        now: () => 0,
      })
      const outcome = await client.authorizeSessionFileShare(ORG, "s", use).then(
        () => 204,
        (error) => error.status
      )
      return { asked, outcome }
    }
    // Public snapshots are off, and that does not matter here.
    await expect(answer({ [scope]: 204, files: 403 })).resolves.toEqual({
      asked: [scope],
      outcome: 204,
    })
    await expect(answer({ [scope]: 403, files: 204 })).resolves.toEqual({
      asked: [scope],
      outcome: 403,
    })
    // A server that predates the scope is asked what it knows.
    await expect(answer({ [scope]: 422, files: 204 })).resolves.toEqual({
      asked: [scope, "files"],
      outcome: 204,
    })
    await expect(answer({ [scope]: 422, files: 403 })).resolves.toEqual({
      asked: [scope, "files"],
      outcome: 403,
    })
  })

  it("speaks the file-host and file-request routes of a shared conversation", async () => {
    const calls: Call[] = []
    const answers: Record<string, () => Response> = {
      "PUT /file-host": () =>
        jsonResponse({ hostToken: "fht_abc", host: { registered: true, online: false } }, 201),
      "DELETE /file-host": () => new Response(null, { status: 204 }),
      "GET /file-grants": () =>
        jsonResponse({ host: { registered: true, online: true }, grants: [{ id: "fg_1" }] }),
      "POST /file-requests": () => jsonResponse({ id: "frq_1", status: "awaiting_upload" }, 201),
      "GET /file-requests/frq_1": () => jsonResponse({ id: "frq_1", status: "done" }),
      "PUT /file-requests/frq_1/upload": () => new Response(null, { status: 204 }),
      "GET /file-requests/frq_1/result": () =>
        new Response("bytes", { status: 200, headers: { "content-type": "text/plain" } }),
    }
    const client = new CollabClient({
      baseUrl: "https://collab.test",
      accessToken: async () => "logto-token",
      fetchImpl: async (url, init) => {
        calls.push({ url, init })
        if (url.endsWith("/grants")) {
          return jsonResponse({ grant: "grant-1", userId: ADA, orgId: ORG, expiresAt: 1_000 })
        }
        const tail = url.split("/chat-sessions/ses%2F1")[1]!
        const answer = answers[`${init?.method ?? "GET"} ${tail}`]
        return answer ? answer() : jsonResponse({ error: "unexpected" }, 500)
      },
      now: () => 0,
    })
    await expect(client.registerFileHost(ORG, "ses/1", "Studio Mac")).resolves.toEqual({
      hostToken: "fht_abc",
      host: { registered: true, online: false },
    })
    expect(JSON.parse(calls[1].init?.body as string)).toEqual({ hostLabel: "Studio Mac" })
    await client.unregisterFileHost(ORG, "ses/1")
    await expect(client.listFileGrants(ORG, "ses/1")).resolves.toMatchObject({
      grants: [{ id: "fg_1" }],
    })
    await client.createFileRequest(ORG, "ses/1", {
      grantId: "fg_1",
      op: "write",
      path: "/workspace/a.txt",
      upload: { byteLength: 5, sha256: "ab".repeat(32) },
    })
    await client.uploadFileRequestBytes(ORG, "ses/1", "frq_1", new Uint8Array([1, 2]))
    const upload = calls.find((call) => call.url.endsWith("/upload"))!
    expect((upload.init?.headers as Record<string, string>)["content-type"]).toBe(
      "application/octet-stream"
    )
    expect(grantHeader(upload)).toBe("Bearer grant-1")
    await expect(client.getFileRequest(ORG, "ses/1", "frq_1")).resolves.toEqual({
      id: "frq_1",
      status: "done",
    })
    const blob = await client.downloadFileRequestResult(ORG, "ses/1", "frq_1")
    expect(await blob.text()).toBe("bytes")
  })

  it("keeps a policy refusal's reason", async () => {
    const client = new CollabClient({
      baseUrl: "https://collab.test",
      accessToken: async () => "token",
      fetchImpl: async (url) =>
        url.endsWith("/grants")
          ? jsonResponse({ grant: "g", userId: ADA, orgId: ORG, expiresAt: 1_000 })
          : jsonResponse({ error: "forbidden", reason: "no_file_host" }, 403),
      now: () => 0,
    })
    await expect(
      client.createFileRequest(ORG, "s", { grantId: "fg_1", op: "list", path: "/" })
    ).rejects.toMatchObject({ status: 403, reason: "no_file_host" })
    await expect(client.downloadFileRequestResult(ORG, "s", "frq_1")).rejects.toMatchObject({
      status: 403,
      reason: "no_file_host",
    })
  })

  it("reads and saves the org file-sharing policy", async () => {
    const policy = {
      allowPublicSnapshots: false,
      allowLiveGrants: true,
      allowProtocolCredentials: false,
      allowLiveWrite: false,
      allowAgentSharing: false,
      maxSnapshotTtlSeconds: 86_400,
      maxLiveTtlSeconds: 604_800,
      revision: 2,
    }
    const { calls, fetchImpl } = harness({ issues: policy as unknown as unknown[] })
    const client = new CollabClient({
      baseUrl: "https://collab.test",
      accessToken: async () => "token",
      fetchImpl,
      now: () => 0,
    })
    await expect(client.getFileSharingPolicy(ORG)).resolves.toEqual(policy)
    expect(calls[1].url).toBe(`https://collab.test/v1/orgs/${ORG}/file-sharing-policy`)
    const { revision: _revision, ...settings } = policy
    await client.putFileSharingPolicy(ORG, { ...settings, baseRevision: 2 })
    expect(calls[2].init?.method).toBe("PUT")
    expect(JSON.parse(calls[2].init?.body as string)).toEqual({ ...settings, baseRevision: 2 })
  })

  it("keeps the acquisition token stable on retry and authenticates release with device credentials", async () => {
    const { calls, fetchImpl } = harness()
    const client = new CollabClient({
      baseUrl: "https://collab.test",
      accessToken: async () => "logto-token",
      fetchImpl,
      now: () => 0,
    })
    const input = {
      runId: "run",
      deviceId: "device",
      operationId: "acquire",
      token: "stable-secret",
    }
    await client.acquireSessionRunLease(ORG, "session", input)
    await client.acquireSessionRunLease(ORG, "session", input)
    expect(JSON.parse(String(calls[1].init?.body))).toEqual(input)
    expect(calls[2].init?.body).toBe(calls[1].init?.body)
    const credentials = { deviceId: input.deviceId, token: input.token }
    await client.releaseSessionRunLease(ORG, "session", "lease", credentials, "failed")
    expect(calls[3].url).toBe(
      `https://collab.test/v1/orgs/${ORG}/chat-sessions/session/run-leases/lease?status=failed`
    )
    expect(calls[3].init?.method).toBe("DELETE")
    expect(JSON.parse(String(calls[3].init?.body))).toEqual(credentials)
    expect(calls[3].url).not.toContain(input.token)
  })

  it("claims FIFO queue input with an explicit stable token and takeover flag", async () => {
    const { calls, fetchImpl } = harness()
    const client = new CollabClient({
      baseUrl: "https://collab.test",
      accessToken: async () => "logto-token",
      fetchImpl,
      now: () => 0,
    })
    const input = {
      runId: "run",
      deviceId: "device",
      operationId: "claim",
      queueItemId: "queue",
      token: "stable-client-token",
      takeover: true,
    }
    await client.claimSessionRunQueue(ORG, "session", input)
    expect(calls[1].url).toBe(
      `https://collab.test/v1/orgs/${ORG}/chat-sessions/session/queue/claim`
    )
    expect(JSON.parse(String(calls[1].init?.body))).toEqual(input)
    expect(client.baseUrl).toBe("https://collab.test")
  })

  it("exchanges the access token for a grant, then uses the grant", async () => {
    const { calls, fetchImpl } = harness()
    const client = new CollabClient({
      baseUrl: "https://collab.test",
      accessToken: async () => "logto-token",
      fetchImpl,
      now: () => 0,
    })

    await client.listIssues(ORG)

    expect(calls).toHaveLength(2)
    expect(calls[0].url).toBe(`https://collab.test/v1/orgs/${ORG}/grants`)
    expect(grantHeader(calls[0])).toBe("Bearer logto-token")
    expect(calls[1].url).toBe(`https://collab.test/v1/orgs/${ORG}/issues?limit=200`)
    expect(grantHeader(calls[1])).toBe("Bearer grant-1")
  })

  it.each(["listIssues", "listPlans", "listRuns"] as const)(
    "drains every %s page with the original filters",
    async (method) => {
      const { fetchImpl } = harness()
      const client = new CollabClient({
        baseUrl: "https://collab.test",
        accessToken: async () => "token",
        fetchImpl: async (url, init) => {
          if (url.endsWith("/grants")) return fetchImpl(url, init)
          const params = new URL(url).searchParams
          expect(params.get("workspaceId")).toBe("workspace")
          expect(params.get("limit")).toBe("200")
          return jsonResponse(
            params.get("cursor") === "next/+"
              ? { items: [{ id: "b" }] }
              : { items: [{ id: "a" }], nextCursor: "next/+" }
          )
        },
        now: () => 0,
      })
      await expect(client[method](ORG, { workspaceId: "workspace" })).resolves.toEqual([
        { id: "a" },
        { id: "b" },
      ])
    }
  )

  it("reuses a cached grant across requests", async () => {
    const { fetchImpl, exchanges } = harness({ grantExpiresAt: 1_000 })
    const client = new CollabClient({
      baseUrl: "https://collab.test",
      accessToken: async () => "logto-token",
      fetchImpl,
      now: () => 0,
    })

    await client.listIssues(ORG)
    await client.listIssues(ORG)
    await client.listEvents(ORG, "iss_1")

    expect(exchanges()).toBe(1)
  })

  it("resolves the server-owned user id without exposing the grant", async () => {
    const { fetchImpl } = harness()
    const client = new CollabClient({
      baseUrl: "https://collab.test",
      accessToken: async () => "logto-token",
      fetchImpl,
      now: () => 0,
    })
    await expect(client.identity(ORG)).resolves.toEqual({ userId: ADA, orgId: ORG })
  })

  it("re-exchanges before the grant actually expires", async () => {
    // Expiring mid-flight costs the caller a 401 to recover from; one extra
    // exchange is the cheaper trade.
    const { fetchImpl, exchanges } = harness({ grantExpiresAt: 100 })
    let now = 0
    const client = new CollabClient({
      baseUrl: "https://collab.test",
      accessToken: async () => "logto-token",
      fetchImpl,
      now: () => now,
    })

    await client.listIssues(ORG)
    expect(exchanges()).toBe(1)

    // 80s in: 20s of life left, inside the 30s margin.
    now = 80_000
    await client.listIssues(ORG)
    expect(exchanges()).toBe(2)
  })

  it("keeps one grant per org rather than thrashing a single slot", async () => {
    const { fetchImpl, exchanges } = harness({ grantExpiresAt: 10_000 })
    const client = new CollabClient({
      baseUrl: "https://collab.test",
      accessToken: async () => "logto-token",
      fetchImpl,
      now: () => 0,
    })

    await client.listIssues(ORG)
    await client.listIssues("org_bbbbbbbbbbbbbbbbbbbbbb")
    await client.listIssues(ORG)

    expect(exchanges()).toBe(2)
  })

  it("retries once with a fresh grant on a 401, then gives up", async () => {
    const { calls, fetchImpl, exchanges } = harness({
      grantExpiresAt: 10_000,
      issueStatuses: [401, 200],
    })
    const client = new CollabClient({
      baseUrl: "https://collab.test",
      accessToken: async () => "logto-token",
      fetchImpl,
      now: () => 0,
    })

    await client.listIssues(ORG)

    expect(exchanges()).toBe(2)
    expect(grantHeader(calls[calls.length - 1])).toBe("Bearer grant-2")
  })

  it("hands a raw org-scoped request back unread, with the grant and the caller's content type", async () => {
    const { calls, fetchImpl, exchanges } = harness({
      grantExpiresAt: 10_000,
      issueStatuses: [401, 409],
    })
    const client = new CollabClient({
      baseUrl: "https://collab.test/",
      accessToken: async () => "logto-token",
      fetchImpl,
      now: () => 0,
    })
    const body = new Uint8Array([1, 2, 3])
    const response = await client.authorizedRequest(ORG, `/v1/orgs/${ORG}/team-files/token`, {
      method: "PUT",
      headers: { "content-type": "application/octet-stream", "x-cognia-sha256": "abc" },
      body,
    })
    // A 409 is the caller's to read; only the 401 was retried with a fresh grant.
    expect(response.status).toBe(409)
    expect(exchanges()).toBe(2)
    const last = calls[calls.length - 1]
    expect(last.url).toBe(`https://collab.test/v1/orgs/${ORG}/team-files/token`)
    expect(last.init?.headers).toMatchObject({
      authorization: "Bearer grant-2",
      "content-type": "application/octet-stream",
      "x-cognia-sha256": "abc",
      "x-cognia-collab-protocol": SHARED_CHAT_PROTOCOL_VERSION,
    })
    expect(last.init?.body).toBe(body)
  })

  it("stops after one retry rather than looping on a persistent 401", async () => {
    const { fetchImpl, exchanges } = harness({
      grantExpiresAt: 10_000,
      issueStatuses: [401, 401],
    })
    const client = new CollabClient({
      baseUrl: "https://collab.test",
      accessToken: async () => "logto-token",
      fetchImpl,
      now: () => 0,
    })

    await expect(client.listIssues(ORG)).rejects.toBeInstanceOf(CollabError)
    expect(exchanges()).toBe(2)
  })

  it("reports not-signed-in as a 401 without calling the network", async () => {
    // A profile nobody signed in on has no collaboration plane. That is a
    // normal state, and the board falls back to its local issues.
    const { calls, fetchImpl } = harness()
    const client = new CollabClient({
      baseUrl: "https://collab.test",
      accessToken: async () => null,
      fetchImpl,
    })

    await expect(client.listIssues(ORG)).rejects.toMatchObject({ status: 401 })
    expect(calls).toHaveLength(0)
  })

  it("surfaces the server's error message rather than a generic one", async () => {
    const client = new CollabClient({
      baseUrl: "https://collab.test",
      accessToken: async () => "logto-token",
      fetchImpl: async (url) =>
        url.endsWith("/grants")
          ? jsonResponse({ error: "this identity is not a member of that organisation" }, 403)
          : jsonResponse([]),
      now: () => 0,
    })

    await expect(client.listIssues(ORG)).rejects.toThrow(
      "this identity is not a member of that organisation"
    )
  })

  it("survives a non-JSON error body", async () => {
    const client = new CollabClient({
      baseUrl: "https://collab.test",
      accessToken: async () => "logto-token",
      fetchImpl: async () => new Response("<html>502</html>", { status: 502 }),
      now: () => 0,
    })

    await expect(client.listIssues(ORG)).rejects.toThrow("collaboration plane returned 502")
  })

  it("encodes query parameters and skips empty ones", async () => {
    const { calls, fetchImpl } = harness()
    const client = new CollabClient({
      baseUrl: "https://collab.test",
      accessToken: async () => "logto-token",
      fetchImpl,
      now: () => 0,
    })

    await client.listIssues(ORG, { workspaceId: "proj 1", issueProjectId: "" })

    const listed = calls[calls.length - 1].url
    expect(listed).toContain("workspaceId=proj+1")
    expect(listed).not.toContain("issueProjectId")
  })

  it("forgets a grant on request, so signing out cannot leak the previous person's", async () => {
    const { fetchImpl, exchanges } = harness({ grantExpiresAt: 10_000 })
    const client = new CollabClient({
      baseUrl: "https://collab.test",
      accessToken: async () => "logto-token",
      fetchImpl,
      now: () => 0,
    })

    await client.listIssues(ORG)
    client.forgetGrant()
    await client.listIssues(ORG)

    expect(exchanges()).toBe(2)
  })

  it("normalises the base url so a trailing slash cannot double up", async () => {
    const { calls, fetchImpl } = harness()
    const client = new CollabClient({
      baseUrl: "collab.test/",
      accessToken: async () => "logto-token",
      fetchImpl,
      now: () => 0,
    })

    await client.listIssues(ORG)
    expect(calls[0].url).toBe(`https://collab.test/v1/orgs/${ORG}/grants`)
  })

  it("sends a stable operation id and base revision on writes", async () => {
    const { calls, fetchImpl } = harness({ issues: [{ id: "iss_1" }] })
    const client = new CollabClient({
      baseUrl: "https://collab.test",
      accessToken: async () => "logto-token",
      fetchImpl,
      now: () => 0,
    })

    await client.patchIssue(ORG, "iss_1", {
      operationId: "op-1",
      baseRevision: 4,
      title: "Changed",
    })

    const call = calls[calls.length - 1]
    expect(call.init?.method).toBe("PATCH")
    expect(JSON.parse(String(call.init?.body))).toEqual({
      operationId: "op-1",
      baseRevision: 4,
      title: "Changed",
    })
    expect(call.init?.headers).toMatchObject({
      authorization: "Bearer grant-1",
      "content-type": "application/json",
    })
  })

  it("carries the authoritative resource on a revision conflict", async () => {
    const client = new CollabClient({
      baseUrl: "https://collab.test",
      accessToken: async () => "logto-token",
      fetchImpl: async (url) =>
        url.endsWith("/grants")
          ? jsonResponse({ grant: "grant-1", userId: ADA, orgId: ORG, expiresAt: 1_000 })
          : jsonResponse(
              { error: "revision conflict", authoritative: { id: "iss_1", revision: 5 } },
              409
            ),
      now: () => 0,
    })

    const error = await client
      .patchIssue(ORG, "iss_1", { operationId: "op-1", baseRevision: 4 })
      .catch((caught) => caught)
    expect(error).toBeInstanceOf(CollabConflictError)
    expect(error).toMatchObject({
      status: 409,
      authoritative: { id: "iss_1", revision: 5 },
    })
  })

  it("carries the clashing fields of a field-level conflict (ADR-0208)", async () => {
    const client = new CollabClient({
      baseUrl: "https://collab.test",
      accessToken: async () => "logto-token",
      fetchImpl: async (url) =>
        url.endsWith("/grants")
          ? jsonResponse({ grant: "grant-1", userId: ADA, orgId: ORG, expiresAt: 1_000 })
          : jsonResponse(
              {
                error: "field conflict",
                code: "field_conflict",
                authoritative: { id: "iss_1", revision: 3 },
                fields: {
                  status: { yours: "done", theirs: "todo", changedAt: 2, changedBy: ADA },
                  junk: "not a clash",
                },
              },
              409
            ),
      now: () => 0,
    })
    const error = await client
      .patchIssue(ORG, "iss_1", { operationId: "op-1", baseRevision: 1 })
      .catch((caught) => caught)
    expect(error).toBeInstanceOf(CollabConflictError)
    expect(error.fields).toEqual({
      status: { yours: "done", theirs: "todo", changedAt: 2, changedBy: ADA },
    })
  })

  it("reads no field clashes from a malformed or absent fields object", () => {
    expect(readFieldClashes(undefined)).toBeUndefined()
    expect(readFieldClashes([])).toBeUndefined()
    expect(readFieldClashes({ status: { yours: 1 } })).toBeUndefined()
    expect(readFieldClashes({ status: { changedAt: 2, changedBy: 7 } })).toEqual({
      status: { yours: undefined, theirs: undefined, changedAt: 2, changedBy: null },
    })
  })

  it("uses explicit shared-session membership routes and never puts a grant in the URL", async () => {
    const calls: Call[] = []
    const client = new CollabClient({
      baseUrl: "https://collab.test",
      accessToken: async () => "logto-token",
      fetchImpl: async (url, init) => {
        calls.push({ url, init })
        if (url.endsWith("/grants"))
          return jsonResponse({ grant: "grant-1", userId: ADA, orgId: ORG, expiresAt: 1_000 })
        return jsonResponse([])
      },
      now: () => 0,
    })

    await client.listSharedSessions(ORG, "workspace one")
    const call = calls.at(-1)!
    expect(call.url).toBe(
      `https://collab.test/v1/orgs/${ORG}/workspaces/workspace%20one/chat-sessions`
    )
    expect(call.url).not.toContain("grant-1")
    expect(grantHeader(call)).toBe("Bearer grant-1")
  })

  describe("notifications (ADR-0207)", () => {
    function notificationsClient(answer: unknown, status = 200) {
      const calls: Call[] = []
      const client = new CollabClient({
        baseUrl: "https://collab.test",
        accessToken: async () => "logto-token",
        fetchImpl: async (url, init) => {
          calls.push({ url, init })
          if (url.endsWith("/grants"))
            return jsonResponse({ grant: "grant-1", userId: ADA, orgId: ORG, expiresAt: 1_000 })
          return jsonResponse(answer, status)
        },
        now: () => 0,
      })
      return { client, calls }
    }

    it("lists rows after a seq with the read cursor and an optional limit", async () => {
      const page = {
        notifications: [
          {
            id: "ntf_1",
            kind: "issue.assigned",
            workspaceId: "ws_1",
            subject: { entity: "issue", id: "iss_1" },
            actorUserId: "usr_bob",
            dedupeKey: "issue.assigned:iss_1:rev2",
            seq: 4,
            createdAt: 10,
            readAt: null,
          },
        ],
        nextAfterSeq: 4,
        hasMore: false,
        reads: [{ id: "ntf_0", seq: 3, readAt: 9 }],
        readCursor: { at: 9, seq: 3 },
        readsHaveMore: false,
      }
      const { client, calls } = notificationsClient(page)

      await expect(
        client.listNotifications(ORG, { afterSeq: 3, readAt: 7, readSeq: 2, limit: 50 })
      ).resolves.toEqual(page)
      const call = calls.at(-1)!
      const url = new URL(call.url)
      expect(url.pathname).toBe(`/v1/orgs/${ORG}/notifications`)
      expect(Object.fromEntries(url.searchParams)).toEqual({
        afterSeq: "3",
        readAt: "7",
        readSeq: "2",
        limit: "50",
      })
      expect(call.init?.method).toBeUndefined()
      expect(grantHeader(call)).toBe("Bearer grant-1")
    })

    it("leaves the limit to the server when none is asked for", async () => {
      const { client, calls } = notificationsClient({
        notifications: [],
        nextAfterSeq: 0,
        hasMore: false,
        reads: [],
        readCursor: { at: 0, seq: 0 },
        readsHaveMore: false,
      })
      await client.listNotifications(ORG, { afterSeq: 0, readAt: 0, readSeq: 0 })
      expect(new URL(calls.at(-1)!.url).searchParams.has("limit")).toBe(false)
    })

    it("marks rows read by id", async () => {
      const { client, calls } = notificationsClient({ marked: 2 })
      await expect(client.markNotificationsRead(ORG, { ids: ["ntf_1", "ntf_2"] })).resolves.toEqual(
        { marked: 2 }
      )
      const call = calls.at(-1)!
      expect(call.url).toBe(`https://collab.test/v1/orgs/${ORG}/notifications/read`)
      expect(call.init?.method).toBe("POST")
      expect(JSON.parse(String(call.init?.body))).toEqual({ ids: ["ntf_1", "ntf_2"] })
      const headers = call.init?.headers as Record<string, string>
      expect(headers["content-type"]).toBe("application/json")
    })

    it("marks rows read up to a seq, naming nothing else", async () => {
      const { client, calls } = notificationsClient({ marked: 5 })
      await client.markNotificationsRead(ORG, { upToSeq: 12 })
      expect(JSON.parse(String(calls.at(-1)!.init?.body))).toEqual({ upToSeq: 12 })
    })

    it("surfaces a refused read as a CollabError", async () => {
      const { client } = notificationsClient({ error: "name either ids or upToSeq" }, 400)
      await expect(client.markNotificationsRead(ORG, { ids: ["ntf_1"] })).rejects.toBeInstanceOf(
        CollabError
      )
    })
  })

  it("accepts a targeted invite by id with an empty body and the shared-chat protocol", async () => {
    const calls: Call[] = []
    const accepted = { invite: { id: "inv / 1" }, membership: { userId: ADA } }
    const client = new CollabClient({
      baseUrl: "https://collab.test",
      accessToken: async () => "logto-token",
      fetchImpl: async (url, init) => {
        calls.push({ url, init })
        if (url.endsWith("/grants"))
          return jsonResponse({ grant: "grant-1", userId: ADA, orgId: ORG, expiresAt: 1_000 })
        return jsonResponse(accepted)
      },
      now: () => 0,
    })

    await expect(client.acceptTargetedSessionInvite(ORG, "inv / 1")).resolves.toEqual(accepted)
    const call = calls.at(-1)!
    expect(call.url).toBe(`https://collab.test/v1/orgs/${ORG}/chat-invites/inv%20%2F%201/accept`)
    expect(call.init?.method).toBe("POST")
    // No token: the server matches the invite's target against the grant.
    expect(call.init?.body).toBe("{}")
    const headers = call.init?.headers as Record<string, string>
    expect(headers["x-cognia-collab-protocol"]).toBe(SHARED_CHAT_PROTOCOL_VERSION)
    expect(headers.authorization).toBe("Bearer grant-1")
  })

  it("surfaces a refused targeted accept as a CollabError", async () => {
    const client = new CollabClient({
      baseUrl: "https://collab.test",
      accessToken: async () => "logto-token",
      fetchImpl: async (url) =>
        url.endsWith("/grants")
          ? jsonResponse({ grant: "grant-1", userId: ADA, orgId: ORG, expiresAt: 1_000 })
          : jsonResponse({ error: "invite already used" }, 409),
      now: () => 0,
    })

    await expect(client.acceptTargetedSessionInvite(ORG, "inv_1")).rejects.toBeInstanceOf(
      CollabError
    )
  })

  it("opens realtime chat with a one-time subprotocol ticket", async () => {
    const sockets: { url: string; protocols: readonly string[] | undefined }[] = []
    const messages: string[] = []
    const client = new CollabClient({
      baseUrl: "https://collab.test",
      accessToken: async () => "logto-token",
      fetchImpl: async (url) =>
        url.endsWith("/grants")
          ? jsonResponse({ grant: "grant-1", userId: ADA, orgId: ORG, expiresAt: 1_000 })
          : jsonResponse({ ticket: "st_one_time", expiresAt: 30_000 }),
      now: () => 0,
      openWebSocket: async (url, options) => {
        sockets.push({ url, protocols: options.protocols })
        options.onMessage?.("hello")
        return {
          id: "test",
          kind: "browser",
          send: async () => undefined,
          close: async () => undefined,
        }
      },
    })

    await client.openSessionStream(ORG, "ses_1", { onMessage: (data) => messages.push(data) })
    expect(sockets).toEqual([
      {
        url: `wss://collab.test/v1/orgs/${ORG}/chat-sessions/ses_1/stream`,
        protocols: ["cognia.chat.v1", "st_one_time"],
      },
    ])
    expect(sockets[0].url).not.toContain("st_one_time")
    // The caller's handlers survive the ticket being folded in beside them.
    expect(messages).toEqual(["hello"])
  })

  it("offers the live subprotocol first only when asked (ADR-0241)", async () => {
    const offered: Array<readonly string[] | undefined> = []
    const client = new CollabClient({
      baseUrl: "https://collab.test",
      accessToken: async () => "logto-token",
      fetchImpl: async (url) =>
        url.endsWith("/grants")
          ? jsonResponse({ grant: "grant-1", userId: ADA, orgId: ORG, expiresAt: 1_000 })
          : jsonResponse({ ticket: "st_one_time", expiresAt: 30_000 }),
      now: () => 0,
      openWebSocket: async (_url, options) => {
        offered.push(options.protocols)
        return {
          id: "t",
          kind: "browser",
          send: async () => undefined,
          close: async () => undefined,
        }
      },
    })
    await client.openSessionStream(ORG, "ses_1", {}, { live: true })
    await client.openSessionStream(ORG, "ses_1")
    expect(offered).toEqual([
      ["cognia.chat.v2", "cognia.chat.v1", "st_one_time"],
      ["cognia.chat.v1", "st_one_time"],
    ])
  })

  it("posts a live frame with the run token and reads a stale tier as a conflict", async () => {
    const calls: Call[] = []
    const answers = [
      new Response(null, { status: 204 }),
      jsonResponse(
        {
          error: "stale",
          authoritative: {
            reason: "tool_detail_stale",
            toolDetail: "summary",
            toolDetailRevision: 2,
          },
        },
        409
      ),
    ]
    const client = new CollabClient({
      baseUrl: "https://collab.test",
      accessToken: async () => "logto-token",
      fetchImpl: async (url, init) => {
        calls.push({ url, init })
        return answers.shift()!
      },
      now: () => 0,
    })
    const frame = {
      sessionId: "ses_1",
      messageId: "m",
      replyTo: "u",
      seq: 1,
      base: 0,
      keyframe: true,
      state: "streaming" as const,
      parts: [],
    }
    await expect(
      client.postSessionRunLiveFrame(ORG, "ses_1", "run_1", "tok", { frame, toolDetailRevision: 1 })
    ).resolves.toBeUndefined()
    expect(calls[0].url).toBe(
      `https://collab.test/v1/orgs/${ORG}/chat-sessions/ses_1/runs/run_1/live`
    )
    expect(calls[0].init?.headers).toMatchObject({
      "x-cognia-run-token": "tok",
      "x-cognia-collab-protocol": SHARED_CHAT_PROTOCOL_VERSION,
    })
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({ frame, toolDetailRevision: 1 })
    const stale = await client
      .postSessionRunLiveFrame(ORG, "ses_1", "run_1", "tok", { frame, toolDetailRevision: 1 })
      .catch((error: unknown) => error)
    expect(stale).toBeInstanceOf(CollabConflictError)
    expect((stale as CollabConflictError).authoritative).toMatchObject({
      reason: "tool_detail_stale",
      toolDetailRevision: 2,
    })
  })

  it("reads v1 frames as events and v2 envelopes by kind, ignoring unknown ones", () => {
    const frame = {
      sessionId: "s",
      messageId: "m",
      replyTo: "u",
      seq: 1,
      base: 0,
      keyframe: true,
      state: "streaming",
      parts: [],
    }
    expect(readSharedSessionStreamMessage('{"kind":"message.created"}')).toEqual({
      kind: "event",
      event: { kind: "message.created" },
    })
    expect(readSharedSessionStreamMessage("ping")).toEqual({ kind: "event", event: "ping" })
    expect(
      readSharedSessionStreamMessage(JSON.stringify({ type: "event", event: { sequence: 3 } }))
    ).toEqual({ kind: "event", event: { sequence: 3 } })
    expect(readSharedSessionStreamMessage(JSON.stringify({ type: "live", frame }))).toEqual({
      kind: "live",
      frame,
    })
    expect(
      readSharedSessionStreamMessage(JSON.stringify({ type: "live", frame: { ...frame, seq: 0 } }))
    ).toEqual({ kind: "unknown" })
    expect(readSharedSessionStreamMessage(JSON.stringify({ type: "presence" }))).toEqual({
      kind: "unknown",
    })
  })

  describe("Canvas documents", () => {
    /** Answers grants, then whatever the caller queued. */
    function canvasHarness(body: unknown = {}) {
      const calls: Call[] = []
      const client = new CollabClient({
        baseUrl: "https://collab.test",
        accessToken: async () => "logto-token",
        fetchImpl: async (url, init) => {
          calls.push({ url, init })
          return url.endsWith("/grants")
            ? jsonResponse({ grant: "grant-1", userId: ADA, orgId: ORG, expiresAt: 1_000 })
            : jsonResponse(body)
        },
        now: () => 0,
      })
      return { client, calls }
    }

    it("carries the grant rather than the access token, and never in the URL", async () => {
      const { client, calls } = canvasHarness([])
      await client.listCanvasDocuments(ORG, "proj 1")
      const call = calls.at(-1)!
      expect(call.url).toBe(
        `https://collab.test/v1/orgs/${ORG}/workspaces/proj%201/canvas-documents`
      )
      expect(call.url).not.toContain("grant-1")
      expect(grantHeader(call)).toBe("Bearer grant-1")
    })

    it("pulls updates from a caller-stated floor", async () => {
      const { client, calls } = canvasHarness({ updates: [], latestSequence: 0 })
      await client.pullCanvasUpdates(ORG, "cvd_1", 41)
      expect(calls.at(-1)!.url).toBe(
        `https://collab.test/v1/orgs/${ORG}/canvas-documents/cvd_1/updates?since=41`
      )
    })

    it("never asks for a negative floor", async () => {
      const { client, calls } = canvasHarness({ updates: [], latestSequence: 0 })
      await client.pullCanvasUpdates(ORG, "cvd_1", -7)
      expect(calls.at(-1)!.url).toContain("since=0")
    })

    it("sends the update and its operation id, which is what makes a replay safe", async () => {
      const { client, calls } = canvasHarness({ sequence: 1 })
      await client.pushCanvasUpdate(ORG, "cvd_1", { update: "AQE=", operationId: "op_1" })
      const call = calls.at(-1)!
      expect(call.init?.method).toBe("POST")
      expect(JSON.parse(call.init?.body as string)).toEqual({
        update: "AQE=",
        operationId: "op_1",
      })
    })

    it("escapes a document id rather than pasting it into the path", async () => {
      const { client, calls } = canvasHarness({})
      await client.getCanvasDocument(ORG, "cvd/../other")
      expect(calls.at(-1)!.url).toContain("cvd%2F..%2Fother")
    })

    it("opens realtime canvas with a one-time subprotocol ticket", async () => {
      const sockets: { url: string; protocols: readonly string[] | undefined }[] = []
      const messages: string[] = []
      const client = new CollabClient({
        baseUrl: "https://collab.test",
        accessToken: async () => "logto-token",
        fetchImpl: async (url) =>
          url.endsWith("/grants")
            ? jsonResponse({ grant: "grant-1", userId: ADA, orgId: ORG, expiresAt: 1_000 })
            : jsonResponse({ ticket: "ct_one_time", expiresAt: 30_000 }),
        now: () => 0,
        openWebSocket: async (url, options) => {
          sockets.push({ url, protocols: options.protocols })
          options.onMessage?.("hello")
          return {
            id: "test",
            kind: "browser",
            send: async () => undefined,
            close: async () => undefined,
          }
        },
      })

      await client.openCanvasStream(ORG, "cvd_1", { onMessage: (data) => messages.push(data) })
      expect(sockets).toEqual([
        {
          url: `wss://collab.test/v1/orgs/${ORG}/canvas-documents/cvd_1/stream`,
          protocols: ["cognia.canvas.v1", "ct_one_time"],
        },
      ])
      // A ticket in the URL lands in proxy logs and browser history.
      expect(sockets[0].url).not.toContain("ct_one_time")
      expect(messages).toEqual(["hello"])
    })

    it("opens the workspace change feed with a one-time subprotocol ticket", async () => {
      const sockets: { url: string; protocols: readonly string[] | undefined }[] = []
      const requested: string[] = []
      const client = new CollabClient({
        baseUrl: "https://collab.test",
        accessToken: async () => "logto-token",
        fetchImpl: async (url) => {
          requested.push(url)
          return url.endsWith("/grants")
            ? jsonResponse({ grant: "grant-1", userId: ADA, orgId: ORG, expiresAt: 1_000 })
            : jsonResponse({ ticket: "ft_one_time", expiresAt: 30_000 })
        },
        now: () => 0,
        openWebSocket: async (url, options) => {
          sockets.push({ url, protocols: options.protocols })
          return {
            id: "t",
            kind: "browser",
            send: async () => undefined,
            close: async () => undefined,
          }
        },
      })
      await client.openWorkspaceFeed(ORG)
      expect(requested.at(-1)).toBe(`https://collab.test/v1/orgs/${ORG}/feed/tickets`)
      expect(sockets).toEqual([
        {
          url: `wss://collab.test/v1/orgs/${ORG}/feed`,
          protocols: ["cognia.collab.feed.v1", "ft_one_time"],
        },
      ])
    })

    it("mints a new ticket for every socket it opens", async () => {
      // The server's tickets are single use, so a reconnect that reused one
      // would fail. This is why the provider takes a factory.
      let issued = 0
      const client = new CollabClient({
        baseUrl: "https://collab.test",
        accessToken: async () => "logto-token",
        fetchImpl: async (url) => {
          if (url.endsWith("/grants")) {
            return jsonResponse({ grant: "grant-1", userId: ADA, orgId: ORG, expiresAt: 1_000 })
          }
          issued += 1
          return jsonResponse({ ticket: `ct_${issued}`, expiresAt: 30_000 })
        },
        now: () => 0,
        openWebSocket: async () => ({
          id: "test",
          kind: "browser",
          send: async () => undefined,
          close: async () => undefined,
        }),
      })

      await client.openCanvasStream(ORG, "cvd_1")
      await client.openCanvasStream(ORG, "cvd_1")
      expect(issued).toBe(2)
    })

    it("surfaces a refusal as a CollabError with its status", async () => {
      const client = new CollabClient({
        baseUrl: "https://collab.test",
        accessToken: async () => "logto-token",
        fetchImpl: async (url) =>
          url.endsWith("/grants")
            ? jsonResponse({ grant: "grant-1", userId: ADA, orgId: ORG, expiresAt: 1_000 })
            : jsonResponse({ error: "forbidden" }, 403),
        now: () => 0,
      })
      await expect(
        client.pushCanvasUpdate(ORG, "cvd_1", { update: "AQE=", operationId: "op_1" })
      ).rejects.toMatchObject({ status: 403 })
    })
  })

  it("keeps one-time attachment credentials in headers", async () => {
    const calls: Call[] = []
    const client = new CollabClient({
      baseUrl: "https://collab.test",
      accessToken: async () => "logto-token",
      fetchImpl: async (url, init) => {
        calls.push({ url, init })
        return new Response(null, { status: 204 })
      },
    })

    await client.uploadSessionAttachment(
      ORG,
      "attachment_1",
      "one-time-ticket",
      new Uint8Array([1, 2, 3])
    )

    const call = calls[0]
    expect(call.url).not.toContain("one-time-ticket")
    expect(call.init?.headers).toEqual({
      "x-cognia-attachment-ticket": "one-time-ticket",
      "x-cognia-collab-protocol": SHARED_CHAT_PROTOCOL_VERSION,
    })
  })
})

describe("the account control plane (plain access token, no grant)", () => {
  function accountHarness(answer: (path: string) => { status?: number; body: unknown }) {
    const calls: Array<{ path: string; init?: RequestInit }> = []
    const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
      const path = new URL(url).pathname
      calls.push({ path, init })
      const { status = 200, body } = answer(path)
      return jsonResponse(body, status)
    }
    return { calls, fetchImpl }
  }

  it("lists memberships with the Logto token itself and never exchanges a grant", async () => {
    const { calls, fetchImpl } = accountHarness(() => ({
      body: {
        subject: "logto-ada",
        memberships: [
          { orgId: ORG, orgName: "Acme", userId: ADA, orgRole: "owner", workspaceCount: 2 },
        ],
      },
    }))
    const client = new CollabClient({
      baseUrl: "https://collab.test",
      accessToken: async () => "logto-token",
      fetchImpl,
    })
    const result = await client.accountMemberships()
    expect(result.memberships[0]).toMatchObject({ orgId: ORG, userId: ADA, orgRole: "owner" })
    expect(calls.map((call) => call.path)).toEqual(["/v1/account/memberships"])
    expect((calls[0]!.init!.headers as Record<string, string>).authorization).toBe(
      "Bearer logto-token"
    )
  })

  it("bootstraps and accepts invitations by replaying the operation id verbatim", async () => {
    const { calls, fetchImpl } = accountHarness((path) =>
      path.endsWith("/bootstrap")
        ? {
            status: 201,
            body: {
              operationId: "op-1",
              orgId: ORG,
              userId: ADA,
              logtoOrganizationId: "lorg_1",
            },
          }
        : {
            status: 201,
            body: {
              operationId: "inv-1",
              orgId: ORG,
              userId: ADA,
              logtoOrganizationId: "lorg_1",
              invitationId: "inv_x",
            },
          }
    )
    const client = new CollabClient({
      baseUrl: "https://collab.test",
      accessToken: async () => "logto-token",
      fetchImpl,
    })
    const claimed = await client.bootstrapAccount({
      operationId: "op-1",
      credential: "secret",
      orgName: "Acme",
    })
    expect(claimed.orgId).toBe(ORG)
    expect(JSON.parse(calls[0]!.init!.body as string)).toEqual({
      operationId: "op-1",
      credential: "secret",
      orgName: "Acme",
    })

    const accepted = await client.acceptInvitationByToken({ operationId: "inv-1", token: "tok" })
    expect(accepted.invitationId).toBe("inv_x")
    expect(calls[1]!.path).toBe("/v1/invitations/accept")
    expect(JSON.parse(calls[1]!.init!.body as string)).toEqual({
      operationId: "inv-1",
      token: "tok",
    })
  })

  it("surfaces the server's refusal codes unchanged", async () => {
    const { fetchImpl } = accountHarness(() => ({
      status: 409,
      body: { error: "the deployment bootstrap credential was already used" },
    }))
    const client = new CollabClient({
      baseUrl: "https://collab.test",
      accessToken: async () => "logto-token",
      fetchImpl,
    })
    await expect(
      client.bootstrapAccount({ operationId: "op-2", credential: "secret", orgName: "Acme" })
    ).rejects.toMatchObject({ status: 409 })
  })

  it("refuses locally when there is no session, without a request", async () => {
    const { calls, fetchImpl } = accountHarness(() => ({ body: {} }))
    const client = new CollabClient({
      baseUrl: "https://collab.test",
      accessToken: async () => null,
      fetchImpl,
    })
    await expect(client.accountMemberships()).rejects.toMatchObject({ status: 401 })
    expect(calls).toEqual([])
  })
})

describe("membership administration (grant routes)", () => {
  function client(fetchImpl: (url: string, init?: RequestInit) => Promise<Response>) {
    return new CollabClient({
      baseUrl: "https://collab.test",
      accessToken: async () => "logto-token",
      fetchImpl,
      now: () => 0,
    })
  }

  it("mints an invitation with a POST body and hands back the one-time token", async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = []
    const issued = {
      id: "inv_1",
      orgId: ORG,
      workspaceId: "proj_1",
      workspaceRole: "member",
      createdBy: ADA,
      expiresAt: 999,
      createdAt: 1,
      token: "one-time",
    }
    const fetchImpl = async (url: string, init?: RequestInit) => {
      seen.push({ url, init })
      if (url.endsWith("/grants")) {
        return jsonResponse({ grant: "g", userId: ADA, orgId: ORG, expiresAt: 1_000 })
      }
      return jsonResponse(issued, 201)
    }
    const input = {
      workspaceId: "proj_1",
      workspaceRole: "member" as const,
      reason: "onboarding",
      expiresInDays: 1,
    }
    const result = await client(fetchImpl).createInvitation(ORG, input)
    expect(result.token).toBe("one-time")
    const [, create] = seen
    expect(create!.url).toBe(`https://collab.test/v1/orgs/${ORG}/invitations`)
    expect(create!.init?.method).toBe("POST")
    expect(JSON.parse(String(create!.init?.body))).toEqual(input)
  })

  it("lists invitations from the org route, with no token in the rows", async () => {
    const { calls, fetchImpl } = harness({
      issues: [{ id: "inv_1", orgId: ORG, createdBy: ADA, expiresAt: 9, createdAt: 1 }],
    })
    const rows = await client(fetchImpl).listInvitations(ORG)
    expect(rows).toHaveLength(1)
    expect(rows[0]).not.toHaveProperty("token")
    expect(calls[1]!.url).toBe(`https://collab.test/v1/orgs/${ORG}/invitations`)
    expect(calls[1]!.init?.method).toBeUndefined()
  })

  it("puts the reason in the header for deletes and in the body for role changes", async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = []
    const fetchImpl = async (url: string, init?: RequestInit) => {
      seen.push({ url, init })
      if (url.endsWith("/grants")) {
        return jsonResponse({ grant: "g", userId: ADA, orgId: ORG, expiresAt: 1_000 })
      }
      return new Response(null, { status: 204 })
    }
    const c = client(fetchImpl)
    await c.changeWorkspaceMemberRole(ORG, "proj_1", "usr_cleo", {
      role: "maintainer",
      reason: "lead",
    })
    await c.removeWorkspaceMember(ORG, "proj_1", "usr_cleo", "left the team")
    await c.setOrgMemberRole(ORG, "usr_cleo", { role: "admin", reason: "promoted" })
    await c.offboardOrgMember(ORG, "usr_cleo", "离职")
    await c.setOrgMemberPaused(ORG, "usr_cleo", { paused: true, reason: "leave" })
    const pause = seen.at(-1)!
    expect(pause.url).toBe(`https://collab.test/v1/orgs/${ORG}/members/usr_cleo/pause`)
    expect(pause.init?.method).toBe("PUT")
    expect(JSON.parse(String(pause.init?.body))).toEqual({ paused: true, reason: "leave" })

    const [, set, remove, patch, offboard] = seen
    expect(set!.url).toBe(`https://collab.test/v1/orgs/${ORG}/workspaces/proj_1/members/usr_cleo`)
    // PATCH changes a held seat. It may not be the POST upsert, which grants a
    // removed person their seat back.
    expect(set!.init?.method).toBe("PATCH")
    expect(JSON.parse(String(set!.init?.body))).toEqual({ role: "maintainer", reason: "lead" })
    expect(remove!.init?.method).toBe("DELETE")
    expect((remove!.init?.headers as Record<string, string>)["x-cognia-reason"]).toBe(
      "left the team"
    )
    expect(patch!.init?.method).toBe("PATCH")
    expect(JSON.parse(String(patch!.init?.body))).toEqual({ role: "admin", reason: "promoted" })
    // A reason in another script cannot ride a header as it is. RFC 8187 form.
    expect((offboard!.init?.headers as Record<string, string>)["x-cognia-reason"]).toBe(
      "UTF-8''%E7%A6%BB%E8%81%8C"
    )
  })

  it("sets a seat's end through the expiry route (F06)", async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = []
    const fetchImpl = async (url: string, init?: RequestInit) => {
      seen.push({ url, init })
      if (url.endsWith("/grants")) {
        return jsonResponse({ grant: "g", userId: ADA, orgId: ORG, expiresAt: 1_000 })
      }
      return new Response(null, { status: 204 })
    }
    await client(fetchImpl).setWorkspaceSeatExpiry(ORG, "proj_1", "usr_gus", {
      expiresAt: null,
      expectedExpiresAt: 7,
      reason: "hired",
    })
    expect(seen[1]!.url).toBe(
      `https://collab.test/v1/orgs/${ORG}/workspaces/proj_1/members/usr_gus/expiry`
    )
    expect(seen[1]!.init?.method).toBe("PUT")
    expect(JSON.parse(String(seen[1]!.init?.body))).toEqual({
      expiresAt: null,
      expectedExpiresAt: 7,
      reason: "hired",
    })
  })

  it("asks the access routes the way the server spells them", async () => {
    const seen: Array<{ path: string; method?: string; body?: unknown }> = []
    const fetchImpl = async (url: string, init?: RequestInit) => {
      if (url.endsWith("/grants")) {
        return jsonResponse({ grant: "g", userId: ADA, orgId: ORG, expiresAt: 1_000 })
      }
      seen.push({
        path: url.slice(`https://collab.test/v1/orgs/${ORG}/`.length),
        method: init?.method,
        ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}),
      })
      // What an older server says: one page, and no counts.
      return jsonResponse({
        results: ["r"],
        workspaces: [{ workspaceId: "w", holders: ["h"] }],
        requests: ["q"],
        items: ["i"],
        services: [{ state: "active" }, { state: "paused_by_admin" }],
        sealedStorage: [],
        pausedServices: ["s", "s2"],
      })
    }
    const c = client(fetchImpl)
    const seats = { userIds: ["usr_a"], role: "viewer" as const, expiresAt: 9, reason: "r" }
    await expect(c.assignWorkspaceMembers(ORG, "w/1", seats)).resolves.toEqual(["r"])
    await expect(c.listWorkspaceHolders(ORG, { q: "Cleo", role: "viewer" })).resolves.toEqual([
      { workspaceId: "w", holders: ["h"], total: 1 },
    ])
    await c.explainAccess(ORG, { userId: "usr_a", workspaceId: "w/1" })
    await c.requestWorkspaceAccess(ORG, "w/1", { role: "member", note: "why" })
    await expect(c.listAccessRequests(ORG, { mine: true })).resolves.toMatchObject({
      requests: ["q"],
      total: 1,
    })
    await c.listAccessRequests(ORG, { workspaceId: "w/1", status: "pending", cursor: "a+b" })
    await c.listAccessRequests(ORG)
    await c.reviewAccessRequest(ORG, "war_1", { decision: "deny", reason: "no" })
    await c.withdrawAccessRequest(ORG, "war_1")
    await expect(c.listAccessReviews(ORG, { workspaceId: "w/1" })).resolves.toMatchObject({
      total: 1,
      elsewhere: [],
    })
    await c.confirmAccessReview(ORG, { userId: "usr_a", role: "admin", reason: "yes" })
    await c.setAccessReviewPolicy(ORG, { periodDays: null, reason: "off" })
    await expect(c.getMemberResources(ORG, "usr/a")).resolves.toMatchObject({
      activeServicesTotal: 1,
      pausedServicesTotal: 1,
    })
    await expect(c.listDepartures(ORG, { cursor: "2" })).resolves.toMatchObject({
      sealedStorageTotal: 0,
      pausedServicesTotal: 2,
    })
    await c.listTeamServiceCandidates(ORG, "svc/1")
    await c.handOverTeamService(ORG, "svc/1", {
      responsibleUserId: "usr_b",
      revision: 2,
      reason: "left",
    })
    await c.getExecutionCapacity(ORG)
    await c.listRunGrants(ORG)
    await c.listRunGrants(ORG, { workspaceId: "w/1" })
    await c.offerRunGrant(ORG, {
      runId: "r",
      recipientId: "usr_b",
      actions: ["private.run.stop"],
      ttlSeconds: 300,
      purpose: "p",
    })
    await c.confirmRunGrant(ORG, "g", "dev")
    await c.endRunGrant(ORG, "g")
    expect(seen).toEqual([
      { path: "workspaces/w%2F1/members/batch", method: "POST", body: seats },
      { path: "workspace-seats?q=Cleo&role=viewer", method: undefined },
      { path: "access-explanations?userId=usr_a&workspaceId=w%2F1", method: undefined },
      {
        path: "workspaces/w%2F1/access-requests",
        method: "POST",
        body: { role: "member", note: "why" },
      },
      { path: "access-requests?mine=true", method: undefined },
      {
        path: "access-requests?workspaceId=w%2F1&status=pending&cursor=a%2Bb",
        method: undefined,
      },
      { path: "access-requests", method: undefined },
      {
        path: "access-requests/war_1/review",
        method: "POST",
        body: { decision: "deny", reason: "no" },
      },
      { path: "access-requests/war_1/withdraw", method: "POST" },
      { path: "access-reviews?workspaceId=w%2F1", method: undefined },
      {
        path: "access-reviews/confirm",
        method: "POST",
        body: { userId: "usr_a", role: "admin", reason: "yes" },
      },
      // Off is said outright: a period left out is refused.
      {
        path: "access-review-policy",
        method: "PUT",
        body: { periodDays: null, reason: "off" },
      },
      { path: "members/usr%2Fa/resources", method: undefined },
      { path: "departures?cursor=2", method: undefined },
      { path: "team-services/svc%2F1/candidates", method: undefined },
      {
        path: "team-services/svc%2F1/handover",
        method: "POST",
        body: { responsibleUserId: "usr_b", revision: 2, reason: "left" },
      },
      { path: "execution-capacity", method: undefined },
      { path: "run-grants", method: "POST", body: { operation: "list" } },
      { path: "run-grants?workspaceId=w%2F1", method: "POST", body: { operation: "list" } },
      {
        path: "run-grants",
        method: "POST",
        body: {
          operation: "issue",
          runId: "r",
          recipientId: "usr_b",
          actions: ["private.run.stop"],
          ttlSeconds: 300,
          purpose: "p",
        },
      },
      {
        path: "run-grants",
        method: "POST",
        body: { operation: "confirm", grantId: "g", deviceId: "dev" },
      },
      { path: "run-grants", method: "POST", body: { operation: "revoke", grantId: "g" } },
    ])
  })

  it("creates and changes shared workspaces through the workspace routes (F01)", async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = []
    const fetchImpl = async (url: string, init?: RequestInit) => {
      seen.push({ url, init })
      if (url.endsWith("/grants")) {
        return jsonResponse({ grant: "g", userId: ADA, orgId: ORG, expiresAt: 1_000 })
      }
      return jsonResponse({
        id: "proj_2",
        orgId: ORG,
        name: "Venus",
        createdAt: 1,
        updatedAt: 2,
        state: "archived",
        archivedAt: 2,
      })
    }
    const api = client(fetchImpl)
    const created = await api.createSharedWorkspace(ORG, { id: "proj_2", name: "Venus" })
    const changed = await api.changeSharedWorkspace(ORG, "proj_2", {
      state: "archived",
      expectedUpdatedAt: 2,
      reason: "done",
    })
    const [create, change] = seen.filter((call) => !call.url.endsWith("/grants"))
    expect(create!.url).toBe(`https://collab.test/v1/orgs/${ORG}/workspaces`)
    expect(create!.init?.method).toBe("POST")
    expect(JSON.parse(String(create!.init?.body))).toEqual({ id: "proj_2", name: "Venus" })
    expect(change!.url).toBe(`https://collab.test/v1/orgs/${ORG}/workspaces/proj_2`)
    expect(change!.init?.method).toBe("PATCH")
    expect(JSON.parse(String(change!.init?.body))).toEqual({
      state: "archived",
      expectedUpdatedAt: 2,
      reason: "done",
    })
    expect(created.name).toBe("Venus")
    expect(changed.state).toBe("archived")
  })

  it("reads the org roster from the org members route", async () => {
    const roster = {
      people: [
        {
          userId: "usr_cleo",
          displayName: "Cleo",
          orgRole: "member",
          seats: [{ workspaceId: "proj_1", workspaceName: "Mercury", role: "viewer" }],
          ownedConversations: 2,
        },
      ],
      truncated: false,
    }
    const seen: Array<{ url: string; init?: RequestInit }> = []
    const fetchImpl = async (url: string, init?: RequestInit) => {
      seen.push({ url, init })
      if (url.endsWith("/grants")) {
        return jsonResponse({ grant: "g", userId: ADA, orgId: ORG, expiresAt: 1_000 })
      }
      return jsonResponse(roster)
    }
    const c = client(fetchImpl)
    const result = await c.listOrgRoster(ORG)
    expect(result).toEqual(roster)
    expect(seen[1]!.url).toBe(`https://collab.test/v1/orgs/${ORG}/members`)
    expect(seen[1]!.init?.method).toBeUndefined()
    const signal = new AbortController().signal
    await c.listOrgRoster(ORG, { q: "A & B", after: "user/+1", pausedOnly: true, signal })
    const last = seen.at(-1)!
    const search = new URL(last.url).searchParams
    expect(search.get("q")).toBe("A & B")
    expect(search.get("after")).toBe("user/+1")
    expect(search.get("pausedOnly")).toBe("true")
    expect(last.init?.signal).toBe(signal)
    await expect(c.listOrgRoster(ORG, { after: "usr_cleo" })).rejects.toThrow("cursor")
  })

  it("leaves a workspace through the members/me route, naming a successor in the query", async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = []
    const fetchImpl = async (url: string, init?: RequestInit) => {
      seen.push({ url, init })
      if (url.endsWith("/grants")) {
        return jsonResponse({ grant: "g", userId: ADA, orgId: ORG, expiresAt: 1_000 })
      }
      if (url.includes("successorUserId=usr_none")) {
        return jsonResponse({ error: "successor_ineligible", reason: "successor_ineligible" }, 409)
      }
      return new Response(null, { status: 204 })
    }
    const c = client(fetchImpl)
    await c.leaveWorkspace(ORG, "proj 1")
    await c.leaveWorkspace(ORG, "proj 1", { successorUserId: "usr_cleo", reason: "moving" })
    const [, plain, handover] = seen
    expect(plain!.url).toBe(`https://collab.test/v1/orgs/${ORG}/workspaces/proj%201/members/me`)
    expect(plain!.init?.method).toBe("DELETE")
    expect(handover!.url).toBe(
      `https://collab.test/v1/orgs/${ORG}/workspaces/proj%201/members/me?successorUserId=usr_cleo`
    )
    expect((handover!.init?.headers as Record<string, string>)["x-cognia-reason"]).toBe("moving")
    const refused = await c
      .leaveWorkspace(ORG, "proj 1", { successorUserId: "usr_none" })
      .catch((error: unknown) => error)
    expect(refused).toBeInstanceOf(CollabError)
    expect((refused as CollabError).status).toBe(409)
    expect((refused as CollabError).reason).toBe("successor_ineligible")
  })

  it("asks for capabilities uncached, scoped to the workspace when one is named", async () => {
    const { calls, fetchImpl } = harness()
    const c = client(fetchImpl)
    await c.capabilities(ORG, "ws / 1")
    await c.capabilities(ORG, null)
    expect(calls[1]!.url).toBe(
      `https://collab.test/v1/orgs/${ORG}/capabilities?workspaceId=ws+%2F+1`
    )
    expect(calls[1]!.init?.cache).toBe("no-store")
    expect(calls[2]!.url).toBe(`https://collab.test/v1/orgs/${ORG}/capabilities`)
  })

  it("transfers ownership with one POST carrying the target, the step-down role and the reason", async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = []
    const fetchImpl = async (url: string, init?: RequestInit) => {
      seen.push({ url, init })
      if (url.endsWith("/grants")) {
        return jsonResponse({ grant: "g", userId: ADA, orgId: ORG, expiresAt: 1_000 })
      }
      return new Response(null, { status: 204 })
    }
    await client(fetchImpl).transferOrgOwnership(ORG, {
      toUserId: "usr_cleo",
      previousOwnerRole: "admin",
      reason: "handing over",
    })
    const transfer = seen[1]!
    expect(transfer.url).toBe(`https://collab.test/v1/orgs/${ORG}/ownership-transfer`)
    expect(transfer.init?.method).toBe("POST")
    expect(JSON.parse(String(transfer.init?.body))).toEqual({
      toUserId: "usr_cleo",
      previousOwnerRole: "admin",
      reason: "handing over",
    })
  })

  it("lists ownerless conversations and reclaims one with its reason", async () => {
    const { calls, fetchImpl } = harness()
    const c = client(fetchImpl)
    await c.listOwnerlessSessions(ORG)
    await c.reclaimSessionOwnership(ORG, "ses/1", "Ada left the team")
    const [list, reclaim] = calls.slice(1)
    expect(list!.url).toMatch(/\/v1\/orgs\/[^/]+\/ownerless-chat-sessions$/)
    expect(reclaim!.url).toMatch(/\/chat-sessions\/ses%2F1\/ownership\/reclaim$/)
    await c.listOwnerlessSessions(ORG, "workspace/1")
    expect(calls.at(-1)!.url).toMatch(/ownerless-chat-sessions\?workspaceId=workspace%2F1$/)
    expect(reclaim!.init?.method).toBe("POST")
    expect(JSON.parse(String(reclaim!.init?.body))).toEqual({ reason: "Ada left the team" })
  })

  it("clamps the audit limit to what the server accepts", async () => {
    const { calls, fetchImpl } = harness()
    const c = client(fetchImpl)
    await c.listAuthorizationAudit(ORG, 9_999)
    await c.listAuthorizationAudit(ORG, 0)
    await c.listAuthorizationAudit(ORG)
    expect(calls.slice(1).map((call) => call.url.split("limit=")[1])).toEqual(["500", "1", "100"])
  })

  it("does not send an empty reason header", async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = []
    const fetchImpl = async (url: string, init?: RequestInit) => {
      seen.push({ url, init })
      if (url.endsWith("/grants")) {
        return jsonResponse({ grant: "g", userId: ADA, orgId: ORG, expiresAt: 1_000 })
      }
      return jsonResponse({ id: "inv_1", orgId: ORG, createdBy: ADA, expiresAt: 1, createdAt: 1 })
    }
    await client(fetchImpl).revokeInvitation(ORG, "inv_1", "   ")
    expect(seen[1]!.init?.headers).not.toHaveProperty("x-cognia-reason")
  })
})

describe("encodeReasonHeader", () => {
  it("leaves visible ASCII alone and encodes everything else", () => {
    expect(encodeReasonHeader("  plain reason ")).toBe("plain reason")
    expect(encodeReasonHeader("Café")).toBe("UTF-8''Caf%C3%A9")
    expect(encodeReasonHeader("line\nbreak")).toBe("UTF-8''line%0Abreak")
  })
})

describe("grantFor single-flight & bounded listAll pagination", () => {
  it("coalesces 20 concurrent cold grant requests into a single /grants HTTP call", async () => {
    let grantCalls = 0
    const fetchImpl = async (url: string) => {
      if (url.endsWith("/grants")) {
        grantCalls += 1
        await new Promise((r) => setTimeout(r, 10))
        return jsonResponse({ grant: "g-shared", userId: ADA, orgId: ORG, expiresAt: 10_000 })
      }
      return jsonResponse({ workspaces: [] })
    }
    const c = new CollabClient({
      baseUrl: "https://collab.test",
      accessToken: async () => "jwt",
      fetchImpl: fetchImpl as never,
      now: () => 1_000,
    })
    await Promise.all(Array.from({ length: 20 }, () => c.listWorkspaces(ORG)))
    expect(grantCalls).toBe(1)
  })

  it.each([
    ["repeated cursor", 2],
    ["a cursor for a page without a new row", 2],
  ] as const)("rejects incomplete snapshots on %s", async (reason, limit) => {
    let pages = 0
    const fetchImpl = async (url: string) => {
      if (url.endsWith("/grants")) {
        return jsonResponse({ grant: "g-1", userId: ADA, orgId: ORG, expiresAt: 10_000 })
      }
      pages += 1
      const nextCursor = reason === "repeated cursor" ? "stuck-cursor" : String(pages)
      const id = reason === "repeated cursor" ? `i-${pages}` : "i-same"
      return jsonResponse({ items: [{ id }], nextCursor })
    }
    const c = new CollabClient({
      baseUrl: "https://collab.test",
      accessToken: async () => "jwt",
      fetchImpl: fetchImpl as never,
      now: () => 1_000,
    })
    await expect(c.listIssues(ORG)).rejects.toBeInstanceOf(CollabError)
    expect(pages).toBe(limit)
  })

  function pagedClient(answer: (url: URL) => unknown) {
    return new CollabClient({
      baseUrl: "https://collab.test",
      accessToken: async () => "jwt",
      fetchImpl: (async (url: string) =>
        url.endsWith("/grants")
          ? jsonResponse({ grant: "g-1", userId: ADA, orgId: ORG, expiresAt: 10_000 })
          : jsonResponse(answer(new URL(url)))) as never,
      now: () => 1_000,
    })
  }

  it("reads an org of any size to its end (P02)", async () => {
    // 100,200 rows: one page past the old 500-page budget, which failed the pull.
    const total = 501
    const c = pagedClient((url) => {
      const page = Number(url.searchParams.get("cursor") ?? 0)
      return {
        items: Array.from({ length: 200 }, (_, i) => ({ id: `i-${page * 200 + i}` })),
        ...(page + 1 < total ? { nextCursor: String(page + 1) } : {}),
      }
    })
    const rows = await c.listIssues(ORG)
    expect(rows).toHaveLength(total * 200)
    expect(rows.at(-1)!.id).toBe(`i-${total * 200 - 1}`)
  })

  it("keeps the newer copy of a row that moved while the pages were read", async () => {
    const c = pagedClient((url) =>
      url.searchParams.get("cursor")
        ? { items: [{ id: "a", title: "after" }, { id: "b" }] }
        : { items: [{ id: "a", title: "before" }], nextCursor: "2" }
    )
    expect(await c.listPlans(ORG)).toEqual([{ id: "a", title: "after" }, { id: "b" }])
  })

  it("lists what changed since, and says when the server cannot (P01)", async () => {
    const seen: string[] = []
    const able = pagedClient((url) => {
      seen.push(url.search)
      return { items: [{ id: "a" }], delta: true }
    })
    expect(await able.listUpdatedSince(ORG, "runs", 1234.9)).toEqual([{ id: "a" }])
    expect(seen).toEqual(["?updatedSince=1234&limit=200"])
    // A server that ignores the parameter answers with an ordinary listing,
    // which must not pass for "only these changed".
    const older = pagedClient(() => ({ items: [{ id: "a" }], nextCursor: "2" }))
    expect(await older.listUpdatedSince(ORG, "issues", 1)).toBeNull()
    const oldest = pagedClient(() => [{ id: "a" }])
    expect(await oldest.listUpdatedSince(ORG, "plans", 1)).toBeNull()
  })
})

describe("organization share grants (S19)", () => {
  const shareBase = "https://collab.test"
  const path = "/v1/orgs/" + ORG + "/shares?limit=50"
  it("binds storage discovery only to the fixed service route", async () => {
    const { fetchImpl, calls } = harness()
    const client = new CollabClient({
      baseUrl: shareBase + "/collab",
      fetchImpl,
      accessToken: async () => "token",
      now: () => 1,
    })
    const person = { orgId: ORG, userId: ADA }
    await expect(
      client.requestShare(person, shareBase, "/v1/share-capabilities?org=other", { method: "GET" })
    ).rejects.toThrow()
    await client.requestShare(person, shareBase, "/v1/share-capabilities", { method: "GET" })
    expect(calls.map(grantHeader)).toEqual(["Bearer token", "Bearer grant-1"])
    expect(calls[1].url).toBe(shareBase + "/v1/share-capabilities")
  })
  it("uses one renewed org grant on a sibling route without handing over the account token", async () => {
    const { fetchImpl, calls } = harness({ issueStatuses: [401, 200] })
    const client = new CollabClient({
      baseUrl: shareBase + "/collab",
      fetchImpl,
      accessToken: async () => "token",
      now: () => 1,
    })
    const result = await client.requestShare({ orgId: ORG, userId: ADA }, shareBase, path, {
      method: "GET",
    })
    expect(result.status).toBe(200)
    expect(calls.map((call) => call.url)).toEqual([
      shareBase + "/collab/v1/orgs/" + ORG + "/grants",
      shareBase + path,
      shareBase + "/collab/v1/orgs/" + ORG + "/grants",
      shareBase + path,
    ])
    expect(calls.map(grantHeader)).toEqual([
      "Bearer token",
      "Bearer grant-1",
      "Bearer token",
      "Bearer grant-2",
    ])
    expect(calls[1].init?.redirect).toBe("error")
    expect(calls[1].init?.headers).not.toHaveProperty("x-cognia-collab-protocol")
  })
  it("keeps grants on the configured origin and the active organization's share routes", async () => {
    const { fetchImpl, calls } = harness()
    const client = new CollabClient({
      baseUrl: shareBase + "/collab",
      fetchImpl,
      accessToken: async () => "token",
      now: () => 1,
    })
    const person = { orgId: ORG, userId: ADA }
    await expect(
      client.requestShare(person, "https://other.test", path, { method: "GET" })
    ).rejects.toThrow()
    await expect(
      client.requestShare(person, shareBase, "/v1/orgs/other/shares", { method: "GET" })
    ).rejects.toThrow()
    await expect(
      client.requestShare(person, shareBase, "/v1/share/other/stats", { method: "GET" })
    ).rejects.toThrow()
    expect(calls).toHaveLength(0)
    await expect(
      client.requestShare({ ...person, userId: "other" }, shareBase, path, { method: "GET" })
    ).rejects.toThrow()
    expect(calls).toHaveLength(1)
  })
})
