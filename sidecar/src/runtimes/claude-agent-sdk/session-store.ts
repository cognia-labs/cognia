// The live `SessionStore` object the Claude Agent SDK wants, backed by the
// Rust host over `host_rpc` (ADR-0090 SDK-parity plan, Stage 4), or kept in
// this process only for a conversation that must leave nothing on disk (the
// `memory` backend, see `createMemorySessionStore`).
//
// The SDK's `sessionStore` option is an object with methods, so it cannot ride
// the JSON wire from the renderer — `SendOptions.claudeAgentSdk.sessionStore`
// carries only a DESCRIPTOR (`{ backend: "host-sqlite", flush }`) and this
// module turns that into the real thing. Everything it does lands in
// `src-tauri/src/agent_session_store/`, which answers `host_rpc` directly, so
// the store works identically on the desktop, under `cognia-server` (no
// renderer at all), and when a phone is driving the desktop.
//
// Two things here are subtler than they look:
//
//   * **Summaries are folded HERE and stored there.** `foldSessionSummary` is a
//     pure function the SDK ships in JavaScript; Rust cannot call it. So the
//     read-fold-write the SDK requires to be atomic is split across a process
//     boundary, and the host's version counter is what closes the gap — see
//     `writeSummary`'s CAS below.
//   * **Appends for one session are serialised in-process.** The SDK batches at
//     ~100ms during a turn and `flush: "eager"` makes every frame its own
//     batch, so two appends for the same session are routinely in flight at
//     once. Without the chain their folds would race and one would be lost.

import { realpath } from "node:fs/promises"
import { resolve } from "node:path"
import type {
  SessionKey,
  SessionStoreEntry,
  SessionSummaryEntry,
} from "@anthropic-ai/claude-agent-sdk"
import type { HostRpcCaller } from "../../tools/state/host-background-shells.ts"
import { foldSessionSummary, InMemorySessionStore } from "@anthropic-ai/claude-agent-sdk"

/** How many times a losing CAS re-reads and re-folds before giving up. */
export const SUMMARY_CAS_ATTEMPTS = 5

/**
 * Stable string for one session key, used to key the serialisation chain.
 *
 * NUL-separated because it is the one byte that cannot appear in a
 * `projectKey` (a sanitized cwd) or a session id, so `{a, b|c}` and `{a|b, c}`
 * can never collapse onto one chain and serialise two unrelated sessions
 * against each other.
 */
export function sessionChainKey(key: SessionKey | undefined) {
  return `${key?.projectKey ?? ""}\u0000${key?.sessionId ?? ""}`
}

/**
 * Run `task` after every task already queued for `chainKey`.
 *
 * A plain map of promises, not a lock library: the chain is per session and
 * lives exactly as long as the session's traffic, and a rejected task must not
 * poison the queue for the next one (hence the `.catch` before chaining).
 *
 */
export function serialize<T>(
  chains: Map<string, Promise<unknown>>,
  chainKey: string,
  task: () => Promise<T>
) {
  const previous = chains.get(chainKey) ?? Promise.resolve()
  const next = previous.then(task, task)
  // Keep the map from growing one entry per session for the process lifetime:
  // drop it once this task is the last one queued. The identity check is
  // against `settled` — the value actually stored — not against `next`, which
  // is only what callers await.
  const forget = () => {
    if (chains.get(chainKey) === settled) chains.delete(chainKey)
  }
  const settled = next.then(forget, forget)
  chains.set(chainKey, settled)
  return next
}

/**
 * Build the SDK-facing store.
 *
 */
export interface SessionStoreDeps {
  /** The stored project, only when the new query executes in a different directory. */
  originalDir?: string | null
  hostRpc: HostRpcCaller
  scope?: { tenant?: string; workspace?: string }
  log?: (level: "warn", message: string) => void
  foldSummary?: typeof foldSessionSummary
}
interface StoreReply {
  removed?: number
  inserted?: number
  summary?: (SessionSummaryEntry & { version?: number }) | null
  ok?: boolean
  entries?: SessionStoreEntry[] | null
  sessions?: { sessionId: string; mtime: number }[]
  summaries?: SessionSummaryEntry[]
  subkeys?: string[]
}
export interface StoreSendOptions {
  cwd?: string
  execution?: { tenantId?: string; hostRef?: string }
  claudeAgentSdk?: {
    version?: number
    sessionStore?: { backend?: string; workspace?: string | null }
  }
}
// Every query and every management frame builds its own adapter. The write
// queue has to follow the actual database key across those instances.
const writes = new Map<string, Promise<unknown>>()

