/**
 * Typed wrappers around the connectors_* Tauri commands.
 *
 * On a Tauri host every function calls `invoke` from `@tauri-apps/api/core`.
 * Off one, the four arms ADR-0152 raised onto the device plane go over the
 * companion `transport` instead — that is the only route a paired browser or
 * phone has to them, and it is how a remote operator configures a bot at all.
 * The other thirty-eight remain runtime-process commands with no device route;
 * callers gate them with `lib/connectors/control-reach.ts`, which explains
 * which host they need rather than letting them fail as a transport error.
 *
 * The whole surface is swappable via `setConnectorCommandInvoker` so the
 * headless Node backend (ADR-0059) can route the SAME wrappers over its
 * in-process `_rpc` arms — one implementation of every command wrapper,
 * three hosts.
 */
import { invoke } from "@tauri-apps/api/core"
import { activeDatabaseName } from "@/lib/db/schema"
import { transport } from "@/lib/tauri/transport-instance"
import {
  connectorCommandsNeedTransport,
  connectorDeviceLease,
  isDevicePlaneConnectorCommand,
} from "@/lib/connectors/device-plane"
import type { MatrixEncryptedFile } from "@cognia/plugin-contract/types/connectors/segment"
import type { PluginWebhookVerification } from "@cognia/plugin-contract/types/plugin/plugin"
import type { RuntimeLeaseAcquireResult } from "@/lib/connectors/runtime-lease"

/**
 * Transport for the connectors_* command surface. `name` is always the
 * Tauri command name; a non-Tauri invoker owns any name remapping and
 * host-specific no-op semantics.
 */
export type ConnectorCommandInvoker = <T>(
  name: string,
  args?: Record<string, unknown>
) => Promise<T>

// Preserve call arity — `invoke(name)` and `invoke(name, undefined)` must
// stay distinguishable so the default path is byte-identical to the
// pre-seam direct calls.
const tauriInvoker: ConnectorCommandInvoker = (name, args) =>
  args === undefined ? invoke(name) : invoke(name, args)

/**
 * Host-neutral default: local IPC where there is one, the companion transport
 * for the commands a device is allowed to reach.
 *
 * The lease rides along as an argument rather than a header because that is
 * where `rpc.rs`'s step-up gate reads it from, and because it must survive the
 * WebRTC DataChannel path, which has no headers at all. A missing lease is not
 * an error here: the host answers `REMOTE_CONSENT_REQUIRED`, which the caller
 * surfaces as "stored, not readable from this shell" plus a way to ask.
 */
const defaultInvoker: ConnectorCommandInvoker = (name, args) => {
  if (connectorCommandsNeedTransport() && isDevicePlaneConnectorCommand(name)) {
    const lease = connectorDeviceLease()
    return transport.call(name, lease ? { ...(args ?? {}), adminLease: lease } : args)
  }
  return tauriInvoker(name, args)
}

let invoker: ConnectorCommandInvoker = defaultInvoker

/**
 * Swap the transport behind every connectors_* wrapper. Pass `null` to restore
 * the host-neutral default. Returns the previously-active invoker so callers
 * can restore it on teardown.
 */
export function setConnectorCommandInvoker(
  fn: ConnectorCommandInvoker | null
): ConnectorCommandInvoker {
  const previous = invoker
  invoker = fn ?? defaultInvoker
  return previous
}

/**
 * True when a host runtime (such as the headless companion host) has installed
 * a custom connector command invoker in place of the default Tauri IPC bridge.
 */
export function hasConnectorCommandInvoker(): boolean {
  return invoker !== defaultInvoker
}

// ---------------------------------------------------------------------------
// Shared types (mirror src-tauri/src/connectors/types.rs)
// ---------------------------------------------------------------------------

export interface AdapterRegistration {
  adapterId: string
  adapterType: string
  webhookPath?: string
  /**
   * Verification scheme for a kind Rust has no hand-written arm for, which
   * means every plugin-contributed connector. Optional on the wire so a paired
   * desktop on an older build still accepts a registration, and absent for the
   * four native webhook platforms, which verify through their own arms.
   */
  verification?: PluginWebhookVerification
}

