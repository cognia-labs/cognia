/**
 * Client logic behind `/lark/shortcut` (plan 2026-07-24 P5) — the web page
 * Lark opens for a message shortcut (消息快捷操作) or `+`-menu entry.
 *
 * Lark hands the page a trigger code (`__trigger_id__` inside the
 * `bdp_launch_query` launch param); the page exchanges it for the selected
 * messages via the Lark JSSDK (`tt.getBlockActionSourceDetail`, injected
 * here as a seam — the SDK only exists inside Lark's webview), then submits
 * ONLY ids to the companion. Everything client-supplied is a request: the
 * brain re-verifies membership and every message id server-side, so a
 * malicious page can at worst import messages it could already read.
 *
 * The JSSDK detail payload's exact shape is client-version-dependent (the
 * official doc is JS-rendered; real-client verification is a runbook item),
 * so `extractMessageRefs` does a tolerant deep scan for message/chat id
 * keys instead of pinning one shape.
 */

import {
  buildLarkLoginUrl,
  captureLarkSessionFromLocation,
  clearLarkWebSession,
  decodeJwtPayload,
  getLarkWebSession,
} from "./session"
import type { LarkWorkbenchMode } from "../entry/deep-links"

export interface ShortcutLaunch {
  triggerId?: string
  adapterId?: string
  chatId?: string
}

/**
 * Parse the shortcut page's launch query. `adapter_id` rides on the
 * AppLink we configure in the developer console; `__trigger_id__` arrives
 * either as a direct param or inside `bdp_launch_query` (JSON or nested
 * query-string — both observed encodings are accepted).
 */
function nonEmpty(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed ? trimmed : undefined
}

function pickChatId(get: (key: string) => string | null | undefined): string | undefined {
  return (
    nonEmpty(get("chat_id")) ??
    nonEmpty(get("open_chat_id")) ??
    nonEmpty(get("openChatId")) ??
    nonEmpty(get("chatId"))
  )
}

export function parseShortcutLaunch(search: string): ShortcutLaunch {
  const params = new URLSearchParams(search)
  const launch: ShortcutLaunch = {
    triggerId: nonEmpty(params.get("__trigger_id__")),
    adapterId: nonEmpty(params.get("adapter_id")),
    chatId: pickChatId((key) => params.get(key)),
  }
  const blob = params.get("bdp_launch_query")
  // The `+` menu carries no trigger code — only chat context — so the blob is
  // scanned for BOTH, and each field only when the direct param was absent (F14).
  if (blob && (!launch.triggerId || !launch.chatId)) {
    const readNested = (get: (key: string) => string | undefined): void => {
      launch.triggerId = launch.triggerId ?? nonEmpty(get("__trigger_id__"))
      launch.chatId = launch.chatId ?? pickChatId(get)
    }
    try {
      const parsed = JSON.parse(blob) as Record<string, unknown>
      readNested((key) => (typeof parsed[key] === "string" ? (parsed[key] as string) : undefined))
    } catch {
      const nested = new URLSearchParams(blob)
      readNested((key) => nested.get(key) ?? undefined)
    }
  }
  return launch
}

const MESSAGE_ID_KEYS = new Set(["message_id", "messageId", "open_message_id", "openMessageId"])
const CHAT_ID_KEYS = new Set(["chat_id", "chatId", "open_chat_id", "openChatId"])
const MAX_SCAN_DEPTH = 6

/**
 * Tolerant deep scan of the JSSDK trigger detail for message + chat ids.
 * Order-preserving, deduped, capped at Lark's own 20-message limit.
 */
export function extractMessageRefs(detail: unknown): { chatId?: string; messageIds: string[] } {
  const messageIds: string[] = []
  const seen = new Set<string>()
  let chatId: string | undefined

  const visit = (node: unknown, depth: number): void => {
    if (depth > MAX_SCAN_DEPTH || node === null || typeof node !== "object") return
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1)
      return
    }
    for (const [key, value] of Object.entries(node)) {
      if (typeof value === "string" && value) {
        if (MESSAGE_ID_KEYS.has(key) && !seen.has(value) && messageIds.length < 20) {
          seen.add(value)
          messageIds.push(value)
        } else if (CHAT_ID_KEYS.has(key) && !chatId) {
          chatId = value
        }
      } else {
        visit(value, depth + 1)
      }
    }
  }
  visit(detail, 0)
  return { chatId, messageIds }
}