// The SDK exposes no project-key function. Match its SessionKey encoding
// (including long paths) only for cross-directory resume. A contract test
// compares this mapping with the actual SDK's listSessions for both forms.
async function originalProjectKey(dir: string | null) {
  const path = resolve(dir ?? ".")
  const resolved = await realpath(path).catch(() => path)
  const canonical = process.platform === "darwin" ? resolved.normalize("NFC") : resolved
  const sanitized = canonical.replace(/[^a-zA-Z0-9]/g, "-")
  if (sanitized.length <= 200) return sanitized
  let hash = 0
  for (let i = 0; i < canonical.length; i++) hash = (31 * hash + canonical.charCodeAt(i)) | 0
  return sanitized.slice(0, 200) + "-" + Math.abs(hash).toString(36)
}

export function createHostSessionStore({
  originalDir,
  hostRpc,
  scope = {},
  log = () => {},
  foldSummary,
}: SessionStoreDeps) {
  const fold = foldSummary ?? foldSessionSummary
  const original = originalDir === undefined ? undefined : originalProjectKey(originalDir)
  const scopedKey = async (key: SessionKey) =>
    original ? { ...key, projectKey: await original } : key
  const writeKey = (key: SessionKey) =>
    JSON.stringify([scope.tenant, scope.workspace, sessionChainKey(key)])

  const call = async (method: string, params: Record<string, unknown>): Promise<StoreReply> =>
    (await hostRpc.call(`sessionStore.${method}`, { scope, ...params })) as StoreReply

  /**
   * Read the current summary, fold the new entries into it, write it back.
   * Retries on a losing CAS: someone else wrote between our read and our write,
   * so our fold started from state that no longer exists.
   *
   * Failure here is logged, never thrown. The transcript rows are already
   * committed at this point, and turning a summary race into a rejected
   * `append()` would make the SDK retry the whole batch and eventually emit a
   * `mirror_error` — reporting data loss that did not happen.
   */
  async function maintainSummary(key: SessionKey, entries: SessionStoreEntry[]) {
    for (let attempt = 0; attempt < SUMMARY_CAS_ATTEMPTS; attempt += 1) {
      const { summary } = await call("readSummary", {
        projectKey: key.projectKey,
        sessionId: key.sessionId,
      })
      const previous = summary
        ? { sessionId: summary.sessionId, mtime: summary.mtime, data: summary.data }
        : undefined
      // `mtime` is the STORAGE write time and the host stamps it; passing ours
      // would defeat the SDK's staleness check, which compares this against
      // `listSessions()`'s mtime from the same clock.
      const folded = fold(previous, key, entries)
      const result = await call("writeSummary", {
        projectKey: key.projectKey,
        sessionId: key.sessionId,
        data: folded.data,
        expectedVersion: summary?.version,
      })
      if (result?.ok) return
    }
    log(
      "warn",
      `sessionStore: gave up folding the summary for ${key.sessionId} after ` +
        `${SUMMARY_CAS_ATTEMPTS} attempts; listSessions will fall back to load()`
    )
  }

  return {
    /**
     * Mirror a batch. Called AFTER the subprocess's own local write, so this
     * is a copy — durability is already guaranteed on disk.
     */
    async append(key: SessionKey, entries: SessionStoreEntry[] | null) {
      if (!Array.isArray(entries) || entries.length === 0) return
      key = await scopedKey(key)
      await serialize(writes, writeKey(key), async () => {
        const { inserted } = await call("append", { key, entries })
        // Subagent transcripts are deliberately excluded from the summary: the
        // SDK's fold describes the MAIN conversation, and folding a subagent's
        // entries into it would inflate the parent's counts with turns the user
        // never sees in that thread.
        if (key.subpath || inserted === 0) return
        try {
          await maintainSummary(key, entries)
        } catch (error) {
          // listSessions fills missing/stale summaries from the committed rows.
          log("warn", `sessionStore: summary unavailable for ${key.sessionId}: ${String(error)}`)
        }
      })
    },

    /** Load a full transcript for resume. `null` = never written. */
    async load(key: SessionKey) {
      const { entries } = await call("load", { key: await scopedKey(key) })
      return entries ?? null
    },

    async listSessions(projectKey: string) {
      const { sessions } = await call("listSessions", {
        projectKey: (await original) ?? projectKey,
      })
      return sessions ?? []
    },

    /**
     * The single round-trip `listSessions({ sessionStore })` prefers. Entries
     * are returned in the SDK's own shape — the host's `version` is ours and
     * is stripped here rather than leaking into SDK state.
     */
    async listSessionSummaries(projectKey: string) {
      const { summaries } = await call("listSummaries", {
        projectKey: (await original) ?? projectKey,
      })
      return (summaries ?? []).map(({ sessionId, mtime, data }) => ({ sessionId, mtime, data }))
    },

    async delete(key: SessionKey) {
      key = await scopedKey(key)
      const { removed } = await serialize(writes, writeKey(key), () => call("delete", { key }))
      if (removed === 0) throw new Error("session_not_found")
      if (!Number.isSafeInteger(removed) || (removed ?? 0) < 1)
        throw new Error("delete_unconfirmed")
    },

    async listSubkeys(key: SessionKey) {
      key = await scopedKey(key)
      const { subkeys } = await call("listSubkeys", {
        projectKey: key.projectKey,
        sessionId: key.sessionId,
      })
      return subkeys ?? []
    },
  }
}