export interface ConnectorsHealth {
  serverRunning: boolean
  boundAddr: string | null
  registeredAdapterCount: number
}

export interface TauriHttpRequest {
  maxResponseBytes?: number
  url: string
  method: string
  headers?: Record<string, string>
  body?: string
  timeoutMs?: number
  /** Explicit opt-in for a user-configured self-signed endpoint. */
  allowInvalidCertificates?: boolean
}

export interface TauriHttpResponse {
  status: number
  headers: Record<string, string>
  body: string
}

/**
 * Metadata for one cached attachment, as reported by Rust.
 *
 * There is deliberately no local file path: the cache holds encrypted
 * envelopes only, and `connectorsAttachmentRead` is the sole way to get the
 * bytes back. Sizes and expiry come from the envelope, so the renderer never
 * has to guess either one.
 */
export interface AttachmentRef {
  /** Hex SHA-256 of `"<adapterId>:<remoteRef>"` — the handle for deletes. */
  cacheKey: string
  remoteRef: string
  /** Real decrypted byte count. */
  sizeBytes: number
  createdAt: number
  lastAccessedAt: number
  /** Absent means the entry only ages out via the LRU budget. */
  expiresAt?: number
  /** True when Rust served the entry from cache without a network fetch. */
  cached: boolean
}

/** One envelope in a cache listing — the input to orphan sweeps. */
export interface AttachmentEntry {
  cacheScope: string
  cacheKey: string
  sizeBytes: number
  createdAt: number
  lastAccessedAt: number
  expiresAt?: number
  /** On-disk size including envelope header and AEAD tags. */
  diskBytes: number
}

export interface AttachmentCleanupFailure {
  cacheKey: string
  error: string
}

/**
 * Outcome of a batch delete / evict / budget sweep. A key in `deleted` is
 * gone from disk (or was already absent); anything in `failed` must go to the
 * cleanup ledger for retry rather than having its Dexie row dropped.
 */
export interface AttachmentCleanupReport {
  deleted: string[]
  freedBytes: number
  failed: AttachmentCleanupFailure[]
}

export interface ConnectorMediaUploadRequest {
  /** QQ-only native binary/chunked protocol; always uploads without sending. */
  qq?: { fileType: number; fileName: string; reusableAsset?: boolean }
  /** Optional multipart file part; contentType applies to that part. */
  multipart?: { fieldName: string; filename: string; fields: Record<string, string> }
  /** http returns a serialized {status, headers, body}; default extracts content_uri. */
  responseMode?: "contentUri" | "http"
  uploadUrl: string
  headers?: Record<string, string>
  sourceUrl?: string
  localPath?: string
  contentType?: string
  /** Optional lowercase/uppercase hex SHA-256 verified in Rust before HTTP dispatch. */
  expectedSha256?: string
}

export interface DiscordUploadFile {
  sourceUrl: string
  filename: string
  contentType?: string
  description?: string
  /** Voice-message duration in seconds (audio attachments only). */
  durationSecs?: number
  /** Base64 waveform for voice messages. */
  waveform?: string
}

export interface ConnectorDiscordUploadRequest {
  botToken: string
  channelId: string
  content?: string
  files: DiscordUploadFile[]
  replyToMessageId?: string
  /** Message flags bitfield (e.g. IS_VOICE_MESSAGE = 1 << 13). */
  flags?: number
  /**
   * Deterministic idempotency nonce (≤25 chars). When present the Rust side
   * emits `nonce` + `enforce_nonce: true` in `payload_json` so a retried
   * upload returns the original message instead of a duplicate.
   */
  nonce?: string
}

export interface MatrixCryptoInitRequest {
  adapterId: string
  userId: string
  deviceId: string
  storeDir?: string
  storePassphrase?: string
}

export interface MatrixCryptoOutgoingRequest {
  requestId: string
  kind: string
  method: string
  path: string
  body: unknown
}

export interface MatrixCryptoMarkSentRequest {
  adapterId: string
  requestId: string
  kind: string
  response: unknown
}