export type LarkIntentSubmitOutcome =
  | { kind: "accepted"; requestId: string }
  | { kind: "login"; loginUrl: string }
  | { kind: "error"; code: string }

export interface SubmitIntentOptions {
  /** Route under /integrations/lark, e.g. "/shortcut/import". */
  path: string
  body: Record<string, unknown>
  /** Adapter for the login bounce when no session exists. */
  adapterId: string
  returnTo: string
  apiBase?: string
  fetchFn?: typeof fetch
}

function resolveApiBase(explicit?: string): string {
  if (explicit !== undefined) return explicit
  return (process.env.NEXT_PUBLIC_COGNIA_LARK_API_BASE ?? "").trim().replace(/\/+$/, "")
}

function readAdapterSession(adapterId: string): string | null {
  const exact = getLarkWebSession(Date.now(), adapterId)
  if (exact) return exact
  // Legacy / un-scoped test tokens without an `adapter_id` claim still work;
  // tokens explicitly belonging to another adapter are rejected so cross-app
  // switches re-authenticate instead of hitting 403 (F12).
  const fallback = getLarkWebSession()
  if (!fallback) return null
  const claim = decodeJwtPayload(fallback)?.adapter_id
  if (typeof claim === "string" && claim && claim !== adapterId) {
    clearLarkWebSession()
    return null
  }
  return fallback
}

/**
 * Ensure a valid Feishu SSO session exists for the shortcut/entry launch
 * BEFORE attempting JSSDK config or privileged WebView APIs (F03/F12).
 */
export function ensureLarkShortcutSession(options: {
  search: string
  returnTo: string
  apiBase?: string
}):
  | { kind: "ready"; adapterId: string; session: string }
  | { kind: "login"; loginUrl: string }
  | { kind: "error"; code: string } {
  captureLarkSessionFromLocation()
  const launch = parseShortcutLaunch(options.search)
  const adapterId = resolveLaunchAdapterId(launch)
  if (!adapterId) return { kind: "error", code: "adapter_missing" }
  const session = readAdapterSession(adapterId)
  if (!session) {
    const apiBase = resolveApiBase(options.apiBase)
    return {
      kind: "login",
      loginUrl: buildLarkLoginUrl(apiBase, adapterId, options.returnTo),
    }
  }
  return { kind: "ready", adapterId, session }
}

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000

async function fetchWithTimeout(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response | null> {
  if (timeoutMs <= 0) return null
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await new Promise<Response | null>((resolve) => {
      timer = setTimeout(() => {
        controller.abort()
        resolve(null)
      }, timeoutMs)
      Promise.resolve(fetchFn(url, { ...init, signal: controller.signal })).then(resolve, () =>
        resolve(null)
      )
    })
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** POST one intent with the SSO session; bounce to login when absent. */
export async function submitLarkIntent(
  options: SubmitIntentOptions & { requestTimeoutMs?: number }
): Promise<LarkIntentSubmitOutcome> {
  const fetchFn = options.fetchFn ?? (globalThis.fetch as typeof fetch | undefined)
  const apiBase = resolveApiBase(options.apiBase)

  captureLarkSessionFromLocation()
  const session = readAdapterSession(options.adapterId)
  if (!session) {
    return {
      kind: "login",
      loginUrl: buildLarkLoginUrl(apiBase, options.adapterId, options.returnTo),
    }
  }
  if (!fetchFn) return { kind: "error", code: "submit_failed" }

  const response = await fetchWithTimeout(
    fetchFn,
    `${apiBase}/integrations/lark${options.path}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${session}` },
      body: JSON.stringify(options.body),
    },
    options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  )
  if (!response) return { kind: "error", code: "submit_failed" }
  if (response.status === 401) {
    clearLarkWebSession(options.adapterId)
    return {
      kind: "login",
      loginUrl: buildLarkLoginUrl(apiBase, options.adapterId, options.returnTo),
    }
  }
  const body = (await response.json().catch(() => ({}))) as {
    requestId?: string
    error?: string
    code?: string
  }
  if (response.status === 202 && body.requestId) {
    return { kind: "accepted", requestId: body.requestId }
  }
  return { kind: "error", code: body.code ?? body.error ?? "submit_failed" }
}

