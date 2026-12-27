/**
 * HTTP and WebSocket client for the sync Worker API, scoped to one user's sync space.
 *
 * - Every call carries the user's access token.
 * - Calls that act as a device also carry `Cognia-Device-Proof`, signed by the
 *   device key over the exact method, path, body and a time corrected by the
 *   server's clock: every answer's `Cognia-Server-Time` updates the offset,
 *   and a `clock_skew` refusal is retried once with the corrected time.
 * - Answers are data to verify, never to trust: registry entries go through
 *   `foldRegistry`, envelopes through the key commitment (`registry-sync.ts`).
 */

import {
  DEVICE_PROOF_HEADER,
  SERVER_TIME_HEADER,
  utf8,
  type EpochEnvelope,
  type Op,
  type SealedName,
  type SignedEntry,
  type SyncErrorCode,
} from "@cognia/sync-protocol"

import { deviceProofHeader, type DeviceKeys } from "@/lib/account-sync/crypto"
import { combineAbortSignals } from "@/lib/connectivity/capacitor-http"
import { createPlatformFetch, type PlatformFetch } from "@/lib/network/platform-fetch"

/**
 * How long one request may take, on top of what the server was asked to hold
 * it for. The engine's lanes run one round at a time, so a request that never
 * ends would end syncing with it.
 */
export const REQUEST_TIMEOUT_MS = 30_000
/** The slowest transfer a snapshot chunk's deadline allows for, bytes per second. */
const MIN_TRANSFER_RATE = 100_000

export type SyncApiErrorCode =
  | SyncErrorCode
  /** The service does not know the route: it is older than this client. */
  | "not_found"
  | "signed_out"
  | "network"
  | "server"
  | "snapshot_required"
  | "snapshot_busy"
  | "snapshot_not_due"
  | "snapshot_unknown"
  | "lease_held"
  | "lease_lost"

export class SyncApiError extends Error {
  constructor(
    readonly code: SyncApiErrorCode,
    readonly status: number,
    message: string,
    /** The error body's other fields, e.g. `expected` for `seq_gap` or `epoch` for `epoch_stale`. */
    readonly details: Record<string, unknown> = {}
  ) {
    super(message)
    this.name = "SyncApiError"
  }
}

/** One stored push batch returned by a pull request. */
export interface OpBatchView {
  firstSeq: number
  lastSeq: number
  deviceId: string
  /** Unchecked: the applier parses and verifies each op. */
  ops: unknown[]
}

export interface PullView {
  batches: OpBatchView[]
  more: boolean
  lastSeq: number
  registryHead: { seq: number; hash: string } | null
  /** The service wants a new snapshot, and nobody is making one. */
  snapshotDue?: boolean
}

export interface PushView {
  deviceSeq: number
  firstSeq: number | null
  lastSeq: number | null
}

/** One sealed chunk of a snapshot, as its signed manifest names it. */
export interface SnapshotChunkDescriptor {
  size: number
  /** Unpadded base64url SHA-256 of the sealed chunk. */
  sha256: string
}

/** What a snapshot covers and holds, signed by the device that made it (protocol §8). */
export interface SnapshotManifest {
  snapshotId: string
  spaceId: string
  /** The snapshot holds every op up to this server sequence (and may hold later ones). */
  upToSeq: number
  epoch: number
  schemaVer: number
  createdBy: string
  createdAt: number
  chunks: SnapshotChunkDescriptor[]
  sig: string
}

/** Multi-host execution lease acquire, renew, and release request/response payloads. */
export interface LeaseAcquireBody {
  resourceHash: string
  holderDeviceId: string
  ttlMs: number
  pinnedDeviceId?: string
}

export interface LeaseAcquireView {
  held: true
  generation: number
  expiresAt: number
}

export interface LeaseRenewBody {
  resourceHash: string
  holderDeviceId: string
  generation: number
  ttlMs: number
}

export interface LeaseReleaseBody {
  resourceHash: string
  holderDeviceId: string
  generation: number
}

export interface SpaceInfo {
  state: "empty" | "ready"
  genesisHash?: string
  head?: { seq: number; hash: string }
  epoch?: number
}

export type RequestState =
  | "pending"
  | "nonce_set"
  | "revealed"
  | "approved"
  | "denied"
  | "mismatch"
  | "cancelled"
  | "expired"

/** What the new device sees of its own request. */
export interface PendingRequestView {
  requestId: string
  state: RequestState
  expiresAt: number
  approverDeviceId: string | null
  nonceA: string | null
  entrySeq: number | null
}

