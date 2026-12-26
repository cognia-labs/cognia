/**
 * Worker enrollment, authenticated WebSocket connection loop, reconnect policy, and handoff validation.
 */

import { randomUUID } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { PassThrough, Writable } from "node:stream"

import type { AgentWorkerManifestV1, HandoffEnvelope } from "@cognia/agent"
import { sameCredentialRef, sameDeploymentRef } from "@cognia/provider-types/profile-refs"
import {
  CAP_TURN_INTERRUPT_V1,
  CAP_WORKER_SELF_FENCE_V1,
  WORKER_FENCE_GRACE_MS,
} from "@/packages/agent/src/capabilities"
import { REMOTE_WORKER_POLICY_CAPABILITY } from "@/lib/squads/workers/remote-worker-policy"
import type { CompanionConfig } from "@/lib/tauri/companion-storage"
import {
  CompanionApiError,
  invalidateCompanionAccessToken,
  issueSocketTicket,
  registerCompanionWorker,
} from "@/lib/tauri/companion-auth"

import type { ResolvedConfig } from "../config/schema"
import { reconnectDelayMs, waitForReconnectDelay } from "../runtime/reconnect-delay"
import { createAgentRpcServer } from "../agent/rpc/server"
import { createAgentRuntimeService } from "../agent/rpc/runtime-service"
import { resolveWorkerExecutionProfile } from "../agent/runtime/resolve-worker-execution"
import type { UnifiedWorkspaceCaptureLease } from "../agent/runtime/unified-runtime"
import { VERSION } from "../version"
import type { WorkerActivity } from "./daemon-state"
import { resolveWakeIdentity } from "./wake-identity"
import {
  cancelUndeliveredRun,
  isRunBeginIndeterminate,
  type WorkerWorkspaceClient,
} from "./workspace-client"
import {
  CompanionWorkerTransport,
  CompanionWorkerTransportError,
} from "./companion-worker-transport"

const MAX_BUFFERED_SOCKET_BYTES = 32 * 1024 * 1024
/** A connection must last this long before the reconnect schedule starts over. */
const STABLE_CONNECTION_MS = 30_000
/** Longest wait a refusal may ask for before the worker tries again anyway. */
const MAX_RETRY_AFTER_MS = 5 * 60_000
const TICKET_TIMEOUT_MS = 15_000
const DRAIN_CHECK_MS = 250

export interface WorkerWebSocket {
  readonly bufferedAmount?: number
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(
    type: "open" | "message" | "ping" | "close" | "error",
    listener: (event: { data?: unknown; error?: unknown; code?: unknown; reason?: unknown }) => void
  ): void
}

/**
 * Whether the worker should keep away from new work. Holding it lets the turns
 * in flight finish, then disconnects; releasing it connects again.
 */
export interface WorkerHold {
  readonly held: boolean
  subscribe(listener: () => void): () => void
}

export interface WorkerConnectOptions {
  deviceConfigPath: string
  runtimeConfig: ResolvedConfig
  home: string
  workspace: WorkerWorkspaceClient
  maxActiveTurns?: number
  signal?: AbortSignal
  readFile?: (path: string) => string
  stat?: (path: string) => { mode: number }
  issueTicket?: typeof issueSocketTicket
  wsFactory?: (url: string) => WorkerWebSocket
  createService?: typeof createAgentRuntimeService
  createServer?: typeof createAgentRpcServer
  diagnostic?: Writable
  transport?: CompanionWorkerTransport
  reconnect?: boolean
  random?: () => number
  wait?: typeof waitForReconnectDelay
  hold?: WorkerHold
  /** Learn what the connection is doing, as it changes. */
  onActivity?: (update: Partial<WorkerActivity>) => void
  now?: () => number
}

export interface WorkerEnrollmentOptions {
  baseUrl: string
  tenantId: string
  enrollment: string
  displayName: string
  deviceConfigPath: string
  serverFingerprint?: string
  register?: typeof registerCompanionWorker
  transport?: CompanionWorkerTransport
}

