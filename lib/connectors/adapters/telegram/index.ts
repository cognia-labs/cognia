/**
 * Telegram adapter factory — Task 35.
 *
 * Assembles parse + serialize + capability + transport into a PlatformAdapter.
 */

import type {
  PlatformAdapter,
  AdapterContext,
  AdapterHealth,
  AdapterHealthState,
  AdapterSendOptions,
  ReactionRef,
} from "@cognia/plugin-contract/types/connectors/adapter"
import type {
  OutboundRequest,
  OutboundResult,
} from "@cognia/plugin-contract/types/connectors/outbound"
import { builtInConnectorRuntimeCapabilities } from "@cognia/plugin-contract/types/connectors/runtime-capability"
import { compositeEditRoute } from "@/lib/connectors/adapters/_shared/message-route"
import {
  connectorsHttpRequest,
  connectorsMediaUpload,
  connectorsLarkCallbackRespond,
} from "@/lib/connectors/tauri/commands"
import { TELEGRAM_A2UI_CAPABILITY, TELEGRAM_CAPS } from "./capability"
import { createTelegramAlbumBuffer, type TelegramAlbumBuffer } from "./album"
import { enrichTelegramInboundMedia } from "./inbound-media"
import type {
  ConversationDeliveryTarget,
  NormalizedInboundEvent,
} from "@cognia/plugin-contract/types/connectors/event"
import type {
  RoomMember,
  RoomMemberRead,
  RoomMemberReadOptions,
} from "@cognia/plugin-contract/types/connectors/room-members"
import {
  albumGroupIdOf,
  parseTelegramUpdate,
  parseTelegramReactions,
  parseTelegramCallbackQuery,
  parseTelegramForceReplyCorrelation,
  type TelegramUpdate,
} from "./parse"
import {
  serializeOutboundAsync,
  serializeReaction,
  telegramChatIdOf,
  TelegramSerializationError,
} from "./serialize"
import { markdownV2Entities, type TelegramTextEntity } from "./markdown-v2"
import { fileUriToPath } from "@/lib/files/path-uri"
import { recordCallbackBinding } from "@/lib/connectors/adapters/_shared/a2ui-mapper"
import { TELEGRAM_ALLOWED_UPDATES } from "./allowed-updates"
import { startLongPoll } from "./transport-longpoll"
import { startWebhookTransport } from "./transport-webhook"
import {
  defaultTelegramWebhookEnvironment,
  deleteTelegramWebhook,
  getTelegramWebhookInfo,
  resolveTelegramWebhookUrlFromEnvironment,
  setTelegramWebhook,
  type TelegramWebhookEnvironment,
} from "./webhook-registration"
import { getBus } from "@/lib/connectors/bus"
import { handOver } from "@/lib/connectors/adapters/_shared/hand-over"
import { deliveredParts } from "@/lib/connectors/adapters/_shared/delivered-parts"
import { sentMessages } from "@/lib/connectors/adapters/_shared/sent-messages"
import { gateInboundEvent } from "@/lib/connectors/at-gate"
import { getAdapterInstance, updateAdapterInstance } from "@/lib/db/adapter-instances"
import { appendAudit } from "@/lib/connectors/audit"

export interface TelegramAdapterOptions {
  id: string
  displayName: string
  transport: "longpoll" | "webhook"
  /** Resolves the bot token from the keyring on each call. */
  botToken: () => Promise<string>
  /** Bot's own user id as a string (from getMe at startup). */
  selfId: string
  /** Bot's own handle without `@` (from getMe at startup). */
  selfUsername?: string
  /**
   * Host lookups behind the webhook URL (tunnel origin, deployment origin).
   * Injected so tests never touch the Tauri bridge.
   */
  webhookEnvironment?: TelegramWebhookEnvironment
  /**
   * How often the webhook transport re-checks that its registered URL is
   * still the reachable one. Default 60s — see `syncWebhookRegistration`.
   */
  _webhookRecheckMs?: number
}

const TELEGRAM_CONFIG_SCHEMA = {
  $schema: "http://json-schema.org/draft-07/schema#",
  type: "object",
  required: ["botToken"],
  properties: {
    botToken: { type: "string", title: "Bot Token" },
    // The adapter builder reads `row.transportMode` — declare the selector
    // in the schema so generic config UIs surface it (audited fix #14).
    transportMode: {
      type: "string",
      title: "Transport",
      enum: ["longpoll", "webhook"],
      default: "longpoll",
    },
    // Keyring key the Rust webhook verifier reads (axum_app.rs).
    secretToken: { type: "string", title: "Webhook Secret Token" },
  },
  additionalProperties: false,
}

const TELEGRAM_API_BASE = "https://api.telegram.org"

/** Matches `PRE_SEND_ERROR_PREFIX` in `crates/cognia-connectors/src/media_upload.rs`. */
const PRE_SEND_ERROR_PREFIX = "pre_send_error:"

function isPreSendUploadError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : typeof err === "string" ? err : ""
  return message.trimStart().startsWith(PRE_SEND_ERROR_PREFIX)
}

/** How often a webhook adapter re-checks that its registered URL still resolves. */
const WEBHOOK_RECHECK_MS = 60_000

/**
 * Split the `"chatId:messageId"` composite this adapter's `send()` returns as
 * `platformMessageId`. Message-scoped ops (delete / edit / reactions) need
 * both ids, but the {@link PlatformAdapter} contract threads only a single
 * string — the chat rides in the composite, mirroring the Discord adapter's
 * `"channelId:messageId"` convention. Telegram chat ids never contain a
 * colon (they are signed integers), so the first colon is the separator.
 *
 * Throws on malformed input — a silent best-effort call would 400 on the
 * platform anyway (deleteMessage & co. require chat_id).
 */