/**
 * In-memory conversations, one SDK `InMemorySessionStore` per tenant +
 * workspace scope — the same isolation the host store gets from `storeScope`,
 * so one tenant's session API can never read another's. `sessions` counts the
 * main conversations held, so a scope whose last one is deleted is dropped
 * whole instead of lingering for the process lifetime.
 */
const memoryScopes = new Map<string, { store: InMemorySessionStore; sessions: Set<string> }>()

/** How many scopes hold an in-memory conversation right now (tests, diagnostics). */
export function memorySessionScopeCount() {
  return memoryScopes.size
}

/**
 * A store that keeps the conversation in this process only (`backend: "memory"`).
 *
 * Every query and management frame builds its own adapter, so the data lives
 * in the module-level scope map: turn two of a conversation resumes from what
 * turn one's adapter appended. It never touches disk and dies with the
 * process; the owning CLI session deletes its conversations through the
 * session API (`deleteSession`) when it closes, which empties the scope.
 *
 * The SDK still writes its own local transcript before it mirrors here, so a
 * query using this store must also run on a private config home — see
 * `private-config-home.ts`. A store-backed resume materializes into the SDK's
 * own temporary directory, which it removes when the query closes.
 */
export function createMemorySessionStore({
  originalDir,
  scope,
}: {
  /** The stored project, only when the new query executes in a different directory. */
  originalDir?: string | null
  scope: { tenant: string; workspace: string }
}) {
  const slot = JSON.stringify([scope.tenant, scope.workspace])
  const original = originalDir === undefined ? undefined : originalProjectKey(originalDir)
  const scopedKey = async (key: SessionKey) =>
    original ? { ...key, projectKey: await original } : key
  const held = () => memoryScopes.get(slot)

  return {
    async append(key: SessionKey, entries: SessionStoreEntry[] | null) {
      if (!Array.isArray(entries) || entries.length === 0) return
      key = await scopedKey(key)
      let scoped = held()
      if (!scoped) {
        scoped = { store: new InMemorySessionStore(), sessions: new Set() }
        memoryScopes.set(slot, scoped)
      }
      // A subagent transcript belongs to its parent conversation: deleting the
      // parent removes it, so it is counted under the parent's key.
      scoped.sessions.add(sessionChainKey({ projectKey: key.projectKey, sessionId: key.sessionId }))
      await scoped.store.append(key, entries)
    },

    async load(key: SessionKey) {
      const scoped = held()
      return scoped ? scoped.store.load(await scopedKey(key)) : null
    },

    async listSessions(projectKey: string) {
      const scoped = held()
      return scoped ? scoped.store.listSessions((await original) ?? projectKey) : []
    },

    async listSessionSummaries(projectKey: string) {
      const scoped = held()
      return scoped ? scoped.store.listSessionSummaries((await original) ?? projectKey) : []
    },

    /** Same contract as the host store: deleting nothing is `session_not_found`. */
    async delete(key: SessionKey) {
      key = await scopedKey(key)
      const scoped = held()
      const chainKey = sessionChainKey({ projectKey: key.projectKey, sessionId: key.sessionId })
      if (!scoped || (!key.subpath && !scoped.sessions.has(chainKey)))
        throw new Error("session_not_found")
      await scoped.store.delete(key)
      if (key.subpath) return
      scoped.sessions.delete(chainKey)
      if (scoped.sessions.size === 0 && memoryScopes.get(slot) === scoped) {
        scoped.store.clear()
        memoryScopes.delete(slot)
      }
    },

    async listSubkeys(key: SessionKey) {
      const scoped = held()
      if (!scoped) return []
      key = await scopedKey(key)
      return scoped.store.listSubkeys({ projectKey: key.projectKey, sessionId: key.sessionId })
    },
  }
}