/** Enroll this machine as a companion worker using a pairing token and persist device config. */
export async function enrollWorker(options: WorkerEnrollmentOptions): Promise<CompanionConfig> {
  const transport = options.transport ?? new CompanionWorkerTransport()
  // An enrollment works once, so the place its identity goes is taken first.
  fs.mkdirSync(path.dirname(options.deviceConfigPath), { recursive: true, mode: 0o700 })
  const file = fs.openSync(options.deviceConfigPath, "wx", 0o600)
  let config: CompanionConfig | undefined
  try {
    config = await (options.register ?? registerCompanionWorker)(
      {
        baseUrl: options.baseUrl,
        tenantId: options.tenantId,
        enrollment: options.enrollment,
        displayName: options.displayName,
        serverFingerprint: options.serverFingerprint,
      },
      transport.fetch
    )
    fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, "utf8")
    return config
  } catch (error) {
    fs.rmSync(options.deviceConfigPath, { force: true })
    if (!config) throw error
    throw new Error(
      `enrolled as device ${config.deviceId}, but its identity could not be saved to ` +
        `${options.deviceConfigPath}; revoke that device and enroll again`,
      { cause: error }
    )
  } finally {
    fs.closeSync(file)
  }
}

/** Maintain the authenticated WebSocket connection to the companion host with retry backoff. */
export async function connectWorker(options: WorkerConnectOptions): Promise<void> {
  const identity = loadWorkerDeviceConfig(options.deviceConfigPath, options)
  const transport = options.transport ?? new CompanionWorkerTransport()
  const now = options.now ?? Date.now
  let attempt = 0
  while (!options.signal?.aborted) {
    if (options.hold?.held) {
      options.onActivity?.({ phase: "paused", nextAttemptAt: undefined })
      await holdReleased(options.hold, options.signal)
      attempt = 0
      continue
    }
    let openedAt: number | undefined
    let failure: unknown
    try {
      options.onActivity?.({ phase: "connecting", nextAttemptAt: undefined })
      // Read on every connection: repositories bound or removed since the last
      // one reach the Host with this hello.
      const bindings = await options.workspace.list()
      const manifest = buildWorkerManifest(
        options.runtimeConfig,
        bindings.map((binding) => binding.bindingRef),
        options.maxActiveTurns
      )
      await serveWorkerConnection(options, identity, manifest, transport, () => {
        openedAt = now()
      })
    } catch (error) {
      if (options.signal?.aborted) return
      if (options.reconnect === false || !isRetryableWorkerConnectionError(error)) throw error
      failure = error
      options.onActivity?.({
        lastError: { at: now(), message: error instanceof Error ? error.message : String(error) },
      })
    }
    if (options.reconnect === false) return
    if (options.signal?.aborted || options.hold?.held) continue
    // A Host that accepts a connection and drops it at once is still failing.
    if (openedAt !== undefined && now() - openedAt >= STABLE_CONNECTION_MS) attempt = 0
    const delay = Math.max(
      reconnectDelayMs(attempt, options.random?.() ?? Math.random()),
      Math.min(companionRefusal(failure)?.retryAfterMs ?? 0, MAX_RETRY_AFTER_MS)
    )
    attempt += 1
    options.onActivity?.({ phase: "reconnecting", nextAttemptAt: now() + delay })
    options.diagnostic?.write(
      `${JSON.stringify({ level: "info", message: `worker reconnecting in ${delay} ms` })}\n`
    )
    try {
      await (options.wait ?? waitForReconnectDelay)(delay, options.signal)
    } catch (error) {
      if (options.signal?.aborted) return
      throw error
    }
  }
}

/** Settles when the hold is released or the worker is stopped. */
function holdReleased(hold: WorkerHold, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    // Nothing else may be open while paused, and the process has to stay.
    const alive = setInterval(() => undefined, 60 * 60_000)
    const settle = () => {
      if (hold.held && !signal?.aborted) return
      clearInterval(alive)
      unsubscribe()
      signal?.removeEventListener("abort", settle)
      resolve()
    }
    const unsubscribe = hold.subscribe(settle)
    signal?.addEventListener("abort", settle, { once: true })
    settle()
  })
}

async function issueWorkerTicket(
  options: WorkerConnectOptions,
  identity: CompanionConfig,
  transport: CompanionWorkerTransport
): Promise<{ ticket: string }> {
  const issue = () =>
    (options.issueTicket ?? issueSocketTicket)(identity, "worker", transport.fetch, {
      signal: options.signal,
      timeoutMs: TICKET_TIMEOUT_MS,
    })
  try {
    return await issue()
  } catch (error) {
    if (companionRefusal(error)?.status !== 401) throw error
    // The cached access token may be from before a Host restart. A new one is
    // the device proving itself again, so a second refusal is final.
    invalidateCompanionAccessToken(identity.deviceId)
    return issue()
  }
}

