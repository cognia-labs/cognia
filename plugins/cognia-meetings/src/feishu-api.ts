import type { IntegrationProviderContext } from "@cognia/plugin-sdk/api/integration"
import {
  MeetingError,
  type MeetingPage,
  type NormalizedMeetingEventItem,
  type SegmentFinality,
} from "./types"

export type MeetingAuthenticatedRequest = IntegrationProviderContext["authenticatedRequest"]

export const DEFAULT_REQUEST_TIMEOUT_MS = 10_000
export const JOIN_REQUEST_TIMEOUT_MS = 15_000

function withTimeoutSignal(
  parentSignal: AbortSignal | undefined,
  timeoutMs: number
): {
  signal: AbortSignal
  timeoutPromise: Promise<never>
  didTimeout: () => boolean
  cleanup: () => void
} {
  const controller = new AbortController()
  let timedOut = false
  let rejectTimeout: ((err: Error) => void) | undefined

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    rejectTimeout = reject
  })
  // Prevent unhandled rejection warnings if request settles first.
  timeoutPromise.catch(() => {})

  const onParentAbort = () => {
    controller.abort(parentSignal?.reason ?? new Error("Parent signal aborted"))
  }

  if (parentSignal) {
    if (parentSignal.aborted) {
      onParentAbort()
    } else {
      parentSignal.addEventListener("abort", onParentAbort, { once: true })
    }
  }

  const timer = setTimeout(() => {
    timedOut = true
    const err = new MeetingError(
      "host-unavailable",
      `Feishu VC request timed out after ${timeoutMs}ms.`
    )
    controller.abort(err)
    rejectTimeout?.(err)
  }, timeoutMs)

  return {
    signal: controller.signal,
    timeoutPromise,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer)
      parentSignal?.removeEventListener("abort", onParentAbort)
    },
  }
}

/** Strict issuer → API origin map; refuses unknown issuers so credentials never leak elsewhere. */
export function feishuApiOrigin(issuer: string): string {
  const normalized = issuer.replace(/\/$/, "")
  const origins: Record<string, string> = {
    "https://accounts.feishu.cn": "https://open.feishu.cn",
    "https://accounts.larksuite.com": "https://open.larksuite.com",
  }
  const origin = origins[normalized]
  if (!origin) {
    throw new MeetingError("principal-mismatch", `Unsupported Feishu/Lark issuer: ${issuer}`)
  }
  return origin
}

export interface FeishuBotJoinInput {
  meetingNumber: string
  password?: string
  callId?: string
  action?: number
}

export interface FeishuBotJoinResult {
  status: "joined" | "waiting"
  meetingId?: string
  meetingNumber?: string
  topic?: string
  providerRequestId?: string
}

export interface FeishuActiveMeeting {
  meetingId: string
  meetingNumber?: string
  topic?: string
  status?: string
}

export interface FeishuBotInfo {
  appName?: string
  openId?: string
}

export interface FeishuSendTextInput {
  meetingId: string
  text: string
  uuid?: string
}

export interface FeishuSendReactionInput {
  meetingId: string
  emojiType: string
  uuid?: string
}

export interface FeishuSendTextResult {
  messageId?: string
  providerRequestId?: string
}

interface FeishuEnvelope<T = Record<string, unknown>> {
  code?: number
  msg?: string
  data?: T
  bot?: Record<string, unknown>
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function asString(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : undefined
  }
  if (typeof value === "number" && Number.isFinite(value)) return String(value)
  return undefined
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim())
    return Number.isSafeInteger(parsed) ? parsed : undefined
  }
  return undefined
}

function parseRetryAfterMs(headers: Record<string, string>): number | undefined {
  const raw = headers["retry-after"] ?? headers["Retry-After"]
  if (!raw) return undefined
  const seconds = Number(raw)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 120_000)
  const at = Date.parse(raw)
  if (Number.isFinite(at)) return Math.max(0, Math.min(at - Date.now(), 120_000))
  return undefined
}

function requestIdFromHeaders(headers: Record<string, string>): string | undefined {
  return (
    headers["x-tt-logid"] ??
    headers["X-Tt-Logid"] ??
    headers["x-request-id"] ??
    headers["X-Request-Id"]
  )
}