/** Whether a send keeps its Claude Agent SDK conversation in memory only. */
export function usesMemorySessionStore(sendOptions: StoreSendOptions | undefined) {
  return sendOptions?.claudeAgentSdk?.sessionStore?.backend === "memory"
}

/**
 * Build a store from `SendOptions.claudeAgentSdk.sessionStore`, or `null` when
 * the send asked for none.
 *
 * The descriptor's `backend` is an enum on purpose (see the contract): a
 * renderer must not be able to name where session data lands. An unknown
 * backend returns null with a warning rather than falling back to a default —
 * silently persisting somewhere other than the caller asked is worse than not
 * persisting.
 *
 */
export function sessionStoreFromSendOptions(
  sendOptions: StoreSendOptions | undefined,
  { hostRpc, log = () => {} }: { hostRpc?: HostRpcCaller | null; log?: SessionStoreDeps["log"] }
) {
  const descriptor = sendOptions?.claudeAgentSdk?.sessionStore
  if (!descriptor) return null
  const originalDir = descriptor.workspace !== sendOptions?.cwd ? descriptor.workspace : undefined
  if (descriptor.backend === "memory") {
    return createMemorySessionStore({ scope: storeScope(sendOptions), originalDir })
  }
  if (descriptor.backend !== "host-sqlite") {
    log("warn", `sessionStore: unknown backend "${descriptor.backend}" — persistence is off`)
    return null
  }
  if (!hostRpc) {
    log("warn", "sessionStore: no host_rpc channel on this host — persistence is off")
    return null
  }
  return createHostSessionStore({
    hostRpc,
    scope: storeScope(sendOptions),
    originalDir,
    log,
  })
}

/**
 * Tenant + workspace for a send.
 *
 * Read from the FROZEN execution spec, never from the SDK key: the key's
 * `projectKey` is caller-supplied, so deriving isolation from it would let a
 * crafted value cross a boundary. `hostRef` is the coarsest honest tenant a
 * single-tenant desktop has; a multi-tenant deployment sets `tenantId`
 * explicitly and this picks it up without a schema change.
 *
 */
export function storeScope(sendOptions: StoreSendOptions | undefined) {
  const execution = sendOptions?.execution
  const descriptor = sendOptions?.claudeAgentSdk?.sessionStore
  const persistedWorkspace =
    descriptor && Object.hasOwn(descriptor, "workspace") ? descriptor.workspace : undefined
  return {
    tenant: String(execution?.tenantId ?? execution?.hostRef ?? "default"),
    workspace:
      persistedWorkspace === null
        ? "default"
        : String(persistedWorkspace ?? sendOptions?.cwd ?? "default"),
  }
}
