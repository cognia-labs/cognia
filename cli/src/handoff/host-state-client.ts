/**
 * HTTP and SSE client for attaching to a running Cognia desktop or headless HostState server
 * for session handoff, event streaming, and attached-host discovery.
 */

import type {
  AllowedHostStateIntent,
  HostStateActionReceipt,
  HostStateAction,
  HostStateAppliedAction,
  HostStateSnapshotRequest,
  HostStateSnapshot,
  HostStateStatus,
  HostStateSubmitRequest,
  HostStateSubmitResponse,
} from "@cognia/agent-config-types/host-state"
import {
  isHostStateAction,
  isHostStateAppliedAction,
  isHostStateSnapshot,
  isHostStateStatus,
  isHostStateSubmitResponse,
} from "@cognia/agent-config-types/host-state"
import {
  isAgentEventEnvelope,
  type AgentEventEnvelope,
} from "@cognia/agent-config-types/agent-execution"

import { DEV_TOKEN_HEADER, type HandoffClientDeps } from "./client"
import type { BridgeEndpoint } from "./endpoint"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { randomUUID } from "node:crypto"

import { detectDesktop } from "./client"
import { resolveHome } from "../config/load"
import { withCliFileLockSync } from "../plugin/file-lock"
import { readTextFileOrNull, writeAtomicFileSync } from "../util/fs"
import { sessionIndexChannel, sessionStateChannel } from "@cognia/agent-config-types/host-state"
import { stringFlag, type ParsedArgs } from "../cli/args"
import { realOutput, type OutputSink } from "../cli/output"

const EMPTY_POLL_FLOOR_MS = 50

function waitAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    signal.addEventListener("abort", onAbort, { once: true })
  })
}

const HOST_STATE_BASE_PATH = "/api/dev/host-state"

/** Sequence-gap metadata reported when the SSE event stream misses buffered events. */
export interface AgentEventsGapInfo {
  /** Highest cursor carried by this gap response (end of retained tail). */
  latestCursor: number
  /** Cursor immediately preceding the first retained event in this response. */
  retainedStartCursor: number
  /** Retained events still held by the Host ring after the evicted hole. */
  retainedEvents: readonly AgentEventEnvelope[]
}

/** Client interface for querying sessions, sending turns, and streaming events from HostState. */
export interface LocalHostStateClient {
  snapshot(request: HostStateSnapshotRequest, signal?: AbortSignal): Promise<HostStateSnapshot>
  submit(request: HostStateSubmitRequest, signal?: AbortSignal): Promise<HostStateSubmitResponse>
  status(
    request: { accountId: string; runtimeTargetId: string },
    signal?: AbortSignal
  ): Promise<HostStateStatus>
  nextEvents(afterHostSeq: number, signal?: AbortSignal): Promise<HostStateAppliedAction[]>
  subscribe(
    afterHostSeq: number,
    onEvent: (event: HostStateAppliedAction) => void | Promise<void>,
    signal: AbortSignal,
    onResyncRequired?: () => Promise<number>
  ): Promise<void>
  nextAgentEvents(signal?: AbortSignal): Promise<AgentEventEnvelope[]>
  subscribeAgentEvents(
    onEvent: (event: AgentEventEnvelope) => void,
    signal: AbortSignal,
    onResyncRequired?: (latestCursor: number, info?: AgentEventsGapInfo) => Promise<number | void>,
    registerReplay?: (readTail: () => Promise<void>) => void
  ): Promise<void>
}

const DEFAULT_BRIDGE_REQUEST_TIMEOUT_MS = 15_000

function defaultBridgeTimeout(signal?: AbortSignal): AbortSignal | undefined {
  if (signal) return signal
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return AbortSignal.timeout(DEFAULT_BRIDGE_REQUEST_TIMEOUT_MS)
  }
  return undefined
}