/** What an enrolled device sees in its poll. */
export interface IncomingRequestView {
  requestId: string
  deviceId: string
  platform: "desktop" | "mobile" | "web"
  signPub: string
  encPub: string
  commit: string
  name: SealedName | null
  state: RequestState
  open: boolean
  createdAt: number
  expiresAt: number
  approverDeviceId: string | null
  nonceR: string | null
  entrySeq: number | null
}

export interface CreateRequestBody {
  deviceId: string
  platform: "desktop" | "mobile" | "web"
  signPub: string
  encPub: string
  commit: string
  names: SealedName[]
  pop: string
}

export interface SyncApiOptions {
  baseUrl: string
  spaceId: string
  accessToken: () => Promise<string | null>
  fetchImpl?: PlatformFetch
  now?: () => number
  /** Per-request deadline; tests shorten it. */
  requestTimeoutMs?: number
}

interface RequestOptions {
  body?: unknown
  device?: Signer
  /** Seconds the server was asked to hold the answer. */
  waitS?: number
}

function transferSeconds(bytes: number): number {
  return Math.ceil(bytes / MIN_TRANSFER_RATE)
}

type Signer = Pick<DeviceKeys, "deviceId" | "sign">

/** A JSON object, or null for anything else a proxy in between may answer with. */
function parseObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text)
    return typeof value === "object" ? (value as Record<string, unknown> | null) : null
  } catch {
    return null
  }
}

export class SyncApi {
  /** Server time minus local time, shared by every view of this API. */
  private readonly clock = { offset: 0 }
  private readonly fetchImpl: PlatformFetch
  private readonly now: () => number
  private readonly signal: AbortSignal | null = null

  constructor(private readonly options: SyncApiOptions) {
    this.fetchImpl = options.fetchImpl ?? createPlatformFetch()
    this.now = options.now ?? Date.now
  }

  /** This API for a caller with a lifetime: its requests end when `signal` aborts. */
  scoped(signal: AbortSignal): SyncApi {
    return Object.create(this, { signal: { value: signal } }) as SyncApi
  }

  get spaceId(): string {
    return this.options.spaceId
  }

  /** Server time minus local time, from the last answer. */
  get serverClockOffset(): number {
    return this.clock.offset
  }

  /** The local clock corrected to the server's. */
  serverNow(): number {
    return this.now() + this.clock.offset
  }

  /** One signed request, answered in full: status, headers and body. */
  private async exchange<T>(
    method: string,
    path: string,
    init: {
      headers: Record<string, string>
      body?: string | Uint8Array
      device?: Signer
      /** Seconds to allow beyond an ordinary request's: a held answer, or a large transfer. */
      waitS?: number
      binaryResponse?: boolean
    },
    read: (response: Response) => Promise<T>
  ): Promise<{ response: Response; content: T }> {
    const token = await this.options.accessToken()
    if (!token) throw new SyncApiError("signed_out", 401, "the official account is not signed in")
    const { body, device } = init
    const headers: Record<string, string> = { authorization: `Bearer ${token}`, ...init.headers }
    if (device) {
      headers[DEVICE_PROOF_HEADER] = await deviceProofHeader(device as DeviceKeys, {
        spaceId: this.options.spaceId,
        method,
        path,
        body: typeof body === "string" ? utf8(body) : body,
        now: this.serverNow(),
      })
    }
    const timeout =
      (this.options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS) + (init.waitS ?? 0) * 1_000
    const deadline = AbortSignal.timeout(timeout)
    try {
      const response = await this.fetchImpl(new URL(path, this.options.baseUrl).href, {
        method,
        headers,
        body: typeof body === "object" ? (body.slice().buffer as ArrayBuffer) : body,
        signal: this.signal ? combineAbortSignals(this.signal, deadline) : deadline,
        // The native transports have a deadline of their own, shorter than a long poll.
        timeout,
        ...(init.binaryResponse ? { binaryResponse: true } : {}),
      })
      const serverTime = Number(response.headers.get(SERVER_TIME_HEADER))
      if (Number.isFinite(serverTime) && serverTime > 0) this.clock.offset = serverTime - this.now()
      return { response, content: await read(response) }
    } catch (error) {
      throw new SyncApiError(
        "network",
        0,
        error instanceof Error ? error.message : "the sync service is unreachable"
      )
    }
  }