function classifyFeishuFailure(
  status: number,
  envelope: FeishuEnvelope<unknown> | undefined,
  headers: Record<string, string>
): MeetingError {
  const code = envelope?.code
  const msg = typeof envelope?.msg === "string" ? envelope.msg : ""
  const lowerMsg = msg.toLowerCase()
  const requestId = requestIdFromHeaders(headers)

  if (code === 20017 || lowerMsg.includes("errnotingray") || lowerMsg.includes("not in gray")) {
    return new MeetingError(
      "tenant-not-enabled",
      "Feishu VC bot attendance is not enabled in gray release for this tenant (code 20017).",
      { providerCode: code ?? status, requestId }
    )
  }

  if (
    status === 401 ||
    status === 403 ||
    code === 99991672 ||
    code === 99991663 ||
    code === 99991668 ||
    lowerMsg.includes("missing_scope") ||
    lowerMsg.includes("permission") ||
    lowerMsg.includes("forbidden")
  ) {
    return new MeetingError(
      "needs-grant",
      "Feishu app/bot lacks required VC scope or data access for this meeting.",
      { providerCode: code ?? status, requestId }
    )
  }

  if (status === 429 || code === 99991400 || code === 99991429) {
    return new MeetingError("rate-limited", "Feishu VC API rate limit exceeded.", {
      providerCode: code ?? status,
      requestId,
      retryAfterMs: parseRetryAfterMs(headers),
    })
  }

  if (
    lowerMsg.includes("page_token") ||
    lowerMsg.includes("cursor") ||
    code === 121004 ||
    code === 121005
  ) {
    return new MeetingError(
      "cursor-expired",
      "Feishu meeting event cursor expired or is invalid.",
      {
        providerCode: code ?? status,
        requestId,
      }
    )
  }

  if (
    code === 121015 ||
    lowerMsg.includes("waiting room") ||
    lowerMsg.includes("waiting_room") ||
    lowerMsg.includes("in lobby") ||
    lowerMsg.includes("waiting for admission")
  ) {
    return new MeetingError(
      "waiting-admission",
      "Bot is still waiting in the meeting lobby for host admission.",
      { providerCode: code ?? status, requestId }
    )
  }

  if (
    code === 121001 ||
    code === 121002 ||
    code === 121016 ||
    lowerMsg.includes("host rejected") ||
    lowerMsg.includes("admission denied") ||
    lowerMsg.includes("join rejected") ||
    lowerMsg.includes("join denied") ||
    lowerMsg.includes("removed from meeting") ||
    lowerMsg.includes("meeting ended") ||
    lowerMsg.includes("meeting has ended") ||
    lowerMsg.includes("meeting not found")
  ) {
    return new MeetingError(
      "content-unavailable",
      msg || "Meeting ended or host declined bot admission.",
      { providerCode: code ?? status, requestId }
    )
  }

  if (status >= 500 || status === 0) {
    return new MeetingError(
      "host-unavailable",
      `Feishu VC service error (HTTP ${status}${code !== undefined ? `, code ${code}` : ""}).`,
      { providerCode: code ?? status, requestId }
    )
  }

  return new MeetingError(
    "unknown",
    `Feishu VC request failed (HTTP ${status}${code !== undefined ? `, code ${code}` : ""}).`,
    { providerCode: code ?? status, requestId }
  )
}

function normalizeFinality(raw: unknown): SegmentFinality {
  if (raw === true || raw === "final" || raw === "FINAL") return "final"
  if (raw === false || raw === "provisional" || raw === "interim" || raw === "PARTIAL") {
    return "provisional"
  }
  return "unknown"
}

