// Top-level Claude Agent SDK session functions (ADR-0090 plan Stage 4).
//
// These are MODULE-level exports, not `Query` methods: they read and mutate
// session transcripts without a live session, so they cannot ride the `control`
// frame (which resolves a running query by id). They get their own frame:
//
//   out: { type: "session_api", requestId, method, params }
//   in:  { type: "session_api_response", requestId, ok, result?, error? }
//
// The allowlist is the same defence as `control.ts`: a malformed or hostile
// frame must never reflectively reach an arbitrary SDK export. Everything here
// is pure routing + validation, so it is unit-testable without a live SDK — the
// actual functions are injected.

import type { StoreSendOptions } from "./session-store.ts"
import type { SessionStore } from "@anthropic-ai/claude-agent-sdk"
import {
  archiveSession,
  deleteSession,
  forkSession,
  getSessionInfo,
  getSessionMessages,
  getSubagentMessages,
  importSessionToStore,
  listSessions,
  listSubagents,
  renameSession,
  resolveSettings,
  tagSession,
  unarchiveSession,
} from "@anthropic-ai/claude-agent-sdk"
import { buildSessionApiResponse } from "../../shared/wire/session-api.ts"

/**
 * Allowlisted methods, mapped to how each one is called.
 *
 * `mutates` drives one thing: a read is safe to serve on any session, a write
 * is not, and the caller needs to know which is which without reading the SDK
 * docs. `store` marks the methods that take a `SessionStore` — the sidecar
 * builds it, the caller only ever names the descriptor.
 */
export const SESSION_API_METHODS = {
  listSessions: { mutates: false, store: true },
  getSessionInfo: { mutates: false, store: true },
  getSessionMessages: { mutates: false, store: true },
  listSubagents: { mutates: false, store: true },
  getSubagentMessages: { mutates: false, store: true },
  renameSession: { mutates: true, store: true },
  tagSession: { mutates: true, store: true },
  archiveSession: { mutates: true, store: false },
  unarchiveSession: { mutates: true, store: false },
  deleteSession: { mutates: true, store: true },
  forkSession: { mutates: true, store: true },
  importSessionToStore: { mutates: true, store: true },
  // Reads the settings layers only — no session, no store.
  resolveSettings: { mutates: false, store: false },
}

export function isSessionApiMethod(method: unknown): method is keyof typeof SESSION_API_METHODS {
  return typeof method === "string" && Object.hasOwn(SESSION_API_METHODS, method)
}

/** Default SDK bindings. Injectable so the routing can be tested without one. */
export const DEFAULT_SESSION_API = {
  listSessions,
  getSessionInfo,
  getSessionMessages,
  listSubagents,
  getSubagentMessages,
  renameSession,
  tagSession,
  archiveSession,
  unarchiveSession,
  deleteSession,
  forkSession,
  importSessionToStore,
  resolveSettings,
}

const str = (v: unknown) => typeof v === "string" && v.length > 0

/**
 * Validate a call's params. Returns an error code, or null when it is fine.
 *
 * Four of these mutate a user's transcripts on disk — `deleteSession` removes
 * one outright — so a missing id must be refused here rather than reaching the
 * SDK, where an empty string can mean "search every project directory".
 */
export function sessionApiParamError(method: unknown, params?: Record<string, unknown> | null) {
  const p = params ?? {}
  if (p.dir !== undefined && !str(p.dir)) return "invalid_dir"
  if (p.cwd !== undefined && !str(p.cwd)) return "invalid_cwd"
  if (p.limit !== undefined && (!Number.isSafeInteger(p.limit) || Number(p.limit) <= 0))
    return "invalid_limit"
  if (p.offset !== undefined && (!Number.isSafeInteger(p.offset) || Number(p.offset) < 0))
    return "invalid_offset"
  if (p.includeSystemMessages !== undefined && typeof p.includeSystemMessages !== "boolean")
    return "invalid_include_system_messages"
  if (p.includeWorktrees !== undefined && typeof p.includeWorktrees !== "boolean")
    return "invalid_include_worktrees"
  if (p.includeProgrammatic !== undefined && typeof p.includeProgrammatic !== "boolean")
    return "invalid_include_programmatic"
  if (method === "forkSession") {
    if (p.title !== undefined && !str(p.title)) return "invalid_title"
    if (p.upToMessageId !== undefined && !str(p.upToMessageId)) return "invalid_message_id"
  }
  switch (method) {
    case "listSessions":
    case "resolveSettings":
      return null
    case "getSessionInfo":
    case "getSessionMessages":
    case "listSubagents":
    case "archiveSession":
    case "unarchiveSession":
    case "deleteSession":
    case "forkSession":
    case "importSessionToStore":
      return str(p.sessionId) ? null : "invalid_session_id"
    case "getSubagentMessages":
      if (!str(p.sessionId)) return "invalid_session_id"
      return str(p.agentId) ? null : "invalid_agent_id"
    case "renameSession":
      if (!str(p.sessionId)) return "invalid_session_id"
      return str(p.title) ? null : "invalid_title"
    case "tagSession":
      if (!str(p.sessionId)) return "invalid_session_id"
      // `null` is the documented "clear the tag" value, so it must pass.
      return p.tag === null || str(p.tag) ? null : "invalid_tag"
    default:
      return "unknown_method"
  }
}