async function serveWorkerConnection(
  options: WorkerConnectOptions,
  identity: CompanionConfig,
  manifest: AgentWorkerManifestV1,
  transport: CompanionWorkerTransport,
  onOpen: () => void
): Promise<void> {
  const now = options.now ?? Date.now
  const ticket = await issueWorkerTicket(options, identity, transport)
  const url = workerSocketUrl(identity.baseUrl, ticket.ticket)
  const socket = options.wsFactory
    ? options.wsFactory(url)
    : transport.openWebSocket(url, identity.serverFingerprint)
  await waitForOpen(socket, options.signal)
  socket.send(JSON.stringify({ type: "worker_hello", v: 1, manifest }))
  onOpen()
  options.onActivity?.({
    phase: "waiting_for_host",
    repositories: manifest.workspaceBindingRefs.length,
    maxActiveTurns: manifest.maxActiveTurns,
    activeTasks: 0,
    lastHostContactAt: now(),
  })

  const input = new PassThrough()
  const output = new WorkerSocketWritable(socket)
  let draining: ReturnType<typeof setInterval> | undefined
  socket.addEventListener("ping", () => options.onActivity?.({ lastHostContactAt: now() }))
  socket.addEventListener("message", (event) => {
    if (typeof event.data !== "string" || event.data.includes("\n") || event.data.includes("\r")) {
      socket.close(1002, "invalid Agent RPC frame")
      return
    }
    input.write(`${event.data}\n`)
  })

  const workspaceRefs = new Set(manifest.workspaceBindingRefs)
  const captureLeases = new ObservedSet<UnifiedWorkspaceCaptureLease>((size) =>
    options.onActivity?.({ activeTasks: size })
  )
  let connectionClosed = false
  const assertHandoffExecution = (handoff: HandoffEnvelope) => {
    const executionErrors = validateWorkerHandoffExecution(manifest, handoff)
    if (executionErrors.length > 0) {
      throw new Error(`worker execution profile mismatch: ${executionErrors.join(", ")}`)
    }
  }
  const service = (options.createService ?? createAgentRuntimeService)({
    config: options.runtimeConfig,
    home: options.home,
    workerDispatch: {
      manifest,
      validateHandoffExecution: assertHandoffExecution,
      async resolveHandoffWorkspace(handoff, commandId, sessionId) {
        if (connectionClosed) throw new Error("worker connection is closed")
        assertHandoffExecution(handoff)
        const repositoryRef = handoff.resources?.find(
          (resource) => resource.kind === "repository"
        )?.ref
        if (!repositoryRef || !workspaceRefs.has(repositoryRef)) {
          throw new Error(
            `workspace binding is unavailable on this worker: ${repositoryRef ?? "missing repository ref"}`
          )
        }
        const capture = options.workspace.openCapture?.()
        if (!capture) throw new Error("worker requires a persistent Task Workspace helper")
        const input = beginRequestFromHandoff(handoff, commandId, sessionId)
        let undelivered = false
        try {
          const run = await capture.begin(input, repositoryRef).catch((error: unknown) => {
            undelivered = isRunBeginIndeterminate(error)
            throw error
          })
          if (
            typeof run.executionRoot !== "string" ||
            !path.isAbsolute(run.executionRoot) ||
            run.executorStopUnconfirmed !== false ||
            run.runId !== input.runId ||
            run.taskId !== input.taskId
          )
            throw new Error("Task Workspace helper did not return the requested execution run")
          undelivered = true
          // A retried task still belongs to the session that opened it first.
          const task = await capture.getTask(run.taskId)
          if (connectionClosed) throw new Error("worker connection is closed")
          if (!task?.workspaceRoot)
            throw new Error("Task Workspace helper did not retain the requested task")
          let finishing: Promise<void> | undefined
          let quarantining: Promise<void> | undefined
          let executorUnconfirmed = false
          const finish = (state: "ready" | "failed" | "cancelled") => {
            return (finishing ??= (async () => {
              if (quarantining) await quarantining.catch(() => undefined)
              try {
                if (!executorUnconfirmed) await capture.settle(run.runId, state)
              } finally {
                captureLeases.delete(lease)
                await capture.close()
              }
            })())
          }
          const lease: UnifiedWorkspaceCaptureLease = {
            sessionId: input.sessionId,
            taskId: run.taskId,
            runId: run.runId,
            workspaceRoot: task.workspaceRoot,
            executionRoot: run.executionRoot,
            settle: finish,
            markExecutorUnconfirmed: () => {
              // Set before delivery: even a lost RPC response must prevent
              // close() from publishing a cancellation patch for a live writer.
              executorUnconfirmed = true
              return (quarantining ??= capture.markExecutorUnconfirmed(run.runId))
            },
            close: () => finish("cancelled"),
          }
          captureLeases.add(lease)
          return { cwd: run.executionRoot, capture: lease }
        } catch (error) {
          if (undelivered)
            await cancelUndeliveredRun(capture, input.runId, () => options.workspace.openCapture!())
          else await capture.close().catch(() => undefined)
          throw error
        }
      },
    },
  })
  const closeInput = () => {
    connectionClosed = true
    service.controlLost?.()
    input.end()
  }
  socket.addEventListener("close", (event) => {
    if (typeof event.code === "number" && event.code !== 1000) {
      const reason = event.reason ? `: ${String(event.reason)}` : ""
      options.onActivity?.({
        lastError: { at: now(), message: `connection closed (${event.code}${reason})` },
      })
    }
    closeInput()
  })
  socket.addEventListener("error", closeInput)
  const drain = () => {
    if (draining || connectionClosed || !options.hold?.held) return
    service.stopAccepting?.()
    options.onActivity?.({ phase: "draining" })
    let idleChecks = 0
    draining = setInterval(() => {
      const busy = captureLeases.size > 0 || (service.activeTurns?.() ?? 0) > 0
      idleChecks = busy ? 0 : idleChecks + 1
      // The second look lets the last turn's result leave before the close.
      if (idleChecks < 2) return
      clearInterval(draining)
      socket.close(1000, "worker drained")
      closeInput()
    }, DRAIN_CHECK_MS)
  }
  const server = (options.createServer ?? createAgentRpcServer)({
    input,
    output,
    diagnostic: options.diagnostic ?? process.stderr,
    service: {
      ...service,
      // The Host accepted this protocol version, so it can place work here now.
      connected(context) {
        service.connected?.(context)
        const at = now()
        options.onActivity?.({
          ...(draining ? {} : { phase: "ready" }),
          readyAt: at,
          lastHostContactAt: at,
        })
      },
    },
    hostVersion: VERSION,
    runtimeVersion: VERSION,
    instanceId: randomUUID(),
    limits: { maxActiveTurns: manifest.maxActiveTurns },
  })
  const onAbort = () => {
    socket.close(1000, "worker stopping")
    closeInput()
  }
  options.signal?.addEventListener("abort", onAbort, { once: true })
  const stopWatchingHold = options.hold?.subscribe(drain)
  drain()
  try {
    await server.serve()
  } finally {
    connectionClosed = true
    stopWatchingHold?.()
    clearInterval(draining)
    options.signal?.removeEventListener("abort", onAbort)
    await Promise.allSettled([...captureLeases].map((lease) => lease.close()))
  }
}