function splitChatMessage(composite: string): [chatId: string, messageId: string] {
  const idx = composite.indexOf(":")
  if (idx <= 0 || idx === composite.length - 1) {
    throw new Error(`Telegram message ops require a "chatId:messageId" id, got "${composite}"`)
  }
  return [composite.slice(0, idx), composite.slice(idx + 1)]
}

/**
 * Chat allow/blocklist gate for the callback channel (audited fix #12).
 * Regular messages flow through `gateInboundEvent`, but callback_query and
 * ForceReply-correlation events are `ConnectorCallbackEvent`s and used to
 * bypass it entirely. Mirror the allow/blocklist half of the at-gate here —
 * the at-mention strategy deliberately does NOT apply, because a press on
 * the bot's own inline keyboard is always directed at the bot.
 *
 * Fails open on a missing row / Dexie error, same as `gateInboundEvent`.
 */
async function callbackChatAllowed(
  adapterId: string,
  chatId: string,
  conversationKey: string
): Promise<boolean> {
  const row = await getAdapterInstance(adapterId).catch(() => undefined)
  if (!row) return true
  const reason = row.chatBlocklist?.includes(chatId)
    ? "chat_blocklist"
    : row.chatAllowlist && row.chatAllowlist.length > 0 && !row.chatAllowlist.includes(chatId)
      ? "chat_allowlist"
      : null
  if (!reason) return true
  await appendAudit({
    adapterId,
    kind: "inbound.policy_blocked",
    at: Date.now(),
    conversationKey,
    reason,
  }).catch(() => undefined)
  return false
}

/** The part of a Bot API `ChatMember` the roster reads. */
interface TelegramChatMemberEntry {
  status?: string
  user?: {
    id?: number
    is_bot?: boolean
    first_name?: string
    last_name?: string
    username?: string
  }
}

