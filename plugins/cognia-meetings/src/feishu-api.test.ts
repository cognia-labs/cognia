import { feishuApiOrigin, FeishuMeetingClient, normalizeFeishuEventItem } from "./feishu-api"
import { MeetingError } from "./types"

describe("FeishuMeetingClient", () => {
  it("maps known Feishu/Lark issuers and rejects untrusted issuers", () => {
    expect(feishuApiOrigin("https://accounts.feishu.cn")).toBe("https://open.feishu.cn")
    expect(feishuApiOrigin("https://accounts.larksuite.com/")).toBe("https://open.larksuite.com")
    expect(() => feishuApiOrigin("https://evil.example")).toThrow(MeetingError)
  })

  it("parses join responses, preserves 19-digit Snowflake IDs as strings, and detects gray-release 20017", async () => {
    const req = jest
      .fn()
      .mockResolvedValueOnce({
        status: 200,
        headers: { "x-tt-logid": "log-1" },
        data: {
          code: 0,
          data: {
            meeting: { id: "7453201511283036672", meeting_no: "123456789", topic: "Weekly Sync" },
          },
        },
      })
      .mockResolvedValueOnce({
        status: 200,
        headers: { "x-tt-logid": "log-2" },
        data: { code: 20017, msg: "ErrNotInGray" },
      })

    const client = new FeishuMeetingClient(req, "https://accounts.feishu.cn")
    const joined = await client.joinBot({ meetingNumber: "123456789", password: "1234" })
    expect(joined).toEqual({
      status: "joined",
      meetingId: "7453201511283036672",
      meetingNumber: "123456789",
      topic: "Weekly Sync",
      providerRequestId: "log-1",
    })

    await expect(client.joinBot({ meetingNumber: "123456789" })).rejects.toMatchObject({
      code: "tenant-not-enabled",
      providerCode: 20017,
    })
  })

  it("handles all four has_more / page_token combinations and 429 Retry-After cleanly", async () => {
    const req = jest
      .fn()
      .mockResolvedValueOnce({
        status: 200,
        headers: {},
        data: {
          code: 0,
          data: {
            has_more: true,
            page_token: "tok_2",
            items: [
              {
                event_id: "ev_1",
                event_type: "transcript_received",
                payload: {
                  speaker: { open_id: "ou_alice", name: "Alice" },
                  text: "Ship it",
                  start_time_ms: 1700000001000,
                },
              },
            ],
          },
        },
      })
      .mockResolvedValueOnce({
        status: 200,
        headers: {},
        data: { code: 0, data: { has_more: false, page_token: "tok_inc", items: [] } },
      })
      .mockResolvedValueOnce({
        status: 200,
        headers: {},
        data: { code: 0, data: { has_more: true, page_token: "", items: [] } },
      })
      .mockResolvedValueOnce({
        status: 429,
        headers: { "retry-after": "7" },
        data: { code: 99991400, msg: "rate limited" },
      })

    const client = new FeishuMeetingClient(req, "https://accounts.feishu.cn", undefined, () => 1000)

    const p1 = await client.fetchEvents({ meetingId: "7453201511283036672" })
    expect(p1.hasMore).toBe(true)
    expect(p1.nextCursor).toBe("tok_2")
    expect(p1.incompleteProtocol).toBe(false)
    expect(p1.items[0]).toMatchObject({
      providerEventId: "ev_1",
      speakerId: "ou_alice",
      displayName: "Alice",
      text: "Ship it",
      finality: "unknown",
    })

    const p2 = await client.fetchEvents({ meetingId: "7453201511283036672", pageToken: "tok_2" })
    expect(p2.hasMore).toBe(false)
    expect(p2.nextCursor).toBe("tok_inc")

    const p3 = await client.fetchEvents({ meetingId: "7453201511283036672", pageToken: "tok_inc" })
    expect(p3.hasMore).toBe(false)
    expect(p3.incompleteProtocol).toBe(true)

    await expect(client.fetchEvents({ meetingId: "7453201511283036672" })).rejects.toMatchObject({
      code: "rate-limited",
      retryAfterMs: 7000,
    })
  })

  it("extracts shared document hints and meeting-ended evidence without inventing finality", () => {
    const share = normalizeFeishuEventItem({
      event_id: "ev_doc",
      event_type: "share_screen_started",
      payload: {
        share_content: {
          share_id: "sh_42",
          url: "https://acme.feishu.cn/docx/abc",
          title: "Q4 Plan",
        },
      },
    })
    expect(share?.sharedDoc).toEqual({
      shareId: "sh_42",
      url: "https://acme.feishu.cn/docx/abc",
      title: "Q4 Plan",
      sharedBy: undefined,
    })

    const ended = normalizeFeishuEventItem({
      event_id: "ev_end",
      event_type: "vc.meeting.meeting_ended_v1",
      payload: {},
    })
    expect(ended?.meetingEnded).toBe(true)
    expect(ended?.finality).toBe("unknown")
  })

  it("enforces bounded per-request timeouts (P1-7) and classifies waiting-room vs rejection errors (P0-3)", async () => {
    let observedSignal: AbortSignal | undefined
    const hangingReq = jest.fn((_url: string, init?: { signal?: AbortSignal }) => {
      observedSignal = init?.signal
      return new Promise<never>(() => {})
    })
    const fastTimeoutClient = new FeishuMeetingClient(
      hangingReq as unknown as ConstructorParameters<typeof FeishuMeetingClient>[0],
      "https://accounts.feishu.cn",
      undefined,
      () => 1000,
      { requestTimeoutMs: 25, joinTimeoutMs: 25 }
    )
    await expect(
      fastTimeoutClient.fetchEvents({ meetingId: "7453201511283036672" })
    ).rejects.toMatchObject({ code: "host-unavailable" })
    expect(observedSignal?.aborted).toBe(true)

    const statusReq = jest
      .fn()
      .mockResolvedValueOnce({
        status: 200,
        headers: {},
        data: { code: 121015, msg: "bot is in waiting room" },
      })
      .mockResolvedValueOnce({
        status: 200,
        headers: {},
        data: { code: 121016, msg: "host rejected admission" },
      })
      .mockResolvedValueOnce({
        status: 403,
        headers: {},
        data: { code: 99991672, msg: "permission denied" },
      })

    const client = new FeishuMeetingClient(statusReq, "https://accounts.feishu.cn")
    await expect(client.fetchEvents({ meetingId: "1" })).rejects.toMatchObject({
      code: "waiting-admission",
    })
    await expect(client.fetchEvents({ meetingId: "1" })).rejects.toMatchObject({
      code: "content-unavailable",
    })
    await expect(client.fetchEvents({ meetingId: "1" })).rejects.toMatchObject({
      code: "needs-grant",
    })
  })
})