export type LarkIntentResult =
  { kind: "done"; result: Record<string, unknown> } | { kind: "error"; code: string }

export interface PollIntentOptions {
  requestId: string
  adapterId?: string
  apiBase?: string
  fetchFn?: typeof fetch
  pollIntervalMs?: number
  pollBudgetMs?: number
  requestTimeoutMs?: number
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

/** Poll `/integrations/lark/intent/{id}` until the brain answers. */
export async function pollLarkIntent(options: PollIntentOptions): Promise<LarkIntentResult> {
  const fetchFn = options.fetchFn ?? (globalThis.fetch as typeof fetch | undefined)
  const apiBase = resolveApiBase(options.apiBase)
  const session = options.adapterId ? readAdapterSession(options.adapterId) : getLarkWebSession()
  if (!fetchFn || !session) return { kind: "error", code: "poll_failed" }
  const interval = options.pollIntervalMs ?? 1000
  const budget = options.pollBudgetMs ?? 30_000
  const requestTimeout = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  const clock = options.now ?? Date.now
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const deadline = clock() + budget
  const attempts = Math.max(1, Math.floor(budget / interval))
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const remainingBeforeSleep = deadline - clock()
    if (attempt > 0 && remainingBeforeSleep <= 0) break
    await sleep(Math.min(interval, Math.max(0, remainingBeforeSleep)))
    const remaining = deadline - clock()
    if (remaining <= 0 && attempt > 0) break
    const perReqTimeout = Math.max(1, Math.min(requestTimeout, remaining > 0 ? remaining : budget))
    const response = await fetchWithTimeout(
      fetchFn,
      `${apiBase}/integrations/lark/intent/${encodeURIComponent(options.requestId)}`,
      { headers: { Authorization: `Bearer ${session}` } },
      perReqTimeout
    )
    if (!response) continue
    if (response.status === 401) {
      clearLarkWebSession(options.adapterId)
      return { kind: "error", code: "session_expired" }
    }
    if (response.status === 403) return { kind: "error", code: "forbidden" }
    if (response.status === 404) return { kind: "error", code: "intent_expired" }
    const body = (await response.json().catch(() => ({}))) as {
      status?: string
      result?: Record<string, unknown>
      error?: string
    }
    if (response.status === 200 && body.status === "done" && body.result)
      return { kind: "done", result: body.result }
    if (body.status === "error") {
      if (body.error === "session_revoked") clearLarkWebSession(options.adapterId)
      return { kind: "error", code: body.error ?? "intent_failed" }
    }
  }
  return { kind: "error", code: "timeout" }
}

export interface LarkWorkbenchContext {
  mode: Exclude<LarkWorkbenchMode, "disabled">
  userId: string
  accountId: string
  serverId: string
}

export type LarkWorkbenchOutcome =
  | { kind: "ready"; context: LarkWorkbenchContext }
  | { kind: "login"; loginUrl: string }
  | { kind: "error"; code: string }

