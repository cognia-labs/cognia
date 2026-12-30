import { setupDbTestFixture } from "@/lib/db/test-fixture"
import {
  activateAccountDatabase,
  activeDatabaseName,
  clearAccountDatabaseSelection,
  getDb,
} from "@/lib/db/schema"
import { computeCacheKey } from "@/lib/connectors/attachment-fetcher"
import { enrichWechatInboundMedia } from "./inbound-media"
import { parseWechatOaXml } from "./parse"
import { setConnectorCommandInvoker } from "@/lib/connectors/tauri/commands"
import { invoke } from "@tauri-apps/api/core"

const event = (type: string) =>
  parseWechatOaXml(
    "oa",
    "self",
    `<xml><FromUserName>user</FromUserName><CreateTime>1</CreateTime><MsgType>${type}</MsgType><MediaId>media1</MediaId><MsgId>1</MsgId></xml>`
  )!
const deps = () => ({
  enabled: true,
  accessToken: jest.fn(async () => "secret"),
  apiBase: "https://api.weixin.qq.com",
  fetchAttachment: jest.fn(async () => ({ sizeBytes: 3 })) as jest.Mock,
  readAttachment: jest.fn().mockResolvedValueOnce(null).mockResolvedValue("/9j/"),
  httpRequest: jest.fn(async () => ({
    status: 200,
    headers: {},
    body: JSON.stringify({ video_url: "https://cdn.example/video.mp4" }),
  })),
})

it("resolves image MediaId through authenticated download and encrypted cache", async () => {
  const e = event("image")
  const d = deps()
  await enrichWechatInboundMedia(e, d)
  expect(d.fetchAttachment).toHaveBeenCalledWith(
    "oa",
    "wechat-oa:media:media1",
    expect.stringContaining("media_id=media1"),
    undefined
  )
  expect(e.segments[0]).toMatchObject({ dataBase64: "/9j/", mimeType: "image/jpeg" })
})

it.each(["image", "voice", "video"])(
  "keeps %s error envelopes opaque instead of inlining JSON as media",
  async (type) => {
    const e = event(type)
    const d = deps()
    d.readAttachment
      .mockReset()
      .mockResolvedValue(btoa(JSON.stringify({ errcode: 40007, errmsg: "invalid media_id" })))
    await enrichWechatInboundMedia(e, d)
    expect(e.segments[0]).not.toHaveProperty("dataBase64")
    expect(e.segments[0]).toMatchObject({ url: "wxmedia://media1" })
  }
)

it.each(["image", "voice", "video"])(
  "rejects oversized or malformed cached %s payloads",
  async (type) => {
    const e = event(type)
    const d = deps()
    d.readAttachment.mockReset().mockResolvedValue("A".repeat(32))
    await enrichWechatInboundMedia(e, { ...d, maxInlineBytes: 3 })
    expect(e.segments[0]).not.toHaveProperty("dataBase64")
    expect(e.segments[0]).toMatchObject({ url: "wxmedia://media1" })
    d.readAttachment.mockReset().mockResolvedValue("not valid base64")
    await enrichWechatInboundMedia(e, d)
    expect(e.segments[0]).not.toHaveProperty("dataBase64")
    expect(e.segments[0]).toMatchObject({ url: "wxmedia://media1" })
  }
)

it.each(["voice", "video"])(
  "resolves %s to usable bytes while retaining platform reference",
  async (type) => {
    const e = event(type)
    const d = deps()
    await enrichWechatInboundMedia(e, d)
    expect(e.segments[0]).toMatchObject({
      rawUrl: "wxmedia://media1",
      url: expect.stringMatching(/^data:/),
    })
    if (type === "video")
      expect(d.fetchAttachment).toHaveBeenCalledWith(
        "oa",
        "wechat-oa:media:media1",
        "https://cdn.example/video.mp4"
      )
  }
)

it("does not resolve credentials for cache hits", async () => {
  const e = event("voice")
  const d = deps()
  d.readAttachment.mockReset().mockResolvedValue(btoa("#!AMR\npayload"))
  await enrichWechatInboundMedia(e, d)
  expect(d.accessToken).not.toHaveBeenCalled()
  expect(d.fetchAttachment).not.toHaveBeenCalled()
})

it("rejects private video redirects and retains original marker on failures", async () => {
  const e = event("video")
  const d = deps()
  d.httpRequest.mockResolvedValue({
    status: 200,
    headers: {},
    body: JSON.stringify({ video_url: "http://127.0.0.1/private" }),
  })
  await enrichWechatInboundMedia(e, d)
  expect(d.fetchAttachment).not.toHaveBeenCalled()
  expect(e.segments[0]).toMatchObject({ url: "wxmedia://media1" })
  d.httpRequest.mockRejectedValue(new Error("offline"))
  await expect(enrichWechatInboundMedia(e, d)).resolves.toBeUndefined()
})

it("stays inert outside supported hosts and ignores text", async () => {
  const d = deps()
  await enrichWechatInboundMedia(event("image"), { ...d, enabled: false })
  await enrichWechatInboundMedia(event("text"), d)
  expect(d.accessToken).not.toHaveBeenCalled()
})

it.each([
  [500, {}],
  [200, { errcode: 40007 }],
  [200, {}],
])("keeps video markers on an invalid download response", async (status, body) => {
  const e = event("video")
  const d = deps()
  d.httpRequest.mockResolvedValue({ status, headers: {}, body: JSON.stringify(body) })
  await enrichWechatInboundMedia(e, d)
  expect(d.fetchAttachment).not.toHaveBeenCalled()
  expect(e.segments[0]).toMatchObject({ url: "wxmedia://media1" })
})