export function normalizeFeishuEventItem(rawItem: unknown): NormalizedMeetingEventItem | null {
  const item = asRecord(rawItem)
  if (!item) return null

  const eventType =
    asString(item.event_type) ?? asString(item.type) ?? asString(item.kind) ?? "unknown"

  const payload = asRecord(item.payload) ?? asRecord(item.data) ?? item
  const speakerObj = asRecord(payload.speaker) ?? asRecord(item.speaker)
  const speakerId =
    asString(speakerObj?.open_id) ??
    asString(speakerObj?.user_id) ??
    asString(speakerObj?.id) ??
    asString(payload.speaker_id) ??
    asString(item.speaker_id)
  const displayName =
    asString(speakerObj?.name) ??
    asString(speakerObj?.display_name) ??
    asString(payload.speaker_name) ??
    (typeof payload.speaker === "string" ? asString(payload.speaker) : undefined) ??
    (typeof item.speaker === "string" ? asString(item.speaker) : undefined)

  const text =
    asString(payload.text) ??
    asString(payload.content) ??
    asString(item.text) ??
    asString(item.content)

  const startTimeMs =
    asNumber(payload.start_time_ms) ??
    asNumber(item.start_time_ms) ??
    asNumber(payload.start_time) ??
    asNumber(item.start_time)
  const endTimeMs =
    asNumber(payload.end_time_ms) ??
    asNumber(item.end_time_ms) ??
    asNumber(payload.end_time) ??
    asNumber(item.end_time)
  const providerTimeMs =
    asNumber(item.event_time_ms) ??
    asNumber(item.timestamp_ms) ??
    asNumber(item.create_time) ??
    startTimeMs

  const providerEventId = asString(item.event_id) ?? asString(item.id) ?? asString(payload.event_id)
  const itemKey =
    asString(payload.segment_id) ??
    asString(payload.utterance_id) ??
    asString(item.item_id) ??
    providerEventId
  const providerRevision =
    asString(payload.revision) ?? asString(payload.version) ?? asString(item.revision)
  const finality = normalizeFinality(
    payload.is_final ?? payload.finality ?? item.is_final ?? item.finality
  )

  const shareObj =
    asRecord(payload.share_content) ?? asRecord(payload.document) ?? asRecord(item.share_content)
  const shareId = asString(shareObj?.share_id) ?? asString(payload.share_id)
  const sharedDoc = shareId
    ? {
        shareId,
        url: asString(shareObj?.url) ?? asString(payload.share_url),
        title: asString(shareObj?.title) ?? asString(payload.share_title),
        sharedBy: asString(shareObj?.owner_name) ?? displayName,
      }
    : undefined

  const lowerType = eventType.toLowerCase()
  const meetingEnded =
    lowerType.includes("meeting_ended") ||
    lowerType === "meeting.ended" ||
    lowerType === "ended" ||
    payload.meeting_status === "ended"

  return {
    providerEventId,
    itemKey,
    eventType,
    providerTimeMs,
    speakerId,
    displayName,
    text,
    startTimeMs,
    endTimeMs,
    providerRevision,
    finality,
    sharedDoc,
    meetingEnded,
    raw: item,
  }
}

export interface FeishuClientTimeouts {
  requestTimeoutMs?: number
  joinTimeoutMs?: number
}

export class FeishuMeetingClient {
  private readonly apiOrigin: string
  private readonly requestTimeoutMs: number
  private readonly joinTimeoutMs: number

  constructor(
    private readonly authenticatedRequest: MeetingAuthenticatedRequest,
    issuer: string,
    private readonly signal?: AbortSignal,
    private readonly now: () => number = Date.now,
    timeouts: FeishuClientTimeouts = {}
  ) {
    this.apiOrigin = feishuApiOrigin(issuer)
    this.requestTimeoutMs = timeouts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.joinTimeoutMs = timeouts.joinTimeoutMs ?? JOIN_REQUEST_TIMEOUT_MS
  }

  private async requestJson<T>(
    path: string,
    init: {
      method?: "GET" | "POST"
      query?: Record<string, string | undefined>
      body?: Record<string, unknown>
      timeoutMs?: number
    } = {}
  ): Promise<{ envelope: FeishuEnvelope<T>; headers: Record<string, string>; rawBytes: number }> {
    const url = new URL(`${this.apiOrigin}${path}`)
    if (init.query) {
      for (const [k, v] of Object.entries(init.query)) {
        if (v !== undefined && v !== "") url.searchParams.set(k, v)
      }
    }
    const serializedBody = init.body ? JSON.stringify(init.body) : undefined
    const timeoutMs = init.timeoutMs ?? this.requestTimeoutMs
    const guard = withTimeoutSignal(this.signal, timeoutMs)

    let response: Awaited<ReturnType<MeetingAuthenticatedRequest>>
    try {
      response = await Promise.race([
        this.authenticatedRequest<FeishuEnvelope<T> | string>(url.href, {
          method: init.method ?? "GET",
          ...(serializedBody
            ? {
                headers: { "content-type": "application/json; charset=utf-8" },
                body: serializedBody,
              }
            : {}),
          signal: guard.signal,
        }),
        guard.timeoutPromise,
      ])
    } catch (error) {
      if (error instanceof MeetingError) throw error
      if (guard.didTimeout()) {
        throw new MeetingError(
          "host-unavailable",
          `Feishu VC request timed out after ${timeoutMs}ms.`
        )
      }
      if (guard.signal.aborted) {
        throw new MeetingError("host-unavailable", "Feishu VC request was aborted.")
      }
      throw new MeetingError(
        "host-unavailable",
        error instanceof Error ? error.message : String(error)
      )
    } finally {
      guard.cleanup()
    }

    const rawText =
      typeof response.data === "string" ? response.data : JSON.stringify(response.data ?? {})
    const rawBytes = new TextEncoder().encode(rawText).byteLength
    let envelope: FeishuEnvelope<T> | undefined
    if (typeof response.data === "string") {
      try {
        envelope = JSON.parse(response.data) as FeishuEnvelope<T>
      } catch {
        envelope = undefined
      }
    } else if (response.data && typeof response.data === "object") {
      envelope = response.data as FeishuEnvelope<T>
    }

    if (
      response.status < 200 ||
      response.status >= 300 ||
      !envelope ||
      (envelope.code !== undefined && envelope.code !== 0)
    ) {
      throw classifyFeishuFailure(response.status, envelope, response.headers)
    }
    return { envelope, headers: response.headers, rawBytes }
  }