/** The error and everything it says caused it. */
function errorChain(error: unknown): unknown[] {
  const chain: unknown[] = []
  let current = error
  while (current !== undefined && current !== null && !chain.includes(current)) {
    chain.push(current)
    current = current instanceof Error ? current.cause : undefined
  }
  return chain
}

/** The Host's own refusal behind an error, when it answered with one. */
function companionRefusal(error: unknown): CompanionApiError | undefined {
  return errorChain(error).find((item) => item instanceof CompanionApiError)
}

/** Return true when a worker connection error is transient and eligible for automatic reconnect. */
export function isRetryableWorkerConnectionError(error: unknown): boolean {
  if (error instanceof CompanionWorkerTransportError) return error.code === "transport_error"
  const refusal = companionRefusal(error)
  if (refusal) return refusal.retryable
  const chain = errorChain(error)
  if (chain.some((item) => (item as { name?: unknown }).name === "TimeoutError")) return true
  // The workspace helper is started again for the next connection.
  if (chain.some((item) => (item as { code?: unknown }).code === "helper_timeout")) return true
  const message = chain
    .flatMap((item) => [
      item instanceof Error ? item.message : String(item),
      typeof item === "object" ? String((item as { code?: unknown }).code ?? "") : "",
    ])
    .join(" ")
  if (/\bHTTP (?:429|5\d\d)\b/.test(message)) return true
  // A refused upgrade only says this ticket was not taken, which a Host restart
  // between ticket and upgrade also causes. The next ticket request decides
  // whether the device itself is still welcome.
  return /ECONN\w+|EPIPE|ETIMEDOUT|E(?:NET|HOST)(?:UNREACH|DOWN)|ENOTFOUND|EAI_AGAIN|UND_ERR_|socket|Unexpected server response/i.test(
    message
  )
}

