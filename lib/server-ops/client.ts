import { readServerSentEvents } from "@cognia/agent-runtime-kit/sse"

export type ServerHealth = "healthy" | "degraded" | "unavailable" | "unknown"
export type OperationState =
  | "queued"
  | "validating"
  | "preparing"
  | "executing"
  | "verifying"
  /** An agent was given the operation and has not reported how it ended. */
  | "reconciling"
  | "succeeded"
  | "failed"
  | "rolled_back"
  | "rollback_failed"
  | "cancelled"

export interface ServerSummary {
  id: string
  label: string
  topology: string
  publicUrl: string
  health: ServerHealth
  /** The last release an agent verified on the target. */
  releaseDigest: string | null
  /** A release operation ended since then without a verified release. */
  releaseUnknown: boolean
  lastSeenAt: string | null
}

/** The providers one topology's agent carries out. */
export interface TopologyCapabilities {
  snapshotProviders: string[]
  secretProviders: string[]
  tlsProviders: string[]
}

export interface ProviderCapabilities {
  topologies: Record<string, TopologyCapabilities>
  objectStoreProtocols: string[]
  requiresProviderCredentials: boolean
}

export interface ServerDetail extends ServerSummary {
  targetRevision: number
  productionCertified: boolean
  certificationIssues: string[]
  /** What this target's own topology supports. */
  capabilities: TopologyCapabilities
}

export interface RecoveryPoint {
  id: string
  serverId: string
  createdAt: string
  kind: "snapshot" | "object-store"
  manifestSha256: string
  sizeBytes: number
  verified: boolean
}

/**
 * Which copy of a recovery point a restore reads. Only an `object-store` point
 * of a Compose server has both: a `snapshot` is the one copy there is, and a
 * restore on Kubernetes cannot reach the server's local copies.
 */
export type RestoreSource = "local" | "object-store"

export interface ServerLogEntry {
  id: number
  serverId: string
  timestamp: string
  level: string
  component: string
  message: string
}

export interface Operation {
  id: string
  targetId: string
  kind: string
  state: OperationState
  request: unknown
  result: unknown | null
  error: { code: string; message: string; details?: unknown } | null
  createdBy: string
  createdAt: string
  updatedAt: string
}

/**
 * The images a deploy or upgrade runs. `agentBundleImage` is optional
 * (ADR-0183): leave it out when the server runs no project runtime
 * environments. The older bundles a release keeps pinnable are chosen by the
 * controller from its release history; it refuses a request that names them.
 */
export interface ReleaseImages {
  serverImage: string
  runnerImage: string
  workspaceRuntimeImage: string
  agentBundleImage?: string
}

export interface ReleaseRequest {
  targetRevision: number
  release: ReleaseImages & { configRevision: string }
}

/**
 * A single-use agent enrollment grant, as returned by the controller. The
 * target it is bound to is not echoed back — the caller named it in the
 * request, and the controller stores the binding server-side.
 */
export interface EnrollmentToken {
  token: string
  expiresAt: string
}

export interface OperationEvent {
  id: number
  operationId: string
  targetId: string
  state: OperationState
  timestamp: string
  message: string
}

/**
 * Decode one controller frame.
 *
 * Frames that are not operation events (the `controller-error` the SSE endpoint
 * emits when its event storage is unreachable) are dropped rather than thrown:
 * the stream itself is still healthy, and killing it would trade a recoverable
 * storage blip for a full reconnect cycle.
 */
export function decodeEvent(data: string): OperationEvent | null {
  try {
    const parsed = JSON.parse(data) as Partial<OperationEvent>
    if (typeof parsed.id !== "number" || typeof parsed.operationId !== "string") return null
    return parsed as OperationEvent
  } catch {
    return null
  }
}

export class OpsError extends Error {
  readonly name = "OpsError"

  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
    readonly details?: unknown
  ) {
    super(message)
  }
}

