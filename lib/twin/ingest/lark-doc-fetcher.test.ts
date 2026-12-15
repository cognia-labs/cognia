import { LarkApiError } from "@cognia/feishu-protocol"
import {
  LARK_FORBIDDEN_CODES,
  LarkIngestError,
  fetchLarkDocAsRawSource,
  mapLarkError,
  normalizeCliPayload,
  resolveLarkWikiNode,
} from "./lark-doc-fetcher"
import type { TauriHttpRequest } from "@/lib/connectors/tauri/commands"
import { MAX_REMOTE_DOC_RESPONSE_BYTES } from "@/lib/docs-providers/limits"
import { inspect } from "node:util"
import { createRecreatedDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import { createHash } from "node:crypto"
import {
  larkActingKey,
  larkAuthorizedPerson,
  resolveLarkConnection,
} from "@/lib/auth-providers/feishu/host-auth"
import { resolveKeptCopySource } from "@/lib/docs-providers/kept-copy-source"

jest.mock("@/lib/docs-providers/registry", () => ({
  getDocsProvider: () => ({ id: "lark" }),
  listDocsProviders: () => [],
}))

describe("kept source authority", () => {
  const fixture = createRecreatedDbTestFixture({ seeded: false })
  const source = {
    captureId: "3696b50c-fbf3-49d5-8965-b4169111100a",
    providerId: "lark",
    connectionScoped: true as const,
  }
  beforeAll(fixture.initialize)
  beforeEach(async () => {
    await fixture.restore()
    await getDb().authConnections.put({
      id: "old",
      identityKey: "tombstoned:old",
      revision: 1,
      status: "revoked",
    } as never)
    await getDb().remoteDocumentConnections.put({
      captureId: source.captureId,
      providerId: "lark",
      connectionRef: "old" as never,
      identityKey: "same",
      capturedAt: 1,
    })
  })
  afterAll(fixture.dispose)

  const restore = async () => {
    const connection = {
      id: "restored",
      identityKey: "same",
      revision: 2,
      status: "connected",
      hostMetadata: {
        adapterId: "restored-adapter",
        authorizationEpoch: "twin-fixture",
        principal: RESTORED_KEY,
        person: {
          kind: "platform",
          platform: "lark",
          adapterId: "restored-adapter",
          remoteUserId: "ou_restored",
        },
      },
    }
    await getDb().authConnections.put(connection as never)
    jest.mocked(resolveLarkConnection).mockResolvedValue(connection as never)
  }
  it("refuses disconnected reads before transport and selects the restored identity's adapter", async () => {
    const http = jest.fn(async (request: TauriHttpRequest) =>
      ok(
        request.url.includes("raw_content")
          ? { content: "Kept body" }
          : { document: { title: "Kept" } }
      )
    )
    await expect(
      fetchLarkDocAsRawSource(DOCX_URL, {
        adapterId: ADAPTER,
        sourceProvenance: source,
        credentialContext: {
          localAuthorization: jest.requireActual("@/lib/execution/acting-authority")
            .LOCAL_PERSON_RUN,
        },
        httpImpl: http,
      })
    ).rejects.toMatchObject({ code: "source-disconnected" })
    expect(http).not.toHaveBeenCalled()
    await restore()
    expect(
      await fetchLarkDocAsRawSource(DOCX_URL, {
        adapterId: ADAPTER,
        sourceProvenance: source,
        credentialContext: {
          localAuthorization: jest.requireActual("@/lib/execution/acting-authority")
            .LOCAL_PERSON_RUN,
        },
        httpImpl: http,
      })
    ).toMatchObject({
      accountBinding: { accountId: "restored", authorizationEpoch: "2" },
      text: "Kept body",
    })
    // The restored connection names whose authorization the kept copy reads with.
    expect(larkAuthorizedPerson).toHaveBeenCalledWith("restored-adapter", RESTORED_KEY)
    expect(resolveLarkConnection).toHaveBeenCalledWith("restored-adapter", RESTORED_KEY, {
      localAuthorization: jest.requireActual("@/lib/execution/acting-authority").LOCAL_PERSON_RUN,
    })
  })
  it("drops a result whose source disconnected during the remote read", async () => {
    await restore()
    const http = jest.fn(async (request: TauriHttpRequest) => {
      await getDb().authConnections.update("restored", { status: "revoked" })
      return ok(
        request.url.includes("raw_content")
          ? { content: "late body" }
          : { document: { title: "Late" } }
      )
    })
    await expect(
      fetchLarkDocAsRawSource(DOCX_URL, {
        adapterId: ADAPTER,
        sourceProvenance: source,
        credentialContext: {
          localAuthorization: jest.requireActual("@/lib/execution/acting-authority")
            .LOCAL_PERSON_RUN,
        },
        httpImpl: http,
      })
    ).rejects.toMatchObject({ code: "source-disconnected" })
  })
  it("records confirmed deletion and refuses the next read before transport", async () => {
    await restore()
    const http = jest.fn(async () => larkFail(404, 1254005))
    await expect(
      fetchLarkDocAsRawSource(DOCX_URL, {
        adapterId: ADAPTER,
        sourceProvenance: source,
        credentialContext: {
          localAuthorization: jest.requireActual("@/lib/execution/acting-authority")
            .LOCAL_PERSON_RUN,
        },
        httpImpl: http,
      })
    ).rejects.toMatchObject({ code: "larkNotFound" })
    expect(await resolveKeptCopySource(source)).toBe("source-deleted")
    http.mockClear()
    await expect(
      fetchLarkDocAsRawSource(DOCX_URL, {
        adapterId: ADAPTER,
        sourceProvenance: source,
        credentialContext: {
          localAuthorization: jest.requireActual("@/lib/execution/acting-authority")
            .LOCAL_PERSON_RUN,
        },
        httpImpl: http,
      })
    ).rejects.toMatchObject({ code: "source-deleted" })
    expect(http).not.toHaveBeenCalled()
  })
})

jest.mock("@/lib/auth-providers/feishu/cli/exec-lark-cli", () => ({ execLarkCli: jest.fn() }))

jest.mock("@/lib/tauri", () => ({ isTauri: jest.fn(() => true) }))
jest.mock("@/lib/db/adapter-instances", () => ({ getAdapterInstance: jest.fn() }))
// One authorization per person (ADR-0243 phase 4): keys are the hex SHA-256 of
// the open_id. The owner signed in on both adapters; the member only authorized.
jest.mock("@/lib/auth-providers/feishu/host-auth", () => {
  const { createHash } = jest.requireActual("node:crypto")
  const people = Object.fromEntries(
    ["ou_owner", "ou_restored", "ou_member"].map((openId) => [
      createHash("sha256").update(openId).digest("hex"),
      openId,
    ])
  )
  return {
    resolveLarkConnection: jest.fn(async () => ({ id: "host-ref", revision: 1 })),
    larkActingKey: jest.fn(async () => createHash("sha256").update("ou_owner").digest("hex")),
    larkAuthorizedPerson: jest.fn(async (adapterId: string, principal: string) =>
      people[principal]
        ? { kind: "platform", platform: "lark", adapterId, remoteUserId: people[principal] }
        : undefined
    ),
  }
})
jest.mock("@/lib/execution/personal-sink", () => ({
  ...jest.requireActual("@/lib/execution/personal-sink"),
  readHostPersonContext: jest.fn(async () => ({
    connectedOwners: [
      { kind: "platform", platform: "lark", adapterId: "cai_test1", remoteUserId: "ou_owner" },
      {
        kind: "platform",
        platform: "lark",
        adapterId: "restored-adapter",
        remoteUserId: "ou_restored",
      },
    ],
  })),
}))
jest.mock("@/lib/plugin/auth/connection-manager", () => {
  const manager = {
    getConnection: jest.fn(async () => ({ id: "host-ref", revision: 1 })),
    getCredentials: jest.fn(async () => ({ accessToken: await mockHostUserToken(ADAPTER) })),
  }
  return {
    ...jest.requireActual("@/lib/plugin/auth/connection-manager"),
    getConnectionManager: () => manager,
  }
})
jest.mock("@/lib/connectors/tauri/commands", () => ({
  connectorsHttpRequest: jest.fn(),
  connectorsKeyringGet: jest.fn(),
  connectorsLarkUserAuth: jest.fn(async () => ({
    configured: true,
    authorizationEpoch: "twin-fixture",
    accessToken: "connected-user",
  })),
}))
jest.mock("@/lib/auth-providers/feishu/auth", () => ({
  ...jest.requireActual("@/lib/auth-providers/feishu/auth"),
  getTenantAccessToken: jest.fn(),
  refreshUserToken: jest.fn(),
  clearTokenCache: jest.fn(),
}))

import { isTauri } from "@/lib/tauri"
import { getConnectionManager } from "@/lib/plugin/auth/connection-manager"
import { getAdapterInstance } from "@/lib/db/adapter-instances"
import { connectorsKeyringGet, connectorsLarkUserAuth } from "@/lib/connectors/tauri/commands"
import { getTenantAccessToken, refreshUserToken } from "@/lib/auth-providers/feishu/auth"

const isTauriMock = isTauri as jest.Mock
const getAdapterInstanceMock = getAdapterInstance as jest.Mock
const keyringGetMock = connectorsKeyringGet as jest.Mock
/** The token the Host holds for the acting person; the connection manager hands it out. */
const mockHostUserToken = jest.fn()
const getTenantAccessTokenMock = getTenantAccessToken as jest.Mock
const refreshUserTokenMock = refreshUserToken as jest.Mock

const DOCX_URL = "https://acme.feishu.cn/docx/doxcnAbCdEfGh1234567890"
const WIKI_URL = "https://acme.feishu.cn/wiki/wikcnAbCdEfGh123456789"
const ADAPTER = "cai_test1"
const personKey = (openId: string) => createHash("sha256").update(openId).digest("hex")
const OWNER_KEY = personKey("ou_owner")
const RESTORED_KEY = personKey("ou_restored")
const MEMBER_KEY = personKey("ou_member")

it("never starts CLI execution when cancelled during its lazy import", async () => {
  const { execLarkCli } = jest.requireMock("@/lib/auth-providers/feishu/cli/exec-lark-cli")
  execLarkCli.mockResolvedValue({ status: "ok", adapterId: ADAPTER, data: "fixture body" })
  const controller = new AbortController()
  const reading = fetchLarkDocAsRawSource(DOCX_URL, {
    credentialContext: {
      localAuthorization: jest.requireActual("@/lib/execution/acting-authority").LOCAL_PERSON_RUN,
    },
    adapterId: ADAPTER,
    channel: "cli",
    signal: controller.signal,
  })
  expect(execLarkCli).not.toHaveBeenCalled()
  controller.abort(new Error("cancel lazy CLI"))
  await expect(reading).rejects.toThrow("cancel lazy CLI")
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(execLarkCli).not.toHaveBeenCalled()
})

it.each(["api", "cli"] as const)(
  "never publishes an aborted pending %s document",
  async (channel) => {
    let cancelled = 0
    let settled = 0
    // Probe abort points from the first transport call until one lands after
    // the read settled; the per-person admission checks add continuations.
    for (let depth = 0; depth <= 32 || (settled === 0 && depth <= 512); depth++) {
      const controller = new AbortController()
      let pendingAtAbort = false
      let started = false
      const schedule = (remaining: number) =>
        queueMicrotask(() => {
          if (remaining > 0) return schedule(remaining - 1)
          pendingAtAbort = inspect(reading).includes("<pending>")
          controller.abort(new Error("cancel document"))
        })
      const begin = () => {
        if (!started) {
          started = true
          schedule(depth)
        }
      }
      const reading = fetchLarkDocAsRawSource(DOCX_URL, {
        credentialContext: {
          localAuthorization: jest.requireActual("@/lib/execution/acting-authority")
            .LOCAL_PERSON_RUN,
        },
        adapterId: ADAPTER,
        channel,
        signal: controller.signal,
        execImpl: async () => {
          begin()
          return { status: "ok", adapterId: ADAPTER, data: "fixture body" }
        },
        httpImpl: async (request) => {
          begin()
          return ok(
            request.url.includes("raw_content")
              ? { content: "fixture body" }
              : { document: { title: "Fixture" } }
          )
        },
      })
      const outcome = await reading.then(
        () => "published",
        () => "cancelled"
      )
      await new Promise<void>((resolve) => setImmediate(resolve))
      if (pendingAtAbort) {
        cancelled++
        expect(outcome).toBe("cancelled")
      } else {
        settled++
        expect(outcome).toBe("published")
      }
    }
    expect(cancelled).toBeGreaterThan(0)
    expect(settled).toBeGreaterThan(0)
  }
)

it("does not start a CLI read for an already cancelled ingestion", async () => {
  const controller = new AbortController()
  controller.abort(new Error("cancelled"))
  const exec = jest.fn()
  await expect(
    fetchLarkDocAsRawSource(DOCX_URL, {
      credentialContext: {
        localAuthorization: jest.requireActual("@/lib/execution/acting-authority").LOCAL_PERSON_RUN,
      },
      adapterId: ADAPTER,
      channel: "cli",
      signal: controller.signal,
      execImpl: exec,
    })
  ).rejects.toThrow("cancelled")
  expect(exec).not.toHaveBeenCalled()
})

it("resolves grid Wiki metadata without pretending it is a Twin document", async () => {
  const get = jest.fn(async () => ({
    node: { obj_token: "base-token", obj_type: "bitable", title: "Wiki base" },
  }))
  await expect(
    resolveLarkWikiNode(
      { get } as unknown as import("@/lib/auth-providers/feishu/authed-api").LarkAuthedApi,
      "wiki-token"
    )
  ).resolves.toEqual({ token: "base-token", objType: "bitable", title: "Wiki base" })
  expect(get).toHaveBeenCalledTimes(1)
  expect(get).toHaveBeenCalledWith("/open-apis/wiki/v2/spaces/get_node?token=wiki-token")
})

function ok(data: unknown) {
  return {
    status: 200,
    headers: {} as Record<string, string>,
    body: JSON.stringify({ code: 0, data }),
  }
}

function larkFail(status: number, code: number, msg = "boom") {
  return { status, headers: {} as Record<string, string>, body: JSON.stringify({ code, msg }) }
}

/** httpImpl stub routing by URL substring. */
function makeHttp(routes: Array<[match: string, resp: unknown]>) {
  return jest.fn(async (req: TauriHttpRequest) => {
    const hit = routes.find(([m]) => req.url.includes(m))
    if (!hit) throw new Error(`unexpected url ${req.url}`)
    return hit[1] as { status: number; headers: Record<string, string>; body: string }
  })
}

beforeEach(() => {
  jest.clearAllMocks()
  jest
    .mocked(resolveLarkConnection)
    .mockReset()
    .mockResolvedValue({ id: "host-ref", revision: 1 } as never)
  ;(connectorsLarkUserAuth as jest.Mock).mockReset().mockImplementation(async () => ({
    configured: true,
    authorizationEpoch: "twin-fixture",
    accessToken: await mockHostUserToken(ADAPTER),
  }))
  isTauriMock.mockReturnValue(true)
  getAdapterInstanceMock.mockResolvedValue({
    id: ADAPTER,
    type: "lark",
    enabled: true,
    displayName: "Acme Lark",
  })
  keyringGetMock.mockImplementation(async (_id: string, cred: string) =>
    cred === "appId" ? "cli_app" : cred === "appSecret" ? "sec" : null
  )
  mockHostUserToken.mockResolvedValue("user-token")
  getTenantAccessTokenMock.mockResolvedValue("tenant-token")
})

async function expectCode(p: Promise<unknown>, code: string) {
  await expect(p).rejects.toMatchObject({ name: "LarkIngestError", code })
}

describe("fetchLarkDocAsRawSource — api channel", () => {
  it("bounds every document request when a Twin caller omits the byte budget", async () => {
    const http = makeHttp([
      ["/raw_content", ok({ content: "A real body" })],
      ["/documents/", ok({ document: { title: "Bounded Twin doc" } })],
    ])
    await fetchLarkDocAsRawSource(DOCX_URL, {
      credentialContext: {
        localAuthorization: jest.requireActual("@/lib/execution/acting-authority").LOCAL_PERSON_RUN,
      },
      adapterId: ADAPTER,
      httpImpl: http,
    })
    expect(http).toHaveBeenCalled()
    for (const [request] of http.mock.calls) {
      expect(request.maxResponseBytes).toBe(MAX_REMOTE_DOC_RESPONSE_BYTES)
    }
  })

  it("fetches opaque document ids with their preserved search-result kind", async () => {
    const token = "Z1FjAbCdEfGh1234567890"
    const http = makeHttp([
      ["/raw_content", ok({ content: "search result body" })],
      ["/documents/", ok({ document: { title: "Search hit" } })],
    ])
    await expect(
      fetchLarkDocAsRawSource(token, {
        credentialContext: {
          localAuthorization: jest.requireActual("@/lib/execution/acting-authority")
            .LOCAL_PERSON_RUN,
        },
        adapterId: ADAPTER,
        kind: "docx",
        httpImpl: http,
      })
    ).resolves.toMatchObject({ docToken: token, objType: "docx", text: "search result body" })
    expect(http).toHaveBeenCalledWith(
      expect.objectContaining({
        url: `https://open.feishu.cn/open-apis/docx/v1/documents/${token}/raw_content`,
      })
    )
  })

  it("rejects unparseable input", async () => {
    await expectCode(
      fetchLarkDocAsRawSource("https://example.com/post", {
        credentialContext: {
          localAuthorization: jest.requireActual("@/lib/execution/acting-authority")
            .LOCAL_PERSON_RUN,
        },
        adapterId: ADAPTER,
      }),
      "larkInvalidUrl"
    )
  })

  it("fetches a docx via the user token", async () => {
    const http = makeHttp([
      ["/raw_content", ok({ content: "Hello body" })],
      ["/documents/doxcn", ok({ document: { title: "Spec" } })],
    ])
    const doc = await fetchLarkDocAsRawSource(DOCX_URL, {
      credentialContext: {
        localAuthorization: jest.requireActual("@/lib/execution/acting-authority").LOCAL_PERSON_RUN,
      },
      adapterId: ADAPTER,
      httpImpl: http,
    })
    expect(doc).toMatchObject({
      title: "Spec",
      text: "Hello body",
      docToken: "doxcnAbCdEfGh1234567890",
      objType: "docx",
      adapterId: ADAPTER,
      channel: "api",
    })
    expect(resolveLarkConnection).toHaveBeenCalledWith(ADAPTER, OWNER_KEY, {
      localAuthorization: jest.requireActual("@/lib/execution/acting-authority").LOCAL_PERSON_RUN,
    })
    expect(getConnectionManager().getCredentials).toHaveBeenCalledWith("host-ref", {
      credentialContext: {
        localAuthorization: jest.requireActual("@/lib/execution/acting-authority").LOCAL_PERSON_RUN,
      },
    })
    for (const call of http.mock.calls) {
      expect(call[0].headers?.Authorization).toBe("Bearer user-token")
    }
  })

  it("resolves a wiki node to its docx and keeps the node title", async () => {
    const http = makeHttp([
      [
        "/wiki/v2/spaces/get_node",
        ok({
          node: { obj_token: "doxcnResolvedToken123456", obj_type: "docx", title: "Wiki page" },
        }),
      ],
      ["/raw_content", ok({ content: "wiki body" })],
    ])
    const doc = await fetchLarkDocAsRawSource(WIKI_URL, {
      credentialContext: {
        localAuthorization: jest.requireActual("@/lib/execution/acting-authority").LOCAL_PERSON_RUN,
      },
      adapterId: ADAPTER,
      httpImpl: http,
    })
    expect(doc).toMatchObject({
      title: "Wiki page",
      text: "wiki body",
      docToken: "doxcnResolvedToken123456",
      wikiToken: "wikcnAbCdEfGh123456789",
    })
    // Title came from the node — no extra metadata call.
    expect(http).toHaveBeenCalledTimes(2)
  })

  it("rejects wiki nodes of unsupported object types", async () => {
    const http = makeHttp([
      ["/wiki/v2/spaces/get_node", ok({ node: { obj_token: "sht1", obj_type: "sheet" } })],
    ])
    await expect(
      fetchLarkDocAsRawSource(WIKI_URL, {
        credentialContext: {
          localAuthorization: jest.requireActual("@/lib/execution/acting-authority")
            .LOCAL_PERSON_RUN,
        },
        adapterId: ADAPTER,
        httpImpl: http,
      })
    ).rejects.toMatchObject({ code: "larkUnsupportedType", params: { type: "sheet" } })
  })

  it("refreshes the user token once on invalidation and retries", async () => {
    let calls = 0
    const http = jest.fn(async (req: TauriHttpRequest) => {
      if (req.url.includes("/raw_content")) {
        calls++
        if (calls === 1) return larkFail(401, 99991677)
        return ok({ content: "after refresh" })
      }
      return ok({ document: { title: "T" } })
    })
    refreshUserTokenMock.mockResolvedValue("user-token-2")
    mockHostUserToken
      .mockResolvedValueOnce("user-token") // presence check
      .mockResolvedValueOnce("user-token") // first attempt
      .mockResolvedValue("user-token-2") // after refresh
    const doc = await fetchLarkDocAsRawSource(DOCX_URL, {
      credentialContext: {
        localAuthorization: jest.requireActual("@/lib/execution/acting-authority").LOCAL_PERSON_RUN,
      },
      adapterId: ADAPTER,
      httpImpl: http,
    })
    expect(doc.text).toBe("after refresh")
    expect(refreshUserTokenMock).toHaveBeenCalledTimes(1)
  })

  it("requires the connected user's authorization for document fetch", async () => {
    mockHostUserToken.mockResolvedValue(null)
    const http = makeHttp([])
    await expectCode(
      fetchLarkDocAsRawSource(DOCX_URL, {
        credentialContext: {
          localAuthorization: jest.requireActual("@/lib/execution/acting-authority")
            .LOCAL_PERSON_RUN,
        },
        adapterId: ADAPTER,
        httpImpl: http,
      }),
      "larkNotAuthorized"
    )
    expect(getTenantAccessTokenMock).not.toHaveBeenCalled()
    expect(http).not.toHaveBeenCalled()
  })

  it("refuses a failed user refresh without trying the tenant token", async () => {
    refreshUserTokenMock.mockRejectedValue(
      new Error("Lark user token refresh: no refresh token stored")
    )
    const http = jest.fn(async (_request: TauriHttpRequest) => larkFail(401, 99991677))
    await expectCode(
      fetchLarkDocAsRawSource(DOCX_URL, {
        credentialContext: {
          localAuthorization: jest.requireActual("@/lib/execution/acting-authority")
            .LOCAL_PERSON_RUN,
        },
        adapterId: ADAPTER,
        httpImpl: http,
      }),
      "larkNotAuthorized"
    )
    expect(getTenantAccessTokenMock).not.toHaveBeenCalled()
    expect(
      http.mock.calls.every(([request]) => request.headers?.Authorization === "Bearer user-token")
    ).toBe(true)
  })

  it.each([
    [403, 1254302, "larkNoPermission"],
    [404, 1254005, "larkNotFound"],
    [429, 99991400, "larkRateLimited"],
    [500, 500100, "larkNetwork"],
  ])("maps HTTP %s / code %s to %s", async (status, code, expected) => {
    const http = makeHttp([["/", larkFail(status as number, code as number)]])
    await expectCode(
      fetchLarkDocAsRawSource(DOCX_URL, {
        credentialContext: {
          localAuthorization: jest.requireActual("@/lib/execution/acting-authority")
            .LOCAL_PERSON_RUN,
        },
        adapterId: ADAPTER,
        httpImpl: http,
      }),
      expected as string
    )
  })

  it("throws larkBrowserUnsupported outside Tauri without touching the network", async () => {
    isTauriMock.mockReturnValue(false)
    await expectCode(
      fetchLarkDocAsRawSource(DOCX_URL, {
        credentialContext: {
          localAuthorization: jest.requireActual("@/lib/execution/acting-authority")
            .LOCAL_PERSON_RUN,
        },
        adapterId: ADAPTER,
      }),
      "larkBrowserUnsupported"
    )
    expect(getAdapterInstanceMock).not.toHaveBeenCalled()
  })

  it("throws larkNoAccount for missing or disabled adapters", async () => {
    getAdapterInstanceMock.mockResolvedValue(undefined)
    await expectCode(
      fetchLarkDocAsRawSource(DOCX_URL, {
        credentialContext: {
          localAuthorization: jest.requireActual("@/lib/execution/acting-authority")
            .LOCAL_PERSON_RUN,
        },
        adapterId: ADAPTER,
        httpImpl: makeHttp([]),
      }),
      "larkNoAccount"
    )
    getAdapterInstanceMock.mockResolvedValue({ id: ADAPTER, type: "lark", enabled: false })
    await expectCode(
      fetchLarkDocAsRawSource(DOCX_URL, {
        credentialContext: {
          localAuthorization: jest.requireActual("@/lib/execution/acting-authority")
            .LOCAL_PERSON_RUN,
        },
        adapterId: ADAPTER,
        httpImpl: makeHttp([]),
      }),
      "larkNoAccount"
    )
  })

  it("throws larkNotAuthorized when app credentials are missing", async () => {
    keyringGetMock.mockResolvedValue(null)
    await expectCode(
      fetchLarkDocAsRawSource(DOCX_URL, {
        credentialContext: {
          localAuthorization: jest.requireActual("@/lib/execution/acting-authority")
            .LOCAL_PERSON_RUN,
        },
        adapterId: ADAPTER,
        httpImpl: makeHttp([]),
      }),
      "larkNotAuthorized"
    )
  })

  it("throws larkEmptyDoc for a blank body", async () => {
    const http = makeHttp([
      ["/raw_content", ok({ content: "   " })],
      ["/documents/doxcn", ok({ document: { title: "T" } })],
    ])
    await expectCode(
      fetchLarkDocAsRawSource(DOCX_URL, {
        credentialContext: {
          localAuthorization: jest.requireActual("@/lib/execution/acting-authority")
            .LOCAL_PERSON_RUN,
        },
        adapterId: ADAPTER,
        httpImpl: http,
      }),
      "larkEmptyDoc"
    )
  })
})

describe("fetchLarkDocAsRawSource — api channel edge branches", () => {
  it("maps a non-JSON error body to larkNetwork with the HTTP status", async () => {
    const http = makeHttp([["/", { status: 502, headers: {}, body: "<html>bad gateway</html>" }]])
    await expectCode(
      fetchLarkDocAsRawSource(DOCX_URL, {
        credentialContext: {
          localAuthorization: jest.requireActual("@/lib/execution/acting-authority")
            .LOCAL_PERSON_RUN,
        },
        adapterId: ADAPTER,
        httpImpl: http,
      }),
      "larkNetwork"
    )
  })

  it("fetches legacy /docs/ documents via the doc v2 raw_content endpoint", async () => {
    const urls: string[] = []
    const http = jest.fn(async (req: TauriHttpRequest) => {
      urls.push(req.url)
      return ok({ content: "legacy body" })
    })
    const doc = await fetchLarkDocAsRawSource("https://acme.feishu.cn/docs/doccnLegacyToken12345", {
      credentialContext: {
        localAuthorization: jest.requireActual("@/lib/execution/acting-authority").LOCAL_PERSON_RUN,
      },
      adapterId: ADAPTER,
      httpImpl: http,
    })
    expect(urls[0]).toContain("/open-apis/doc/v2/doccnLegacyToken12345/raw_content")
    expect(doc).toMatchObject({
      objType: "doc",
      text: "legacy body",
      title: "doccnLegacyToken12345",
    })
  })

  it("maps a persistent 401 on the tenant path to larkNotAuthorized", async () => {
    mockHostUserToken.mockResolvedValue(null)
    const http = makeHttp([["/", larkFail(401, 99991663)]])
    await expectCode(
      fetchLarkDocAsRawSource(DOCX_URL, {
        credentialContext: {
          localAuthorization: jest.requireActual("@/lib/execution/acting-authority")
            .LOCAL_PERSON_RUN,
        },
        adapterId: ADAPTER,
        httpImpl: http,
      }),
      "larkNotAuthorized"
    )
  })

  it("rejects wiki nodes lacking an obj_token", async () => {
    const http = makeHttp([["/wiki/v2/spaces/get_node", ok({ node: {} })]])
    await expect(
      fetchLarkDocAsRawSource(WIKI_URL, {
        credentialContext: {
          localAuthorization: jest.requireActual("@/lib/execution/acting-authority")
            .LOCAL_PERSON_RUN,
        },
        adapterId: ADAPTER,
        httpImpl: http,
      })
    ).rejects.toMatchObject({ code: "larkUnsupportedType", params: { type: "unknown" } })
  })
})

describe("fetchLarkDocAsRawSource — cli channel", () => {
  it("resolves the default exec via dynamic import when none is injected", async () => {
    jest
      .requireMock("@/lib/auth-providers/feishu/cli/exec-lark-cli")
      .execLarkCli.mockResolvedValue({
        status: "ok",
        adapterId: ADAPTER,
        data: "cli markdown body",
      })
    jest.doMock("@/lib/auth-providers/feishu/cli/exec-lark-cli", () => ({
      execLarkCli: jest.fn(async () => ({
        status: "ok",
        adapterId: ADAPTER,
        data: "cli markdown body",
      })),
    }))
    try {
      const doc = await fetchLarkDocAsRawSource(DOCX_URL, {
        credentialContext: {
          localAuthorization: jest.requireActual("@/lib/execution/acting-authority")
            .LOCAL_PERSON_RUN,
        },
        adapterId: ADAPTER,
        channel: "cli",
      })
      expect(doc).toMatchObject({ text: "cli markdown body", channel: "cli" })
    } finally {
      jest.dontMock("@/lib/auth-providers/feishu/cli/exec-lark-cli")
    }
  })

  it("falls back to the doc token as title when neither node nor meta has one", async () => {
    const http = makeHttp([
      [
        "/wiki/v2/spaces/get_node",
        ok({ node: { obj_token: "doxcnResolvedToken123456", obj_type: "docx" } }),
      ],
      ["/raw_content", ok({ content: "body" })],
      ["/documents/doxcn", ok({ document: {} })],
    ])
    const doc = await fetchLarkDocAsRawSource(WIKI_URL, {
      credentialContext: {
        localAuthorization: jest.requireActual("@/lib/execution/acting-authority").LOCAL_PERSON_RUN,
      },
      adapterId: ADAPTER,
      httpImpl: http,
    })
    expect(doc.title).toBe("doxcnResolvedToken123456")
    expect(http).toHaveBeenCalledTimes(3)
  })

  it("uses the body snippet when the error payload is JSON without msg", async () => {
    const http = makeHttp([
      ["/", { status: 200, headers: {}, body: JSON.stringify({ code: 999 }) }],
    ])
    await expectCode(
      fetchLarkDocAsRawSource(DOCX_URL, {
        credentialContext: {
          localAuthorization: jest.requireActual("@/lib/execution/acting-authority")
            .LOCAL_PERSON_RUN,
        },
        adapterId: ADAPTER,
        httpImpl: http,
      }),
      "larkNetwork"
    )
  })

  it.each([
    [404, 555001, "larkNotFound"],
    [429, 555002, "larkRateLimited"],
  ])("maps bare HTTP %s with unknown code to %s", async (status, code, expected) => {
    const http = makeHttp([["/", larkFail(status as number, code as number)]])
    await expectCode(
      fetchLarkDocAsRawSource(DOCX_URL, {
        credentialContext: {
          localAuthorization: jest.requireActual("@/lib/execution/acting-authority")
            .LOCAL_PERSON_RUN,
        },
        adapterId: ADAPTER,
        httpImpl: http,
      }),
      expected as string
    )
  })

  it("maps business not-found codes even on HTTP 200", async () => {
    const http = makeHttp([["/", larkFail(200, 1254005)]])
    await expectCode(
      fetchLarkDocAsRawSource(DOCX_URL, {
        credentialContext: {
          localAuthorization: jest.requireActual("@/lib/execution/acting-authority")
            .LOCAL_PERSON_RUN,
        },
        adapterId: ADAPTER,
        httpImpl: http,
      }),
      "larkNotFound"
    )
  })

  it("handles an empty error body", async () => {
    const http = makeHttp([["/", { status: 500, headers: {}, body: "" }]])
    await expectCode(
      fetchLarkDocAsRawSource(DOCX_URL, {
        credentialContext: {
          localAuthorization: jest.requireActual("@/lib/execution/acting-authority")
            .LOCAL_PERSON_RUN,
        },
        adapterId: ADAPTER,
        httpImpl: http,
      }),
      "larkNetwork"
    )
  })

  it("marks the wiki token on cli-channel wiki fetches", async () => {
    const exec = jest.fn(async () => ({
      status: "ok" as const,
      adapterId: ADAPTER,
      data: { markdown: "wiki md", document: { title: "Nested title" } },
    }))
    const doc = await fetchLarkDocAsRawSource(WIKI_URL, {
      credentialContext: {
        localAuthorization: jest.requireActual("@/lib/execution/acting-authority").LOCAL_PERSON_RUN,
      },
      adapterId: ADAPTER,
      channel: "cli",
      execImpl: exec,
    })
    expect(doc.wikiToken).toBe("wikcnAbCdEfGh123456789")
    expect(doc.title).toBe("Nested title")
  })

  it("maps a bare 403 with an unknown business code to larkNoPermission", async () => {
    const http = makeHttp([["/", larkFail(403, 555555)]])
    await expect(
      fetchLarkDocAsRawSource(DOCX_URL, {
        credentialContext: {
          localAuthorization: jest.requireActual("@/lib/execution/acting-authority")
            .LOCAL_PERSON_RUN,
        },
        adapterId: ADAPTER,
        httpImpl: http,
      })
    ).rejects.toMatchObject({ code: "larkNoPermission", params: { account: "Acme Lark" } })
  })

  it("maps a throwing exec (stubbed child_process) to larkCliUnavailable", async () => {
    const exec = jest.fn(async () => {
      throw new Error("execFile is not a function")
    })
    await expectCode(
      fetchLarkDocAsRawSource(DOCX_URL, {
        credentialContext: {
          localAuthorization: jest.requireActual("@/lib/execution/acting-authority")
            .LOCAL_PERSON_RUN,
        },
        adapterId: ADAPTER,
        channel: "cli",
        execImpl: exec,
      }),
      "larkCliUnavailable"
    )
  })

  it("maps auth_unavailable to larkCliUnavailable", async () => {
    const exec = jest.fn(async () => ({
      status: "error" as const,
      reason: "auth_unavailable",
      message: "no adapter",
    }))
    await expectCode(
      fetchLarkDocAsRawSource(DOCX_URL, {
        credentialContext: {
          localAuthorization: jest.requireActual("@/lib/execution/acting-authority")
            .LOCAL_PERSON_RUN,
        },
        adapterId: ADAPTER,
        channel: "cli",
        execImpl: exec,
      }),
      "larkCliUnavailable"
    )
  })

  it("passes adapterId and doc token to lark-cli and normalizes the payload", async () => {
    const exec = jest.fn(async () => ({
      status: "ok" as const,
      adapterId: ADAPTER,
      data: { data: { markdown: "# Title\n\nBody", title: "Doc via CLI" } },
    }))
    const doc = await fetchLarkDocAsRawSource(DOCX_URL, {
      credentialContext: {
        localAuthorization: jest.requireActual("@/lib/execution/acting-authority").LOCAL_PERSON_RUN,
      },
      adapterId: ADAPTER,
      channel: "cli",
      execImpl: exec,
    })
    expect(exec).toHaveBeenCalledWith(
      expect.objectContaining({
        adapterId: ADAPTER,
        args: ["docs", "+fetch", "--doc", "doxcnAbCdEfGh1234567890", "--doc-format", "markdown"],
      })
    )
    expect(doc).toMatchObject({ text: "# Title\n\nBody", title: "Doc via CLI", channel: "cli" })
  })

  it("maps binary_not_found to larkCliUnavailable", async () => {
    const exec = jest.fn(async () => ({
      status: "error" as const,
      reason: "binary_not_found",
      message: "not installed",
    }))
    await expectCode(
      fetchLarkDocAsRawSource(DOCX_URL, {
        credentialContext: {
          localAuthorization: jest.requireActual("@/lib/execution/acting-authority")
            .LOCAL_PERSON_RUN,
        },
        adapterId: ADAPTER,
        channel: "cli",
        execImpl: exec,
      }),
      "larkCliUnavailable"
    )
  })

  it("maps other cli failures to larkNetwork", async () => {
    const exec = jest.fn(async () => ({
      status: "error" as const,
      reason: "non_zero_exit",
      message: "exit 1",
    }))
    await expectCode(
      fetchLarkDocAsRawSource(DOCX_URL, {
        credentialContext: {
          localAuthorization: jest.requireActual("@/lib/execution/acting-authority")
            .LOCAL_PERSON_RUN,
        },
        adapterId: ADAPTER,
        channel: "cli",
        execImpl: exec,
      }),
      "larkNetwork"
    )
  })

  it("throws larkEmptyDoc when the cli payload has no text", async () => {
    const exec = jest.fn(async () => ({ status: "ok" as const, adapterId: ADAPTER, data: "" }))
    await expectCode(
      fetchLarkDocAsRawSource(DOCX_URL, {
        credentialContext: {
          localAuthorization: jest.requireActual("@/lib/execution/acting-authority")
            .LOCAL_PERSON_RUN,
        },
        adapterId: ADAPTER,
        channel: "cli",
        execImpl: exec,
      }),
      "larkEmptyDoc"
    )
  })
})

describe("normalizeCliPayload", () => {
  it("extracts document content from the CLI JSON envelope", () => {
    expect(
      normalizeCliPayload({
        ok: true,
        data: {
          document: {
            document_id: "doc",
            title: "Nested title",
            content: "# Body",
          },
        },
      })
    ).toEqual({ text: "# Body", title: "Nested title" })
    expect(normalizeCliPayload({ document: { content: "Body", title: "Title" } })).toEqual({
      text: "Body",
      title: "Title",
    })
  })

  it("does not turn empty document envelopes or unknown objects into source text", () => {
    expect(normalizeCliPayload({ data: { document: { content: "", revision_id: 3 } } })).toEqual({
      text: "",
      title: "",
    })
    expect(normalizeCliPayload({ document: null })).toEqual({ text: "", title: "" })
  })

  it("passes raw strings through", () => {
    expect(normalizeCliPayload("plain md")).toEqual({ text: "plain md", title: "" })
  })
  it("reads nested content fields", () => {
    expect(normalizeCliPayload({ content: "c", title: "t" })).toEqual({ text: "c", title: "t" })
    expect(normalizeCliPayload({ data: { text: "x" } })).toEqual({ text: "x", title: "" })
  })
  it("ignores unknown objects and handles null", () => {
    expect(normalizeCliPayload({ foo: 1 }).text).toBe("")
    expect(normalizeCliPayload(null)).toEqual({ text: "", title: "" })
  })
})

describe("mapLarkError", () => {
  it("keeps LarkIngestError instances", () => {
    const e = new LarkIngestError("larkNotFound")
    expect(mapLarkError(e)).toBe(e)
  })
  it("maps business forbidden codes regardless of HTTP status", () => {
    const code = [...LARK_FORBIDDEN_CODES][0]
    const e = new LarkApiError({ status: 200, code, message: "no" })
    expect(mapLarkError(e, "Acme").code).toBe("larkNoPermission")
  })
  it("maps 401 to larkNotAuthorized and plain errors to larkNetwork", () => {
    expect(mapLarkError(new LarkApiError({ status: 401, code: null, message: "x" })).code).toBe(
      "larkNotAuthorized"
    )
    expect(mapLarkError(new Error("offline")).code).toBe("larkNetwork")
    expect(mapLarkError("weird").code).toBe("larkNetwork")
  })
})

it("reports CLI output truncation without creating a partial source", async () => {
  const exec = async () => ({
    status: "error" as const,
    reason: "output_truncated",
    message: "Output exceeded limit",
  })
  await expect(
    fetchLarkDocAsRawSource(DOCX_URL, {
      credentialContext: {
        localAuthorization: jest.requireActual("@/lib/execution/acting-authority").LOCAL_PERSON_RUN,
      },
      adapterId: ADAPTER,
      channel: "cli",
      execImpl: exec,
    })
  ).rejects.toMatchObject({ code: "larkOutputTruncated" })
})

it.each(["# Partial Markdown", '{"document":{"content":"partial'])(
  "rejects real executor truncation before ingestion: %s",
  async (stdout) => {
    const { execLarkCli, __setLarkCliBinaryForTests } =
      await import("@/lib/auth-providers/feishu/cli/exec-lark-cli")
    const { __setLarkCliProcessRunnerForTests } =
      await import("@/lib/auth-providers/feishu/cli/process")
    const run = jest.fn(async () => ({ stdout, stderr: "", exitCode: 0, truncated: true }))
    __setLarkCliBinaryForTests("/fake/lark-cli")
    __setLarkCliProcessRunnerForTests(run)
    try {
      await expect(
        fetchLarkDocAsRawSource(DOCX_URL, {
          credentialContext: {
            localAuthorization: jest.requireActual("@/lib/execution/acting-authority")
              .LOCAL_PERSON_RUN,
          },
          adapterId: ADAPTER,
          channel: "cli",
          execImpl: (input) =>
            execLarkCli({
              ...input,
              __authOverride: {
                ok: true,
                adapterId: ADAPTER,
                identity: "user",
                env: {},
              },
            }),
        })
      ).rejects.toMatchObject({ code: "larkOutputTruncated" })
      expect(run).toHaveBeenCalledTimes(1)
    } finally {
      __setLarkCliProcessRunnerForTests(null)
      __setLarkCliBinaryForTests(null)
    }
  }
)

it.each(["api", "cli"] as const)(
  "refuses agent twin ingest through %s without local admission",
  async (channel) => {
    const execImpl = jest.fn()
    const httpImpl = jest.fn()
    await expect(
      fetchLarkDocAsRawSource(DOCX_URL, { adapterId: ADAPTER, channel, execImpl, httpImpl })
    ).rejects.toMatchObject({ code: "larkNotAuthorized" })
    expect(execImpl).not.toHaveBeenCalled()
    expect(httpImpl).not.toHaveBeenCalled()
  }
)

describe("per-person authorization", () => {
  const LOCAL = {
    localAuthorization: jest.requireActual("@/lib/execution/acting-authority").LOCAL_PERSON_RUN,
  }
  const docHttp = () =>
    makeHttp([
      ["/raw_content", ok({ content: "Person body" })],
      ["/documents/", ok({ document: { title: "Person doc" } })],
    ])

  it.each(["api", "cli"] as const)(
    "refuses %s reads when the acting person never authorized the adapter",
    async (channel) => {
      jest.mocked(larkAuthorizedPerson).mockResolvedValueOnce(undefined)
      const execImpl = jest.fn()
      const httpImpl = docHttp()
      await expectCode(
        fetchLarkDocAsRawSource(DOCX_URL, {
          adapterId: ADAPTER,
          credentialContext: LOCAL,
          channel,
          execImpl,
          httpImpl,
        }),
        "larkNotAuthorized"
      )
      expect(larkAuthorizedPerson).toHaveBeenCalledWith(ADAPTER, OWNER_KEY)
      expect(resolveLarkConnection).not.toHaveBeenCalled()
      expect(execImpl).not.toHaveBeenCalled()
      expect(httpImpl).not.toHaveBeenCalled()
    }
  )

  it("refuses when the run acts as nobody who can hold an authorization here", async () => {
    jest.mocked(larkActingKey).mockResolvedValueOnce(undefined)
    const httpImpl = docHttp()
    await expectCode(
      fetchLarkDocAsRawSource(DOCX_URL, { adapterId: ADAPTER, credentialContext: LOCAL, httpImpl }),
      "larkNotAuthorized"
    )
    expect(larkAuthorizedPerson).not.toHaveBeenCalled()
    expect(httpImpl).not.toHaveBeenCalled()
  })

  it("does not admit the Host owner through another person's authorization", async () => {
    const httpImpl = docHttp()
    await expectCode(
      fetchLarkDocAsRawSource(DOCX_URL, {
        adapterId: ADAPTER,
        principal: MEMBER_KEY,
        credentialContext: LOCAL,
        httpImpl,
      }),
      "larkNotAuthorized"
    )
    expect(larkActingKey).not.toHaveBeenCalled()
    expect(httpImpl).not.toHaveBeenCalled()
  })

  it("passes an explicit principal on to the api channel's harness", async () => {
    const httpImpl = docHttp()
    await expect(
      fetchLarkDocAsRawSource(DOCX_URL, {
        adapterId: ADAPTER,
        principal: OWNER_KEY,
        credentialContext: LOCAL,
        httpImpl,
      })
    ).resolves.toMatchObject({
      text: "Person body",
      accountBinding: { accountId: "host-ref", authorizationEpoch: "1" },
    })
    expect(larkActingKey).not.toHaveBeenCalled()
    expect(resolveLarkConnection).toHaveBeenCalledWith(ADAPTER, OWNER_KEY, LOCAL)
    expect(connectorsLarkUserAuth).toHaveBeenCalledWith(
      expect.objectContaining({ action: "snapshot", adapterId: ADAPTER, principal: OWNER_KEY })
    )
  })

  it("resolves the acting person's connection before and after a cli read", async () => {
    const execImpl = jest.fn(async () => ({
      status: "ok" as const,
      adapterId: ADAPTER,
      data: "cli body",
    }))
    await expect(
      fetchLarkDocAsRawSource(DOCX_URL, {
        adapterId: ADAPTER,
        credentialContext: LOCAL,
        channel: "cli",
        execImpl,
      })
    ).resolves.toMatchObject({ text: "cli body", channel: "cli" })
    expect(resolveLarkConnection).toHaveBeenCalledTimes(2)
    for (const call of jest.mocked(resolveLarkConnection).mock.calls)
      expect(call).toEqual([ADAPTER, OWNER_KEY, LOCAL])
  })
})

// Reset the isolated module graph only after the tests that share the original Host symbol.
it("maps a failing dynamic import to larkCliUnavailable", async () => {
  await jest.isolateModulesAsync(async () => {
    jest.resetModules()
    jest.doMock("@/lib/auth-providers/feishu/cli/exec-lark-cli", () => {
      throw new Error("module unavailable in this bundle")
    })
    try {
      const { fetchLarkDocAsRawSource: fetchDoc } = await import("./lark-doc-fetcher")
      await expectCode(
        fetchDoc(DOCX_URL, {
          adapterId: ADAPTER,
          channel: "cli",
          credentialContext: {
            localAuthorization: jest.requireActual("@/lib/execution/acting-authority")
              .LOCAL_PERSON_RUN,
          },
        }),
        "larkCliUnavailable"
      )
    } finally {
      jest.dontMock("@/lib/auth-providers/feishu/cli/exec-lark-cli")
    }
  })
})