/** Validate an inbound worker handoff execution request before launching a local run. */
export function validateWorkerHandoffExecution(
  manifest: AgentWorkerManifestV1,
  handoff: HandoffEnvelope
): string[] {
  const profile = manifest.executionProfile
  if (!profile) return ["execution profile is missing"]
  const execution = handoff.execution
  const errors: string[] = []
  if (
    execution.policy &&
    (!manifest.hardCapabilities.includes(REMOTE_WORKER_POLICY_CAPABILITY) ||
      profile.runtimeAdapter === "external")
  ) {
    errors.push("worker cannot enforce the requested execution policy")
  }
  if (execution.policy?.sandboxRequired && !manifest.sandbox.capabilities.includes("filesystem"))
    errors.push("required sandbox is unavailable")
  if (execution.runtimeAdapter && execution.runtimeAdapter !== profile.runtimeAdapter) {
    errors.push(`runtime adapter ${execution.runtimeAdapter} is unavailable`)
  }
  if (
    execution.modelBindingRef &&
    execution.modelBindingRef !== "inherit" &&
    !Object.values(profile.modelBindings).includes(execution.modelBindingRef)
  ) {
    errors.push(`model binding ${execution.modelBindingRef} is unavailable`)
  }
  const { deploymentRef, credentialProfileRef } = execution
  if (
    deploymentRef &&
    !profile.deploymentRefs.some((ref) => sameDeploymentRef(ref, deploymentRef))
  ) {
    errors.push(`deployment ${deploymentRef} is unavailable`)
  }
  if (
    credentialProfileRef &&
    !manifest.credentialProfileRefs.some((ref) => sameCredentialRef(ref, credentialProfileRef))
  ) {
    errors.push(`credential profile ${credentialProfileRef} is unavailable`)
  }
  for (const capability of execution.requiredCapabilities ?? []) {
    if (!profile.capabilities.includes(capability)) {
      errors.push(`capability ${capability} is unavailable`)
    }
  }
  for (const capability of execution.requiredSandboxCapabilities ?? []) {
    if (!manifest.sandbox.capabilities.includes(capability)) {
      errors.push(`sandbox capability ${capability} is unavailable`)
    }
  }
  return errors
}

/** Load and validate the enrolled companion worker device configuration from disk. */
export function loadWorkerDeviceConfig(
  path: string,
  options: Pick<WorkerConnectOptions, "readFile" | "stat"> = {}
): CompanionConfig {
  const stat = (options.stat ?? fs.statSync)(path)
  if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) {
    throw new Error("worker device config must not be readable by group or other users")
  }
  const raw = options.readFile ? options.readFile(path) : fs.readFileSync(path, "utf8")
  const value = JSON.parse(raw) as CompanionConfig
  if (
    typeof value.baseUrl !== "string" ||
    !/^https?:\/\//.test(value.baseUrl) ||
    typeof value.deviceId !== "string" ||
    !value.devicePrivateKeyJwk ||
    typeof (value.tenantId ?? value.accountId) !== "string"
  ) {
    throw new Error("worker device config is malformed or lacks a DPoP device identity")
  }
  return value
}