/** Workbench launch reuses the same SSO and intent transport as chat entries. */
export async function resolveLarkWorkbench(
  options: Omit<ShortcutFlowOptions, "getTriggerDetail">
): Promise<LarkWorkbenchOutcome> {
  captureLarkSessionFromLocation()
  const adapterId = resolveLaunchAdapterId(parseShortcutLaunch(options.search))
  if (!adapterId) return { kind: "error", code: "adapter_missing" }
  const existing = getLarkWebSession()
  if (existing && decodeJwtPayload(existing)?.adapter_id !== adapterId) clearLarkWebSession()
  const submitted = await submitLarkIntent({
    ...options,
    adapterId,
    path: "/workbench/resolve",
    body: {},
  })
  if (submitted.kind !== "accepted") return submitted
  const settled = await pollLarkIntent({ ...options, adapterId, requestId: submitted.requestId })
  if (settled.kind === "error") return settled
  const { mode, userId, accountId: localAccountId, serverId } = settled.result
  if (
    (mode !== "personal" && mode !== "team" && mode !== "both") ||
    typeof userId !== "string" ||
    !userId ||
    typeof localAccountId !== "string" ||
    !localAccountId ||
    typeof serverId !== "string" ||
    !serverId
  )
    return { kind: "error", code: "workbench_unavailable" }
  return { kind: "ready", context: { mode, userId, accountId: localAccountId, serverId } }
}

export type LarkWorkbenchAccessError =
  | "mode_forbidden"
  | "host_required"
  | "host_mismatch"
  | "team_sign_in_required"
  | "identity_mismatch"
  | "team_unavailable"

/** Verify the paired host is the one serving this bot before opening the shared shell. */
export async function checkLarkPersonalHost(
  context: LarkWorkbenchContext,
  call?: <T>(name: string) => Promise<T>
): Promise<LarkWorkbenchAccessError | null> {
  if (context.mode === "team") return "mode_forbidden"
  try {
    let callHost = call
    if (!callHost) {
      const { transport } = await import("@/lib/tauri")
      callHost = <T>(name: string) => transport.call<T>(name)
    }
    const endpoints = await callHost<{ serverId?: string }>("companion_endpoints")
    const manifest = await callHost<{ hostStateScope?: { accountId?: string } }>(
      "host_feature_manifest"
    )
    return endpoints?.serverId === context.serverId &&
      manifest?.hostStateScope?.accountId === context.accountId
      ? null
      : "host_mismatch"
  } catch {
    return "host_required"
  }
}

/** Read the authorized team collection, never the owner's local project table. */
export async function loadLarkTeamWorkspaces(
  context: LarkWorkbenchContext,
  resolveContext?: typeof import("@/lib/collab/runtime-client").resolveCurrentCollabContext
): Promise<
  | { kind: "ready"; items: Array<{ id: string; name: string }> }
  | { kind: "error"; code: LarkWorkbenchAccessError }
> {
  if (context.mode === "personal") return { kind: "error", code: "mode_forbidden" }
  try {
    const resolve =
      resolveContext ?? (await import("@/lib/collab/runtime-client")).resolveCurrentCollabContext
    const current = await resolve()
    if (!current) return { kind: "error", code: "team_sign_in_required" }
    const membership = await current.client.myMemberships(current.orgId)
    if (membership.userId !== context.userId || current.userId !== context.userId) {
      return { kind: "error", code: "identity_mismatch" }
    }
    const workspaces = await current.client.listWorkspaces(current.orgId)
    return { kind: "ready", items: workspaces.map(({ id, name }) => ({ id, name })) }
  } catch {
    return { kind: "error", code: "team_unavailable" }
  }
}

export type ShortcutFlowOutcome =
  | { kind: "navigate"; conversationKey: string; sessionId?: string; imported?: number }
  | { kind: "login"; loginUrl: string }
  | { kind: "error"; code: string }

export interface ShortcutFlowOptions {
  search: string
  returnTo: string
  /** JSSDK seam: exchange the trigger code for the selected messages. */
  getTriggerDetail: (triggerId: string) => Promise<unknown>
  apiBase?: string
  fetchFn?: typeof fetch
  pollIntervalMs?: number
  pollBudgetMs?: number
  sleep?: (ms: number) => Promise<void>
}

/** Adapter id from the launch query, else from the SSO session's own claim. */
function resolveLaunchAdapterId(launch: ShortcutLaunch): string | undefined {
  const sessionAdapterId = decodeJwtPayload(getLarkWebSession() ?? "")?.adapter_id
  return launch.adapterId ?? (typeof sessionAdapterId === "string" ? sessionAdapterId : undefined)
}

