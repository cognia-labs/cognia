import { enrichOneBotInboundMedia, isHttpUrl, operatorHostAllowance } from "./inbound-media"
import { computeCacheKey, reconcileOrphanedAttachments } from "@/lib/connectors/attachment-fetcher"
import { setConnectorCommandInvoker } from "@/lib/connectors/tauri/commands"
import {
  activateAccountDatabase,
  activeDatabaseName,
  clearAccountDatabaseSelection,
  getDb,
} from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import type { OneBotTransport } from "./transport"
import type { NormalizedInboundEvent } from "@cognia/plugin-contract/types/connectors/event"
import type { MessageSegment } from "@cognia/plugin-contract/types/connectors/segment"

const CDN = "https://gchat.qpic.cn/gchatpic_new/1/2/0"

function event(segments: MessageSegment[]): NormalizedInboundEvent {
  return {
    platform: "onebot",
    adapterId: "ob-1",
    selfId: "10001",
    messageId: "77",
    conversationRef: { platform: "onebot", adapterId: "ob-1" },
    conversationKey: "onebot:ob-1:g1",
    sender: { id: "u1", platform: "onebot", adapterId: "ob-1", remoteUserId: "20002" },
    channel: { id: "g1", kind: "group" },
    segments,
    plainText: "",
    mentions: { selfMentioned: false, users: [] },
    timestamp: 1,
    raw: {},
  }
}

const image = (url = CDN): MessageSegment => ({ type: "image", url })

function deps(bytes: string | null = "QUJD") {
  const fetchAttachment = jest.fn().mockResolvedValue({ cacheKey: "k", remoteRef: "r" })
  const readAttachment = jest.fn().mockResolvedValueOnce(null).mockResolvedValue(bytes)
  return {
    fetchAttachment: fetchAttachment as never,
    readAttachment: readAttachment as never,
    enabled: true,
    _fetch: fetchAttachment,
    _read: readAttachment,
  }
}