/**
 * The subset of `fetch` the controller client uses. Declared rather than
 * reusing `typeof fetch` so the platform transports in `./transport` — which
 * take narrower init objects — stay assignable under `strictFunctionTypes`.
 */
export type OpsFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

/**
 * Reads `/v1/events` as an async stream of operation events.
 *
 * Injectable because no single implementation works on every shell: the desktop
 * one crosses a native command (the WebView cannot reach an arbitrary
 * controller host at all), while the web one reads the `fetch` body directly.
 * See `./transport`.
 */
export type OpsEventStream = (options: {
  lastEventId?: number
  signal?: AbortSignal
  /** The controller accepted the subscription; events may be long in coming. */
  onOpen?: () => void
}) => AsyncGenerator<OperationEvent>

export interface OpsClientOptions {
  baseUrl: string
  accessToken: () => Promise<string>
  fetchImpl?: OpsFetch
  sleep?: (milliseconds: number) => Promise<void>
  /**
   * Overrides the built-in `fetch`-body SSE reader. Omit on the web, where
   * reading the response body directly is exactly right; supply the native
   * stream on desktop, where a renderer `fetch` never reaches the controller.
   */
  eventStream?: OpsEventStream
}

const GET_RETRY_DELAYS = [0, 250, 750] as const
const MUTATION_RETRY_DELAYS = [0, 250] as const

export class OpsClient {
  private readonly baseUrl: URL
  private readonly fetchImpl: OpsFetch
  private readonly accessToken: () => Promise<string>
  private readonly sleep: (milliseconds: number) => Promise<void>
  private readonly eventStream: OpsEventStream | null