/** Submit one intent and wait for the brain's answer. Shared by both flows. */
async function submitAndPoll(
  path: string,
  body: Record<string, unknown>,
  adapterId: string,
  options: Pick<
    ShortcutFlowOptions,
    "returnTo" | "apiBase" | "fetchFn" | "pollIntervalMs" | "pollBudgetMs" | "sleep"
  >
): Promise<ShortcutFlowOutcome> {
  const submitted = await submitLarkIntent({
    path,
    body,
    adapterId,
    returnTo: options.returnTo,
    apiBase: options.apiBase,
    fetchFn: options.fetchFn,
  })
  if (submitted.kind !== "accepted") return submitted

  const result = await pollLarkIntent({
    requestId: submitted.requestId,
    adapterId,
    apiBase: options.apiBase,
    fetchFn: options.fetchFn,
    pollIntervalMs: options.pollIntervalMs,
    pollBudgetMs: options.pollBudgetMs,
    sleep: options.sleep,
  })
  if (result.kind === "error") return result
  const conversationKey = result.result.conversationKey
  if (typeof conversationKey !== "string" || !conversationKey) {
    return { kind: "error", code: "intent_failed" }
  }
  return {
    kind: "navigate",
    conversationKey,
    sessionId: typeof result.result.sessionId === "string" ? result.result.sessionId : undefined,
    imported: typeof result.result.imported === "number" ? result.result.imported : undefined,
  }
}

/**
 * `+`-menu flow (plan 2026-07-24 P5.2): no trigger code and no message
 * selection — just "start a task bound to this chat". The chat id is the only
 * thing the launch query has to carry, and it is a REQUEST: the brain
 * re-verifies flag, principal and membership before binding anything.
 */
export async function runPlusCreateFlow(
  options: Omit<ShortcutFlowOptions, "getTriggerDetail"> & { idempotencyKey?: string }
): Promise<ShortcutFlowOutcome> {
  const launch = parseShortcutLaunch(options.search)
  const adapterId = resolveLaunchAdapterId(launch)
  if (!adapterId) return { kind: "error", code: "adapter_missing" }
  if (!launch.chatId) return { kind: "error", code: "chat_missing" }

  const idempotencyKey =
    options.idempotencyKey?.trim() ||
    new URLSearchParams(options.search).get("idempotency_key")?.trim() ||
    (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : undefined)

  return submitAndPoll(
    "/plus/create",
    {
      adapterId,
      chatId: launch.chatId,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    },
    adapterId,
    options
  )
}

/**
 * Route one `/lark/shortcut` open to the flow its launch query describes.
 * The console points BOTH the message shortcut and the `+` menu at this page,
 * and only the shortcut carries a trigger code.
 */
export async function runLarkEntryFlow(options: ShortcutFlowOptions): Promise<ShortcutFlowOutcome> {
  const launch = parseShortcutLaunch(options.search)
  return launch.triggerId ? runShortcutImportFlow(options) : runPlusCreateFlow(options)
}

/** Full message-shortcut flow: SSO session → launch query → JSSDK → submit → poll (F03). */
export async function runShortcutImportFlow(
  options: ShortcutFlowOptions
): Promise<ShortcutFlowOutcome> {
  const auth = ensureLarkShortcutSession({
    search: options.search,
    returnTo: options.returnTo,
    apiBase: options.apiBase,
  })
  if (auth.kind !== "ready") return auth
  const launch = parseShortcutLaunch(options.search)
  if (!launch.triggerId) return { kind: "error", code: "trigger_missing" }

  let detail: unknown
  try {
    detail = await options.getTriggerDetail(launch.triggerId)
  } catch {
    return { kind: "error", code: "trigger_detail_failed" }
  }
  const refs = extractMessageRefs(detail)
  const chatId = refs.chatId ?? launch.chatId
  if (!chatId || refs.messageIds.length === 0) {
    return { kind: "error", code: "no_messages_selected" }
  }

  return submitAndPoll(
    "/shortcut/import",
    { adapterId: auth.adapterId, chatId, messageIds: refs.messageIds, triggerId: launch.triggerId },
    auth.adapterId,
    options
  )
}