describe("OneBot attachment ownership", () => {
  const restoreDb = setupDbTestFixture({ seeded: false })
  beforeEach(async () => {
    await restoreDb()
  })
  afterEach(clearAccountDatabaseSelection)

  it("recovers an unindexed cache hit without downloading or orphaning it", async () => {
    const e = event([image()])
    const ref = "onebot:gchat.qpic.cn/gchatpic_new/1/2/0"
    const key = await computeCacheKey(e.adapterId, ref)
    const commands: string[] = []
    const previous = setConnectorCommandInvoker(
      jest.fn().mockImplementation(async (cmd) => {
        commands.push(cmd)
        if (cmd === "connectors_attachment_read") return "QUJD"
        if (cmd === "connectors_attachment_list")
          return [
            {
              cacheScope: activeDatabaseName(),
              cacheKey: key,
              sizeBytes: 3,
              createdAt: 9,
              lastAccessedAt: 10,
              diskBytes: 190,
            },
          ]
        throw new Error(cmd)
      })
    )
    try {
      await enrichOneBotInboundMedia(e)
      expect(e.segments[0]).toMatchObject({ dataBase64: "QUJD" })
      expect(await getDb().connectorAttachments.get("ob-1:" + ref)).toMatchObject({
        cacheKey: key,
        sizeBytes: 3,
        fetchedAt: 9,
      })
      expect((await reconcileOrphanedAttachments()).deleted).toEqual([])
      expect(commands).toEqual([
        "connectors_attachment_read",
        "connectors_attachment_list",
        "connectors_attachment_list",
      ])
    } finally {
      setConnectorCommandInvoker(previous)
    }
  })

  it.each(["actions", "data", "fallback", "url", "failure"] as const)(
    "stops before publishing or caching media if the owner changes at %s",
    async (phase) => {
      const e = event([image("fid"), image()])
      const d = deps()
      const send = jest.fn<
        ReturnType<OneBotTransport["send"]>,
        Parameters<OneBotTransport["send"]>
      >(async ({ params: { type }, echo }) => {
        if (phase === "url" && type === "data")
          return { status: "failed", retcode: 10004, data: null, echo }
        activateAccountDatabase("next-account")
        if (phase === "failure") throw new Error("disconnected")
        if (phase === "fallback") return { status: "failed", retcode: 10004, data: null, echo }
        return {
          status: "ok",
          retcode: 0,
          data: phase === "data" ? { data: "QQ==" } : { url: CDN },
          echo,
        }
      })
      await enrichOneBotInboundMedia(e, {
        ...d,
        transport: { send },
        supportedActions: async () => {
          if (phase === "actions") activateAccountDatabase("next-account")
          return new Set(["get_file"])
        },
      })
      expect(send).toHaveBeenCalledTimes(phase === "actions" ? 0 : phase === "url" ? 2 : 1)
      expect(e.segments).toEqual([image("fid"), image()])
      expect(d._fetch).not.toHaveBeenCalled()
      expect(d._read).not.toHaveBeenCalled()
    }
  )

  it("drops inline media if the database is reactivated during verification", async () => {
    const e = event([{ type: "voice", url: "fid" }])
    const send = jest.fn().mockResolvedValue({
      status: "ok",
      retcode: 0,
      data: { data: "QQ==", sha256: "00".repeat(32) },
    })
    const digest = jest.spyOn(crypto.subtle, "digest").mockImplementationOnce(async () => {
      activateAccountDatabase("next-account")
      clearAccountDatabaseSelection()
      return new ArrayBuffer(32)
    })
    try {
      await enrichOneBotInboundMedia(e, { ...deps(), transport: { send } })
      expect(digest).toHaveBeenCalledTimes(1)
      expect(e.segments).toEqual([{ type: "voice", url: "fid" }])
    } finally {
      digest.mockRestore()
    }
  })

  it("does not publish inline bytes after a scope change during extraction", async () => {
    const e = event([
      { type: "file", name: "note.txt", url: "fid", mimeType: "text/plain", sizeBytes: 1 },
    ])
    await enrichOneBotInboundMedia(e, {
      ...deps(),
      transport: {
        send: jest.fn().mockResolvedValue({ status: "ok", retcode: 0, data: { data: "QQ==" } }),
      },
      extractDocText: async () => {
        activateAccountDatabase("next-account")
        return "old text"
      },
    })
    expect(e.segments[0]).not.toHaveProperty("dataBase64")
    expect(e.segments[0]).not.toHaveProperty("ocrText")
  })
})

describe("isHttpUrl", () => {
  it("accepts absolute http and https", () => {
    expect(isHttpUrl(CDN)).toBe(true)
    expect(isHttpUrl("http://192.168.1.9:3000/file/a.jpg")).toBe(true)
  })

  it("rejects a v12 file_id and a bare filename, which are not downloads", () => {
    expect(isHttpUrl("img-fid")).toBe(false)
    expect(isHttpUrl("ABCDEF.image")).toBe(false)
    expect(isHttpUrl(undefined)).toBe(false)
  })
})

describe("operatorHostAllowance", () => {
  it("is absent in reverse-ws mode, where no address was configured", () => {
    expect(operatorHostAllowance(undefined)).toBeUndefined()
    expect(operatorHostAllowance("not a url")).toBeUndefined()
  })

  it("accepts only the address the operator typed, port included", () => {
    const allow = operatorHostAllowance("ws://192.168.1.9:3001")!
    expect(allow("http://192.168.1.9:3001/file/a.jpg")).toBe(true)
    // Same private range, different machine — an inbound message must not be
    // able to point the app at another host on the network.
    expect(allow("http://192.168.1.50/x.png")).toBe(false)
    expect(allow("http://127.0.0.1/x.png")).toBe(false)
    expect(allow("garbage")).toBe(false)
  })

  it("does not hand the rest of the machine over with the one address", () => {
    // The common config is `ws://127.0.0.1:3001`. Matching on hostname alone
    // would let any inbound message read any other loopback service.
    const allow = operatorHostAllowance("ws://127.0.0.1:3001")!
    expect(allow("http://127.0.0.1:3001/file/a.jpg")).toBe(true)
    expect(allow("http://127.0.0.1:8080/admin/export")).toBe(false)
    expect(allow("http://127.0.0.1/x.png")).toBe(false)
  })

  it("fills in the scheme's default port on both sides", () => {
    const allow = operatorHostAllowance("ws://media.lan")!
    expect(allow("http://media.lan/a.jpg")).toBe(true)
    expect(allow("http://media.lan:80/a.jpg")).toBe(true)
    expect(allow("http://media.lan:8080/a.jpg")).toBe(false)
  })
})