export interface MatrixCryptoReceiveSyncRequest {
  adapterId: string
  toDeviceEvents?: unknown[]
  changedDevices?: string[]
  leftDevices?: string[]
  oneTimeKeyCounts?: Record<string, number>
  unusedFallbackKeys?: string[]
  nextBatchToken?: string | null
}

export interface MatrixCryptoDecryptRequest {
  adapterId: string
  roomId: string
  event: unknown
}

export interface MatrixCryptoDecryptResponse {
  event: unknown
}

export interface MatrixCryptoEncryptRequest {
  adapterId: string
  roomId: string
  eventType: string
  content: unknown
}

export interface MatrixCryptoEncryptResponse {
  content: unknown
}

export interface MatrixCryptoShareRoomKeyRequest {
  adapterId: string
  roomId: string
  userIds: string[]
}

export interface MatrixCryptoTrackUsersRequest {
  adapterId: string
  userIds: string[]
}

export interface MatrixCryptoMissingSessionsRequest {
  adapterId: string
  userIds: string[]
}

export type MatrixEncryptedMediaUploadRequest = Omit<
  ConnectorMediaUploadRequest,
  "multipart" | "responseMode"
>

export interface MatrixEncryptedMediaUploadResponse {
  contentUri: string
  file: MatrixEncryptedFile
}

export interface MatrixEncryptedMediaFetchRequest {
  adapterId: string
  remoteRef: string
  sourceUrl: string
  headers?: Record<string, string>
  file: MatrixEncryptedFile
}

// ---------------------------------------------------------------------------
// Task 19 — adapter registry commands
// ---------------------------------------------------------------------------

export async function connectorsRegisterAdapter(reg: AdapterRegistration): Promise<void> {
  await invoker("connectors_register_adapter", { reg })
}

export async function connectorsUnregisterAdapter(adapterId: string): Promise<void> {
  await invoker("connectors_unregister_adapter", { adapterId })
}

/**
 * Single-owner runtime lease (`lib/connectors/runtime-lease.ts`).
 *
 * Registered as Tauri commands AND exposed over the companion RPC surface, on
 * purpose: both bind the same `ConnectorsState`, so a desktop webview and a
 * brain process attached to that desktop's companion contend for one slot.
 * `ownerId` carries its priority class as a prefix (`desktop:` / `brain:`).
 */
export async function connectorsRuntimeLeaseAcquire(
  ownerId: string,
  ttlMs: number
): Promise<RuntimeLeaseAcquireResult | boolean> {
  return invoker<RuntimeLeaseAcquireResult | boolean>("connectors_runtime_lease_acquire", {
    ownerId,
    ttlMs,
    handoffAware: true,
  })
}

export async function connectorsRuntimeLeaseRenew(
  ownerId: string,
  ttlMs: number
): Promise<boolean> {
  return invoker<boolean>("connectors_runtime_lease_renew", { ownerId, ttlMs })
}

export async function connectorsRuntimeLeaseRelease(ownerId: string): Promise<boolean> {
  return invoker<boolean>("connectors_runtime_lease_release", { ownerId })
}

export async function connectorsHealth(): Promise<ConnectorsHealth> {
  return invoker<ConnectorsHealth>("connectors_health")
}

// ---------------------------------------------------------------------------
// Task 20 — server lifecycle commands
// ---------------------------------------------------------------------------

/**
 * Start the connectors HTTP/WS server.
 * @returns The bound address (e.g. `"127.0.0.1:8080"`) on success.
 */
export async function connectorsStartServer(
  port: number,
  bindLoopbackOnly = true
): Promise<string> {
  return invoker<string>("connectors_start_server", { port, bindLoopbackOnly })
}

/**
 * Start the connectors HTTP/WS server if it is not already up, and return the
 * bound address either way. Always binds loopback-only.
 *
 * Unlike {@link connectorsStartServer} this never errors on "already running" —
 * it is for callers that need the loopback listener to EXIST (the remote
 * document providers' OAuth redirect target, ADR-0134) and cannot know whether
 * a webhook adapter already started one.
 */
export async function connectorsEnsureServer(port: number): Promise<string> {
  return invoker<string>("connectors_ensure_server", { port })
}

export async function connectorsStopServer(): Promise<void> {
  await invoker("connectors_stop_server")
}