  private refusal(status: number, payload: Record<string, unknown> | null): SyncApiError {
    const code =
      typeof payload?.error === "string" ? (payload.error as SyncApiErrorCode) : undefined
    const message = typeof payload?.message === "string" ? payload.message : `HTTP ${status}`
    if (!code) return new SyncApiError(status >= 500 ? "server" : "bad_request", status, message)
    const { error: _error, message: _message, ...details } = payload ?? {}
    return new SyncApiError(code, status, message, details)
  }

  private async send<T>(
    method: string,
    path: string,
    init: RequestOptions = {},
    retried = false
  ): Promise<T> {
    const body = init.body === undefined ? undefined : JSON.stringify(init.body)
    const { response, content } = await this.exchange(
      method,
      path,
      {
        headers: {
          accept: "application/json",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body,
        device: init.device,
        waitS: init.waitS,
      },
      (answer) => answer.text()
    )
    const payload = parseObject(content)
    if (response.ok) return payload as T
    const refusal = this.refusal(response.status, payload)
    if (refusal.code === "clock_skew" && init.device && !retried)
      return this.send<T>(method, path, init, true)
    throw refusal
  }

  space(): Promise<SpaceInfo> {
    return this.send("GET", "/space")
  }

  /** Every registry element after `after` (all pages), alongside the reported head. */
  async registryPage(
    after = -1
  ): Promise<{ entries: unknown[]; head: { seq: number; hash: string } | null | undefined }> {
    const elements: unknown[] = []
    let head: { seq: number; hash: string } | null | undefined = undefined
    let cursor = after
    for (;;) {
      const page = await this.send<{
        entries: unknown[]
        head?: { seq: number; hash: string } | null
        more: boolean
      }>("GET", `/registry${cursor >= 0 ? `?after=${cursor}` : ""}`)
      if (!Array.isArray(page?.entries))
        throw new SyncApiError("server", 200, "the registry answer is malformed")
      if ("head" in page) head = page.head ?? null
      elements.push(...page.entries)
      if (!page.more || page.entries.length === 0) return { entries: elements, head }
      cursor = after + elements.length
    }
  }

  /** Every registry element after `after` (all pages). */
  async registry(after = -1): Promise<unknown[]> {
    return (await this.registryPage(after)).entries
  }

  genesis(
    entry: SignedEntry,
    envelopes: EpochEnvelope[]
  ): Promise<{ head: { seq: number; hash: string } }> {
    return this.send("POST", "/space/genesis", { body: { entry, envelopes } })
  }

  append(
    device: Signer,
    entries: SignedEntry[],
    envelopes: EpochEnvelope[]
  ): Promise<{ head: { seq: number; hash: string } }> {
    return this.send("POST", "/registry", { body: { entries, envelopes }, device })
  }

  async selfEnvelope(device: Signer): Promise<EpochEnvelope> {
    return (await this.send<{ envelope: EpochEnvelope }>("GET", "/envelopes/self", { device }))
      .envelope
  }

  async recoveryEnvelope(): Promise<EpochEnvelope> {
    return (await this.send<{ envelope: EpochEnvelope }>("GET", "/envelopes/recovery")).envelope
  }

  createRequest(body: CreateRequestBody): Promise<{ requestId: string; expiresAt: number }> {
    return this.send("POST", "/enroll/requests", { body })
  }

  getRequest(device: Signer, requestId: string): Promise<PendingRequestView> {
    return this.send("GET", `/enroll/requests/${requestId}`, { device })
  }

  cancelRequest(device: Signer, requestId: string): Promise<{ state: RequestState }> {
    return this.send("DELETE", `/enroll/requests/${requestId}`, { device })
  }

  reveal(device: Signer, requestId: string, nonceR: string): Promise<{ state: RequestState }> {
    return this.send("POST", `/enroll/requests/${requestId}/reveal`, {
      body: { nonceR },
      device,
    })
  }

  async listRequests(device: Signer): Promise<IncomingRequestView[]> {
    return (
      await this.send<{ requests: IncomingRequestView[] }>("GET", "/enroll/requests", { device })
    ).requests
  }

  postNonce(device: Signer, requestId: string, nonceA: string): Promise<{ state: RequestState }> {
    return this.send("POST", `/enroll/requests/${requestId}/nonce`, { body: { nonceA }, device })
  }

  deny(
    device: Signer,
    requestId: string,
    reason: "denied" | "mismatch"
  ): Promise<{ state: RequestState }> {
    return this.send("POST", `/enroll/requests/${requestId}/deny`, { body: { reason }, device })
  }

  pushOps(device: Signer, ops: Op[]): Promise<PushView> {
    return this.send("POST", "/ops", { body: { ops }, device })
  }

  /** Batches after `after`; with `waitS`, the server holds the answer until ops arrive or time runs out. */
  async pullOps(device: Signer, after: number, waitS = 0): Promise<PullView> {
    const params = new URLSearchParams({ after: String(after) })
    if (waitS > 0) params.set("wait", String(waitS))
    const view = await this.send<PullView>("GET", `/ops?${params.toString()}`, { device, waitS })
    if (!Array.isArray(view?.batches))
      throw new SyncApiError("server", 200, "the op log answer is malformed")
    return view
  }

  /**
   * The space's snapshots, newest first. The service is deployed on its own
   * schedule, and one from before snapshots has no such route. It has never
   * dropped an op either, so its log is whole and the answer is "none".
   */
  async snapshots(device: Signer): Promise<SnapshotManifest[]> {
    let view: { snapshots?: unknown } | null
    try {
      view = await this.send("GET", "/snapshots", { device })
    } catch (error) {
      if (error instanceof SyncApiError && error.code === "not_found") return []
      throw error
    }
    if (!Array.isArray(view?.snapshots))
      throw new SyncApiError("server", 200, "the snapshot list is malformed")
    return view.snapshots as SnapshotManifest[]
  }

  /** Starts an upload. Its id is this device's turn: a device that lost it can store nothing. */
  openSnapshot(device: Signer): Promise<{ snapshotId: string; expiresAt: number }> {
    return this.send("POST", "/snapshots", { device })
  }

  /** One sealed chunk's bytes. `size` is what the manifest promises, for the deadline. */
  async snapshotChunk(
    device: Signer,
    snapshotId: string,
    index: number,
    size: number
  ): Promise<Uint8Array> {
    const { response, content } = await this.exchange(
      "GET",
      `/snapshots/${snapshotId}/chunks/${index}`,
      {
        headers: { accept: "application/octet-stream" },
        device,
        waitS: transferSeconds(size),
        binaryResponse: true,
      },
      (answer) => answer.arrayBuffer()
    )
    const bytes = new Uint8Array(content)
    if (!response.ok)
      throw this.refusal(response.status, parseObject(new TextDecoder().decode(bytes)))
    return bytes
  }

  /** Stores one sealed chunk of this device's upload; sending an index again replaces it. */
  async uploadSnapshotChunk(
    device: Signer,
    snapshotId: string,
    index: number,
    bytes: Uint8Array
  ): Promise<void> {
    const { response, content } = await this.exchange(
      "PUT",
      `/snapshots/${snapshotId}/chunks/${index}`,
      {
        headers: { "content-type": "application/octet-stream" },
        body: bytes,
        device,
        waitS: transferSeconds(bytes.byteLength),
      },
      (answer) => answer.text()
    )
    if (!response.ok) throw this.refusal(response.status, parseObject(content))
  }

  /** Commits an upload whose chunks are all stored. The service may then drop older ops. */
  commitSnapshot(device: Signer, manifest: SnapshotManifest): Promise<{ ok: true }> {
    return this.send("POST", `/snapshots/${manifest.snapshotId}`, { body: { manifest }, device })
  }

  /** Acquire a multi-host execution lease. */
  acquireLease(device: Signer, body: LeaseAcquireBody): Promise<LeaseAcquireView> {
    return this.send("POST", "/leases/acquire", { body, device })
  }

  /** Renew an active execution lease for its current generation. */
  renewLease(device: Signer, body: LeaseRenewBody): Promise<LeaseAcquireView> {
    return this.send("POST", "/leases/renew", { body, device })
  }

  /** Release a held execution lease. */
  releaseLease(device: Signer, body: LeaseReleaseBody): Promise<{ ok: true }> {
    return this.send("POST", "/leases/release", { body, device })
  }

  socketTicket(device: Signer): Promise<{ ticket: string; expiresAt: number }> {
    return this.send("POST", "/socket/ticket", { device })
  }

  /** WebSocket URL for the live sync stream using an issued ticket. */
  socketUrl(ticket: string): string {
    const url = new URL("/socket", this.options.baseUrl)
    url.protocol = url.protocol === "http:" ? "ws:" : "wss:"
    url.searchParams.set("space", this.options.spaceId)
    url.searchParams.set("ticket", ticket)
    return url.href
  }
}