  /**
   * POST /open-apis/vc/v1/bots/join — non-idempotent bot admission request.
   * Never fabricates `joined` without provider attendance/meeting instance evidence.
   */
  async joinBot(input: FeishuBotJoinInput): Promise<FeishuBotJoinResult> {
    const body: Record<string, unknown> = {
      meeting_no: input.meetingNumber,
      ...(input.password ? { password: input.password } : {}),
      ...(input.callId ? { call_id: input.callId } : {}),
      ...(input.action !== undefined ? { action: input.action } : {}),
    }
    const { envelope, headers } = await this.requestJson<Record<string, unknown>>(
      "/open-apis/vc/v1/bots/join",
      { method: "POST", body, timeoutMs: this.joinTimeoutMs }
    )
    const data = asRecord(envelope.data) ?? {}
    const meeting = asRecord(data.meeting) ?? data
    const meetingId =
      asString(meeting.id) ?? asString(meeting.meeting_id) ?? asString(data.meeting_id)
    const statusRaw = (asString(data.status) ?? asString(meeting.status) ?? "").toLowerCase()
    const waiting =
      statusRaw.includes("wait") || statusRaw.includes("lobby") || data.in_waiting_room === true

    if (!meetingId && !waiting) {
      throw new MeetingError(
        "join-unknown",
        "Feishu join returned success without a verifiable meeting instance ID.",
        { requestId: requestIdFromHeaders(headers) }
      )
    }

    return {
      status: waiting ? "waiting" : "joined",
      meetingId,
      meetingNumber: asString(meeting.meeting_no) ?? input.meetingNumber,
      topic: asString(meeting.topic) ?? asString(meeting.meeting_topic),
      providerRequestId: requestIdFromHeaders(headers),
    }
  }

  /**
   * POST /open-apis/vc/v1/bots/leave — removes ONLY this bot instance (never ends the whole meeting).
   */
  async leaveBot(meetingId: string): Promise<{ providerRequestId?: string }> {
    const trimmed = meetingId.trim()
    if (!trimmed) {
      throw new MeetingError("invalid-target", "Feishu leave requires a verified meeting_id.")
    }
    const { headers } = await this.requestJson<Record<string, unknown>>(
      "/open-apis/vc/v1/bots/leave",
      { method: "POST", body: { meeting_id: trimmed } }
    )
    return { providerRequestId: requestIdFromHeaders(headers) }
  }