export function createTelegramAdapter(opts: TelegramAdapterOptions): PlatformAdapter {
  const chatMigrations = new Map<string, string>()
  let loadChatMigrations: Promise<void> | undefined
  async function resolveChatId(chatId: unknown): Promise<unknown> {
    loadChatMigrations ??= getAdapterInstance(opts.id)
      .then((row) => {
        const saved = row?.settings?.telegramChatMigrations
        if (saved && typeof saved === "object") {
          for (const [from, to] of Object.entries(saved)) {
            if (typeof to === "string" && /^-?\d+$/.test(to)) chatMigrations.set(from, to)
          }
        }
      })
      .catch(() => undefined)
    await loadChatMigrations
    let resolved = chatId
    const visited = new Set<string>()
    while (chatMigrations.has(String(resolved)) && !visited.has(String(resolved))) {
      visited.add(String(resolved))
      resolved = chatMigrations.get(String(resolved))!
    }
    return resolved
  }

  async function rememberChatMigration(from: string, to: string): Promise<void> {
    chatMigrations.set(from, to)
    const row = await getAdapterInstance(opts.id).catch(() => undefined)
    if (!row) return
    const migrateList = (ids: string[] | undefined) => ids?.map((id) => (id === from ? to : id))
    await updateAdapterInstance(opts.id, {
      settings: { ...row.settings, telegramChatMigrations: Object.fromEntries(chatMigrations) },
      ...(row.chatAllowlist ? { chatAllowlist: migrateList(row.chatAllowlist) } : {}),
      ...(row.chatBlocklist ? { chatBlocklist: migrateList(row.chatBlocklist) } : {}),
    }).catch(() => undefined)
  }
  let abortController: AbortController | null = null
  let healthState: AdapterHealthState = "starting"
  let healthReason: string | undefined = undefined
  let lastActivityAt: number | undefined = undefined
  let stopCalled = false
  /**
   * Album assembly for this run. Replaced on every `start`; the initial value
   * exists so `stop()` before a `start()` has something inert to flush.
   */
  let albums: TelegramAlbumBuffer = createTelegramAlbumBuffer({ onFlush: () => {} })

  /**
   * Custom error wrapper carrying the Telegram-side `retry_after`. The
   * outbound runner inspects this on platform_5xx codes to backoff
   * beyond the default exponential — Telegram is explicit about how long
   * a client should wait before retrying after a 429.
   */
  class TelegramApiError extends Error {
    constructor(
      message: string,
      readonly status: number,
      readonly retryAfterMs: number | undefined
    ) {
      super(message)
      this.name = "TelegramApiError"
    }
  }

  /**
   * A 2xx answer without the documented evidence of the write. The Bot API
   * takes no idempotency key, so a send counts neither as delivered nor as safe
   * to repeat.
   */
  class TelegramUnconfirmedError extends Error {
    constructor(method: string) {
      super(`Telegram ${method} answered without confirming the write`)
      this.name = "TelegramUnconfirmedError"
    }
  }

  async function doSend(
    method: string,
    payload: Record<string, unknown>,
    upload?: { filename?: string; contentType?: string },
    allowMigrationRetry = true
  ): Promise<{ message_id?: number; chat_id?: string }> {
    if (payload.chat_id !== undefined)
      payload = { ...payload, chat_id: await resolveChatId(payload.chat_id) }
    const token = await opts.botToken()
    const url = `${TELEGRAM_API_BASE}/bot${token}/${method}`
    const field = (
      {
        sendPhoto: "photo",
        sendVoice: "voice",
        sendVideo: "video",
        sendDocument: "document",
      } as Record<string, string>
    )[method]
    const source = field ? payload[field] : undefined
    const inlineSource =
      typeof source === "string" && source.startsWith("data:") ? source : undefined
    let localPath: string | undefined
    if (typeof source === "string" && !inlineSource) {
      const asset = source.match(/^(?:asset:\/\/localhost|https?:\/\/asset\.localhost)\/(.+)$/i)
      if (asset) {
        const decoded = decodeURIComponent(asset[1])
        localPath = /^[A-Za-z]:[\\/]/.test(decoded) ? decoded : `/${decoded.replace(/^\/+/, "")}`
      } else {
        localPath = fileUriToPath(source) ?? undefined
        if (!localPath && !/^https?:\/\//i.test(source) && /[\\/]|\.[a-zA-Z0-9]+$/.test(source))
          localPath = source
      }
    }
    const resp =
      (localPath || inlineSource) && field
        ? (JSON.parse(
            await connectorsMediaUpload({
              uploadUrl: url,
              ...(inlineSource ? { sourceUrl: inlineSource } : { localPath }),
              responseMode: "http",
              contentType: upload?.contentType,
              multipart: {
                fieldName: field,
                filename: upload?.filename || localPath?.split(/[\\/]/).pop() || field,
                fields: Object.fromEntries(
                  Object.entries(payload)
                    .filter(([key, value]) => key !== field && value !== undefined)
                    .map(([key, value]) => [
                      key,
                      typeof value === "string" ? value : JSON.stringify(value),
                    ])
                ),
              },
            })
          ) as { status: number; headers: Record<string, string>; body: string })
        : await connectorsHttpRequest({
            url,
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          })
    let body: {
      ok: boolean
      result?: { message_id?: number }
      description?: string
      error_code?: number
      parameters?: { retry_after?: number; migrate_to_chat_id?: number }
    }
    try {
      body = JSON.parse(resp.body)
    } catch {
      if (resp.status < 400) throw new TelegramUnconfirmedError(method)
      throw new TelegramApiError(
        `Telegram ${method} returned non-JSON body: ${resp.body.slice(0, 200)}`,
        resp.status,
        undefined
      )
    }
    if (resp.status < 400 && typeof body?.ok !== "boolean") {
      throw new TelegramUnconfirmedError(method)
    }
    if (resp.status >= 400 || !body.ok) {
      const migratedChat = body.parameters?.migrate_to_chat_id
      if (
        allowMigrationRetry &&
        payload.chat_id !== undefined &&
        Number.isSafeInteger(migratedChat) &&
        migratedChat !== 0 &&
        String(migratedChat) !== String(payload.chat_id)
      ) {
        await rememberChatMigration(String(payload.chat_id), String(migratedChat))
        return doSend(method, { ...payload, chat_id: migratedChat }, upload, false)
      }
      // Telegram returns `parameters.retry_after` in seconds whenever
      // the bot is rate-limited (HTTP 429) — surface it as ms so the
      // caller / outbound runner can honour the cool-down.
      const retryAfterMs =
        typeof body.parameters?.retry_after === "number"
          ? body.parameters.retry_after * 1000
          : resp.status === 429
            ? extractRetryAfter(resp.headers)
            : undefined
      throw new TelegramApiError(
        `Telegram ${method} failed: ${body.description ?? resp.body}`,
        resp.status,
        retryAfterMs
      )
    }
    return {
      ...body.result,
      ...(payload.chat_id !== undefined ? { chat_id: String(payload.chat_id) } : {}),
    }
  }

  function extractRetryAfter(headers: Record<string, string>): number | undefined {
    // Normalise header lookup — Tauri returns lower-cased keys, but be safe.
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === "retry-after") {
        const secs = Number(v)
        if (Number.isFinite(secs) && secs > 0) return secs * 1000
      }
    }
    return undefined
  }

  /**
   * URL currently registered with Telegram, or null when this run has not
   * (successfully) registered one. Doubles as the guard for `deleteWebhook`
   * on stop: a run that never registered must not retract someone else's
   * registration.
   */
  let registeredWebhookUrl: string | null = null
  let webhookRecheckTimer: ReturnType<typeof setInterval> | null = null
  /**
   * True while the CURRENT degraded health came from the webhook plane. Only
   * this plane may clear it — the transport-crash path owns its own reason and
   * must not be overwritten by a clean delivery probe.
   */
  let webhookDegraded = false

  /** Webhook registration could not happen — say why instead of looking healthy. */
  function degradeWebhook(ctx: AdapterContext, reason: string): void {
    if (stopCalled) return
    healthState = "degraded"
    healthReason = reason
    webhookDegraded = true
    ctx.logger.warn("telegram:webhook registration unavailable", { reason })
    void appendAudit({
      adapterId: opts.id,
      kind: "adapter.error",
      at: Date.now(),
      reason: "webhook_registration_failed",
      message: reason,
    }).catch(() => undefined)
  }

  /**
   * Secret Telegram must echo in `X-Telegram-Bot-Api-Secret-Token`.
   *
   * `verify_telegram` (axum_app.rs) reads the `secretToken` keyring key and
   * answers 401 when it is missing, so that exact key is what makes deliveries
   * verifiable.
   */
  async function readWebhookSecret(ctx: AdapterContext): Promise<string | null> {
    return (await ctx.secrets.get("secretToken").catch(() => null))?.trim() || null
  }

  /**
   * Ask Telegram whether the registration we made is actually delivering.
   *
   * A `setWebhook` that returned ok proves the URL parsed, nothing more. The
   * tunnel can front the wrong local port, the secret can mismatch, the app
   * can be unreachable — every one of those registers cleanly and then fails
   * on every push, which looks exactly like an idle bot from in here.
   * `last_error_message` is Telegram's answer and the only signal that tells
   * the two apart, so it becomes the health reason.
   */
  async function probeWebhookDelivery(ctx: AdapterContext, signal: AbortSignal): Promise<void> {
    if (registeredWebhookUrl === null) return
    let info: Awaited<ReturnType<typeof getTelegramWebhookInfo>>
    try {
      info = await getTelegramWebhookInfo({ botToken: await opts.botToken() })
    } catch (err) {
      // A failed probe says nothing about delivery health; log and leave the
      // current state alone rather than inventing a degradation.
      ctx.logger.warn("telegram:getWebhookInfo failed", {
        reason: err instanceof Error ? err.message : String(err),
      })
      return
    }
    if (signal.aborted || stopCalled) return

    // Telegram is pushing somewhere else (or nowhere): the registration was
    // cleared or overwritten out from under us. Re-take it on the next pass.
    if (info.url !== registeredWebhookUrl) {
      ctx.logger.warn("telegram:webhook registration was replaced externally", {
        expected: registeredWebhookUrl,
        actual: info.url,
      })
      registeredWebhookUrl = null
      await syncWebhookRegistration(ctx, signal)
      return
    }

    if (info.lastErrorMessage) {
      degradeWebhook(
        ctx,
        `webhook deliveries are failing: ${info.lastErrorMessage}` +
          (info.pendingUpdateCount > 0 ? ` (${info.pendingUpdateCount} update(s) queued)` : "")
      )
      return
    }
    // Deliveries recovered — clear only a degradation this plane set.
    if (webhookDegraded && !stopCalled) {
      webhookDegraded = false
      healthState = "running"
      healthReason = undefined
    }
  }

  /**
   * Point Telegram at the URL this install is actually reachable on.
   *
   * Runs on `start()` and then on an interval, because the public URL is not a
   * constant: a Cloudflared quick tunnel gets a brand-new hostname every time
   * it is restarted from Settings, and the registration made at boot goes
   * nowhere from that moment on. Re-resolving and comparing against
   * `registeredWebhookUrl` makes the no-change case free (no API call) and the
   * rotation case self-healing within one interval.
   */
  async function syncWebhookRegistration(ctx: AdapterContext, signal: AbortSignal): Promise<void> {
    if (signal.aborted || stopCalled) return

    const publicBaseUrl = await ctx.tauri.publicBaseUrl().catch(() => null)
    const resolution = await resolveTelegramWebhookUrlFromEnvironment(
      { adapterId: opts.id, publicBaseUrl },
      opts.webhookEnvironment ?? defaultTelegramWebhookEnvironment
    )
    if (signal.aborted || stopCalled) return

    if (!resolution.ok) {
      degradeWebhook(
        ctx,
        resolution.problem === "not_https"
          ? "webhook not registered: the resolved callback URL is not HTTPS, which Telegram refuses"
          : "webhook not registered: no publicly reachable HTTPS URL — start the Cloudflared tunnel " +
              "on Settings → Platform Connections → Tunnel (the tab that points it at the " +
              "connector server), or give this adapter an explicit public URL"
      )
      return
    }
    if (resolution.url === registeredWebhookUrl) {
      await probeWebhookDelivery(ctx, signal)
      return
    }

    const secretToken = await readWebhookSecret(ctx)
    if (!secretToken) {
      degradeWebhook(
        ctx,
        "webhook not registered: no webhook secret is configured, and the local receiver " +
          "rejects every delivery that arrives without one"
      )
      return
    }
    if (signal.aborted || stopCalled) return

    try {
      await setTelegramWebhook({
        botToken: await opts.botToken(),
        url: resolution.url,
        secretToken,
      })
    } catch (err) {
      degradeWebhook(ctx, `setWebhook failed: ${err instanceof Error ? err.message : String(err)}`)
      return
    }
    if (stopCalled) return

    const rotated = registeredWebhookUrl !== null && registeredWebhookUrl !== resolution.url
    registeredWebhookUrl = resolution.url
    healthState = "running"
    healthReason = undefined
    webhookDegraded = false
    ctx.logger.info("telegram:webhook registered", { url: resolution.url, rotated })
    void appendAudit({
      adapterId: opts.id,
      kind: "adapter.config_changed",
      at: Date.now(),
      reason: rotated ? "webhook_url_rotated" : "webhook_registered",
      fields: { webhookUrl: resolution.url, allowedUpdates: [...TELEGRAM_ALLOWED_UPDATES] },
    }).catch(() => undefined)
  }

  /** Best-effort retraction; see {@link deleteTelegramWebhook} for why stop retracts. */
  async function retractWebhookRegistration(): Promise<void> {
    if (registeredWebhookUrl === null) return
    registeredWebhookUrl = null
    await deleteTelegramWebhook({ botToken: await opts.botToken() }).catch(() => undefined)
  }

  async function start(ctx: AdapterContext): Promise<void> {
    if (abortController) return // already started
    stopCalled = false
    const controller = new AbortController()
    abortController = controller
    const signal = controller.signal

    const enrich = (event: NormalizedInboundEvent) =>
      enrichTelegramInboundMedia(event, { botToken: opts.botToken })
    getBus().registerInboundMediaEnricher(opts.id, enrich)

    const acceptInbound = async (event: NormalizedInboundEvent) => {
      if (!(await gateInboundEvent(opts.id, event))) return
      // Edits commit directly. Creates can release the feed on durable acceptance
      // and resolve tg:// attachments in the bus, including after a restart.
      if (event.kind === "edit") {
        await enrich(event)
        return ctx.emit(event)
      }
      await handOver(ctx, event, { enrich })
    }

    let flushing = 0
    let admissionFailures = 0
    albums = createTelegramAlbumBuffer({
      onFlush: async (event, ackIds) => {
        flushing++
        try {
          try {
            await acceptInbound(event)
          } catch (error) {
            // Signal rejection before releasing the offset barrier.
            admissionFailures++
            await Promise.all(ackIds.map((id) => connectorsLarkCallbackRespond(id, { ack: false })))
            throw error
          }
          await Promise.all(ackIds.map((id) => connectorsLarkCallbackRespond(id, { ack: true })))
        } finally {
          flushing--
        }
      },
      onError: (error) => {
        healthState = "degraded"
        healthReason = error instanceof Error ? error.message : String(error)
        ctx.logger.warn("telegram:album flush failed", { reason: healthReason })
      },
    })

    healthState = "running"
    healthReason = undefined

    // Persistent-failure classification for the long-poll transport
    // (audited fix #9): 401 (invalid token) and 409 (another getUpdates /
    // webhook consumer) degrade immediately; anything else degrades after
    // three consecutive failures. A successful poll recovers to running.
    let consecutivePollErrors = 0
    const feed: AsyncGenerator<TelegramUpdate & { _cognia_ingest_ack_id?: string }> =
      opts.transport === "longpoll"
        ? startLongPoll({
            botToken: opts.botToken,
            signal,
            canConfirm: () => albums.openGroups() === 0 && flushing === 0,
            admissionFailures: () => admissionFailures,
            onPollError: (info) => {
              consecutivePollErrors += 1
              const reason =
                info.status === 401
                  ? `getUpdates 401: bot token rejected — ${info.message}`
                  : info.status === 409
                    ? `getUpdates 409: another getUpdates client or webhook is active — ${info.message}`
                    : consecutivePollErrors >= 3
                      ? `getUpdates failing (${consecutivePollErrors} consecutive): ${info.message}`
                      : undefined
              if (reason && !stopCalled) {
                healthState = "degraded"
                healthReason = reason
                ctx.logger.warn("telegram:longpoll degraded", {
                  status: info.status,
                  consecutiveErrors: consecutivePollErrors,
                  reason,
                })
              }
            },
            onPollSuccess: () => {
              consecutivePollErrors = 0
              if (!stopCalled && healthState === "degraded") {
                healthState = "running"
                healthReason = undefined
              }
            },
          })
        : startWebhookTransport({ adapterId: opts.id, signal })

    // Webhook transport: tell Telegram where to push. Deliberately NOT awaited
    // — `start()` is awaited by the runtime supervisor and a slow Bot API call
    // would hold up every adapter behind it; the transport subscription is
    // already live, so an update that arrives mid-registration is not lost.
    // Failures degrade health with a reason rather than throwing, which keeps
    // the manual `setWebhook` escape hatch working for anyone who registered
    // by hand before this existed.
    if (opts.transport === "webhook") {
      registeredWebhookUrl = null
      webhookDegraded = false
      void syncWebhookRegistration(ctx, signal)
      const recheckMs = opts._webhookRecheckMs ?? WEBHOOK_RECHECK_MS
      webhookRecheckTimer = setInterval(() => {
        void syncWebhookRegistration(ctx, signal)
      }, recheckMs)
      signal.addEventListener("abort", () => {
        if (webhookRecheckTimer) clearInterval(webhookRecheckTimer)
        webhookRecheckTimer = null
      })
    }

    const handleUpdate = async (update: TelegramUpdate, ackId?: string) => {
      // Inline-keyboard / callback_query → route through the
      // ConnectorBus callback channel. The bus dedups via
      // namespace="callback", recovers surfaceId/componentId via
      // `connectorCallbackBindings`, and forwards through the
      // a2ui-bridge MCP server to drive the next assistant turn.
      if (update.callback_query !== undefined) {
        const callback = parseTelegramCallbackQuery(opts.id, opts.selfId, update)
        if (callback) {
          // Chat allow/blocklist gate (audited fix #12) — callback
          // events used to bypass gateInboundEvent entirely.
          const cbChatId = String(update.callback_query.message?.chat.id ?? "")
          if (!(await callbackChatAllowed(opts.id, cbChatId, callback.conversationKey ?? ""))) {
            return
          }
          lastActivityAt = Date.now()
          if ((await getBus().dispatchConnectorCallback(callback)) === "retry") {
            throw new Error("Telegram callback awaiting durable admission")
          }
          // Best-effort ack so the Telegram client stops the
          // "loading" spinner on the button. Failure is logged but
          // does not block — the callback was already processed.
          try {
            await doSend("answerCallbackQuery", {
              callback_query_id: update.callback_query.id,
            })
          } catch (err) {
            ctx.logger.warn("telegram:answerCallbackQuery failed", {
              reason: err instanceof Error ? err.message : String(err),
            })
          }
        }
        return
      }

      // B2 — ForceReply correlation (ADR-0009 v41). If the inbound
      // message is a reply to one of our outstanding ForceReply
      // prompts, route it as a callback (actionType="input")
      // instead of an ordinary message — that way the assistant's
      // next turn sees the user's free-text input wired straight
      // onto the A2UI surface's TextField/TextArea component.
      const forceReplyCallback = await parseTelegramForceReplyCorrelation(
        opts.id,
        opts.selfId,
        update
      )
      if (forceReplyCallback) {
        // Same allow/blocklist gate as the callback_query path
        // (audited fix #12).
        const frMsg = update.message ?? update.channel_post
        const frChatId = String(frMsg?.chat.id ?? "")
        if (
          !(await callbackChatAllowed(opts.id, frChatId, forceReplyCallback.conversationKey ?? ""))
        ) {
          return
        }
        lastActivityAt = Date.now()
        if ((await getBus().dispatchConnectorCallback(forceReplyCallback)) === "retry") {
          throw new Error("Telegram force reply awaiting durable admission")
        }
        return
      }

      if (update.message_reaction !== undefined) {
        lastActivityAt = Date.now()
        // Each change is taken in under its own id, so a redelivery after a
        // failure between two of them repeats neither.
        for (const event of parseTelegramReactions(opts.id, opts.selfId, update))
          await acceptInbound(event)
        return
      }

      // Regular message / edit → message event.
      const event = parseTelegramUpdate(opts.id, opts.selfId, update, opts.selfUsername)
      if (event) {
        lastActivityAt = Date.now()
        // An album arrives as N updates sharing a media_group_id. Buffer
        // them so the bot answers the message the user sent instead of
        // once per photo; the gate runs on the assembled event, because
        // the caption (what the gate reads) is on only one part.
        if (albums.offer(event, albumGroupIdOf(update), ackId)) return "buffered"
        await acceptInbound(event)
      }
    }

    // Drive the transport in the background
    ;(async () => {
      try {
        for await (const raw of feed) {
          if (signal.aborted) break
          const { _cognia_ingest_ack_id: ackId, ...update } = raw
          let outcome
          try {
            outcome = await handleUpdate(update, ackId)
          } catch (error) {
            ctx.logger.warn("telegram: admission rejected", { reason: String(error) })
            if (ackId) await connectorsLarkCallbackRespond(ackId, { ack: false })
            else {
              admissionFailures++
              healthState = "degraded"
              healthReason = error instanceof Error ? error.message : String(error)
            }
            continue
          }
          // Every member of an album is acknowledged together, after flush.
          if (ackId && outcome !== "buffered")
            await connectorsLarkCallbackRespond(ackId, { ack: true })
        }
        if (!signal.aborted) {
          healthState = "down"
          healthReason = "transport feed ended unexpectedly"
        }
      } catch (err) {
        // Transport crash — record WHY the adapter degraded instead of
        // silently flipping the flag (audited fix #9).
        if (!stopCalled) {
          healthState = "degraded"
          healthReason = err instanceof Error ? err.message : String(err)
          ctx.logger.warn("telegram:transport crashed", { reason: healthReason })
        }
      }
    })()
  }

  async function stop(): Promise<void> {
    stopCalled = true
    abortController?.abort()
    abortController = null
    if (webhookRecheckTimer) clearInterval(webhookRecheckTimer)
    webhookRecheckTimer = null
    // Retract the registration we made. This is what makes a transport switch
    // survivable: a webhook left behind answers every subsequent `getUpdates`
    // with 409, so a row flipped from webhook to long poll would never receive
    // another message. The supervisor stops the old adapter before building
    // the new one, so this runs at exactly the right moment.
    await retractWebhookRegistration()
    // A half-assembled album is a message the user sent. Emit what arrived
    // rather than dropping it on the floor at shutdown.
    await albums.flushAll()
    getBus().unregisterInboundMediaEnricher(opts.id)
    healthState = "down"
    healthReason = undefined
  }

  function health(): AdapterHealth {
    return { state: healthState, reason: healthReason, lastActivityAt }
  }

  async function send(req: OutboundRequest, options?: AdapterSendOptions): Promise<OutboundResult> {
    let parts = deliveredParts(0)
    // A reference that names no chat would serialize `chat_id: ""` and leave
    // the refusal to Telegram; refuse it here as the validation error it is.
    if (telegramChatIdOf(req.conversationRef as Record<string, unknown>) === undefined) {
      return {
        ok: false,
        error: {
          code: "validation",
          message: "Telegram send: the conversation reference names no chat",
          retryable: false,
        },
      }
    }

    try {
      const calls = await serializeOutboundAsync(req, opts.id)
      parts = deliveredParts(calls.length, options)
      for (const call of calls) {
        if (parts.alreadyDelivered()) continue
        const result = await doSend(
          call.method,
          call.payload as Record<string, unknown>,
          call.upload
        )
        if (result.message_id === undefined) throw new TelegramUnconfirmedError(call.method)
        // Composite "chatId:messageId" (audited fix #1) — message-scoped
        // ops (delete / edit / reactions) receive only this one string
        // back from callers, and Telegram requires chat_id + message_id.
        // Same convention as the Discord adapter's "channelId:messageId".
        const sentChatId = result.chat_id ?? String(call.payload["chat_id"] ?? "")
        await parts.confirm(`${sentChatId}:${result.message_id}`)
        // B2 — post-send ForceReply binding. The mapper signals which
        // A2UI surface + component asked for input; we couldn't know
        // the platform message_id until Telegram echoed it back. The
        // parser will use this row when the user replies to the prompt.
        // NOTE: the binding key stays the BARE message id — the parser
        // correlates against inbound reply_to_message.message_id, which
        // Telegram delivers without a chat prefix.
        if (call.forceReplyBinding) {
          try {
            await recordCallbackBinding({
              adapterId: opts.id,
              actionId: String(result.message_id),
              kind: "force_reply",
              surfaceId: call.forceReplyBinding.surfaceId,
              componentId: call.forceReplyBinding.componentId,
              conversationKey: call.forceReplyBinding.conversationKey?.replace(
                `telegram:${opts.id}:${call.payload.chat_id}`,
                `telegram:${opts.id}:${result.chat_id ?? call.payload.chat_id}`
              ),
              ...(call.forceReplyBinding.expiresAt !== undefined
                ? { expiresAt: call.forceReplyBinding.expiresAt }
                : {}),
              ...(call.forceReplyBinding.actorScope
                ? { actorScope: call.forceReplyBinding.actorScope }
                : {}),
              ...(call.forceReplyBinding.originKind
                ? { payload: { originKind: call.forceReplyBinding.originKind } }
                : {}),
            })
          } catch {
            // Binding persistence is best-effort — a Dexie outage
            // shouldn't fail the platform send.
          }
        }
      }
      return {
        ok: true,
        ...sentMessages(parts.ids),
        ...(calls.some((call) => call.downgrades?.length)
          ? { downgrades: calls.flatMap((call) => call.downgrades ?? []) }
          : {}),
      }
    } catch (err) {
      if (err instanceof TelegramUnconfirmedError) {
        return {
          ok: false,
          ...sentMessages(parts.ids),
          error: { code: "delivery_unknown", message: err.message, retryable: false },
        }
      }
      // An earlier Bot API call of this request succeeded and the caller did not
      // record it: retrying from call 0 would duplicate that message (Telegram
      // has no remote idempotency token). Escalate to `delivery_unknown` for
      // operator reconciliation, also on a rate limit.
      if (parts.unrecorded()) {
        return {
          ok: false,
          ...sentMessages(parts.ids),
          error: {
            code: "delivery_unknown",
            message: `Telegram partial send failed after prior call succeeded: ${err instanceof Error ? err.message : String(err)}`,
            retryable: false,
          },
        }
      }
      // Surface rate-limit retryAfter so the outbound runner's circuit
      // breaker + backoff honour Telegram's explicit cool-down.
      if (err instanceof TelegramSerializationError) {
        return { ok: false, error: { code: "validation", message: err.message, retryable: false } }
      }
      if (isPreSendUploadError(err)) {
        return {
          ok: false,
          error: {
            code: "validation",
            message: err instanceof Error ? err.message : String(err),
            retryable: false,
          },
        }
      }
      if (err instanceof TelegramApiError) {
        const code =
          err.status === 429 ? "rate_limited" : err.status >= 500 ? "platform_5xx" : "platform_4xx"
        return {
          ok: false,
          error: {
            code,
            message: err.message,
            retryable: code !== "platform_4xx",
            retryAfterMs: err.retryAfterMs,
          },
        }
      }
      return {
        ok: false,
        error: {
          code: "platform_5xx",
          message: err instanceof Error ? err.message : String(err),
          retryable: true,
        },
      }
    }
  }

  async function edit(messageId: string, patch: OutboundRequest): Promise<OutboundResult> {
    const ref = patch.conversationRef as Record<string, unknown>

    // Accept the composite "chatId:messageId" this adapter's send() returns;
    // fall back to the conversationRef chatId for legacy bare message ids.
    let chatId: unknown
    let msgId = messageId
    if (messageId.includes(":")) {
      const [c, m] = splitChatMessage(messageId)
      chatId = c
      msgId = m
    } else {
      chatId = telegramChatIdOf(ref)
    }

    try {
      const calls = await serializeOutboundAsync(patch, opts.id)
      // A text edit cannot replace photo messages or establish ForceReply
      // bindings. Never acknowledge success after discarding those calls.
      if (
        calls.length === 0 ||
        calls.some((call) => call.method !== "sendMessage" || call.forceReplyBinding)
      ) {
        return {
          ok: false,
          error: {
            code: "validation",
            message: "Telegram text edit requires text and inline keyboard content",
            retryable: false,
          },
        }
      }
      let text = ""
      const entities: TelegramTextEntity[] = []
      for (const [index, call] of calls.entries()) {
        const body = String(call.payload.text ?? "")
        const rendered =
          call.payload.parse_mode === "MarkdownV2"
            ? markdownV2Entities(body)
            : {
                text: body,
                entities: (call.payload.entities as TelegramTextEntity[] | undefined) ?? [],
              }
        if (index > 0) text += "\n"
        const offset = text.length
        text += rendered.text
        entities.push(
          ...rendered.entities.map((entity) => ({ ...entity, offset: offset + entity.offset }))
        )
      }
      if (!text || text.length > 4096) {
        return {
          ok: false,
          error: {
            code: "validation",
            message: "Telegram edit exceeds one message's text limit or is empty",
            retryable: false,
          },
        }
      }
      const inlineKeyboard = calls.flatMap((call) => {
        const markup = call.payload.reply_markup as { inline_keyboard?: unknown[] } | undefined
        return markup?.inline_keyboard ?? []
      })
      await doSend("editMessageText", {
        chat_id: chatId,
        message_id: Number(msgId),
        text,
        entities,
        reply_markup: { inline_keyboard: inlineKeyboard },
      })
      return {
        ok: true,
        ...(calls.some((call) => call.downgrades?.length)
          ? { downgrades: calls.flatMap((call) => call.downgrades ?? []) }
          : {}),
      }
    } catch (err) {
      if (err instanceof TelegramSerializationError) {
        return { ok: false, error: { code: "validation", message: err.message, retryable: false } }
      }
      if (err instanceof TelegramApiError) {
        // "message is not modified" is Telegram's way of saying the target
        // already shows this content — a success no-op, not a retryable
        // failure (retrying would 400 forever).
        if (err.status === 400 && /message is not modified/i.test(err.message)) {
          return { ok: true }
        }
        // Same classification as send(): 429 → rate_limited (+retryAfter),
        // 5xx retryable, other 4xx permanent (audited fix #8).
        const code =
          err.status === 429 ? "rate_limited" : err.status >= 500 ? "platform_5xx" : "platform_4xx"
        return {
          ok: false,
          error: {
            code,
            message: err.message,
            retryable: code !== "platform_4xx",
            retryAfterMs: err.retryAfterMs,
          },
        }
      }
      return {
        ok: false,
        error: {
          code: "platform_5xx",
          message: err instanceof Error ? err.message : String(err),
          retryable: true,
        },
      }
    }
  }

  async function deleteMessage(messageId: string): Promise<void> {
    // deleteMessage requires chat_id + message_id (audited fix #1) — the
    // chat rides in the "chatId:messageId" composite send() returned.
    // splitChatMessage throws on malformed input; never a silent 400.
    const [chatId, msgId] = splitChatMessage(messageId)
    await doSend("deleteMessage", { chat_id: chatId, message_id: Number(msgId) })
  }

  async function setTyping(conversationKey: string, on: boolean): Promise<void> {
    if (!on) return // Telegram doesn't have a "stop typing" command
    // Extract chatId from conversationKey: "telegram:<adapterId>:<chatId>[:<threadId>]"
    const [, , chatId, topicId] = conversationKey.split(":")
    await doSend("sendChatAction", {
      chat_id: chatId,
      ...(topicId ? { message_thread_id: Number(topicId) } : {}),
      action: "typing",
    })
  }

  /**
   * Push a bot reaction onto a message via `setMessageReaction` (Bot API
   * 7.0+, ADR-0009 v41 / A1), conforming to the {@link PlatformAdapter}
   * 2-arg contract `addReaction(messageId, emojiType)` the connector bus
   * calls (audited fix #1 — the old 4-arg shape received the message id as
   * chat_id and the emoji as message_id). `messageId` is the
   * `"chatId:messageId"` composite from send(); `emojiType` is a unicode
   * emoji (the only ReactionType bots may push without admin-granted
   * custom-emoji rights).
   *
   * Telegram reactions have no addressable id (setMessageReaction replaces
   * the bot's reaction list), so the emoji itself rides back as
   * `reactionId` for a later {@link removeReaction} — same convention as
   * the Discord adapter.
   */
  async function addReaction(messageId: string, emojiType: string): Promise<ReactionRef> {
    const [chatId, msgId] = splitChatMessage(messageId)
    const call = serializeReaction(chatId, msgId, emojiType)
    await doSend(call.method, call.payload)
    return { reactionId: emojiType }
  }

  /**
   * Retract the bot's reaction previously added with {@link addReaction}.
   * `setMessageReaction` REPLACES the bot's reaction list on the message,
   * and this adapter only ever sets a single emoji per add — so removing
   * "our" reaction means setting the empty list (which clears all of the
   * bot's reactions; correct for the single-emoji case we add). The
   * `reactionId` (the emoji) is accepted per contract but not needed on
   * the wire.
   */
  async function removeReaction(messageId: string, reactionId: string): Promise<void> {
    void reactionId
    const [chatId, msgId] = splitChatMessage(messageId)
    const call = serializeReaction(chatId, msgId, [])
    await doSend(call.method, call.payload)
  }

  async function refreshCredentials(): Promise<void> {
    // No-op: botToken is a resolver function called fresh on each request
  }

  /** A Bot API read whose `result` is the answer (an array, a number). */
  async function botApiResult<T>(method: string, payload: Record<string, unknown>): Promise<T> {
    const chatPayload =
      payload.chat_id !== undefined
        ? { ...payload, chat_id: await resolveChatId(payload.chat_id) }
        : payload
    const resp = await connectorsHttpRequest({
      url: `${TELEGRAM_API_BASE}/bot${await opts.botToken()}/${method}`,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(chatPayload),
    })
    let body: { ok?: boolean; result?: T; description?: string }
    try {
      body = JSON.parse(resp.body)
    } catch {
      throw new TelegramApiError(
        `Telegram ${method} returned non-JSON body: ${resp.body.slice(0, 200)}`,
        resp.status,
        undefined
      )
    }
    if (resp.status >= 400 || body?.ok !== true) {
      throw new TelegramApiError(
        `Telegram ${method} failed: ${body?.description ?? resp.body.slice(0, 200)}`,
        resp.status,
        undefined
      )
    }
    return body.result as T
  }

  /**
   * The room roster (ADR-0177). Bots cannot list a group's members:
   * the Bot API gives the administrators and a count, so the read is always
   * `partial`.
   */
  async function readRoomMembers(
    target: ConversationDeliveryTarget,
    options: RoomMemberReadOptions
  ): Promise<RoomMemberRead> {
    const chatId = target.address.containerId
    const [admins, count] = await Promise.all([
      botApiResult<TelegramChatMemberEntry[]>("getChatAdministrators", { chat_id: chatId }),
      botApiResult<number>("getChatMemberCount", { chat_id: chatId }),
    ])
    options.signal?.throwIfAborted()
    const members: RoomMember[] = (Array.isArray(admins) ? admins : []).flatMap((entry) => {
      const user = entry?.user
      if (!user || typeof user.id !== "number") return []
      const name = [user.first_name, user.last_name].filter(Boolean).join(" ") || user.username
      return [
        {
          remoteUserId: String(user.id),
          ...(name ? { displayName: name } : {}),
          role: entry.status === "creator" ? ("owner" as const) : ("admin" as const),
          ...(user.is_bot ? { isBot: true } : {}),
        },
      ]
    })
    return {
      tier: "partial",
      members: members.slice(0, Math.max(0, Math.floor(options.maxMembers))),
      ...(typeof count === "number" && Number.isFinite(count) ? { memberCount: count } : {}),
    }
  }

  return {
    get meta() {
      return {
        type: "telegram" as const,
        displayName: opts.displayName,
        version: "0.1.0",
        capabilities: TELEGRAM_CAPS,
        transportModes: [opts.transport] as readonly ("longpoll" | "webhook")[],
        configSchema: TELEGRAM_CONFIG_SCHEMA,
      }
    },
    id: opts.id,
    start,
    stop,
    health,
    send,
    edit,
    // A reply stays in the reference's chat; an edit goes to the chat its
    // "chatId:messageId" composite names, else the reference's (ADR-0239).
    messageRoute: async (messageId, use, conversationRef) => {
      const refChat = String(telegramChatIdOf(conversationRef) ?? "")
      if (use === "reply" || !messageId.includes(":")) {
        return compositeEditRoute(use, undefined, refChat)
      }
      try {
        return compositeEditRoute(use, splitChatMessage(messageId)[0], refChat)
      } catch {
        return "unknown"
      }
    },
    delete: deleteMessage,
    setTyping,
    addReaction,
    removeReaction,
    refreshCredentials,
    readRoomMembers,
    runtimeCapabilities: builtInConnectorRuntimeCapabilities("telegram"),
    a2uiCapability: () => TELEGRAM_A2UI_CAPABILITY,
  } as PlatformAdapter & {
    addReaction: typeof addReaction
    removeReaction: typeof removeReaction
  }
}