  constructor(options: OpsClientOptions) {
    this.baseUrl = normalizeControllerUrl(options.baseUrl)
    this.fetchImpl = options.fetchImpl ?? fetch
    this.eventStream = options.eventStream ?? null
    this.accessToken = options.accessToken
    this.sleep =
      options.sleep ??
      ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)))
  }

  async capabilities(): Promise<ProviderCapabilities> {
    return this.request("/v1/providers/capabilities")
  }

  async validateTarget(target: unknown, idempotencyKey: string): Promise<unknown> {
    return this.mutation("/v1/targets/validate", idempotencyKey, target)
  }

  async registerTarget(target: unknown, idempotencyKey: string): Promise<ServerDetail> {
    return this.mutation("/v1/targets", idempotencyKey, target)
  }

  async listServers(): Promise<ServerSummary[]> {
    const response = await this.request<{ items: ServerSummary[] }>("/v1/servers")
    return response.items
  }

  async getServer(id: string): Promise<ServerDetail> {
    return this.request(`/v1/servers/${encodeURIComponent(id)}`)
  }

  async listLogs(id: string, limit = 200): Promise<ServerLogEntry[]> {
    const response = await this.request<{ items: ServerLogEntry[] }>(
      `/v1/servers/${encodeURIComponent(id)}/logs?limit=${Math.min(Math.max(limit, 1), 1000)}`
    )
    return response.items
  }

  async listBackups(id: string): Promise<RecoveryPoint[]> {
    const response = await this.request<{ items: RecoveryPoint[] }>(
      `/v1/servers/${encodeURIComponent(id)}/backups`
    )
    return response.items
  }

  async createBackup(id: string, idempotencyKey: string): Promise<Operation> {
    return this.mutation(`/v1/servers/${encodeURIComponent(id)}/backups`, idempotencyKey, {})
  }

  async deploy(id: string, parameters: ReleaseRequest, idempotencyKey: string): Promise<Operation> {
    return this.mutation(`/v1/servers/${encodeURIComponent(id)}/deploy`, idempotencyKey, parameters)
  }

  async upgrade(
    id: string,
    parameters: ReleaseRequest,
    idempotencyKey: string
  ): Promise<Operation> {
    return this.mutation(
      `/v1/servers/${encodeURIComponent(id)}/upgrade`,
      idempotencyKey,
      parameters
    )
  }

  /**
   * Queue a read-only preflight of the target's current revision.
   *
   * Takes no parameters on purpose: the controller derives the revision and
   * topology from the registered target and rejects a client-supplied body, so
   * a tab left open across a re-registration cannot check a configuration that
   * no longer exists.
   */
  async preflight(id: string, idempotencyKey: string): Promise<Operation> {
    return this.mutation(`/v1/servers/${encodeURIComponent(id)}/preflight`, idempotencyKey, {})
  }

  /**
   * Ask the agent to report the target's live status. `includeRuntimeUsage`
   * adds per-container resource figures, which cost a slower probe on the host.
   */
  async collectStatus(
    id: string,
    idempotencyKey: string,
    options: { includeRuntimeUsage?: boolean } = {}
  ): Promise<Operation> {
    return this.mutation(
      `/v1/servers/${encodeURIComponent(id)}/collect-status`,
      idempotencyKey,
      options.includeRuntimeUsage === undefined
        ? {}
        : { includeRuntimeUsage: options.includeRuntimeUsage }
    )
  }

  /**
   * Pull the log lines written since the last collection. The controller keeps
   * the cursor and stores the lines, so the Logs tab reflects them on the next
   * refresh rather than through a second channel.
   */
  async collectLogs(
    id: string,
    idempotencyKey: string,
    options: { limit?: number } = {}
  ): Promise<Operation> {
    return this.mutation(
      `/v1/servers/${encodeURIComponent(id)}/collect-logs`,
      idempotencyKey,
      options.limit === undefined ? {} : { limit: Math.min(Math.max(options.limit, 1), 1000) }
    )
  }

  /**
   * Issue a single-use agent enrollment token for `targetId`.
   *
   * This is the step that makes a registered target executable: until an agent
   * enrolls against it and dials the controller, every operation queued for
   * that target sits at `queued` with nothing to claim it.
   */
  async createEnrollmentToken(
    targetId: string,
    idempotencyKey: string,
    ttlSeconds = 900
  ): Promise<EnrollmentToken> {
    return this.mutation("/v1/agents/enrollment-tokens", idempotencyKey, {
      targetId,
      ttlSeconds: Math.min(Math.max(Math.trunc(ttlSeconds), 60), 3600),
    })
  }

  async createAdminLease(
    targetId: string,
    operation: "restore" | "rollback" | "rotate-key",
    idempotencyKey: string
  ): Promise<{ token: string; expiresAt: string }> {
    return this.mutation("/v1/admin-leases", idempotencyKey, {
      targetId,
      operation,
      ttlSeconds: 300,
    })
  }

  /**
   * Restore a recovery point into a new volume and switch the server to it.
   *
   * The local copy is the controller's default and is left out of the request,
   * which a controller from before the choice still understands. Asked for the
   * object store copy, such a controller fails the operation.
   */
  async restore(
    id: string,
    recoveryPointId: string,
    source: RestoreSource,
    adminLease: string,
    idempotencyKey: string
  ): Promise<Operation> {
    return this.mutation(
      `/v1/servers/${encodeURIComponent(id)}/restore`,
      idempotencyKey,
      source === "local" ? { recoveryPointId } : { recoveryPointId, source },
      adminLease
    )
  }

  async rollback(id: string, adminLease: string, idempotencyKey: string): Promise<Operation> {
    return this.mutation(
      `/v1/servers/${encodeURIComponent(id)}/rollback`,
      idempotencyKey,
      {},
      adminLease
    )
  }

  async rotateKey(
    id: string,
    keyVersion: string,
    adminLease: string,
    idempotencyKey: string
  ): Promise<Operation> {
    return this.mutation(
      `/v1/servers/${encodeURIComponent(id)}/rotate-key`,
      idempotencyKey,
      { keyVersion },
      adminLease
    )
  }

  /**
   * Recent operations, newest first.
   *
   * The reason the rail is no longer session-scoped: before this endpoint, an
   * operation was only ever known from the response that queued it or from the
   * live event stream, so a reload emptied the history and work started on
   * another device was invisible.
   */
  async listOperations(
    options: { targetId?: string; limit?: number } = {}
  ): Promise<{ items: Operation[]; lastEventId?: number }> {
    const query = new URLSearchParams()
    if (options.targetId) query.set("targetId", options.targetId)
    if (options.limit !== undefined) {
      query.set("limit", String(Math.min(Math.max(Math.trunc(options.limit), 1), 500)))
    }
    const suffix = query.toString()
    return this.request<{ items: Operation[]; lastEventId?: number }>(
      suffix ? `/v1/operations?${suffix}` : "/v1/operations"
    )
  }

  async getOperation(id: string): Promise<Operation> {
    return this.request(`/v1/operations/${encodeURIComponent(id)}`)
  }

  /** One operation's state-change trail, oldest first. */
  async listOperationEvents(id: string): Promise<OperationEvent[]> {
    const response = await this.request<{ items: OperationEvent[] }>(
      `/v1/operations/${encodeURIComponent(id)}/events`
    )
    return response.items
  }

  /**
   * Cancel a still-queued operation.
   *
   * Rejected with `operation_not_cancellable` once an agent has claimed it: past
   * that point the agent holds the target lock and is already changing the host,
   * and the agent protocol has no abort message, so the controller will not
   * report work as stopped that is still running.
   */
  async cancelOperation(id: string, idempotencyKey: string): Promise<Operation> {
    return this.mutation(`/v1/operations/${encodeURIComponent(id)}/cancel`, idempotencyKey, {})
  }

  /**
   * Give up on the result of a `reconciling` operation.
   *
   * For an agent that will not come back. The controller records the operation
   * as failed with an unknown result and releases its target, so the caller must
   * have checked the target first.
   */
  async closeOperation(id: string, idempotencyKey: string): Promise<Operation> {
    return this.mutation(`/v1/operations/${encodeURIComponent(id)}/close`, idempotencyKey, {})
  }

  /**
   * Follow `/v1/events`.
   *
   * Delegates to the injected transport when there is one — on desktop the
   * WebView cannot open this stream at all, so it lives behind a native
   * command. The inline reader below is the web path.
   */
  async *streamEvents(options: Parameters<OpsEventStream>[0] = {}): AsyncGenerator<OperationEvent> {
    if (this.eventStream) {
      yield* this.eventStream(options)
      return
    }
    const token = await this.accessToken()
    const headers = new Headers({ Accept: "text/event-stream", Authorization: `Bearer ${token}` })
    if (options.lastEventId !== undefined) headers.set("Last-Event-ID", String(options.lastEventId))
    const response = await this.fetchImpl(new URL("/v1/events", this.baseUrl), {
      headers,
      signal: options.signal,
    })
    if (!response.ok) throw await responseError(response)
    if (!response.body)
      throw new OpsError("event_stream_unavailable", response.status, "Event stream is unavailable")

    options.onOpen?.()
    for await (const data of readServerSentEvents(response.body)) {
      const event = decodeEvent(data)
      if (event) yield event
    }
  }

  private async mutation<T>(
    path: string,
    idempotencyKey: string,
    body: unknown,
    adminLease?: string
  ): Promise<T> {
    if (!idempotencyKey.trim()) throw new Error("idempotencyKey is required")
    return this.request<T>(path, {
      method: "POST",
      body: JSON.stringify(body),
      idempotencyKey,
      adminLease,
    })
  }

  private async request<T>(
    path: string,
    mutation?: {
      method: "POST"
      body: string
      idempotencyKey: string
      adminLease?: string
    }
  ): Promise<T> {
    const delays = mutation ? MUTATION_RETRY_DELAYS : GET_RETRY_DELAYS
    let lastNetworkError: unknown
    for (const delay of delays) {
      if (delay) await this.sleep(delay)
      try {
        const token = await this.accessToken()
        if (!token) throw new OpsError("authentication_required", 401, "Authentication is required")
        const headers = new Headers({
          Accept: "application/json",
          Authorization: `Bearer ${token}`,
        })
        if (mutation) {
          headers.set("content-type", "application/json")
          headers.set("idempotency-key", mutation.idempotencyKey)
          if (mutation.adminLease) headers.set("x-admin-lease", mutation.adminLease)
        }
        const response = await this.fetchImpl(new URL(path, this.baseUrl), {
          method: mutation?.method ?? "GET",
          headers,
          body: mutation?.body,
        })
        if (!response.ok) throw await responseError(response)
        if (response.status === 204) return undefined as T
        return (await response.json()) as T
      } catch (error) {
        if (error instanceof OpsError) throw error
        lastNetworkError = error
      }
    }
    throw new OpsError(
      "network_unavailable",
      0,
      lastNetworkError instanceof Error ? lastNetworkError.message : "Controller is unavailable"
    )
  }
}