it("does not attach bytes after failed or oversized cache reads", async () => {
  const e = event("voice")
  const d = deps()
  d.readAttachment.mockReset().mockResolvedValue(null)
  await enrichWechatInboundMedia(e, d)
  expect(e.segments[0]).toMatchObject({ url: "wxmedia://media1" })
})

it("ignores missing platform references and accepts preserved raw references", async () => {
  const e = event("voice")
  const d = deps()
  e.segments = [
    { type: "voice", url: "https://example.com/v" },
    { type: "image", url: "https://example.com/i" },
  ]
  await enrichWechatInboundMedia(e, d)
  expect(d.accessToken).not.toHaveBeenCalled()
  e.segments = [{ type: "voice", url: "data:audio/amr;base64,old", rawUrl: "wxmedia://media1" }]
  await enrichWechatInboundMedia(e, d)
  expect(e.segments[0]).toMatchObject({
    rawUrl: "wxmedia://media1",
    url: "data:audio/amr;base64,/9j/",
  })
})

const restoreDb = setupDbTestFixture({ seeded: false })

it.each(["image", "voice", "video"])(
  "restores the native %s cache entry after an interrupted registration without requesting a token",
  async (type) => {
    await restoreDb()
    const e = event(type)
    const { accessToken, apiBase } = deps()
    const ref = "wechat-oa:media:media1"
    const cacheKey = await computeCacheKey(e.adapterId, ref)
    const invoker = jest.fn().mockImplementation(async (cmd) => {
      if (cmd === "connectors_attachment_read") return "/9j/"
      if (cmd === "connectors_attachment_list")
        return [
          {
            cacheScope: activeDatabaseName(),
            cacheKey,
            sizeBytes: 3,
            createdAt: 7,
            lastAccessedAt: 8,
            diskBytes: 184,
          },
        ]
      throw new Error(cmd)
    })
    const previous = setConnectorCommandInvoker(invoker)
    try {
      await enrichWechatInboundMedia(e, { accessToken, apiBase })
      expect(await getDb().connectorAttachments.get("oa:" + ref)).toMatchObject({
        cacheKey,
        sizeBytes: 3,
        fetchedAt: 7,
      })
      if (type === "image") expect(e.segments[0]).toMatchObject({ dataBase64: "/9j/" })
      else expect(e.segments[0]).toMatchObject({ url: expect.stringContaining(";base64,/9j/") })
      expect(accessToken).not.toHaveBeenCalled()
      expect(invoker.mock.calls.map(([command]) => command)).toEqual([
        "connectors_attachment_read",
        "connectors_attachment_list",
      ])
    } finally {
      setConnectorCommandInvoker(previous)
    }
  }
)

it("does not download video after the scope changes while resolving its media URL", async () => {
  await restoreDb()
  const e = event("video")
  const d = deps()
  d.httpRequest.mockImplementation(async () => {
    activateAccountDatabase("other-account")
    return {
      status: 200,
      headers: {},
      body: JSON.stringify({ video_url: "https://cdn.example/v" }),
    }
  })
  try {
    await enrichWechatInboundMedia(e, d)
    expect(d.fetchAttachment).not.toHaveBeenCalled()
    expect(e.segments[0]).toMatchObject({ url: "wxmedia://media1" })
  } finally {
    clearAccountDatabaseSelection()
  }
})

it.each(["voice", "video"])("uses the indexed cache for %s in production", async (type) => {
  await restoreDb()
  let reads = 0
  const mockInvoke = invoke as jest.Mock
  mockInvoke.mockImplementation(async (cmd: string) => {
    if (cmd === "connectors_attachment_read") return ++reads === 1 ? null : "/9j/"
    if (cmd === "connectors_attachment_fetch")
      return {
        cacheKey: "a".repeat(64),
        remoteRef: "wechat-oa:media:media1",
        sizeBytes: 3,
        createdAt: 10,
        lastAccessedAt: 11,
        cached: false,
      }
    if (cmd === "connectors_attachment_enforce_budget")
      return { deleted: [], failed: [], freedBytes: 0 }
    if (cmd === "connectors_http_request")
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({ video_url: "https://cdn.example/v" }),
      }
  })
  const e = event(type)
  await enrichWechatInboundMedia(e, {
    enabled: true,
    accessToken: async () => "token",
    apiBase: "https://api.weixin.qq.com",
  })
  expect(e.segments[0]).toMatchObject({
    url: type === "video" ? "data:video/mp4;base64,/9j/" : "data:audio/amr;base64,/9j/",
  })
  expect(await getDb().connectorAttachments.get("oa:wechat-oa:media:media1")).toMatchObject({
    sizeBytes: 3,
    cacheKey: "a".repeat(64),
  })
  mockInvoke.mockReset()
})

it("runs enrichment on headless hosts when a custom command invoker is installed (QQ-A09 sibling)", async () => {
  const e = event("image")
  const d = deps()
  const { enabled: _drop, ...headlessDeps } = d
  void _drop
  const previous = setConnectorCommandInvoker(jest.fn())
  try {
    await enrichWechatInboundMedia(e, headlessDeps)
    expect(e.segments[0]).toMatchObject({ dataBase64: "/9j/", mimeType: "image/jpeg" })
  } finally {
    setConnectorCommandInvoker(previous)
  }
})