// ---------------------------------------------------------------------------
// Task 21 — keyring commands
// ---------------------------------------------------------------------------

export async function connectorsKeyringSet(
  adapterId: string,
  credential: string,
  value: string
): Promise<void> {
  await invoker("connectors_keyring_set", { adapterId, credential, value })
}

export async function connectorsKeyringGet(
  adapterId: string,
  credential: string
): Promise<string | null> {
  return invoker<string | null>("connectors_keyring_get", { adapterId, credential })
}

export interface ConnectorCredentialSnapshot {
  value: string
  revision: string
}

export interface LarkUserAuthState {
  authorizationEpoch: string
  configured: boolean
  accessToken: string | null
  refreshToken: string | null
  refreshRevision: string | null
  accountLabel: string | null
  scopes: string[]
}

/** One person's authorization on one adapter (`larkUserKey` names the person). */
interface LarkUserAuthTarget {
  adapterId: string
  principal: string
}

interface LarkUserAuthCommit extends LarkUserAuthTarget {
  expectedAuthorizationEpoch: string
  accessToken: string
  refreshToken: string
}

export type LarkUserAuthInput =
  | (LarkUserAuthTarget & { action: "snapshot" })
  | (LarkUserAuthTarget & { action: "disconnect"; expectedAuthorizationEpoch: string })
  | (LarkUserAuthCommit & {
      action: "authorize"
      pendingState: string
      accountLabel?: string
      scopes?: string
    })
  | (LarkUserAuthCommit & { action: "refresh"; expectedRefreshRevision: string })

/** Host-owned conditional token-pair publication; unsupported hosts fail closed. */
export async function connectorsLarkUserAuth(input: LarkUserAuthInput): Promise<LarkUserAuthState> {
  const result = await invoker<LarkUserAuthState>("connectors_lark_user_auth", { input })
  if (input.action === "disconnect") {
    const { emitCredentialsRotated } = await import("@/lib/connectors/credentials-events")
    emitCredentialsRotated(input.adapterId)
  }
  return result
}

/** Runtime-only atomic value/revision read; never cached as an idempotent result. */
export async function connectorsKeyringGetSnapshot(
  adapterId: string,
  credential: string
): Promise<ConnectorCredentialSnapshot | null> {
  return invoker("connectors_keyring_get_snapshot", { adapterId, credential })
}

export async function connectorsKeyringDelete(
  adapterId: string,
  credential: string
): Promise<void> {
  await invoker("connectors_keyring_delete", { adapterId, credential })
}

/**
 * Probe which of the supplied `accounts` have an entry in the keyring.
 * Returns only the names that are set.
 */
export async function connectorsKeyringList(
  adapterId: string,
  accounts: string[]
): Promise<string[]> {
  return invoker<string[]>("connectors_keyring_list", { adapterId, accounts })
}

export interface PendingWechatOaInbound {
  id: string
  xml: string
  receivedAt: number
  admitted?: boolean
}

/** Verified OA callbacks retained before HTTP ACK; event notifications only wake this reader. */
export async function connectorsWechatOaInboundList(
  adapterId: string
): Promise<PendingWechatOaInbound[]> {
  return invoker<PendingWechatOaInbound[]>("connectors_wechat_oa_inbound_list", { adapterId })
}

/** Durably transfer a pending occurrence to JS admission, atomically with revocation. */
export async function connectorsWechatOaInboundClaim(
  adapterId: string,
  id: string
): Promise<boolean> {
  return invoker<boolean>("connectors_wechat_oa_inbound_claim", { adapterId, id })
}

/** Release exactly one occurrence only after the bus accepted it durably. */
export async function connectorsWechatOaInboundAck(adapterId: string, id: string): Promise<void> {
  await invoker("connectors_wechat_oa_inbound_ack", { adapterId, id })
}

export interface PendingWebhookInbound {
  id: string
  payload: string
  receivedAt: number
  admitted?: boolean
}

/**
 * Verified webhook callbacks persisted in the encrypted secret store before
 * HTTP ACK; live event notifications act only as wakeups for this journal.
 */
