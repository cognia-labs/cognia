/**
 * Native workflow bridge: thin wrappers around the Rust workflow state
 * (`crates/cognia-scheduling/src/workflow/commands.rs`): the run-state mirror
 * the crash-resume path reads, the cron and file-watch daemons, the webhook
 * router and the durable waitpoint mirror.
 *
 * Every native call goes through the shared `transport`, and only on a host
 * that owns a workflow state: the desktop (`TauriTransport`, so `invoke`) or
 * the headless Node backend (`CompanionTransport` on cognia-server's internal plane,
 * answered by the service-scope arms in `rpc/service_plane.rs`). A paired
 * phone or browser and a standalone web tab have no such state, so there the
 * wrappers answer `null` and the orchestrator runs without triggers and
 * without crash-resume.
 *
 * This file used to import `@tauri-apps/api/core` directly and treat
 * everything that was not a Tauri webview as "web mode". On the headless Node backend
 * that made every mirror write vanish, so cognia-server ran a cron daemon and
 * a webhook router nobody ever registered a trigger with. Host reachability
 * is decided on the host profile now, the same way the agent chain decides it.
 */

import type {
  InFlightRunRow,
  PersistRunStateInput,
  RegisterTriggerInput,
} from "@cognia/plugin-contract/types/workflow/visual"
import { notifyCompanionsOfRunState } from "./companion-run-events"
import { detectHostProfile, hasHostRuntime } from "@/lib/platform/capabilities"
import { safeUnlisten } from "@/lib/tauri/safe-unlisten"
import type {
  WorkflowWaitEvent,
  WorkflowWaitpoint,
  WorkflowWaitpointResolution,
  WorkflowWaitpointStatus,
} from "@cognia/plugin-contract/types/workflow/waitpoint"

let _isTauri: boolean | null = null

function isTauri(): boolean {
  if (_isTauri !== null) return _isTauri
  if (typeof window === "undefined") {
    _isTauri = false
  } else {
    _isTauri =
      "__TAURI__" in window ||
      "__TAURI_INTERNALS__" in window ||
      typeof (window as { __TAURI_IPC__?: unknown }).__TAURI_IPC__ !== "undefined"
  }
  return _isTauri
}

/**
 * Whether this shell can reach a Rust workflow state at all: the desktop's own
 * managed `WorkflowState`, or the one cognia-server opened for the brain. The
 * command manifest declares these commands service-only, so a companion
 * transport would refuse them before the wire; answering `null` here is the
 * same refusal without the round trip.
 */
export function hasNativeWorkflowPlane(): boolean {
  const profile = detectHostProfile()
  return profile === "desktop" || profile === "headless"
}

/** A required native operation failed on a host that owns workflow state. */
export class WorkflowNativeCallError extends Error {
  readonly command: string