/** Build the capability manifest advertised by this worker upon connecting to the host. */
export function buildWorkerManifest(
  config: ResolvedConfig,
  workspaceBindingRefs: readonly string[],
  requestedMaxActiveTurns = 1
): AgentWorkerManifestV1 {
  const requestedCapacity = Number.isFinite(requestedMaxActiveTurns)
    ? Math.floor(requestedMaxActiveTurns)
    : 1
  const maxActiveTurns = Math.max(1, Math.min(32, requestedCapacity))
  const wake = resolveWakeIdentity()
  const resolved = resolveWorkerExecutionProfile(config)
  const credentialProfileRefs = resolved.spec.credential
    ? [resolved.spec.credential.profileRef]
    : []
  return {
    manifestVersion: 1,
    runtime: resolved.backend.id,
    models: [resolved.spec.modelBindings.primary],
    hardCapabilities: [
      ...resolved.spec.capabilities.effective,
      "worker-dispatch-v1",
      "task-workspace",
      CAP_TURN_INTERRUPT_V1,
      ...(["claude-agent-sdk", "ai-sdk"].includes(resolved.profile.runtimeAdapter)
        ? [CAP_WORKER_SELF_FENCE_V1]
        : []),
      ...(resolved.profile.runtimeAdapter !== "external" ? [REMOTE_WORKER_POLICY_CAPABILITY] : []),
    ],
    maxActiveTurns,
    ...(["claude-agent-sdk", "ai-sdk"].includes(resolved.profile.runtimeAdapter)
      ? { fenceGraceMs: WORKER_FENCE_GRACE_MS }
      : {}),
    credentialProfileRefs,
    workspaceBindingRefs: [...workspaceBindingRefs].sort(),
    taskWorkspace: { enabled: true },
    sandbox: {
      capabilities:
        process.platform === "darwin" || process.platform === "linux"
          ? ["filesystem", "filesystem-isolation", "process-isolation"]
          : [],
    },
    platform: { os: process.platform, arch: process.arch },
    executionProfile: resolved.profile,
    ...(wake ? { wake } : {}),
  }
}

/** Construct the authenticated WebSocket URL for connecting with a short-lived ticket. */
export function workerSocketUrl(baseUrl: string, ticket: string): string {
  const url = new URL(baseUrl)
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
  url.pathname = "/ws/worker"
  url.search = ""
  url.searchParams.set("ticket", ticket)
  return url.toString()
}

function beginRequestFromHandoff(handoff: HandoffEnvelope, commandId: string, sessionId?: string) {
  return {
    taskId: handoff.identity.taskId ?? handoff.identity.childRunId,
    sessionId: sessionId ?? handoff.identity.childRunId,
    runId: commandId,
    parentRunId: handoff.identity.parentRunId,
    agentId: handoff.identity.teamId ?? "agent-team",
    agentKind: "agent-team-worker",
    workspaceRoot: "",
    executionRunId: handoff.identity.childRunId,
    attemptId: commandId,
    surface: "agent-team-remote",
  }
}

function waitForOpen(socket: WorkerWebSocket, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false
    const onAbort = () => {
      socket.close(1000, "worker stopping")
      settle(() => reject(new Error("worker connection cancelled")))
    }
    const timeout = setTimeout(() => {
      socket.close(1002, "worker handshake timeout")
      settle(() => reject(new Error("worker WebSocket did not open within 10 seconds")))
    }, 10_000)
    const settle = (callback: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      signal?.removeEventListener("abort", onAbort)
      callback()
    }
    socket.addEventListener("open", () => settle(resolve))
    socket.addEventListener("error", (event) =>
      settle(() =>
        reject(event.error instanceof Error ? event.error : new Error("worker WebSocket failed"))
      )
    )
    if (signal?.aborted) onAbort()
    else signal?.addEventListener("abort", onAbort, { once: true })
  })
}

/** A set that reports its size whenever it changes. */
class ObservedSet<T> extends Set<T> {
  constructor(private readonly onSize: (size: number) => void) {
    super()
  }

  override add(value: T): this {
    super.add(value)
    this.onSize(this.size)
    return this
  }

  override delete(value: T): boolean {
    const removed = super.delete(value)
    if (removed) this.onSize(this.size)
    return removed
  }
}

class WorkerSocketWritable extends Writable {
  constructor(private readonly socket: WorkerWebSocket) {
    super()
  }

  override _write(
    chunk: Buffer | string,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void
  ): void {
    const frame = String(chunk).replace(/[\r\n]+$/, "")
    if (!frame || frame.includes("\n") || frame.includes("\r")) {
      callback(new Error("Agent RPC output must contain exactly one frame"))
      return
    }
    if ((this.socket.bufferedAmount ?? 0) + Buffer.byteLength(frame) > MAX_BUFFERED_SOCKET_BYTES) {
      callback(new Error("worker WebSocket outbound buffer limit exceeded"))
      return
    }
    try {
      this.socket.send(frame)
      callback()
    } catch (error) {
      callback(error instanceof Error ? error : new Error(String(error)))
    }
  }
}