export async function connectorsWebhookInboundList(
  adapterId: string
): Promise<PendingWebhookInbound[]> {
  return invoker<PendingWebhookInbound[]>("connectors_webhook_inbound_list", { adapterId })
}

/** Durably transfer a pending webhook occurrence to JS admission, atomically with revocation. */
export async function connectorsWebhookInboundClaim(
  adapterId: string,
  id: string
): Promise<boolean> {
  return invoker<boolean>("connectors_webhook_inbound_claim", { adapterId, id })
}

/** Release exactly one webhook occurrence only after durable bus acceptance. */
export async function connectorsWebhookInboundAck(adapterId: string, id: string): Promise<void> {
  await invoker("connectors_webhook_inbound_ack", { adapterId, id })
}

// ---------------------------------------------------------------------------
// Task 22 — outbound HTTP
// ---------------------------------------------------------------------------

export async function connectorsHttpRequest(req: TauriHttpRequest): Promise<TauriHttpResponse> {
  if (req.maxResponseBytes !== undefined) {
    const { maxResponseBytes, ...request } = req
    return invoker("connectors_bounded_http_request", { req: request, maxResponseBytes })
  }
  return invoker<TauriHttpResponse>("connectors_http_request", { req })
}

// ---------------------------------------------------------------------------
// Task 23 — WebSocket client
// ---------------------------------------------------------------------------

/**
 * Open a WebSocket connection. Returns the stable handle id.
 * Incoming messages arrive as Tauri events at `connectors://ws/<id>/message`.
 */
export async function connectorsWsOpen(
  url: string,
  headers?: Record<string, string>,
  handleId?: string
): Promise<string> {
  return invoker<string>("connectors_ws_open", { url, headers, handleId })
}

/**
 * Send a text or binary message on an open WebSocket identified by `handleId`.
 */
export async function connectorsWsSend(handleId: string, data: string | Uint8Array): Promise<void> {
  await invoker(
    "connectors_ws_send",
    typeof data === "string" ? { handleId, data } : { handleId, binary: Array.from(data) }
  )
}

export async function connectorsWsClose(handleId: string): Promise<void> {
  await invoker("connectors_ws_close", { handleId })
}

/** Send a serialized OneBot API call to the live reverse-WS client. */
export async function connectorsOnebotSend(adapterId: string, callJson: string): Promise<void> {
  await invoker("connectors_onebot_send", { adapterId, callJson })
}

/**
 * Close every leaked connector WS / Lark long-connection socket and return the
 * count reaped.
 *
 * A webview hard reload keeps the Rust core process (and its sockets) alive
 * while discarding the renderer that owned their handle ids, so the per-handle
 * close never runs and the sockets — plus Lark's self-reconnect loop — pile up,
 * delivering duplicate inbound events. The connector bootstrap calls this once,
 * before opening any adapter, to reap the previous load's leaked sockets.
 */
export async function connectorsResetAllWs(): Promise<number> {
  return invoker<number>("connectors_reset_all_ws")
}

// ---------------------------------------------------------------------------
// Lark long-connection (protobuf-framed WS)
//
// Dedicated path: the generic `connectors_ws_*` passthrough can't decode
// Feishu's binary protobuf frames. Rust does the handshake (reading appId /
// appSecret from the keyring), protobuf framing, chunk reassembly, ack and
// keepalive, then emits complete event envelopes (JSON strings) on
// `connectors://lark-ws/<handleId>/event` and a terminal
// `connectors://lark-ws/<handleId>/close`.
// ---------------------------------------------------------------------------

/**
 * Open a Lark long connection for `adapterId`. Returns the stable handle id.
 * When `handleId` is pre-allocated by the caller, listeners can be attached
 * before Rust starts connecting (closing the open-before-subscribe window).
 * The connection self-reconnects until `connectorsLarkWsClose` is called.
 */
export async function connectorsLarkWsOpen(adapterId: string, handleId?: string): Promise<string> {
  return invoker<string>("connectors_lark_ws_open", {
    adapterId,
    ...(handleId ? { handleId } : {}),
  })
}

/** Complete a pending card callback on either Lark transport. */
export async function connectorsLarkCallbackRespond(
  callbackId: string,
  response: Record<string, unknown>
): Promise<boolean> {
  return invoker<boolean>("connectors_lark_callback_respond", { callbackId, response })
}