function normalizeControllerUrl(value: string): URL {
  const url = new URL(value)
  const loopback =
    url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "::1"
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error("Ops Controller must use HTTPS outside loopback development")
  }
  url.pathname = url.pathname.replace(/\/+$/, "") || "/"
  url.search = ""
  url.hash = ""
  return url
}

/** The controller's JSON error body, or a bare status for anything else that answered. */
export function opsErrorFrom(status: number, text: string): OpsError {
  const body = parseErrorBody(text)
  return new OpsError(
    typeof body?.code === "string" ? body.code : "controller_error",
    status,
    typeof body?.message === "string" ? body.message : `Controller returned ${status}`,
    body?.details
  )
}

function parseErrorBody(
  text: string
): { code?: unknown; message?: unknown; details?: unknown } | null {
  try {
    return JSON.parse(text)
  } catch {
    // A proxy in between answered.
    return null
  }
}

async function responseError(response: Response): Promise<OpsError> {
  return opsErrorFrom(response.status, await response.text().catch(() => ""))
}

interface CacheStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

const CACHE_PREFIX = "cognia.server-ops.v1"

export function saveCachedServerList(
  storage: CacheStorage,
  accountId: string,
  targetId: string,
  servers: readonly ServerSummary[]
): void {
  storage.setItem(cacheKey(accountId, targetId), JSON.stringify({ servers, savedAt: Date.now() }))
}