/**
 * Invoke one allowlisted method.
 *
 * `store` is the live `SessionStore` (or null). It is attached to `options`
 * rather than taken from the params so a caller cannot ask for a different
 * store than its own session's — the descriptor names a backend, never a
 * location, and this is where that guarantee is enforced.
 *
 */
export type SessionApi = {
  [K in keyof typeof DEFAULT_SESSION_API]: (
    ...args: Parameters<(typeof DEFAULT_SESSION_API)[K]>
  ) => unknown
}
export interface SessionApiCall {
  method: unknown
  params?: Record<string, unknown> | null
  store?: SessionStore | null
  api?: SessionApi
  sendOptions?: StoreSendOptions
}
export async function callSessionApi({
  method,
  params,
  sendOptions,
  store,
  api = DEFAULT_SESSION_API,
}: SessionApiCall) {
  if (!isSessionApiMethod(method)) throw new Error("unknown_method")
  const paramError = sessionApiParamError(method, params)
  if (paramError) throw new Error(paramError)

  const p = (params ?? {}) as {
    sessionId: string
    agentId: string
    title: string
    tag: string | null
    dir?: string
    cwd?: string
    limit?: number
    offset?: number
    includeSystemMessages?: boolean
    includeWorktrees?: boolean
    includeProgrammatic?: boolean
    upToMessageId?: string
  }
  if (method === "resolveSettings") {
    const cwd = p.cwd ?? sendOptions?.cwd
    return api.resolveSettings(cwd ? { cwd } : {})
  }
  // The SDK derives projectKey from dir for both files and external stores.
  // A request for a specific backend must never mutate a different copy.
  const descriptor = sendOptions?.claudeAgentSdk?.sessionStore
  if (descriptor && !store) throw new Error("no_session_store")
  const scope = descriptor?.workspace === undefined ? sendOptions?.cwd : descriptor.workspace
  if (store && scope !== undefined && p.dir && p.dir !== scope)
    throw new Error("session_scope_mismatch")
  const dir = p.dir ?? scope
  const options = {
    ...(dir ? { dir } : {}),
    ...(store ? { sessionStore: store } : {}),
  }
  const page = {
    ...(p.limit !== undefined ? { limit: p.limit } : {}),
    ...(p.offset !== undefined ? { offset: p.offset } : {}),
  }

  switch (method) {
    case "listSessions":
      return api.listSessions({
        ...options,
        ...page,
        ...(p.includeWorktrees !== undefined ? { includeWorktrees: p.includeWorktrees } : {}),
        ...(p.includeProgrammatic !== undefined
          ? { includeProgrammatic: p.includeProgrammatic }
          : {}),
      })
    case "getSessionInfo":
      return api.getSessionInfo(p.sessionId, options)
    case "getSessionMessages":
      // The SDK returns the COMPACTED chain here. Callers that need the raw
      // history read the store directly — noted so nobody "fixes" a short
      // result by re-reading through this path.
      return api.getSessionMessages(p.sessionId, {
        ...options,
        ...page,
        ...(p.includeSystemMessages !== undefined
          ? { includeSystemMessages: p.includeSystemMessages }
          : {}),
      })
    case "listSubagents":
      return api.listSubagents(p.sessionId, options)
    case "getSubagentMessages":
      return api.getSubagentMessages(p.sessionId, p.agentId, { ...options, ...page })
    case "renameSession":
      return api.renameSession(p.sessionId, p.title, options)
    case "tagSession":
      return api.tagSession(p.sessionId, p.tag, options)
    case "archiveSession":
      return api.archiveSession(p.sessionId, dir ? { dir } : {})
    case "unarchiveSession":
      return api.unarchiveSession(p.sessionId, dir ? { dir } : {})
    case "deleteSession":
      return api.deleteSession(p.sessionId, options)
    case "forkSession":
      return api.forkSession(p.sessionId, {
        ...options,
        ...(p.title ? { title: p.title } : {}),
        ...(p.upToMessageId ? { upToMessageId: p.upToMessageId } : {}),
      })
    case "importSessionToStore": {
      // The one method that REQUIRES a store: without one there is nothing to
      // import into, and the SDK would throw further away from the caller.
      if (!store) throw new Error("no_session_store")
      return api.importSessionToStore(p.sessionId, store, dir ? { dir } : {})
    }
    default:
      throw new Error("unknown_method")
  }
}

/** Shape the response frame. Mirrors `buildControlResponse`. */
export { buildSessionApiResponse }

/**
 * Handle one inbound `session_api` frame. Never throws — like the control
 * handler, a bad request must not fault the host.
 *
 */
export async function handleSessionApi(
  msg:
    | {
        requestId?: unknown
        method?: unknown
        params?: Record<string, unknown> | null
        sendOptions?: StoreSendOptions
      }
    | null
    | undefined,
  {
    emit,
    store = null,
    api = DEFAULT_SESSION_API,
  }: {
    emit: (frame: { type: string; [key: string]: unknown }) => void
    store?: SessionStore | null
    api?: SessionApi
  }
) {
  const { requestId, method, params, sendOptions } = msg ?? {}
  try {
    const result = await callSessionApi({ method, params, store, api, sendOptions })
    emit(buildSessionApiResponse({ requestId, method, ok: true, result }))
  } catch (err) {
    emit(
      buildSessionApiResponse({
        requestId,
        method,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      })
    )
  }
}