export async function connectorsLarkWsClose(handleId: string): Promise<void> {
  await invoker("connectors_lark_ws_close", { handleId })
}

// ---------------------------------------------------------------------------
// OneBot reverse-WS live-client probe (ADR-0036 follow-up)
// ---------------------------------------------------------------------------

export interface OnebotLiveClient {
  adapterId: string
  /** Unix epoch milliseconds when the reverse-WS socket upgraded. */
  connectedAtMs: number
}

/**
 * Probe which OneBot reverse-WS clients currently hold a live connection to
 * the in-app server. Reverse-WS gives no other inbound signal that the QQ
 * client is up, so this is how the settings UI shows per-adapter liveness.
 */
export async function connectorsOnebotProbe(): Promise<OnebotLiveClient[]> {
  return invoker<OnebotLiveClient[]>("connectors_onebot_probe")
}

// ---------------------------------------------------------------------------
// Task 24 — attachment cache
// ---------------------------------------------------------------------------

function invokeAttachment<T>(command: string, args: Record<string, unknown>) {
  return invoker<T>(command, { ...args, cacheScope: activeDatabaseName() })
}

/**
 * Fetch (or serve from cache) one attachment. Rust owns TTL enforcement: an
 * entry past `expiresAt` is re-fetched rather than served, so callers must not
 * implement their own freshness check.
 *
 * @param ttlMs Lifetime for a freshly written entry. Omit for the 7-day
 *   default; pass `0` for "never expires, LRU only".
 */
export async function connectorsAttachmentFetch(
  adapterId: string,
  remoteRef: string,
  sourceUrl: string,
  headers?: Record<string, string>,
  ttlMs?: number
): Promise<AttachmentRef> {
  return invokeAttachment<AttachmentRef>("connectors_attachment_fetch", {
    adapterId,
    remoteRef,
    sourceUrl,
    headers,
    ttlMs,
  })
}

/** List every readable cache envelope, for orphan reconciliation. */
export async function connectorsAttachmentList(): Promise<AttachmentEntry[]> {
  const cacheScope = activeDatabaseName()
  const entries = await invoker<AttachmentEntry[]>("connectors_attachment_list", { cacheScope })
  return entries.filter((entry) => entry.cacheScope === cacheScope)
}

/** Batch-delete cache entries by key. */
export async function connectorsAttachmentDelete(
  cacheKeys: string[]
): Promise<AttachmentCleanupReport> {
  return invokeAttachment<AttachmentCleanupReport>("connectors_attachment_delete", { cacheKeys })
}

/** Drop every cached attachment belonging to one adapter instance. */
export async function connectorsAttachmentEvictAdapter(
  adapterId: string
): Promise<AttachmentCleanupReport> {
  return invokeAttachment<AttachmentCleanupReport>("connectors_attachment_evict_adapter", {
    adapterId,
  })
}

/** Reap expired entries and enforce the total-bytes ceiling (LRU first). */
export async function connectorsAttachmentEnforceBudget(
  maxTotalBytes: number
): Promise<AttachmentCleanupReport> {
  return invokeAttachment<AttachmentCleanupReport>("connectors_attachment_enforce_budget", {
    maxTotalBytes,
  })
}

/**
 * Read a cached attachment's plaintext bytes as base64. Returns `null` when
 * the attachment is not cached or its size exceeds `maxBytes`. This is the
 * only renderer path into the encrypted connector cache — the webview's fs
 * scope does not cover the cache directory.
 */
export async function connectorsAttachmentRead(
  adapterId: string,
  remoteRef: string,
  maxBytes: number
): Promise<string | null> {
  return invokeAttachment<string | null>("connectors_attachment_read", {
    adapterId,
    remoteRef,
    maxBytes,
  })
}

export async function connectorsMediaUpload(req: ConnectorMediaUploadRequest): Promise<string> {
  return invoker<string>("connectors_media_upload", { req })
}

/**
 * Discord multipart media upload — fetches each source URL in Rust and posts the
 * bytes as `multipart/form-data` to `/channels/{id}/messages`, returning the new
 * message id. Handles voice messages via the IS_VOICE_MESSAGE flag.
 */