  constructor(command: string, cause: unknown) {
    super(
      `Workflow native call ${command} failed: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause }
    )
    this.name = "WorkflowNativeCallError"
    this.command = command
  }
}

async function requiredInvoke<T>(
  name: string,
  payload?: Record<string, unknown>
): Promise<T | null> {
  if (!hasNativeWorkflowPlane()) return null
  try {
    const { transport } = await import("@/lib/tauri")
    return await transport.call<T>(name, payload)
  } catch (error) {
    throw new WorkflowNativeCallError(name, error)
  }
}

/** Commands whose failure has already been reported once in this process. */
const reportedFailures = new Set<string>()

async function safeInvoke<T>(name: string, payload?: Record<string, unknown>): Promise<T | null> {
  if (!hasNativeWorkflowPlane()) return null
  try {
    const { transport } = await import("@/lib/tauri")
    return (await transport.call<T>(name, payload)) as T
  } catch (error) {
    // A host that HAS a native plane and still failed is the case worth
    // hearing about. The previous blanket `catch {}` is how a bare object sent
    // to a command that wants `{ input }` went unnoticed: every persist was
    // refused with "missing required key input" and the mirror stayed empty.
    // Once per command, so a persist failing on every step transition does
    // not flood the log.
    if (!reportedFailures.has(name)) {
      reportedFailures.add(name)
      console.warn(
        `workflow bridge: ${name} failed on this host; the native mirror is behind`,
        error
      )
    }
    return null
  }
}

/** Persist (or upsert) a run-state mirror row in Rust's SQLite. */
export async function persistRunState(input: PersistRunStateInput): Promise<void> {
  // `{ input }`, not the bare object: Tauri reads each command argument by
  // name out of the payload, and `workflow_persist_run_state` takes a single
  // argument called `input`. The bare object was refused on every call.
  try {
    await requiredInvoke("workflow_persist_run_state", { input })
  } finally {
    // ADR 0061 P2 — fan the transition out to paired devices (live WS frame,
    // sync invalidate on terminal, push policy). Fire-and-forget: companion
    // delivery must never block or fail the orchestrator's persistence path.
    void notifyCompanionsOfRunState(input)
  }
}

/** Who fires a trigger registered from this shell. */
export type TriggerRegistrar = "registered" | "paired-host" | "unhosted"

/**
 * Register / update a trigger row. Causes the Rust daemon to reload its
 * schedule. A shell without a native plane registers nothing and says who
 * does: the Host it is paired with, or nobody.
 */
export async function registerTrigger(input: RegisterTriggerInput): Promise<TriggerRegistrar> {
  if (!hasNativeWorkflowPlane()) return hasHostRuntime() ? "paired-host" : "unhosted"
  // Same `{ input }` wrapping as `persistRunState`: the daemon never saw a
  // cron, webhook or file-watch registration while this sent the bare object.
  await requiredInvoke("workflow_register_trigger", { input })
  return "registered"
}

export async function unregisterTrigger(workflowId: string, triggerId: string): Promise<void> {
  await requiredInvoke("workflow_unregister_trigger", { workflowId, triggerId })
}

/** A time (epoch ms) in which a run may have written files itself. */
export interface RunWriteWindow {
  from: number
  to: number
  /** The absolute paths it wrote, when they are known exactly. */
  paths?: string[]
}

/** What became of an occurrence a file watch offered, or of the run it started. */
export type FileWatchAnswer =
  /** A run has it. No `runId` when it runs on another Host. */
  | { state: "admitted"; occurrenceKey: string; runId?: string }
  /** Nothing runs for it, and offering it again would not change that. */
  | { state: "skipped"; occurrenceKey: string }
  /** The run is over. No `writes` when its steps are not known. */
  | { state: "ended"; runId: string; writes?: RunWriteWindow[] }

/**
 * Answer the file-watch daemon. It offers an occurrence until it is answered
 * and asks every minute about a run it has not heard the end of, so a lost
 * answer costs time and nothing else.
 */
export async function ackFileWatch(
  workflowId: string,
  triggerId: string,
  answer: FileWatchAnswer
): Promise<void> {
  // The daemon asks again when this is lost.
  await safeInvoke("workflow_file_watch_ack", { input: { workflowId, triggerId, ...answer } })
}

/** Why a file watch may be missing changes. */
export type FileWatchProblemCode =
  | "watch-failed"
  | "root-missing"
  | "events-lost"
  | "too-many-files"
  | "unreadable"
  | "deletions-unknown"
  | "not-taken"
  | "listing-failed"

/**
 * How a file watch is doing. The daemon sends it whenever it changes, when the
 * watch is registered again, and every minute while the watch waits for a run.
 */
export interface FileWatchStatus {
  workflowId: string
  triggerId: string
  /** The directory watched, resolved. */
  root: string
  /** The run whose end the watch waits for before it fires again. */
  runId?: string
  /** Absent while the watch sees everything. */
  problem?: { code: FileWatchProblemCode; detail?: string; since: number }
}

/** Subscribe to file-watch statuses, like {@link listenTriggerEvents}. */
export async function listenFileWatchStatus(
  handler: (status: FileWatchStatus) => void
): Promise<() => void> {
  const channel = "workflow:file-watch-status"
  if (!isTauri()) {
    return subscribeViaTransport(channel, (status) => handler(status as FileWatchStatus))
  }
  const mod = await import("@tauri-apps/api/event")
  const stop = await mod.listen<FileWatchStatus>(channel, (e) => handler(e.payload))
  return () => safeUnlisten(stop)
}

/**
 * Called once on app boot — Rust returns rows whose status is still "running",
 * so the TS orchestrator can resume them from the durable Dexie event log.
 */
export async function reloadInFlightRuns(): Promise<InFlightRunRow[]> {
  const result = await requiredInvoke<InFlightRunRow[]>("workflow_reload_in_flight_runs")
  return result ?? []
}

/** Called when a run terminates successfully so Rust can drop the mirror row. */
export async function ackRunCompleted(runId: string): Promise<void> {
  // Resume checks the authoritative terminal row before replaying a stale mirror.
  await safeInvoke("workflow_ack_completed", { runId })
}

function terminalStatus(resolution: WorkflowWaitpointResolution): WorkflowWaitpointStatus {
  switch (resolution.outcome) {
    case "rejected":
      return "rejected"
    case "timed_out":
      return "timed_out"
    case "cancelled":
      return "cancelled"
    default:
      return "resolved"
  }
}

export function createNativeWorkflowWaitpoint(
  waitpoint: WorkflowWaitpoint
): Promise<WorkflowWaitpoint | null> {
  return requiredInvoke<WorkflowWaitpoint>("workflow_waitpoint_create", { waitpoint })
}

export function getNativeWorkflowWaitpoint(id: string): Promise<WorkflowWaitpoint | null> {
  return requiredInvoke<WorkflowWaitpoint | null>("workflow_waitpoint_get", { waitpointId: id })
}

export function listNativePendingWorkflowWaitpoints(): Promise<WorkflowWaitpoint[] | null> {
  return requiredInvoke<WorkflowWaitpoint[]>("workflow_waitpoint_list_pending")
}

export function decideNativeWorkflowWaitpoint(
  id: string,
  resolution: WorkflowWaitpointResolution
): Promise<boolean | null> {
  return requiredInvoke<boolean>("workflow_waitpoint_decide", {
    input: {
      id,
      status: terminalStatus(resolution),
      resolution,
      updatedAt: resolution.resolvedAt,
    },
  })
}

export async function persistNativeWorkflowWaitEvent(event: WorkflowWaitEvent): Promise<void> {
  await requiredInvoke("workflow_wait_event_persist", { event })
}

export function pruneNativeWorkflowWaitEvents(now: number): Promise<number | null> {
  // Expired events are ignored by consumers; pruning only reclaims storage.
  return safeInvoke<number>("workflow_wait_event_prune", { now })
}

/**
 * Returns the http URL that fires a registered webhook trigger. The Rust
 * router listens on 127.0.0.1 and keeps its port between starts; a listener
 * that is still starting is waited for. The path is known once
 * `register_trigger` has been called for the same workflow and trigger.
 *
 * In web mode (no Tauri) this returns null — the inspector form surfaces
 * a "desktop-only" hint in that case.
 */
export async function getWebhookUrl(workflowId: string, triggerId: string): Promise<string | null> {
  // The inspector can show an unavailable URL without changing registration.
  const result = await safeInvoke<string | null>("workflow_get_webhook_url", {
    workflowId,
    triggerId,
  })
  return result ?? null
}

/**
 * Subscribe to Rust-side trigger events. Returns an unsubscribe function.
 *
 * Host neutrality: on the Tauri desktop this is a Tauri event listener; on
 * every other host it subscribes through the active `Transport` — the
 * headless Node backend's `CompanionTransport` (`/internal/events`) subscribes to the
 * `workflow:trigger` channel that cognia-server's Rust cron daemon and webhook
 * router publish (`HeadlessWorkflowEmitter`), and a companion device on
 * `/ws/events` likewise. A shell with no event plane (the web stub) returns a
 * no-op unsubscribe. A failed subscription rejects: a daemon that keeps firing
 * at nobody must not look like a working one.
 *
 * The Tauri unsubscribe is wrapped in `safeUnlisten` — Tauri's injected
 * `unregisterListener` throws (as an unhandled rejection) when the
 * registration eval hasn't landed yet, which React StrictMode's
 * mount→unmount→mount cycle reliably triggers.
 */
export async function listenTriggerEvents(handler: (event: unknown) => void): Promise<() => void> {
  if (!isTauri()) return subscribeViaTransport("workflow:trigger", handler)
  const mod = await import("@tauri-apps/api/event")
  const stop = await mod.listen("workflow:trigger", (e) => handler(e.payload))
  return () => safeUnlisten(stop)
}

/**
 * Subscribe to a host event channel through the process-wide transport
 * (`lib/tauri` live binding, so a headless/CLI host that swapped the transport
 * is honoured).
 */
async function subscribeViaTransport(
  channel: string,
  handler: (event: unknown) => void
): Promise<() => void> {
  const { transport } = await import("@/lib/tauri")
  if (typeof transport.subscribe !== "function") {
    if (hasNativeWorkflowPlane()) {
      throw new Error(`This Host's transport cannot subscribe to ${channel}`)
    }
    return () => undefined
  }
  const stop = transport.subscribe<unknown>(channel, (payload) => handler(payload))
  // Subscribing only asks for the channel. Before the host has answered, what
  // it emits for a trigger armed right after this would reach nobody.
  if (hasNativeWorkflowPlane()) await transport.whenSubscribed?.([channel])
  return stop
}

/**
 * Deliver a dynamic response to a webhook request the Rust receiver is holding
 * open (the workflow reached an `io.webhook.respond` node). `correlationId`
 * comes from the trigger payload. Returns true when a request was still
 * waiting; false in web mode or when the request already timed out.
 */
export async function respondToWebhook(
  correlationId: string,
  response: { status: number; body: string; headers?: Record<string, string> }
): Promise<boolean> {
  const ok = await requiredInvoke<boolean>("workflow_webhook_respond", {
    correlationId,
    status: response.status,
    body: response.body,
    headers: response.headers ?? {},
  })
  return ok ?? false
}

export async function listenResumeEvents(handler: (event: unknown) => void): Promise<() => void> {
  if (!isTauri()) return subscribeViaTransport("workflow:resume", handler)
  const mod = await import("@tauri-apps/api/event")
  const stop = await mod.listen("workflow:resume", (e) => handler(e.payload))
  return () => safeUnlisten(stop)
}