export function loadCachedServerList(
  storage: CacheStorage,
  accountId: string,
  targetId: string
): ServerSummary[] {
  try {
    const raw = storage.getItem(cacheKey(accountId, targetId))
    if (!raw) return []
    const parsed = JSON.parse(raw) as { servers?: unknown }
    if (!Array.isArray(parsed.servers)) throw new Error("invalid cache")
    return parsed.servers.filter(isServerSummary)
  } catch {
    storage.removeItem(cacheKey(accountId, targetId))
    return []
  }
}

function cacheKey(accountId: string, targetId: string): string {
  return `${CACHE_PREFIX}.${encodeURIComponent(accountId)}.${encodeURIComponent(targetId)}`
}

function isServerSummary(value: unknown): value is ServerSummary {
  if (!value || typeof value !== "object") return false
  const server = value as Partial<ServerSummary>
  return (
    typeof server.id === "string" &&
    typeof server.label === "string" &&
    typeof server.topology === "string" &&
    typeof server.publicUrl === "string" &&
    ["healthy", "degraded", "unavailable", "unknown"].includes(server.health ?? "") &&
    (server.releaseDigest === null || typeof server.releaseDigest === "string") &&
    typeof server.releaseUnknown === "boolean" &&
    (server.lastSeenAt === null || typeof server.lastSeenAt === "string")
  )
}