export async function connectorsDiscordUpload(req: ConnectorDiscordUploadRequest): Promise<string> {
  return invoker<string>("connectors_discord_upload", { req })
}

export interface MatrixCryptoBackupRequest {
  adapterId: string
  action: "prepare" | "beginCreate" | "cancelCreate" | "enable" | "restore" | "status"
  version?: string
  backupInfo?: Record<string, unknown>
  recoveryKey?: string
  createClaim?: string
  rooms?: Record<string, unknown>
}
export interface MatrixCryptoBackupResult {
  createClaim?: string
  cancelled?: boolean
  createPending?: boolean
  recoveryKey?: string
  backupInfo?: Record<string, unknown>
  version?: string | null
  enabled?: boolean
  imported?: number
  total?: number
  backedUp?: number
}
export interface MatrixCrossSigningStatus {
  hasMaster: boolean
  hasSelfSigning: boolean
  hasUserSigning: boolean
  masterKey: string | null
  identityVerified: boolean
  deviceCrossSigned: boolean
  deviceTrusted: boolean
}

export interface MatrixVerificationInput {
  action:
    | "request"
    | "status"
    | "accept"
    | "startSas"
    | "acceptSas"
    | "confirmSas"
    | "generateQr"
    | "scanQr"
    | "confirmQr"
    | "cancel"
  userId: string
  deviceId?: string
  flowId?: string
  qrBytes?: number[]
}
export interface MatrixVerificationState {
  flowId: string
  userId: string
  deviceId: string | null
  state: "requested" | "ready" | "sas" | "qr" | "done" | "cancelled"
  deviceVerified: boolean
  decimals?: [number, number, number] | null
  emojiIndices?: number[] | null
  confirmed?: boolean
  scanned?: boolean
  qrBytes?: number[]
  requests: MatrixCryptoOutgoingRequest[]
  qrImage?: { size: number; modules: boolean[] }
  sasStartedByUs?: boolean
}

export function connectorsMatrixCryptoVerification(req: {
  adapterId: string
  action: "list"
  userId: string
}): Promise<{ flows: MatrixVerificationState[] }>
export function connectorsMatrixCryptoVerification(
  req: MatrixVerificationInput & { adapterId: string }
): Promise<MatrixVerificationState>
export function connectorsMatrixCryptoVerification(
  req:
    | (MatrixVerificationInput & { adapterId: string })
    | { adapterId: string; action: "list"; userId: string }
) {
  return invoker("connectors_matrix_crypto_verification", { req })
}

export type MatrixCryptoCrossSigningRequest =
  | { adapterId: string; action: "prepare"; serverMasterKey: string | null }
  | { adapterId: string; action: "status"; userId?: string; deviceId?: string }

export function connectorsMatrixCryptoCrossSigning(
  req: MatrixCryptoCrossSigningRequest & { action: "prepare" }
): Promise<{ requests: MatrixCryptoOutgoingRequest[] }>
export function connectorsMatrixCryptoCrossSigning(
  req: MatrixCryptoCrossSigningRequest & { action: "status" }
): Promise<MatrixCrossSigningStatus>
export function connectorsMatrixCryptoCrossSigning(req: MatrixCryptoCrossSigningRequest) {
  return invoker("connectors_matrix_crypto_cross_signing", { req })
}

export async function connectorsMatrixCryptoBackup(
  req: MatrixCryptoBackupRequest
): Promise<MatrixCryptoBackupResult> {
  return invoker("connectors_matrix_crypto_backup", { req })
}
export async function connectorsBoundedHttpRequest(
  req: TauriHttpRequest,
  maxResponseBytes: number
): Promise<TauriHttpResponse> {
  return invoker("connectors_bounded_http_request", { req, maxResponseBytes })
}

export async function connectorsMatrixCryptoInit(req: MatrixCryptoInitRequest): Promise<void> {
  await invoker("connectors_matrix_crypto_init", { req })
}

export async function connectorsMatrixCryptoClose(adapterId: string): Promise<void> {
  await invoker("connectors_matrix_crypto_close", { adapterId })
}