/** Create an HTTP/SSE client connected to a local Cognia HostState server. */
export function createLocalHostStateClient(
  endpoint: BridgeEndpoint,
  deps: Pick<HandoffClientDeps, "fetch"> = {}
): LocalHostStateClient {
  const fetcher = deps.fetch ?? fetch

  const post = async <T>(path: string, payload: unknown, signal?: AbortSignal): Promise<T> => {
    const effectiveSignal = defaultBridgeTimeout(signal)
    const response = await fetcher(`${endpoint.baseUrl}${HOST_STATE_BASE_PATH}/${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [DEV_TOKEN_HEADER]: endpoint.devToken,
      },
      body: JSON.stringify(payload),
      ...(effectiveSignal ? { signal: effectiveSignal } : {}),
    })
    if (!response.ok) throw new Error(`host_state_bridge_http_${response.status}`)
    const envelope = (await response.json()) as { ok?: unknown; result?: unknown; error?: unknown }
    if (envelope.ok !== true || !("result" in envelope)) {
      if (typeof envelope.error === "string") throw new Error(envelope.error)
      throw new Error("host_state_bridge_malformed")
    }
    return envelope.result as T
  }

  const nextEvents = async (
    afterHostSeq: number,
    signal?: AbortSignal
  ): Promise<HostStateAppliedAction[]> => {
    const response = await fetcher(
      `${endpoint.baseUrl}${HOST_STATE_BASE_PATH}/events?afterHostSeq=${afterHostSeq}`,
      {
        headers: { [DEV_TOKEN_HEADER]: endpoint.devToken },
        signal,
      }
    )
    if (!response.ok) throw new Error(`host_state_events_http_${response.status}`)
    const envelope = (await response.json()) as {
      ok?: unknown
      events?: unknown
      gap?: unknown
    }
    if (envelope.ok !== true || !Array.isArray(envelope.events)) {
      throw new Error("host_state_events_malformed")
    }
    // The Host retains only a bounded replay window; past it, resuming from the
    // cursor would silently skip actions.
    if (envelope.gap === true) throw new Error("host_state_resync_required")
    if (!envelope.events.every(isHostStateAppliedAction)) {
      throw new Error("host_state_events_malformed")
    }
    return envelope.events
  }

  const pollAgentEvents = async (
    afterCursor: number,
    signal?: AbortSignal
  ): Promise<{ cursor: number; events: AgentEventEnvelope[]; gap: boolean }> => {
    const response = await fetcher(
      `${endpoint.baseUrl}${HOST_STATE_BASE_PATH}/agent-events?afterCursor=${afterCursor}`,
      {
        headers: { [DEV_TOKEN_HEADER]: endpoint.devToken },
        signal,
      }
    )
    if (!response.ok) throw new Error(`host_state_agent_events_http_${response.status}`)
    const envelope = (await response.json()) as {
      ok?: unknown
      events?: unknown
      cursor?: unknown
      gap?: unknown
    }
    if (
      envelope.ok !== true ||
      !Array.isArray(envelope.events) ||
      typeof envelope.cursor !== "number" ||
      !Number.isSafeInteger(envelope.cursor) ||
      envelope.cursor < afterCursor ||
      !envelope.events.every(isAgentEventEnvelope)
    ) {
      throw new Error("host_state_agent_events_malformed")
    }
    return { cursor: envelope.cursor, events: envelope.events, gap: envelope.gap === true }
  }

  const nextAgentEvents = async (signal?: AbortSignal): Promise<AgentEventEnvelope[]> => {
    const result = await pollAgentEvents(0, signal)
    if (result.gap) throw new Error("host_state_agent_events_resync_required")
    return result.events
  }

  return {
    async snapshot(request, signal) {
      const result = await post<unknown>("snapshot", request, signal)
      if (!isHostStateSnapshot(result)) throw new Error("host_state_snapshot_malformed")
      return result
    },
    async submit(request, signal) {
      const result = await post<unknown>("submit", request, signal)
      if (!isHostStateSubmitResponse(result)) throw new Error("host_state_submit_malformed")
      return result
    },
    async status(request, signal) {
      const result = await post<unknown>("status", request, signal)
      if (!isHostStateStatus(result)) throw new Error("host_state_status_malformed")
      return result
    },
    nextEvents,
    nextAgentEvents,
    async subscribe(afterHostSeq, onEvent, signal, onResyncRequired) {
      let cursor = afterHostSeq
      while (!signal.aborted) {
        const startedAt = Date.now()
        let events: HostStateAppliedAction[]
        try {
          events = await nextEvents(cursor, signal)
        } catch (error) {
          if (
            error instanceof Error &&
            error.message === "host_state_resync_required" &&
            onResyncRequired
          ) {
            cursor = await onResyncRequired()
            continue
          }
          throw error
        }
        if (events.length === 0) {
          const elapsed = Date.now() - startedAt
          if (elapsed < EMPTY_POLL_FLOOR_MS) {
            await waitAbortable(EMPTY_POLL_FLOOR_MS - elapsed, signal)
          }
          continue
        }
        for (const event of events) {
          if (signal.aborted) return
          if (event.hostSeq <= cursor) continue
          // `hostSeq` is one global counter, so the bridge stream is contiguous.
          // A jump means events were lost; resuming would silently skip actions,
          // so surface it and let the caller re-snapshot.
          if (cursor > 0 && event.hostSeq !== cursor + 1) {
            if (onResyncRequired) {
              cursor = await onResyncRequired()
              break
            }
            throw new Error("host_state_sequence_gap")
          }
          cursor = event.hostSeq
          await onEvent(event)
        }
      }
    },
    async subscribeAgentEvents(onEvent, signal, onResyncRequired, registerReplay) {
      const MAX_CONSECUTIVE_GAPS = 5
      let cursor = 0
      let consecutiveGaps = 0
      const deliver = (page: Awaited<ReturnType<typeof pollAgentEvents>>) => {
        // The normal long poll and a turn-boundary read share this cursor.
        // Deliver each event exactly once whichever response arrived first.
        const start = page.cursor - page.events.length
        for (let i = Math.max(0, cursor - start); i < page.events.length; i++) {
          onEvent(page.events[i]!)
        }
        cursor = Math.max(cursor, page.cursor)
      }
      const recover = async (result: Awaited<ReturnType<typeof pollAgentEvents>>) => {
        if (signal.aborted) return
        if (!onResyncRequired || ++consecutiveGaps > MAX_CONSECUTIVE_GAPS)
          throw new Error("host_state_agent_events_resync_required")
        const retainedStartCursor = Math.max(0, result.cursor - result.events.length)
        const resyncedCursor = await onResyncRequired(result.cursor, {
          latestCursor: result.cursor,
          retainedStartCursor,
          retainedEvents: result.events,
        })
        if (signal.aborted) return
        // The other reader may have advanced the cursor while the snapshot
        // was in flight. Never replay a frame it already delivered.
        cursor = Math.max(
          cursor,
          typeof resyncedCursor === "number" &&
            Number.isSafeInteger(resyncedCursor) &&
            resyncedCursor >= 0
            ? resyncedCursor
            : retainedStartCursor
        )
        if (result.events.length && result.cursor > cursor) consecutiveGaps = 0
        deliver(result)
      }
      registerReplay?.(async () => {
        // Include the last seen record to request an immediate replay of
        // the tail instead of waiting for a future turn to wake the poll.
        const page = await pollAgentEvents(Math.max(0, cursor - 1), signal)
        if (page.gap && page.cursor - page.events.length > cursor) await recover(page)
        else deliver(page)
      })
      while (!signal.aborted) {
        const startedAt = Date.now()
        const result = await pollAgentEvents(cursor, signal)
        if (result.gap) {
          await recover(result)
          continue
        }
        consecutiveGaps = 0
        deliver(result)
        if (result.events.length === 0) {
          if (!signal.aborted) {
            const elapsed = Date.now() - startedAt
            if (elapsed < EMPTY_POLL_FLOOR_MS) {
              await waitAbortable(EMPTY_POLL_FLOOR_MS - elapsed, signal)
            }
          }
          continue
        }
      }
    },
  }
}

/** Persisted connection record identifying a currently attached HostState server. */
export interface AttachedHostStateRecord {
  accountId: string
  runtimeTargetId: string
  hostId: string
  hostGeneration: number
  sessionId?: string
  attachedAt: number
}

/** Return the filesystem path where the attached HostState record is persisted. */
export function attachedHostStatePath(home = resolveHome(process.env, os.homedir())): string {
  return path.join(home, "attached-host.json")
}

export interface HostStateCommandDeps extends HandoffClientDeps {
  out?: OutputSink
  home?: string
  /** A mounted pane owns its connection. The launch pane also saves the next
   * launch's default, independently of any other pane or terminal. */
  pane?: { remember: boolean; record?: AttachedHostStateRecord }
  writeFile?: (file: string, value: string) => void
  readFile?: (file: string) => string | null
  removeFile?: (file: string) => void
}

/**
 * Host-state files for an incognito chat: the attachment record and the outbox
 * live in this object for the life of the session and never reach disk, so an
 * incognito launch neither restores the saved attachment nor leaves its
 * messages in `attached-host-outbox.json`.
 */
export function createTransientHostStateDeps(home?: string): HostStateCommandDeps {
  const files = new Map<string, string>()
  return {
    ...(home === undefined ? {} : { home }),
    readFile: (file) => files.get(file) ?? null,
    writeFile: (file, value) => {
      files.set(file, value)
    },
    removeFile: (file) => {
      files.delete(file)
    },
  }
}

export type AttachedHostStateOutboxStatus =
  "pending" | "sending" | "sent" | "rejected" | "conflicted"

export interface AttachedHostStateOutboxRow {
  action: HostStateAction
  status: AttachedHostStateOutboxStatus
  receipt?: HostStateActionReceipt
  lastError?: string
}

interface AttachedHostStateOutboxFile {
  version: 1
  clientId: string
  nextClientSeq: number
  rows: AttachedHostStateOutboxRow[]
}

export interface QueueAttachedHostStateActionOptions extends HostStateCommandDeps {
  baseRevision?: number
  now?: () => number
  randomId?: () => string
}

const MAX_ATTACHED_PENDING_ACTIONS = 1_000
const MAX_ATTACHED_SUBMIT_BATCH = 50

export function attachedHostStateOutboxPath(home = resolveHome(process.env, os.homedir())): string {
  return path.join(home, "attached-host-outbox.json")
}

export function readAttachedHostStateOutbox(
  deps: HostStateCommandDeps = {}
): AttachedHostStateOutboxRow[] {
  return readOutboxFile(deps).rows
}

function belongsToAttachment(action: HostStateAction, record: AttachedHostStateRecord) {
  return (
    action.accountId === record.accountId &&
    action.runtimeTargetId === record.runtimeTargetId &&
    action.hostId === record.hostId &&
    action.hostGeneration === record.hostGeneration &&
    action.sessionId === record.sessionId
  )
}

/**
 * Persist an attached-TUI intent before it can affect optimistic UI. This file
 * is deliberately separate from the standalone JSONL session store.
 */
export function queueAttachedHostStateAction(
  record: AttachedHostStateRecord,
  intent: AllowedHostStateIntent,
  options: QueueAttachedHostStateActionOptions = {}
): HostStateAction {
  const sessionId = record.sessionId
  if (!sessionId) throw new Error("attached_session_required")
  return mutateOutbox(options, (file) => {
    if (intent.kind === "approval.respond" || intent.kind === "elicitation.respond") {
      // A failed transport leaves its answer pending. Once the user replaces
      // that answer, replaying the old one first would win the Host claim.
      file.rows = file.rows.filter(
        ({ status, action }) =>
          status !== "pending" ||
          !belongsToAttachment(action, record) ||
          action.action.kind !== intent.kind ||
          action.action.requestId !== intent.requestId
      )
    }
    const activeRows = file.rows.filter(
      (row) => row.status === "pending" || row.status === "sending"
    )
    if (activeRows.length >= MAX_ATTACHED_PENDING_ACTIONS) {
      throw new Error("attached_host_outbox_full")
    }
    const action: HostStateAction = {
      channel: sessionStateChannel(record.runtimeTargetId, sessionId),
      accountId: record.accountId,
      runtimeTargetId: record.runtimeTargetId,
      hostId: record.hostId,
      hostGeneration: record.hostGeneration,
      sessionId,
      clientId: file.clientId,
      clientSeq: file.nextClientSeq,
      actionId: `tui-${(options.randomId ?? randomUUID)()}`,
      ...(options.baseRevision === undefined ? {} : { baseRevision: options.baseRevision }),
      createdAt: (options.now ?? Date.now)(),
      action: intent,
    }
    if (!isHostStateAction(action)) throw new Error("attached_host_action_invalid")
    file.nextClientSeq += 1
    file.rows.push({ action, status: "pending" })
    return action
  })
}

/**
 * Reconcile only rows bound to the current account/target/generation. Rows for
 * an old target or fenced Host stay visible and are never replayed elsewhere.
 */
const activeFlushes = new Map<string, Promise<AttachedHostStateOutboxRow[]>>()

export async function flushAttachedHostStateOutbox(
  connection: Pick<AttachedHostConnection, "record" | "client">,
  deps: HostStateCommandDeps = {}
): Promise<AttachedHostStateOutboxRow[]> {
  const key = attachedHostStateOutboxPath(deps.home)
  const previous = activeFlushes.get(key)
  const run = () => flushPendingRows(connection, deps)
  const flush = previous ? previous.then(run, run) : run()
  activeFlushes.set(key, flush)
  try {
    return await flush
  } finally {
    if (activeFlushes.get(key) === flush) activeFlushes.delete(key)
  }
}

async function flushPendingRows(
  connection: Pick<AttachedHostConnection, "record" | "client">,
  deps: HostStateCommandDeps = {}
): Promise<AttachedHostStateOutboxRow[]> {
  const file = readOutboxFile(deps)
  const pending = file.rows
    .filter(
      (row) =>
        (row.status === "pending" || row.status === "sending") &&
        belongsToAttachment(row.action, connection.record)
    )
    .sort((left, right) => left.action.clientSeq - right.action.clientSeq)
  if (pending.length === 0) return file.rows

  const status = await connection.client.status({
    accountId: connection.record.accountId,
    runtimeTargetId: connection.record.runtimeTargetId,
  })
  if (
    status.hostId !== connection.record.hostId ||
    status.hostGeneration !== connection.record.hostGeneration
  ) {
    return file.rows
  }

  // Keep the network outside the file lock. Merge just this batch into the
  // latest file so concurrent enqueues and other sessions survive each await.
  let rows = file.rows
  for (let offset = 0; offset < pending.length; offset += MAX_ATTACHED_SUBMIT_BATCH) {
    // The status read or a previous batch may have yielded to an editor
    // replacing an unsent decision or a second process submitting the row.
    rows = readOutboxFile(deps).rows
    const live = new Set(
      rows
        .filter((row) => row.status === "pending" || row.status === "sending")
        .map((row) => row.action.actionId)
    )
    const batch = pending
      .slice(offset, offset + MAX_ATTACHED_SUBMIT_BATCH)
      .filter((row) => live.has(row.action.actionId))
    if (!batch.length) continue
    const ids = new Set(batch.map((row) => row.action.actionId))
    const reconcile = (update: (row: AttachedHostStateOutboxRow) => void) =>
      mutateOutbox(deps, (latest) => {
        for (const row of latest.rows) {
          if (
            ids.has(row.action.actionId) &&
            (row.status === "pending" || row.status === "sending")
          )
            update(row)
        }
        return latest.rows
      })
    let response: HostStateSubmitResponse
    try {
      response = await connection.client.submit({
        accountId: connection.record.accountId,
        runtimeTargetId: connection.record.runtimeTargetId,
        actions: batch.map((row) => row.action),
      })
    } catch (error) {
      reconcile((row) => {
        row.status = "pending"
        row.lastError = error instanceof Error ? error.message : String(error)
      })
      throw error
    }
    const receipts = new Map(response.results.map((receipt) => [receipt.actionId, receipt]))
    rows = reconcile((row) => {
      const receipt = receipts.get(row.action.actionId)
      if (!receipt) {
        row.status = "pending"
        row.lastError = "host_state_receipt_missing"
        return
      }
      row.receipt = receipt
      delete row.lastError
      row.status =
        receipt.outcome === "rejected"
          ? "rejected"
          : receipt.outcome === "conflicted"
            ? "conflicted"
            : "sent"
    })
  }
  return rows
}

export interface AttachLocalHostOptions {
  targetId: string
  sessionId?: string
  accountId?: string
  signal?: AbortSignal
  onHostStateEvent?: (event: HostStateAppliedAction) => void
  onHostStateSnapshot?: (snapshot: HostStateSnapshot) => void
  onAgentEvent?: (event: AgentEventEnvelope) => void
  /** The Host completed a turn whose final agent frames haven't arrived. */
  needsAgentReplay?: () => boolean
  /**
   * Optional recovery hook invoked after an agent-event gap resyncs the
   * HostState snapshot and before retained tail events are replayed. May
   * return the explicit cursor up to which session state was restored; when
   * omitted, recovery resumes at `retainedStartCursor` so retained events are
   * replayed in order.
   */
  onAgentEventGap?: (context: {
    snapshot: HostStateSnapshot
    latestCursor: number
    retainedStartCursor: number
    retainedEvents: readonly AgentEventEnvelope[]
  }) => Promise<number | void> | number | void
}

function attachAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason
  if (reason instanceof Error) return reason
  const error = new Error("attach_aborted")
  error.name = "AbortError"
  return error
}

function sameAttachedBinding(
  current: AttachedHostStateRecord | null,
  expected: AttachedHostStateRecord
): boolean {
  return Boolean(
    current &&
    current.accountId === expected.accountId &&
    current.runtimeTargetId === expected.runtimeTargetId &&
    current.sessionId === expected.sessionId &&
    current.attachedAt === expected.attachedAt
  )
}

export interface AttachedHostConnection {
  record: AttachedHostStateRecord
  client: LocalHostStateClient
  snapshot: HostStateSnapshot
  subscriptions: Promise<void>[]
}

function saveAttachedBinding(
  deps: HostStateCommandDeps,
  record: AttachedHostStateRecord,
  initial: boolean
) {
  if (deps.pane) {
    deps.pane.record = record
    if (!deps.pane.remember) return
    // A resync cannot take the startup preference back from another terminal.
    if (!initial && !sameAttachedBinding(readAttachedHost({ ...deps, pane: undefined }), record))
      return
  }
  ;(deps.writeFile ?? defaultWriteFile)(
    attachedHostStatePath(deps.home),
    JSON.stringify(record, null, 2)
  )
}

export async function attachLocalHost(
  options: AttachLocalHostOptions,
  deps: HostStateCommandDeps = {}
): Promise<AttachedHostConnection> {
  if (options.signal?.aborted) throw attachAbortError(options.signal)
  const endpoint = await detectDesktop(deps)
  if (options.signal?.aborted) throw attachAbortError(options.signal)
  if (!endpoint) throw new Error("no_running_cognia_desktop")
  const localAccountId = options.accountId ?? "local-default"
  const client = createLocalHostStateClient(endpoint, deps)
  const status = await client.status(
    {
      accountId: localAccountId,
      runtimeTargetId: options.targetId,
    },
    options.signal
  )
  if (options.signal?.aborted) throw attachAbortError(options.signal)
  const channel = options.sessionId
    ? sessionStateChannel(options.targetId, options.sessionId)
    : sessionIndexChannel(options.targetId)
  const record: AttachedHostStateRecord = {
    accountId: localAccountId,
    runtimeTargetId: options.targetId,
    hostId: status.hostId,
    hostGeneration: status.hostGeneration,
    ...(options.sessionId ? { sessionId: options.sessionId } : {}),
    attachedAt: Date.now(),
  }
  const buffered: HostStateAppliedAction[] = []
  const bufferedAgentEvents: AgentEventEnvelope[] = []
  let snapshotReady = false
  let initialRecordPersisted = false
  // The verdict for the attachment file as it was when last read, keyed by the
  // file's identity. Streaming tokens check the binding on every event; a stat
  // is cheap, a read + JSON.parse per chunk is not. Any detach (unlink) or
  // re-attach (an atomic rename: a new inode) changes the identity, so the
  // very next event re-reads instead of trusting a verdict a timer kept alive.
  let cachedBinding: { identity: string; active: boolean } | null = null
  const isBindingActive = (forceCheck = false): boolean => {
    if (options.signal?.aborted) return false
    if (!initialRecordPersisted) return true
    if (deps.pane) return deps.pane.record === record
    try {
      // Injected readers (tests, incognito's in-memory record) have no file
      // identity to key on and are cheap: read them every time.
      if (deps.readFile) return sameAttachedBinding(readAttachedHost(deps), record)
      const identity = attachedHostFileIdentity(deps)
      if (identity === null) {
        cachedBinding = null
        return false
      }
      if (!forceCheck && cachedBinding?.identity === identity) return cachedBinding.active
      const active = sameAttachedBinding(readAttachedHost(deps), record)
      cachedBinding = { identity, active }
      return active
    } catch {
      cachedBinding = null
      return false
    }
  }
  const resyncSnapshot = async (): Promise<HostStateSnapshot> => {
    if (!isBindingActive(true)) throw attachAbortError(options.signal)
    const fresh = await client.snapshot(
      {
        accountId: localAccountId,
        runtimeTargetId: options.targetId,
        channel,
      },
      options.signal
    )
    // A detach or re-attach may have completed while the snapshot request was
    // in flight; never rewrite `attached-host.json` or notify the TUI for a
    // stale binding.
    if (!isBindingActive(true)) throw attachAbortError(options.signal)
    record.hostId = fresh.hostId
    record.hostGeneration = fresh.hostGeneration
    saveAttachedBinding(deps, record, false)
    options.onHostStateSnapshot?.(fresh)
    return fresh
  }
  const subscriptions: Promise<void>[] = []
  let readAgentTail: (() => Promise<void>) | undefined
  if (options.signal && options.onHostStateEvent) {
    subscriptions.push(
      client.subscribe(
        status.hostSeq,
        async (event) => {
          if (!isBindingActive()) return
          if (event.channel !== channel) return
          if (
            event.mutation?.kind === "turn.settled" &&
            event.mutation.turn === "completed" &&
            options.needsAgentReplay?.()
          ) {
            await readAgentTail?.()
            if (!isBindingActive()) return
          }
          if (snapshotReady) options.onHostStateEvent?.(event)
          else buffered.push(event)
        },
        options.signal,
        async () => (await resyncSnapshot()).cutHostSeq
      )
    )
  }
  if (options.signal && options.onAgentEvent && options.sessionId) {
    subscriptions.push(
      client.subscribeAgentEvents(
        (event) => {
          if (!isBindingActive()) return
          if (snapshotReady) options.onAgentEvent?.(event)
          else bufferedAgentEvents.push(event)
        },
        options.signal,
        async (latestCursor, info) => {
          const fresh = await resyncSnapshot()
          if (!isBindingActive()) throw attachAbortError(options.signal)
          const retainedStartCursor = info?.retainedStartCursor ?? latestCursor
          const explicitCursor = await options.onAgentEventGap?.({
            snapshot: fresh,
            latestCursor,
            retainedStartCursor,
            retainedEvents: info?.retainedEvents ?? [],
          })
          if (!isBindingActive(true)) throw attachAbortError(options.signal)
          if (
            typeof explicitCursor === "number" &&
            Number.isSafeInteger(explicitCursor) &&
            explicitCursor >= 0
          ) {
            return explicitCursor
          }
          // Default to the cursor immediately before retained tail events so
          // `subscribeAgentEvents` replays them after the state resync.
          return retainedStartCursor
        },
        (replay) => {
          readAgentTail = replay
        }
      )
    )
  }
  const snapshot = await client.snapshot(
    {
      accountId: localAccountId,
      runtimeTargetId: options.targetId,
      channel,
    },
    options.signal
  )
  if (options.signal?.aborted) throw attachAbortError(options.signal)
  record.hostId = snapshot.hostId
  record.hostGeneration = snapshot.hostGeneration
  saveAttachedBinding(deps, record, true)
  initialRecordPersisted = true
  options.onHostStateSnapshot?.(snapshot)
  snapshotReady = true
  for (const event of buffered.sort((left, right) => left.hostSeq - right.hostSeq)) {
    if (!isBindingActive()) break
    if (event.hostGeneration === snapshot.hostGeneration && event.hostSeq > snapshot.cutHostSeq) {
      options.onHostStateEvent?.(event)
    }
  }
  for (const event of bufferedAgentEvents) {
    if (!isBindingActive()) break
    options.onAgentEvent?.(event)
  }
  return { record, client, snapshot, subscriptions }
}

/**
 * Identity of `attached-host.json` on disk, or `null` when it is gone. Every
 * writer replaces the file atomically (new inode); nanosecond mtime, ctime and
 * size also catch a writer that rewrites it in place.
 */
function attachedHostFileIdentity(deps: HostStateCommandDeps): string | null {
  try {
    const stat = fs.statSync(attachedHostStatePath(deps.home), { bigint: true })
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
    throw error
  }
}

export function detachLocalHost(deps: HostStateCommandDeps = {}): void {
  if (deps.pane) {
    const { record, remember } = deps.pane
    delete deps.pane.record
    if (
      !record ||
      !remember ||
      !sameAttachedBinding(readAttachedHost({ ...deps, pane: undefined }), record)
    )
      return
  }
  ;(deps.removeFile ?? defaultRemoveFile)(attachedHostStatePath(deps.home))
}

function parseHostRecord(raw: string, message: string) {
  try {
    const value: unknown = JSON.parse(raw)
    if (value && typeof value === "object" && !Array.isArray(value)) return value
  } catch {
    // Avoid printing persisted content in syntax diagnostics.
  }
  throw new Error(message)
}

export function readAttachedHost(deps: HostStateCommandDeps = {}): AttachedHostStateRecord | null {
  if (deps.pane) return deps.pane.record ?? null
  const raw = (deps.readFile ?? defaultReadFile)(attachedHostStatePath(deps.home))
  if (raw === null) return null
  const value = parseHostRecord(
    raw,
    "attached_host_record_malformed"
  ) as Partial<AttachedHostStateRecord>
  if (
    typeof value.accountId !== "string" ||
    typeof value.runtimeTargetId !== "string" ||
    typeof value.hostId !== "string" ||
    !Number.isSafeInteger(value.hostGeneration)
  ) {
    throw new Error("attached_host_record_malformed")
  }
  return value as AttachedHostStateRecord
}

export async function attachedHostStatus(
  deps: HostStateCommandDeps = {}
): Promise<{ record: AttachedHostStateRecord; status: HostStateStatus } | null> {
  const record = readAttachedHost(deps)
  if (!record) return null
  const endpoint = await detectDesktop(deps)
  if (!endpoint) throw new Error("no_running_cognia_desktop")
  const status = await createLocalHostStateClient(endpoint, deps).status({
    accountId: record.accountId,
    runtimeTargetId: record.runtimeTargetId,
  })
  return { record, status }
}

export async function attachCommand(
  args: ParsedArgs,
  deps: HostStateCommandDeps = {}
): Promise<number> {
  const out = deps.out ?? realOutput
  const runtimeTargetId = stringFlag(args, "target")
  const sessionId = stringFlag(args, "session")
  const localAccountId = stringFlag(args, "account") ?? "local-default"
  if (!runtimeTargetId) {
    out.error("attach: --target <id> is required")
    return 2
  }
  let connection: AttachedHostConnection
  try {
    connection = await attachLocalHost(
      { targetId: runtimeTargetId, sessionId, accountId: localAccountId },
      deps
    )
  } catch (error) {
    if (error instanceof Error && error.message === "no_running_cognia_desktop") {
      out.error("attach: no running Cognia desktop found")
      return 1
    }
    throw error
  }
  out.write(
    `attached to ${runtimeTargetId}${sessionId ? ` session ${sessionId}` : ""} (generation ${connection.record.hostGeneration})\n`
  )
  return 0
}

export async function detachCommand(
  _args: ParsedArgs,
  deps: HostStateCommandDeps = {}
): Promise<number> {
  const out = deps.out ?? realOutput
  detachLocalHost(deps)
  out.write("detached; standalone JSONL sessions were not modified\n")
  return 0
}

export async function syncStatusCommand(
  args: ParsedArgs,
  deps: HostStateCommandDeps = {}
): Promise<number> {
  const out = deps.out ?? realOutput
  if (args.subcommand !== "status") {
    out.error("sync: usage — cognia-agent sync status")
    return 2
  }
  let record: AttachedHostStateRecord | null
  let rows: AttachedHostStateOutboxRow[]
  try {
    record = readAttachedHost(deps)
    rows = record ? readAttachedHostStateOutbox(deps) : []
  } catch (error) {
    out.error(error instanceof Error ? error.message : "attached_host_state_unreadable")
    return 1
  }
  if (!record) {
    out.write("standalone (not attached)\n")
    return 0
  }
  let connection: Awaited<ReturnType<typeof attachedHostStatus>>
  try {
    connection = await attachedHostStatus(deps)
  } catch (error) {
    if (error instanceof Error && error.message === "no_running_cognia_desktop") {
      out.write(`attached to ${record.runtimeTargetId}, Host offline\n`)
      return 1
    }
    throw error
  }
  if (!connection) return 0
  const { status } = connection
  const scopedRows = rows.filter(
    (row) =>
      row.action.accountId === record.accountId &&
      row.action.runtimeTargetId === record.runtimeTargetId
  )
  const pending = scopedRows.filter(
    (row) => row.status === "pending" || row.status === "sending"
  ).length
  const terminal = scopedRows.filter(
    (row) => row.status === "rejected" || row.status === "conflicted"
  ).length
  out.write(
    `attached to ${record.runtimeTargetId}; generation ${status.hostGeneration}; hostSeq ${status.hostSeq}; local pending ${pending}; local rejected/conflicted ${terminal}; pending dispatch ${status.pendingDispatch}; pending broadcast ${status.pendingBroadcast}\n`
  )
  return 0
}

function defaultWriteFile(file: string, value: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  writeAtomicFileSync(file, value, 0o600)
}

const defaultReadFile = readTextFileOrNull

function defaultRemoveFile(file: string): void {
  try {
    fs.unlinkSync(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
}

function readOutboxFile(deps: HostStateCommandDeps): AttachedHostStateOutboxFile {
  const raw = (deps.readFile ?? defaultReadFile)(attachedHostStateOutboxPath(deps.home))
  if (raw === null) {
    return { version: 1, clientId: `tui-${randomUUID()}`, nextClientSeq: 1, rows: [] }
  }
  const value = parseHostRecord(
    raw,
    "attached_host_outbox_malformed"
  ) as Partial<AttachedHostStateOutboxFile>
  if (
    value.version !== 1 ||
    typeof value.clientId !== "string" ||
    !Number.isSafeInteger(value.nextClientSeq) ||
    !Array.isArray(value.rows) ||
    !value.rows.every(isAttachedOutboxRow)
  ) {
    throw new Error("attached_host_outbox_malformed")
  }
  return value as AttachedHostStateOutboxFile
}

function isAttachedOutboxRow(value: unknown): value is AttachedHostStateOutboxRow {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const row = value as Partial<AttachedHostStateOutboxRow>
  return (
    isHostStateAction(row.action) &&
    (row.status === "pending" ||
      row.status === "sending" ||
      row.status === "sent" ||
      row.status === "rejected" ||
      row.status === "conflicted")
  )
}

function mutateOutbox<T>(
  deps: HostStateCommandDeps,
  change: (file: AttachedHostStateOutboxFile) => T
): T {
  const pathName = attachedHostStateOutboxPath(deps.home)
  const apply = (assertHeld?: () => void) => {
    const file = readOutboxFile(deps)
    const result = change(file)
    // Bound receipt history independently of live intents. Keep failed
    // receipts visible even if many subsequent sends succeed.
    let sent = 0
    let failures = 0
    const kept: AttachedHostStateOutboxRow[] = []
    for (let i = file.rows.length - 1; i >= 0; i -= 1) {
      const row = file.rows[i]
      if (row.status === "sent") {
        if (++sent <= 128) kept.push(row)
      } else if (row.status === "rejected" || row.status === "conflicted") {
        if (++failures <= 128) kept.push(row)
      } else {
        kept.push(row)
      }
    }
    kept.reverse()
    file.rows = kept
    assertHeld?.()
    ;(deps.writeFile ?? defaultWriteFile)(pathName, JSON.stringify(file))
    return result
  }
  if (deps.writeFile) return apply()
  return withCliFileLockSync(path.dirname(pathName), "attached-host-outbox", apply, "host-state")
}