  /**
   * GET /open-apis/vc/v1/bots/events — bounded incremental pagination.
   * Implements strict 4-way has_more/page_token contract.
   */
  async fetchEvents(options: {
    meetingId: string
    pageToken?: string
    pageSize?: number
  }): Promise<MeetingPage> {
    const clampedPageSize = Math.min(Math.max(Math.round(options.pageSize ?? 100), 20), 100)
    const { envelope, headers, rawBytes } = await this.requestJson<Record<string, unknown>>(
      "/open-apis/vc/v1/bots/events",
      {
        method: "GET",
        query: {
          meeting_id: options.meetingId,
          page_size: String(clampedPageSize),
          page_token: options.pageToken,
        },
      }
    )
    const data = asRecord(envelope.data) ?? {}
    const rawItems = Array.isArray(data.items)
      ? data.items
      : Array.isArray(data.events)
        ? data.events
        : []
    const items = rawItems
      .map(normalizeFeishuEventItem)
      .filter((item): item is NormalizedMeetingEventItem => item !== null)

    const hasMore = data.has_more === true
    const nextCursor = asString(data.page_token)
    const incompleteProtocol = hasMore && !nextCursor

    return {
      items,
      nextCursor,
      hasMore: hasMore && Boolean(nextCursor),
      observedAt: this.now(),
      incompleteProtocol,
      providerRequestId: requestIdFromHeaders(headers),
      rawBytes,
    }
  }

  /**
   * GET /open-apis/vc/v1/bots/user_active — discovers meetings where BOTH the specified user
   * (`ou_...`) and this bot are currently active. Not a global bot-wide enumeration.
   */
  async listUserActive(userOpenId: string): Promise<FeishuActiveMeeting[]> {
    const trimmed = userOpenId.trim()
    if (!trimmed) {
      throw new MeetingError("invalid-target", "user_active requires a target user open_id.")
    }
    const { envelope } = await this.requestJson<Record<string, unknown>>(
      "/open-apis/vc/v1/bots/user_active",
      {
        method: "GET",
        query: {
          user_id: trimmed,
          user_id_type: "open_id",
        },
      }
    )
    const data = asRecord(envelope.data) ?? {}
    const list = Array.isArray(data.items)
      ? data.items
      : Array.isArray(data.meetings)
        ? data.meetings
        : data.meeting
          ? [data.meeting]
          : []
    const results: FeishuActiveMeeting[] = []
    for (const entry of list) {
      const obj = asRecord(entry)
      const meetingId = asString(obj?.meeting_id) ?? asString(obj?.id)
      if (!meetingId) continue
      results.push({
        meetingId,
        meetingNumber: asString(obj?.meeting_no),
        topic: asString(obj?.topic) ?? asString(obj?.meeting_topic),
        status: asString(obj?.status),
      })
    }
    return results
  }

  /**
   * POST /open-apis/vc/v1/bots/messages — gated in-meeting text send (P1 default OFF).
   */
  async sendText(input: FeishuSendTextInput): Promise<FeishuSendTextResult> {
    const body: Record<string, unknown> = {
      meeting_id: input.meetingId,
      msg_type: "text",
      text: input.text,
      ...(input.uuid ? { uuid: input.uuid } : {}),
    }
    const { envelope, headers } = await this.requestJson<Record<string, unknown>>(
      "/open-apis/vc/v1/bots/messages",
      { method: "POST", body }
    )
    const data = asRecord(envelope.data) ?? {}
    return {
      messageId: asString(data.message_id) ?? asString(data.id),
      providerRequestId: requestIdFromHeaders(headers),
    }
  }

  /**
   * POST /open-apis/vc/v1/bots/messages (msg_type="reaction") — gated in-meeting VC feedback reaction.
   */
  async sendReaction(input: FeishuSendReactionInput): Promise<FeishuSendTextResult> {
    const body: Record<string, unknown> = {
      meeting_id: input.meetingId,
      msg_type: "reaction",
      emoji_type: input.emojiType,
      ...(input.uuid ? { uuid: input.uuid } : {}),
    }
    const { envelope, headers } = await this.requestJson<Record<string, unknown>>(
      "/open-apis/vc/v1/bots/messages",
      { method: "POST", body }
    )
    const data = asRecord(envelope.data) ?? {}
    return {
      messageId: asString(data.message_id) ?? asString(data.id),
      providerRequestId: requestIdFromHeaders(headers),
    }
  }

  /**
   * GET /open-apis/bot/v3/info — best-effort probe for the bot's visible in-meeting name.
   * Gracefully returns empty metadata if the app lacks bot-info permission.
   */
  async getBotInfo(): Promise<FeishuBotInfo> {
    try {
      const { envelope } = await this.requestJson<Record<string, unknown>>(
        "/open-apis/bot/v3/info",
        {
          method: "GET",
        }
      )
      const bot = asRecord(envelope.bot) ?? asRecord(envelope.data) ?? {}
      return {
        appName: asString(bot.app_name),
        openId: asString(bot.open_id),
      }
    } catch {
      return {}
    }
  }
}