export async function connectorsMatrixCryptoOutgoingRequests(
  adapterId: string
): Promise<MatrixCryptoOutgoingRequest[]> {
  return invoker<MatrixCryptoOutgoingRequest[]>("connectors_matrix_crypto_outgoing_requests", {
    adapterId,
  })
}

export async function connectorsMatrixCryptoMarkRequestSent(
  req: MatrixCryptoMarkSentRequest
): Promise<void> {
  await invoker("connectors_matrix_crypto_mark_request_sent", { req })
}

export async function connectorsMatrixCryptoReceiveSyncChanges(
  req: MatrixCryptoReceiveSyncRequest
): Promise<void> {
  await invoker("connectors_matrix_crypto_receive_sync_changes", { req })
}

export async function connectorsMatrixCryptoDecryptEvent(
  req: MatrixCryptoDecryptRequest
): Promise<MatrixCryptoDecryptResponse> {
  return invoker<MatrixCryptoDecryptResponse>("connectors_matrix_crypto_decrypt_event", { req })
}

export async function connectorsMatrixCryptoEncryptEvent(
  req: MatrixCryptoEncryptRequest
): Promise<MatrixCryptoEncryptResponse> {
  return invoker<MatrixCryptoEncryptResponse>("connectors_matrix_crypto_encrypt_event", { req })
}

export async function connectorsMatrixCryptoShareRoomKey(
  req: MatrixCryptoShareRoomKeyRequest
): Promise<MatrixCryptoOutgoingRequest[]> {
  return invoker<MatrixCryptoOutgoingRequest[]>("connectors_matrix_crypto_share_room_key", { req })
}

export async function connectorsMatrixCryptoUpdateTrackedUsers(
  req: MatrixCryptoTrackUsersRequest
): Promise<void> {
  await invoker("connectors_matrix_crypto_update_tracked_users", { req })
}

export async function connectorsMatrixCryptoGetMissingSessions(
  req: MatrixCryptoMissingSessionsRequest
): Promise<MatrixCryptoOutgoingRequest[]> {
  return invoker<MatrixCryptoOutgoingRequest[]>("connectors_matrix_crypto_get_missing_sessions", {
    req,
  })
}

export async function connectorsMatrixEncryptedMediaUpload(
  req: MatrixEncryptedMediaUploadRequest
): Promise<MatrixEncryptedMediaUploadResponse> {
  return invoker<MatrixEncryptedMediaUploadResponse>("connectors_matrix_encrypted_media_upload", {
    req,
  })
}

export async function connectorsMatrixEncryptedMediaFetch(
  req: MatrixEncryptedMediaFetchRequest
): Promise<AttachmentRef> {
  return invokeAttachment<AttachmentRef>("connectors_matrix_encrypted_media_fetch", { req })
}

// ---------------------------------------------------------------------------
// Lark media upload — voice / video / file / image
// ---------------------------------------------------------------------------

export interface LarkFileUploadRequest {
  accessToken: string
  sourceUrl: string
  /** Lark file_type discriminator: opus | mp4 | stream | pdf | doc | xls | ppt */
  fileType: string
  fileName: string
  /** Required by Lark for opus voice uploads; ignored otherwise. */
  durationMs?: number
}

/** Returns the opaque Lark `file_key`. */
export async function connectorsLarkUploadFile(req: LarkFileUploadRequest): Promise<string> {
  return invoker<string>("connectors_lark_upload_file", {
    accessToken: req.accessToken,
    sourceUrl: req.sourceUrl,
    fileType: req.fileType,
    fileName: req.fileName,
    durationMs: req.durationMs,
  })
}

export interface LarkImageUploadRequest {
  accessToken: string
  sourceUrl: string
  /** Defaults to "message" (chat-image scope). Use "avatar" for profile pics. */
  imageType?: "message" | "avatar"
}

/** Returns the opaque Lark `image_key`. */
export async function connectorsLarkUploadImage(req: LarkImageUploadRequest): Promise<string> {
  return invoker<string>("connectors_lark_upload_image", {
    accessToken: req.accessToken,
    sourceUrl: req.sourceUrl,
    imageType: req.imageType,
  })
}