describe("enrichOneBotInboundMedia", () => {
  it("resolves v12 file bytes and document names through get_file before extraction", async () => {
    const send = jest
      .fn()
      .mockResolvedValue({ status: "ok", retcode: 0, data: { data: "SGVsbG8=", name: "note.txt" } })
    const extractDocText = jest.fn().mockResolvedValue("Hello")
    const e = event([
      { type: "file", url: "fid", name: "file", mimeType: "text/plain", sizeBytes: 0 },
    ])
    await enrichOneBotInboundMedia(e, {
      ...deps(),
      transport: { send },
      supportedActions: async () => new Set(["get_file"]),
      extractDocText,
    })
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ action: "get_file", params: { file_id: "fid", type: "data" } })
    )
    expect(e.segments[0]).toMatchObject({ name: "note.txt", ocrText: "Hello", rawUrl: "fid" })
  })

  it("falls back to get_file URL and forwards required download headers", async () => {
    const send = jest
      .fn()
      .mockResolvedValueOnce({ status: "failed", retcode: 10004 })
      .mockResolvedValueOnce({
        status: "ok",
        retcode: 0,
        data: { url: CDN, headers: { Authorization: "Bearer media" } },
      })
    const d = deps()
    const e = event([image("fid")])
    e.conversationRef.self = { platform: "qq", user_id: "10001" }
    await enrichOneBotInboundMedia(e, { ...d, transport: { send } })
    expect(send.mock.calls.map(([call]) => call.self)).toEqual([
      e.conversationRef.self,
      e.conversationRef.self,
    ])
    expect(send.mock.calls[1][0].params).toEqual({ file_id: "fid", type: "url" })
    expect(d._fetch).toHaveBeenCalledWith("ob-1", "onebot:gchat.qpic.cn/gchatpic_new/1/2/0", CDN, {
      Authorization: "Bearer media",
    })
    expect(e.segments[0]).toMatchObject({ dataBase64: "QUJD", rawUrl: "fid" })
  })

  it("does not call an unsupported get_file action", async () => {
    const send = jest.fn()
    const e = event([image("fid")])
    await enrichOneBotInboundMedia(e, {
      ...deps(),
      transport: { send },
      supportedActions: async () => new Set(),
    })
    expect(send).not.toHaveBeenCalled()
    expect(e.segments[0]).toEqual(image("fid"))
  })

  it("rejects over-limit and malformed inline files independently", async () => {
    const send = jest
      .fn()
      .mockResolvedValueOnce({ status: "ok", retcode: 0, data: { data: "SGVsbG8=" } })
      .mockResolvedValueOnce({ status: "ok", retcode: 0, data: { data: "!!!!" } })
      .mockResolvedValueOnce({ status: "ok", retcode: 0, data: { data: "QQ==" } })
    const e = event([image("big"), image("bad"), image("good")])
    await enrichOneBotInboundMedia(e, { ...deps(), maxInlineBytes: 2, transport: { send } })
    expect(e.segments[0]).toEqual(image("big"))
    expect(e.segments[1]).toEqual(image("bad"))
    expect(e.segments[2]).toMatchObject({ dataBase64: "QQ==" })
  })
  it("inlines an image from QQ's CDN", async () => {
    const d = deps()
    const e = event([image()])

    await enrichOneBotInboundMedia(e, d)

    expect((e.segments[0] as { dataBase64?: string }).dataBase64).toBe("QUJD")
    expect(d._fetch).toHaveBeenCalledWith(
      "ob-1",
      "onebot:gchat.qpic.cn/gchatpic_new/1/2/0",
      CDN,
      undefined
    )
  })

  it("downloads from the implementation's own LAN file server when configured", async () => {
    // NapCat / Lagrange routinely rewrite media URLs to their own HTTP server.
    const d = deps()
    const e = event([image("http://192.168.1.9:3001/file/a.jpg")])

    await enrichOneBotInboundMedia(e, { ...d, forwardWsUrl: "ws://192.168.1.9:3001/onebot" })

    expect((e.segments[0] as { dataBase64?: string }).dataBase64).toBe("QUJD")
  })

  it("refuses a private host in reverse-ws mode, where none was configured", async () => {
    const d = deps()
    const e = event([image("http://192.168.1.9:3000/file/a.jpg")])

    await enrichOneBotInboundMedia(e, d)

    expect(d._fetch).not.toHaveBeenCalled()
    expect((e.segments[0] as { dataBase64?: string }).dataBase64).toBeUndefined()
  })

  it("refuses a private host that is not the configured one", async () => {
    const d = deps()
    const e = event([image("http://169.254.169.254/latest/meta-data/")])

    await enrichOneBotInboundMedia(e, { ...d, forwardWsUrl: "ws://192.168.1.9:3001" })

    expect(d._fetch).not.toHaveBeenCalled()
  })

  it("leaves a v12 file_id segment as its marker", async () => {
    const d = deps()
    const e = event([image("img-fid")])

    await enrichOneBotInboundMedia(e, d)

    expect(d._read).not.toHaveBeenCalled()
    expect(e.segments[0]).toMatchObject({ type: "image", url: "img-fid" })
  })

  it("makes no call for a text-only message", async () => {
    const d = deps()
    await enrichOneBotInboundMedia(event([{ type: "text", text: "hi" }]), d)
    expect(d._read).not.toHaveBeenCalled()
  })

  it("never throws when the download fails", async () => {
    const d = deps()
    d._fetch.mockRejectedValue(new Error("connection refused"))
    const e = event([image()])

    await expect(enrichOneBotInboundMedia(e, d)).resolves.toBeUndefined()
    expect((e.segments[0] as { dataBase64?: string }).dataBase64).toBeUndefined()
  })

  it("caches a voice message URL from QQ's CDN for inbound transcription", async () => {
    const d = deps()
    const voiceUrl = "https://gchat.qpic.cn/gchatpic_new/1/2/voice.silk"
    const e = event([{ type: "voice", url: voiceUrl }])

    await enrichOneBotInboundMedia(e, d)

    expect(d._fetch).toHaveBeenCalledWith(
      "ob-1",
      "onebot:gchat.qpic.cn/gchatpic_new/1/2/voice.silk",
      voiceUrl,
      undefined
    )
    expect(e.segments[0]).toMatchObject({
      type: "voice",
      dataBase64: "QUJD",
      mimeType: "audio/silk",
    })
  })

  it("is inert off-desktop, where the attachment commands do not exist", async () => {
    const d = deps()
    await enrichOneBotInboundMedia(event([image()]), { ...d, enabled: false })
    expect(d._read).not.toHaveBeenCalled()
  })

  it("distinguishes QQ NT /download attachments by fileid instead of colliding on path (QQ-A10 sibling)", async () => {
    const d1 = deps()
    const d2 = deps()
    await enrichOneBotInboundMedia(
      event([image("https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=X&rkey=1")]),
      d1
    )
    await enrichOneBotInboundMedia(
      event([image("https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=Y&rkey=2")]),
      d2
    )
    const ref1 = d1._fetch.mock.calls[0][1]
    const ref2 = d2._fetch.mock.calls[0][1]
    expect(ref1).toBe("onebot:multimedia.nt.qq.com.cn/download?appid=1407&fileid=X")
    expect(ref2).toBe("onebot:multimedia.nt.qq.com.cn/download?appid=1407&fileid=Y")
    expect(ref1).not.toBe(ref2)
  })
})
