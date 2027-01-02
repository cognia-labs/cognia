"use client"

/**
 * WebRTC DataChannel transport tier. ADR-0021, ADR-0170.
 *
 * Wraps an `RTCPeerConnection` with the matching `SignalingClient` and
 * exposes a request/response surface mirroring `Transport.call` + a
 * subscription surface mirroring `Transport.subscribe`. The
 * `CompanionTransport` delegates to this class **after** the existing
 * HTTPS+WS path has been ruled out as the preferred candidate (e.g. on
 * WAN where mDNS LAN is unreachable).
 *
 * Both peers exchange `{ id, method, params }` envelopes over a single
 * ordered/reliable DataChannel named `cognia.signaling`. Responses come back as
 * `{ id, ok, result | error }`. Events flow as `{ event, payload, seq }`
 * with the same EventBus `seq` semantics as the existing
 * `/ws/events` channel.
 *
 * **Two carriers, one protocol (ADR-0170).** The same frames can travel
 * through the signaling rendezvous itself, sealed in `data` envelopes on the
 * relay's data lane, whenever no DataChannel is open. The transport announces
 * `relay: true` in its `hello`; a Host that agrees answers with its own
 * `hello`, and from that moment the transport is `open` over the relay while
 * ICE keeps negotiating in the background. A DataChannel that opens takes over
 * silently (it is faster and skips the vendor hop); one that never opens, or
 * drops later, leaves the relay serving. A Host built before the relay never
 * answers the `hello`, and the transport then waits for the DataChannel
 * exactly as it always did.
 *
 * Signaling authenticates each role with ECDSA P-256, derives directional
 * session keys with ephemeral P-256 ECDH + HKDF-SHA-256, and encrypts SDP/ICE
 * using AES-256-GCM. The relay sees only authenticated metadata and
 * ciphertext. DTLS then protects the negotiated DataChannel itself.
 */

// Import from the leaf modules directly. The signaling barrel
// (`@/lib/signaling`) re-exports `desktop-controller`, which itself imports
// from `lib/tauri/*` — pulling the barrel back here would close the
// `lib/tauri.ts → transport-instance → transport-companion → transport-rtc
// → @/lib/signaling → desktop-controller → @/lib/tauri/transport-*` cycle
// and trip TDZ on the `transport` binding.
import { SignalingClient } from "@/lib/signaling/client"
import { encodeBinaryMuxFrame, isSensitiveJsonPayload } from "@/lib/signaling/binary-data"
import type { RoomDescriptor } from "@/lib/signaling/crypto"
import {
  decodeRtcBinaryResourceChunk,
  encodeRtcChunkAck,
  encodeRtcChunkCancel,
  encodeRtcLogicalMessage,
  RtcChunkReassembler,
} from "@/lib/tauri/datachannel-framing"
import {
  transportCommandTimeoutMs,
  type TransportBinaryResource,
  type TransportBinaryResponse,
} from "@/lib/tauri/transport-types"
import type { CommandDescriptor } from "@/lib/tauri/command-descriptors"
import { createResyncNotice, remoteEventResyncCoordinator } from "@/lib/tauri/resync-coordinator"
import {
  RelayMuxHub,
  ensureRelayMuxFrameJsonB64,
  type RelayMuxFrame,
  type RelayMuxVirtualChannel,
} from "@/lib/tauri/relay-mux"
import {
  DATACHANNEL_LABEL,
  type DataBody,
  type Envelope,
  type HelloBody,
  type PeerRole,
  type RtcAnswerBody,
  type RtcCloseBody,
  type RtcIceBody,
  type RtcOfferBody,
} from "@/lib/signaling/types"
import { loggers } from "@cognia/logging"

const tauriLog = loggers.native.child("tauri")

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/**
 * Which path is carrying frames while the transport is `open`.
 * `datachannel` is the ICE-negotiated peer connection; `relay` is the
 * rendezvous data lane (ADR-0170).
 */
export type RtcCarrier = "datachannel" | "relay"

/**
 * How far the open lane's event stream has come: nothing carries it, the Host is
 * still replaying what was missed, or events arrive as they happen.
 */
export type RtcEventStreamState = "connecting" | "replaying" | "ready"

export type RtcState =
  | "idle"
  | "signaling-connecting"
  /**
   * WSS subscribed, but the opposite peer is not yet in the rendezvous room.
   * We hold here — WITHOUT arming the negotiation timeout — until a
   * `peerJoined` (or a `subscribed` that already lists the peer) arrives.
   * Before ADR-0021 the mobile side sent its offer unconditionally on
   * `subscribed`, which the server silently dropped into an empty room and
   * stalled the whole cold-start until the 8 s negotiation timer expired.
   */
  | "awaiting-peer"
  | "negotiating"
  | "open"
  | "reconnecting"
  | "closing"
  | "failed"
  | "closed"

/**
 * Outer negotiation-level reconnect schedule. Triggered when the DataChannel
 * (or its enclosing peer/ICE) drops *after* it had already opened — i.e. a
 * mid-session disconnect. The inner `SignalingClient` runs its own WSS-level
 * reconnect; this schedule applies to the SDP/ICE handshake on top of it.
 *
 * Mirrors `cognia-services/services/signaling-server/src/...` / `src-tauri/.../signaling/client.rs:46`
 * so the desktop and mobile retry at compatible cadences.
 */
export const RECONNECT_BACKOFF_MS: readonly number[] = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000]
/**
 * Long-tail backoff for background P2P upgrade retries while the Relay lane is
 * already carrying the session. Caps at 15 min so symmetric-NAT peers stop
 * hammering the signaling DO every ~20 s while still recovering if a transient
 * network glitch clears (and waking immediately via `nudgeP2pUpgrade()`).
 */
export const P2P_RETRY_BACKOFF_MS: readonly number[] = [
  2_000, 5_000, 15_000, 60_000, 300_000, 900_000,
]

/**
 * Minimum spacing between two manual `reconnectNow()` invocations from
 * the same `TransportRtc` instance. Defends against an XSS in the mobile
 * webview spamming the public surface in a tight loop — each manual
 * reconnect tears down + reopens the peer connection, which is cheap on
 * paper but burns mobile battery, signaling-server quota, and the home
 * desktop's `webrtc-rs` resources at scale. Mirrors the desktop's
 * `RECONNECT_DEVICE_MIN_SPACING` in
 * `src-tauri/src/companion_api/signaling/mod.rs`.
 */
export const RECONNECT_NOW_MIN_SPACING_MS = 5_000

/** Control frames the Host answers itself instead of dispatching a command. */
export type RtcControlKind = "operation-get" | "catalog-get"

export interface RtcMessage {
  kind?: RtcControlKind
  id: string
  method: string
  params?: Record<string, unknown>
  idempotencyKey?: string
  /**
   * A UUID under which an answer larger than one message may come as a binary
   * resource. A Host that predates it ignores the field.
   */
  largeResultId?: string
  /**
   * W3C trace context of the caller's span. Optional on the wire: a Host that
   * predates it ignores the field, and one that reads it parents its
   * `companion.rpc.execute` span on it exactly as the HTTP header does.
   */
  traceparent?: string
  protocolVersion: 2
}

/** A carrier failure permits retrying the same logical request on HTTPS. */
export class RtcCarrierError extends Error {
  override name = "RtcCarrierError"
}

/** Error code the rendezvous sends when a room has spent its relay byte quota. */
export const RELAY_QUOTA_EXCEEDED_CODE = "relay_quota_exceeded"

const LEGACY_RELAY_REFUSALS = new Set([
  "frame_too_large",
  "binary_not_supported",
  "malformed_frame",
  "rate_limited",
  "not_subscribed",
])

/**
 * The rendezvous refused a data-lane frame because the room spent its relay
 * byte quota (`cognia-services/services/signaling-server/core/src/limits.rs`). A carrier error,
 * so callers retry on HTTPS exactly as for any other carrier loss; `retryAt`
 * is when the relay takes data again.
 */
export class RtcRelayQuotaError extends RtcCarrierError {
  override name = "RtcRelayQuotaError"
  constructor(
    readonly retryAt: number,
    readonly outcome: "unknown" | "not_sent" = "unknown"
  ) {
    const status = outcome === "unknown" ? "request outcome unknown" : "request not sent"
    super(
      `TransportRtc: relay quota exhausted until ${new Date(retryAt).toISOString()} (${status})`
    )
  }
}

/** Read `retry_after_ms=<n>` from a `relay_quota_exceeded` message. */
export function parseRelayQuotaRetryAfterMs(message: string): number | null {
  const match = /retry_after_ms=(\d+)/.exec(message)
  if (!match) return null
  const value = Number(match[1])
  return Number.isSafeInteger(value) ? value : null
}

/** Fallback when a quota refusal does not say when the window resets. */
const RELAY_QUOTA_DEFAULT_BACKOFF_MS = 15 * 60 * 1000

/**
 * The control method a `catalog-get` frame names
 * (`crates/cognia-companion/src/catalog.rs`). Not a command: an older Host
 * dispatches it as one and answers `unknown_command`.
 */
export const RTC_CATALOG_METHOD = "host.catalog.get"

/** More pages than any catalog takes: a Host that keeps paging is refused. */
const MAX_RTC_CATALOG_PAGES = 64

/**
 * The Host's command catalog for this device as the data lane reads it: the
 * `GET /api/catalog` document for the WebRTC transport (ADR-0175).
 */
export interface RtcCommandCatalog {
  contractVersion: number
  catalogHash: string
  plane: "device"
  commands: CommandDescriptor[]
  /** Input and output schemas per listed command, as the HTTP document has them. */
  schemas: Record<string, { input?: unknown; output?: unknown }>
}

/** An older Host cannot list its catalog over this lane, only over HTTP. */
export class RtcCatalogUnsupportedError extends Error {
  override name = "RtcCatalogUnsupportedError"
  readonly code = "relay_catalog_unsupported"
  constructor() {
    super(
      "this Host predates reading its command catalog through the relay; update the Host, or reach it directly"
    )
  }
}

interface RtcCatalogPage extends RtcCommandCatalog {
  etag: string
  nextCursor?: number
}

function catalogPage(value: unknown, cursor: number): RtcCatalogPage {
  const page = value as Partial<RtcCatalogPage> | null
  if (
    !page ||
    typeof page !== "object" ||
    typeof page.contractVersion !== "number" ||
    typeof page.catalogHash !== "string" ||
    page.plane !== "device" ||
    typeof page.etag !== "string" ||
    !Array.isArray(page.commands) ||
    page.commands.some(
      (command) => !command || typeof (command as { name?: unknown }).name !== "string"
    ) ||
    !page.schemas ||
    typeof page.schemas !== "object" ||
    (page.nextCursor !== undefined &&
      (!Number.isSafeInteger(page.nextCursor) || page.nextCursor <= cursor))
  ) {
    throw new Error("TransportRtc: the Host answered a malformed catalog page")
  }
  return page as RtcCatalogPage
}

export interface RtcCallOptions {
  controlKind?: RtcControlKind
  idempotencyKey?: string
  deadlineAt?: number
  /** Already shape-checked by the caller (`traceparentHeaderValue`). */
  traceparent?: string
  /** Ends the call, and stops whatever of its request has not gone out yet. */
  signal?: AbortSignal
}

export interface RtcResponseOk {
  id: string
  ok: true
  result: unknown
}
export interface RtcResponseErr {
  id: string
  ok: false
  error: { code: string; message: string; retryable?: boolean; retryAfterMs?: number }
}
export type RtcResponse = RtcResponseOk | RtcResponseErr

export interface RtcEvent {
  /** Always `"event"`. Discriminates the envelope from a response. */
  kind: "event"
  /** Channel name, e.g. `"claude://session-event"`. */
  event: string
  seq: number
  payload: unknown
}

/**
 * ADR-0127 §2: several consecutive events, possibly of several channels, in
 * one DataChannel message (`event` is the first frame's). Every inner frame
 * keeps the {@link RtcEvent} shape so it goes through the single-frame path
 * (resync queue + its own channel's seq cursor).
 */
export interface RtcEventBatch {
  kind: "event-batch"
  event: string
  seq_from: number
  seq_to: number
  frames: RtcEvent[]
}

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

export interface TransportRtcOptions {
  atomicEventWatch?: boolean
  initialEventCursor?: number
  eventObserver?: (event: RtcEvent) => void
  /** `cursor` is set on the answer to an atomic watch: where its replay starts. */
  subscriptionObserver?: (reply: {
    channels?: unknown
    rejected?: unknown
    cursor?: unknown
  }) => void
  resyncObserver?: (notice: { domains?: string[]; cursor?: number }) => void
  /** The transport callers hold, when this lane is one carrier of it: whose resolvers answer a gap. */
  resyncSource?: unknown
  /** Public signaling endpoint URL (e.g. `wss://signaling.cognia.cn/signaling`). */
  signalingUrl: string
  /** Rendezvous id minted at pair time, baked into CompanionConfig. */
  rendezvousId: string
  /** Self-certifying room descriptor returned by the pair exchange. */
  signalingRoomDescriptor: RoomDescriptor
  /** Non-extractable mobile role signing key loaded from secure storage. */
  signalingPrivateKey: CryptoKey
  /** Stable device identifier — sent in the `hello` envelope. */
  deviceId: string
  /** Optional override of the local peer role. Defaults to `"mobile"`. */
  role?: PeerRole
  /**
   * `RTCConfiguration` passed to the peer connection. Caller composes from
   * `AppSettings.iceServers` and `AppSettings.turnServers`.
   */
  rtcConfiguration?: RTCConfiguration
  /**
   * Hard timeout for the SDP exchange + ICE gathering, in ms. Armed only
   * once the opposite peer is present and we actually start negotiating
   * (offer sent) — NOT while we sit in `awaiting-peer`. If the DataChannel
   * hasn't opened by then we tear down and surface `failed` so the caller
   * can fall through to the cloudflared tunnel tier. Default 20000.
   */
  negotiationTimeoutMs?: number
  /**
   * How long (ms) to wait for the opposite peer. Relay-only transports keep
   * this deadline through hello acknowledgement and any intervening reconnect.
   * `0` disables this deadline, which
   * is the production default: an offline peer is an `awaiting-peer` state,
   * not a failed connection attempt.
   */
  peerWaitTimeoutMs?: number
  /**
   * Override for the reconnection backoff schedule (ms). Tests pass a
   * short schedule (e.g. `[5, 10]`) to exercise exhaustion without
   * sleeping. Production should leave this unset — the default mirrors
   * the Rust desktop-side schedule.
   */
  reconnectBackoffMs?: readonly number[]
  /**
   * How long (ms) to wait for ICE to re-converge after an ICE restart
   * before escalating to a full peer teardown + reconnect. Default 12000.
   */
  iceRestartTimeoutMs?: number
  /**
   * Maximum consecutive ICE restarts attempted on the live peer before
   * escalating to a full teardown reconnect. The counter resets whenever
   * ICE recovers or the DataChannel (re)opens. Default 2; set `0` to skip
   * ICE restart entirely (straight to full reconnect on ICE failure).
   */
  iceRestartMaxAttempts?: number
  /** Grace window for a transient ICE `disconnected`/`failed` state. Default 5000. */
  disconnectedGraceMs?: number
  /**
   * How often (ms) to probe the open main data channel with a `dc-ping`.
   * Default 10000; `0` disables the probe. A probe is also sent at once when
   * ICE recovers from a restart, the moment a Host-side rebuild shows up.
   */
  dcLivenessIntervalMs?: number
  /** How long (ms) a probe waits for its `dc-pong`. Default 5000. */
  dcLivenessTimeoutMs?: number
  /** Healthy-open duration before recovery counters reset. Default 60000. */
  healthyResetMs?: number
  /** Full-jitter source in [0, 1); injectable for deterministic tests. */
  reconnectRandom?: () => number
  /**
   * Whether to negotiate a peer-to-peer DataChannel at all (ADR-0170). When
   * `false` the transport serves over the relay only and never touches
   * `RTCPeerConnection`. Default `true`: the relay opens first and ICE runs
   * as an opportunistic upgrade.
   */
  p2p?: boolean
  /**
   * Whether the event cursor survives a reload in `localStorage`, keyed by
   * rendezvous. Default `true`. A one-shot pairing room sets `false`: its
   * cursor means nothing after the room closes, and Node (the CLI) warns on
   * any `localStorage` access.
   */
  persistEventCursor?: boolean
  /**
   * How long (ms) after sending `hello` to wait for the Host's relay
   * acknowledgement before deciding this Host does not speak the data lane.
   * Only fatal when `p2p` is `false` (nothing else could open); otherwise the
   * transport simply keeps waiting for the DataChannel. Default 8000.
   */
  relayHandshakeTimeoutMs?: number
  /**
   * Optional override for the global `RTCPeerConnection` constructor.
   * Tests inject a polyfill / mock.
   */
  peerConnectionFactory?: (config: RTCConfiguration | undefined) => RTCPeerConnection
  /** Optional override of the SignalingClient factory (for tests). */
  signalingClientFactory?: (
    opts: ConstructorParameters<typeof SignalingClient>[0]
  ) => SignalingClient
}

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

/** What every request waiting on the Host holds, whatever its answer looks like. */
interface Outbound {
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout> | null
  /** The data channel the request goes out on; `null` when it takes the relay. */
  dc: RTCDataChannel | null
  /**
   * Aborted once the caller has its answer, whatever that answer is. A request
   * that timed out or lost its carrier while it waited for buffer space must
   * not reach the Host afterwards: the caller was already told it failed.
   */
  settled: AbortController
  /** Every frame of the request left this side. */
  sent: boolean
  /** Names the request's chunks, so the Host's refusal of them reaches its caller. */
  chunkMessageId?: string
  relayFrameIds?: Set<string>
}

interface Pending extends Outbound {
  resolve: (value: unknown) => void
  /**
   * The id its answer comes under when it is larger than one message carries.
   * The Host then sends it the way it sends a media resource.
   */
  largeResultId: string
  /** When the caller stops waiting, whatever the lane. */
  deadlineAt?: number
}

// Eight concurrent 10MiB resources may queue behind the paced relay. Allow
// their bounded aggregate transfer, then use a 30s idle timeout after metadata.
const BINARY_RESOURCE_DEADLINE_MS = 120_000
const RELAY_TEXT_ENCODER = new TextEncoder()

interface PendingBinary extends Outbound {
  deadlineAt: number
  resolve: (value: TransportBinaryResponse) => void
  mediaType?: string
  totalBytes?: number
  totalChunks?: number
  receivedBytes: number
  chunks: Map<number, Uint8Array>
}

type EventHandler = (payload: unknown) => void

const RPC_TIMEOUT_MS = 30_000
/** How long the Host may take to answer an `event-resume` before it is asked again. */
const EVENT_BARRIER_TIMEOUT_MS = 10_000
const MAX_CONCURRENT_RPCS = 32
const MAX_CONCURRENT_BINARY_RESOURCES = 8
const MAX_BINARY_RESOURCE_BYTES = 10 * 1024 * 1024
const BUFFERED_AMOUNT_HIGH_WATER = 1024 * 1024
const BUFFERED_AMOUNT_LOW_WATER = 256 * 1024
const MAX_PENDING_REMOTE_ICE = 256
const PENDING_REMOTE_ICE_TTL_MS = 30_000
export const TERMINAL_DATACHANNEL_LABEL = "cognia.terminal"
/**
 * One remote desktop viewer stream per channel (ADR-0234), opened on
 * demand on the live peer. Mirrored in `crates/cognia-companion-connectivity`
 * (`RFB_DATACHANNEL_LABEL`).
 */
export const RFB_DATACHANNEL_LABEL = "cognia.rfb"

/**
 * Transport liveness probe on the main data channel. Mirrored in
 * `crates/cognia-companion-connectivity/src/signaling/peer.rs`
 * (`LIVENESS_PING_KIND` / `LIVENESS_PONG_KIND`), where the Host's channel poll
 * loop answers on the same SCTP stream, so a pong proves this exact channel
 * carries data both ways.
 *
 * A channel this side reports `open` is not proof the Host has one. When a
 * Host answered an ICE-restart offer with a brand-new peer connection, Chrome
 * kept this channel open on a restarted SCTP association that never saw its
 * DCEP OPEN: the Host's WebRTC stack dropped every frame (`Unknown
 * PayloadProtocolIdentifier 51`) and each RPC waited out its 30 s timeout.
 */
export const DC_LIVENESS_PING_KIND = "dc-ping"
export const DC_LIVENESS_PONG_KIND = "dc-pong"
/** Unanswered probes in a row before a channel that has answered is dead. */
const DC_LIVENESS_MAX_MISSES = 2
/**
 * Unanswered probes after which a channel that never answered is taken to be
 * served by a Host that predates the probe, and probing stops. Such a Host
 * hands the frame to its dispatcher, which ignores it.
 */
const DC_LIVENESS_UNSUPPORTED_AFTER = 3
/**
 * `rtc:close` reason for an ICE-restart offer the Host could not apply because
 * it no longer has the peer connection being restarted. Mirrored in
 * `crates/cognia-companion/src/signaling/client.rs`.
 */
export const RTC_CLOSE_REASON_RESTART_WITHOUT_PEER = "ice-restart-without-peer"

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = ""
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "")
}

function base64UrlToBytes(text: string): Uint8Array {
  const normalised = text.replace(/-/g, "+").replace(/_/g, "/")
  const padded = normalised + "=".repeat((4 - (normalised.length % 4)) % 4)
  const binary = atob(padded)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

export class TransportRtc {
  private readonly opts: Required<
    Omit<
      TransportRtcOptions,
      | "rtcConfiguration"
      | "peerConnectionFactory"
      | "signalingClientFactory"
      | "reconnectBackoffMs"
      | "reconnectRandom"
      | "p2p"
      | "relayHandshakeTimeoutMs"
    >
  > &
    Pick<TransportRtcOptions, "rtcConfiguration"> & {
      peerConnectionFactory: NonNullable<TransportRtcOptions["peerConnectionFactory"]>
      signalingClientFactory: NonNullable<TransportRtcOptions["signalingClientFactory"]>
      reconnectBackoffMs: readonly number[]
      reconnectRandom: () => number
      p2p: boolean
      relayHandshakeTimeoutMs: number
    }

  private watchReady = false
  private watchHasCursor = false
  private signaling: SignalingClient | null = null
  private signalingGeneration = 0
  /**
   * Detaches this connect()'s signaling listeners. Unlike the negotiation
   * timers these live for the whole session: `data` envelopes and ICE
   * restarts arrive through them long after the first open (ADR-0170).
   */
  private signalingDetach: (() => void) | null = null
  /** The Host answered our `hello` with `relay: true` on this signaling session. */
  private relayOpen = false
  private relayBinaryData = false
  /** The Host also advertised `relayMux: true` for bounded byte-stream multiplexing (D2.1). */
  private relayMuxSupported = false
  private relayMuxHub: RelayMuxHub | null = null
  private relayTerminalChannel: RelayMuxVirtualChannel | null = null
  /** Epoch ms until which the room's relay byte quota is spent. */
  private relayQuotaUntil = 0
  private relayQuotaTimer: ReturnType<typeof setTimeout> | null = null
  /** `hello` already sent on the current signaling session (re-sent per session). */
  private helloSent = false
  /** Timer that decides the Host does not speak the relay data lane. */
  private relayHandshakeTimer: ReturnType<typeof setTimeout> | null = null
  /** Pending timer for the next background P2P attempt while on the relay. */
  private p2pRetryTimer: ReturnType<typeof setTimeout> | null = null
  /** Index into the backoff schedule for background P2P attempts. */
  private p2pRetryAttempt = 0
  private readonly p2pRetryBackoffMs: readonly number[]
  private pc: RTCPeerConnection | null = null
  private dc: RTCDataChannel | null = null
  private terminalDc: RTCDataChannel | null = null
  private state: RtcState = "idle"
  private negotiationTimer: ReturnType<typeof setTimeout> | null = null
  /** Timer for the `awaiting-peer` phase (opposite peer not yet in room). */
  private peerWaitTimer: ReturnType<typeof setTimeout> | null = null
  /**
   * Detaches this connect() attempt's signaling listeners and clears the
   * peer-wait / negotiation timers. Set while a negotiation is in flight,
   * invoked exactly once on the first settle (open or fail). Null otherwise.
   */
  private negotiationCleanup: (() => void) | null = null
  /**
   * Synchronous guard so a `subscribed`-with-peer and a racing `peerJoined`
   * can't both kick off a negotiation before `this.pc` is assigned (the
   * assignment sits behind an `await` in `startNegotiation`).
   */
  private negotiationKickedOff = false
  private negotiationSettled = false
  private nextRpcId = 1
  private pending: Map<string, Pending> = new Map()
  private pendingBinary: Map<string, PendingBinary> = new Map()
  /**
   * Settles when the chunked message on the wire is done; `null` when none is.
   * The Host reassembles at most `RTC_MAX_REASSEMBLIES` messages at once and
   * refuses the next, so chunked messages take turns. Both paths are ordered
   * streams, so taking turns costs no throughput; single-frame requests never
   * wait for one.
   */
  private chunkedSend: Promise<void> | null = null
  private readonly reassembler = new RtcChunkReassembler()
  private channels: Map<string, Set<EventHandler>> = new Map()
  /**
   * Channels the Host has acknowledged on the current lane.
   *
   * The Host starts every data-channel and relay dispatcher on its catalog
   * defaults, and every `external-agent://*` channel is off by default. Before
   * this lane sent `event-subscribe`, `subscribe()` only registered a local
   * handler, so a phone on the WAN tier never received an agent's stdout: the
   * agent spawned on the Host, its `initialize` reply went nowhere, and the
   * phone killed it on timeout, over and over. Cleared whenever a lane opens,
   * because the subscription is the dispatcher's and a new lane may have a new
   * one.
   */
  private acknowledgedChannels: Set<string> = new Set()
  private acceptedChannels: Set<string> = new Set()
  /** Callers parked in {@link whenSubscribed}, with the channels they wait on. */
  private subscribeWaiters: Set<{ channels: readonly string[]; done: () => void }> = new Set()
  private highestSeq: Map<string, number> = new Map()
  private eventCursor = 0
  /** The Host's last `hello` said it answers `event-resume` barriers. */
  private eventBarrierSupported = false
  /**
   * The barrier of the outstanding `event-resume`. Until the Host names it,
   * arriving events were sent before the replay: taking them would move the
   * cursor past older frames the replay is about to deliver.
   */
  private awaitedEventBarrier: string | null = null
  private eventBarrierTimer: ReturnType<typeof setTimeout> | null = null
  private eventBarrierCount = 0
  /** The carrier the Host was last asked for events on. */
  private eventCarrier: RtcCarrier | null = null
  private resyncInFlight: Promise<void> | null = null
  private pendingEventsDuringResync: RtcEvent[] = []
  private pendingRemoteIce: Array<{
    candidate: RTCIceCandidateInit
    receivedAt: number
  }> = []
  /** The Host has replayed what the open lane missed. Survives a change of carrier. */
  private eventsCaughtUp = false
  private announcedEventStream: RtcEventStreamState = "connecting"
  private eventStreamListeners: Set<(s: RtcEventStreamState) => void> = new Set()
  private stateListeners: Set<(s: RtcState) => void> = new Set()
  /** Index into [`RECONNECT_BACKOFF_MS`] for the next scheduled retry. */
  private reconnectAttempt = 0
  /** Pending timer for the next reconnect attempt; null when none scheduled. */
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  /** True while an ICE restart is in flight on the live peer. */
  private iceRestart: AbortController | null = null
  /** Consecutive ICE restarts since the last recovery / DataChannel open. */
  private iceRestartAttempt = 0
  /** Timer that escalates a stalled ICE restart to a full reconnect. */
  private iceRestartTimer: ReturnType<typeof setTimeout> | null = null
  /** Timer for the transient ICE-disconnected grace phase. */
  private disconnectedGraceTimer: ReturnType<typeof setTimeout> | null = null
  /** Liveness probe of the main data channel (see `DC_LIVENESS_PING_KIND`). */
  private liveness: {
    dc: RTCDataChannel
    interval: ReturnType<typeof setInterval> | null
    /** The outstanding probe, if any. */
    probe: { nonce: string; sentAt: number; timer: ReturnType<typeof setTimeout> } | null
    /** The Host has answered at least one probe on this channel. */
    confirmed: boolean
    misses: number
    unanswered: number
    /** Last time any frame arrived on this channel. */
    lastInboundAt: number
  } | null = null
  private livenessNonce = 0
  /** Resets recovery counters only after a genuinely healthy minute. */
  private healthyResetTimer: ReturnType<typeof setTimeout> | null = null
  /**
   * Wall-clock timestamp (ms) of the most recent `reconnectNow()` call.
   * Used by the throttle in `reconnectNow()` so XSS-driven floods are
   * rejected. Initialised to `0` so the first manual reconnect always
   * fires.
   */
  private lastManualReconnectMs = 0

  constructor(opts: TransportRtcOptions) {
    if (opts.signalingRoomDescriptor.roomId !== opts.rendezvousId) {
      throw new Error("TransportRtc: rendezvousId does not match the room descriptor")
    }
    this.opts = {
      atomicEventWatch: opts.atomicEventWatch ?? false,
      initialEventCursor: opts.initialEventCursor ?? 0,
      eventObserver: opts.eventObserver ?? (() => {}),
      subscriptionObserver: opts.subscriptionObserver ?? (() => {}),
      resyncObserver: opts.resyncObserver ?? (() => {}),
      resyncSource: opts.resyncSource ?? this,
      signalingUrl: opts.signalingUrl,
      rendezvousId: opts.rendezvousId,
      signalingRoomDescriptor: opts.signalingRoomDescriptor,
      signalingPrivateKey: opts.signalingPrivateKey,
      deviceId: opts.deviceId,
      role: opts.role ?? "mobile",
      rtcConfiguration: opts.rtcConfiguration,
      negotiationTimeoutMs: opts.negotiationTimeoutMs ?? 20_000,
      peerWaitTimeoutMs: opts.peerWaitTimeoutMs ?? 0,
      reconnectBackoffMs: opts.reconnectBackoffMs ?? RECONNECT_BACKOFF_MS,
      reconnectRandom: opts.reconnectRandom ?? Math.random,
      iceRestartTimeoutMs: opts.iceRestartTimeoutMs ?? 12_000,
      iceRestartMaxAttempts: opts.iceRestartMaxAttempts ?? 2,
      disconnectedGraceMs: opts.disconnectedGraceMs ?? 5_000,
      dcLivenessIntervalMs: opts.dcLivenessIntervalMs ?? 10_000,
      dcLivenessTimeoutMs: opts.dcLivenessTimeoutMs ?? 5_000,
      healthyResetMs: opts.healthyResetMs ?? 60_000,
      peerConnectionFactory:
        opts.peerConnectionFactory ??
        ((config) => new RTCPeerConnection(config as RTCConfiguration | undefined)),
      signalingClientFactory: opts.signalingClientFactory ?? ((o) => new SignalingClient(o)),
      p2p: opts.p2p ?? true,
      persistEventCursor: opts.persistEventCursor ?? true,
      relayHandshakeTimeoutMs: opts.relayHandshakeTimeoutMs ?? 8_000,
    }
    this.p2pRetryBackoffMs = opts.reconnectBackoffMs ?? P2P_RETRY_BACKOFF_MS
    this.eventCursor = opts.initialEventCursor ?? this.loadEventCursor()
    this.watchHasCursor = opts.initialEventCursor !== undefined
  }

  // ── Public surface ─────────────────────────────────────────────────────

  getState(): RtcState {
    return this.state
  }

  /**
   * The path carrying frames right now, or `null` when nothing is open.
   * `CompanionTransport` reads this to label the tier (`relay` vs `rtc-*`)
   * and to rank the relay below a live tunnel.
   */
  getCarrier(): RtcCarrier | null {
    if (this.dc?.readyState === "open") return "datachannel"
    if (this.relayUsable() && this.signaling) return "relay"
    return null
  }

  /**
   * The relay is open and the room still has quota. While the quota is spent
   * the relay stays subscribed (signalling still works and may yet reach a
   * DataChannel) but carries no data, so `getCarrier()` stops offering it and
   * `CompanionTransport` ranks the next tier instead.
   */
  private relayUsable(now: number = Date.now()): boolean {
    return this.relayOpen && now >= this.relayQuotaUntil
  }

  /** When the relay takes data again, or `null` when it is not throttled. */
  getRelayQuotaResetAt(now: number = Date.now()): number | null {
    return this.relayQuotaUntil > now ? this.relayQuotaUntil : null
  }

  /**
   * The rendezvous refused a data frame for quota. Stop offering the relay
   * until the window resets and fail every request still waiting on it now,
   * rather than letting each one run out its own timeout.
   */
  private handleRelayQuotaExceeded(message: string, retryAfterMs?: number): void {
    const delay =
      retryAfterMs !== undefined && Number.isSafeInteger(retryAfterMs) && retryAfterMs >= 0
        ? retryAfterMs
        : (parseRelayQuotaRetryAfterMs(message) ?? RELAY_QUOTA_DEFAULT_BACKOFF_MS)
    const retryAfter = Math.min(delay, 24 * 60 * 60 * 1000)
    if (this.relayQuotaTimer && this.getRelayQuotaResetAt() !== null) return
    this.relayQuotaUntil = Date.now() + retryAfter
    this.rejectPending(new RtcRelayQuotaError(this.relayQuotaUntil), null)
    this.relayMuxHub?.closeAll()
    this.relayTerminalChannel = null
    // Tier consumers recompute now (relay withdrawn) and again at the reset
    // (relay offered back); nothing else would wake them at that moment.
    if (this.relayQuotaTimer) clearTimeout(this.relayQuotaTimer)
    this.relayQuotaTimer = setTimeout(() => {
      this.relayQuotaTimer = null
      // The rendezvous refused every event frame while the quota was spent.
      if (this.getCarrier() === "relay") this.beginEventObservation()
      this.notifyStateListeners()
    }, retryAfter)
    this.announceEventStream()
    this.notifyStateListeners()
  }

  /** Whether any carrier can take a frame. */
  private carrierOpen(): boolean {
    return this.state === "open" && this.getCarrier() !== null
  }

  /**
   * Return the terminal-only ordered channel negotiated with this peer.
   * Terminal framing and backpressure are owned by `TerminalHostConnection`;
   * the Companion RPC channel never inspects terminal bytes.
   */
  getTerminalDataChannel(): RTCDataChannel | null {
    if (this.terminalDc?.readyState === "open") return this.terminalDc
    if (this.relayUsable() && this.relayMuxSupported && this.relayMuxHub) {
      if (!this.relayTerminalChannel || this.relayTerminalChannel.readyState !== "open") {
        this.relayTerminalChannel = this.relayMuxHub.openChannel("cognia.terminal")
      }
      return this.relayTerminalChannel as unknown as RTCDataChannel
    }
    return this.terminalDc
  }

  /**
   * Open a fresh reliable, ordered `cognia.rfb` channel for one remote
   * desktop session, or null when no peer is open. Falls back to a degraded-FPS
   * Relay mux stream (D2.1) when WebRTC ICE is unavailable and the Host
   * supports `relayMux`.
   */
  openRfbDataChannel(): RTCDataChannel | null {
    if (this.state !== "open") return null
    if (this.pc && this.dc?.readyState === "open") {
      return this.pc.createDataChannel(RFB_DATACHANNEL_LABEL, { ordered: true })
    }
    if (this.relayUsable() && this.relayMuxSupported && this.relayMuxHub) {
      return this.relayMuxHub.openChannel("cognia.rfb") as unknown as RTCDataChannel
    }
    if (this.pc) {
      return this.pc.createDataChannel(RFB_DATACHANNEL_LABEL, { ordered: true })
    }
    return null
  }

  /**
   * Open a multiplexed `cognia.worker` byte stream over the Signaling Relay
   * data lane when WebRTC ICE is unavailable (D2.1).
   */
  openWorkerMuxChannel(): RelayMuxVirtualChannel | null {
    if (!this.relayUsable() || !this.relayMuxSupported || !this.relayMuxHub) return null
    return this.relayMuxHub.openChannel("cognia.worker")
  }

  onStateChange(handler: (state: RtcState) => void): () => void {
    this.stateListeners.add(handler)
    return () => {
      this.stateListeners.delete(handler)
    }
  }

  /** Whether events arrive over this lane, in the words of `CompanionPlaneHealth.events`. */
  getEventStreamState(): RtcEventStreamState {
    if (!this.getCarrier()) return "connecting"
    return this.eventsCaughtUp && !this.resyncInFlight ? "ready" : "replaying"
  }

  onEventStreamChange(handler: (state: RtcEventStreamState) => void): () => void {
    this.eventStreamListeners.add(handler)
    return () => {
      this.eventStreamListeners.delete(handler)
    }
  }

  private announceEventStream(): void {
    const next = this.getEventStreamState()
    if (next === "connecting") this.eventsCaughtUp = false
    if (next === this.announcedEventStream) return
    this.announcedEventStream = next
    for (const listener of this.eventStreamListeners) {
      try {
        listener(next)
      } catch (err) {
        tauriLog.warn("TransportRtc: event stream listener threw", { error: err })
      }
    }
  }

  /**
   * Apply refreshed STUN/TURN credentials to both this connection and future
   * rebuilds. `setConfiguration` does not itself restart ICE; the refreshed
   * servers are consumed by the next ICE restart or negotiation cycle.
   */
  updateRtcConfiguration(configuration: RTCConfiguration | undefined): void {
    const prevKey = JSON.stringify(this.opts.rtcConfiguration?.iceServers ?? [])
    const nextKey = JSON.stringify(configuration?.iceServers ?? [])
    this.opts.rtcConfiguration = configuration
    if (this.pc && configuration) {
      this.pc.setConfiguration(configuration)
    } else if (!this.pc && prevKey !== nextKey) {
      this.nudgeP2pUpgrade()
    }
  }

  /**
   * Apply a changed peer-to-peer setting to the running session, without
   * dropping it while the relay can carry it.
   */
  setP2p(enabled: boolean): void {
    if (this.opts.p2p === enabled) return
    this.opts.p2p = enabled
    if (enabled) {
      if (!this.nudgeP2pUpgrade() && this.helloSent && !this.pc) void this.beginNegotiation()
      return
    }
    this.cancelP2pRetry()
    if (!this.pc) return
    if (this.relayOpen && this.signaling) {
      this.abandonP2p(new Error("peer-to-peer was turned off"))
    } else if (this.state === "open") {
      this.restartSession()
    } else {
      // Only the relay can open this session now, so its deadline decides.
      this.dropPeerAttempt()
      if (this.helloSent) this.armRelayHandshakeTimer()
    }
  }

  /**
   * Immediately retry a P2P DataChannel upgrade while the session is open on
   * the Relay lane (called on network change, app resume, TURN refresh, or
   * opposite peer rejoin). Returns `true` when a negotiation was triggered.
   */
  nudgeP2pUpgrade(): boolean {
    if (!this.opts.p2p || this.state !== "open" || !this.relayOpen || !this.signaling) {
      return false
    }
    if (this.pc || this.negotiationKickedOff) return false
    this.cancelP2pRetry()
    this.p2pRetryAttempt = 0
    void this.beginNegotiation()
    return true
  }

  /**
   * Connect to the signaling rendezvous, negotiate SDP/ICE, and resolve once
   * the DataChannel is open. Rejects on timeout or peer-connection failure.
   */
  async connect(): Promise<void> {
    if (this.state === "open") return
    if (
      this.state !== "idle" &&
      this.state !== "closed" &&
      this.state !== "failed" &&
      this.state !== "reconnecting"
    ) {
      throw new Error(`TransportRtc.connect: already in state ${this.state}`)
    }
    // Entry from reconnect timer leaves resources cleared by
    // `teardownPeer()`; from idle/closed/failed they're already null.
    this.negotiationSettled = false
    this.negotiationKickedOff = false
    this.setState("signaling-connecting")

    // Relay-only callers have one deadline across every socket until hello is acknowledged.
    if (this.opts.peerWaitTimeoutMs > 0) {
      this.peerWaitTimer = setTimeout(() => {
        this.peerWaitTimer = null
        this.settleNegotiationFailure(
          new Error(
            this.helloSent
              ? "the Host did not acknowledge the relay data lane within the wait window"
              : "no peer joined the rendezvous within the wait window"
          )
        )
      }, this.opts.peerWaitTimeoutMs)
    }

    const signaling = this.opts.signalingClientFactory({
      url: this.opts.signalingUrl,
      descriptor: this.opts.signalingRoomDescriptor,
      signingPrivateKey: this.opts.signalingPrivateKey,
      role: this.opts.role,
    })
    this.signaling = signaling
    this.closeRelayLane()

    const opened = new Promise<void>((resolve, reject) => {
      // ADR-0021 — the room may already hold the opposite peer (it
      // subscribed first), or it may arrive later via `peerJoined`. Only kick
      // off the handshake once the peer is actually present; otherwise sit in
      // `awaiting-peer` (see `enterAwaitingPeer`) rather than firing an offer
      // into an empty room that the server silently drops.
      //
      // Every listener below lives for the whole session, not just the first
      // negotiation: a signaling reconnect re-runs `subscribed`, the Host
      // rejoining re-runs `peerJoined`, and `data` envelopes keep arriving
      // while the transport is open over the relay (ADR-0170).
      const detachSubscribed = signaling.on("subscribed", ({ peers }) => {
        if (this.state === "closing" || this.state === "closed" || this.state === "failed") {
          return
        }
        if (peers.some((peer) => peer.proof.role === this.peerRole())) {
          void this.beginHandshake()
        } else if (this.state === "signaling-connecting" || this.state === "awaiting-peer") {
          this.enterAwaitingPeer()
        }
      })

      const detachJoined = signaling.on("peerJoined", (role) => {
        if (role !== this.peerRole()) return
        if (this.state === "closing" || this.state === "closed" || this.state === "failed") {
          return
        }
        void this.beginHandshake()
      })

      const detachLeft = signaling.on("peerLeft", (role) => {
        if (role !== this.peerRole()) return
        this.handlePeerLeft()
      })

      const detachEnv = signaling.on("envelope", async ({ envelope }) => {
        try {
          await this.handleSignalingEnvelope(envelope)
        } catch (err) {
          tauriLog.warn("TransportRtc: signaling envelope handler threw", { error: err })
        }
      })

      const detachState = signaling.on("state", (state) => {
        if (state === "reconnecting" || state === "connecting") this.handleSignalingLost()
      })

      const detachErr = signaling.on("error", (event) => {
        const { code, message, retryAfterMs, lane, scope, frameId } = event
        // Socket deadlines already close the socket and schedule the signaling
        // client's capped, jittered retry. Closing it here cancels that recovery.
        if (
          [
            "connect_timeout",
            "challenge_timeout",
            "subscribe_timeout",
            "pong_timeout",
            "challenge_expired",
            "inbound_queue_overflow",
            "inbound_queue_timeout",
          ].includes(code)
        ) {
          return
        }
        if (code === "auth_failed" || code === "session_replaced") {
          this.fail(new Error(`signaling rejected: ${code} ${message}`))
          return
        }
        if (code === RELAY_QUOTA_EXCEEDED_CODE) {
          // Only data frames are charged, so this never breaks a handshake.
          this.handleRelayQuotaExceeded(message, retryAfterMs)
          return
        }
        if (this.state === "open") {
          const refusedFrame = scope === "frame" ? frameId : undefined
          if (
            lane === "data" ||
            (lane === undefined &&
              (refusedFrame !== undefined ||
                scope === "connection" ||
                LEGACY_RELAY_REFUSALS.has(code)))
          ) {
            this.rejectPending(
              new RtcCarrierError(`TransportRtc: relay refused ${code} (request outcome unknown)`),
              null,
              refusedFrame
            )
          }
          tauriLog.warn(`TransportRtc: signaling error while open: ${code} ${message}`)
          return
        }
        // Every server error code emitted during a relay — frame_too_large,
        // rate_limited, malformed_frame, binary_not_supported, not_subscribed
        // (see cognia-services/services/signaling-server/src/ws.rs) — means a critical handshake frame
        // (offer / answer / ICE) was dropped, so the negotiation cannot
        // complete. Fail fast instead of stalling until a timer fires; the
        // caller falls back to HTTPS+WS immediately and the mobile-controller
        // re-attempts the upgrade on the next network/resume trigger.
        this.settleNegotiationFailure(
          new Error(`signaling error during negotiation: ${code} ${message}`)
        )
      })

      this.signalingDetach = () => {
        detachSubscribed()
        detachJoined()
        detachLeft()
        detachEnv()
        detachState()
        detachErr()
        this.signalingDetach = null
      }

      // One-shot cleanup for this attempt: clear the peer-wait timer. Invoked
      // by the resolvers below on first settle. The negotiation timer is NOT
      // cleared here: a session that settled over the relay still has a P2P
      // attempt in flight, and that attempt must keep its own deadline
      // (`abandonP2p` on expiry). The DataChannel `onopen` clears it.
      this.negotiationCleanup = () => {
        if (this.peerWaitTimer) {
          clearTimeout(this.peerWaitTimer)
          this.peerWaitTimer = null
        }
        this.negotiationCleanup = null
      }

      // Bridge: when the DataChannel opens, we resolve the connect promise.
      this.onDcOpenResolvers.push(() => {
        if (this.negotiationSettled) return
        this.negotiationSettled = true
        this.negotiationCleanup?.()
        resolve()
      })
      this.onDcFailResolvers.push((err) => {
        if (this.negotiationSettled) return
        this.negotiationSettled = true
        this.negotiationCleanup?.()
        reject(err)
      })
    })

    signaling.connect()
    return opened
  }

  /** The role we expect on the other end of the rendezvous. */
  private peerRole(): PeerRole {
    return this.opts.role === "mobile" ? "desktop" : "mobile"
  }

  /**
   * Enter the `awaiting-peer` hold: subscribed, but the opposite peer is not
   * yet in the room. The peer-wait timer armed in `connect()` already bounds
   * this phase, so this only flips the observable state (so the tier / UI can
   * reflect "waiting for the desktop" distinctly from "connecting").
   */
  private enterAwaitingPeer(): void {
    if (this.state === "awaiting-peer") return
    this.setState("awaiting-peer")
  }

  /**
   * The peer is present on the current signaling session: say `hello`
   * (which opens the relay data lane on a Host that speaks it) and, when
   * P2P is on and no peer connection exists yet, start the SDP/ICE
   * negotiation. Re-runs after every signaling reconnect; the `hello` is
   * per session, the peer connection is not.
   */
  private async beginHandshake(): Promise<void> {
    if (this.helloSent) return
    if (!this.signaling) return
    this.helloSent = true
    if (this.opts.p2p && this.peerWaitTimer) {
      clearTimeout(this.peerWaitTimer)
      this.peerWaitTimer = null
    }
    if (this.state === "signaling-connecting" || this.state === "awaiting-peer") {
      this.setState("negotiating")
    }
    // The hello goes out first so it precedes the offer on the wire, but the
    // timers are armed without waiting for the send to settle: the whole
    // pre-open phase has to be bounded from the moment the peer is present,
    // not from whenever the signaling queue drains.
    const signaling = this.signaling
    const generation = this.signalingGeneration
    const hello: HelloBody = {
      deviceId: this.opts.deviceId,
      relay: true,
      relayMux: true,
      ...(signaling.isBinaryDataLaneReady?.() && { relayBinaryData: true }),
    }
    const sent = signaling.send("hello", hello)
    this.armRelayHandshakeTimer()
    if (this.opts.p2p && !this.pc) {
      void this.beginNegotiation()
    }
    try {
      await sent
    } catch (err) {
      if (
        this.signaling !== signaling ||
        this.signalingGeneration !== generation ||
        !this.helloSent
      )
        return
      this.helloSent = false
      this.settleNegotiationFailure(err instanceof Error ? err : new Error(String(err)))
    }
  }

  /**
   * Decide, after a bounded wait, that this Host does not speak the relay
   * data lane. Fatal only in relay-only mode; with P2P on, the DataChannel
   * is still on its way and nothing has been lost.
   */
  private armRelayHandshakeTimer(): void {
    if (this.relayHandshakeTimer) clearTimeout(this.relayHandshakeTimer)
    this.relayHandshakeTimer = setTimeout(() => {
      this.relayHandshakeTimer = null
      if (this.relayOpen || this.state === "open") return
      if (!this.opts.p2p) {
        this.settleNegotiationFailure(
          new Error("the Host did not acknowledge the relay data lane and P2P is off")
        )
      }
    }, this.opts.relayHandshakeTimeoutMs)
  }

  /**
   * Begin the SDP/ICE negotiation: arm the negotiation timeout and run
   * `startNegotiation`. Idempotent per peer connection via
   * `negotiationKickedOff`; reset by `teardownPeer` / `abandonP2p`.
   */
  private async beginNegotiation(): Promise<void> {
    if (this.negotiationKickedOff) return
    if (this.state === "closing" || this.state === "closed" || this.state === "failed") return
    this.negotiationKickedOff = true
    if (!this.negotiationTimer) {
      this.negotiationTimer = setTimeout(() => {
        this.negotiationTimer = null
        this.settleNegotiationFailure(new Error("WebRTC negotiation timed out"))
      }, this.opts.negotiationTimeoutMs)
    }
    try {
      await this.startNegotiation()
    } catch (err) {
      this.settleNegotiationFailure(err instanceof Error ? err : new Error(String(err)))
    }
  }

  /**
   * Fail the in-flight negotiation once. With the relay carrying the session
   * this only abandons the P2P attempt (ADR-0170) and schedules another;
   * otherwise it routes through `fail()`, whose `onDcFailResolvers` run the
   * cleanup + reject the connect() promise. A session that was open before and
   * failed to resume reconnects from scratch instead.
   */
  private settleNegotiationFailure(err: Error): void {
    if (this.relayOpen && this.signaling) {
      this.abandonP2p(err)
      return
    }
    if (this.state === "open") return
    if (this.negotiationSettled) {
      // connect() resolved long ago and nothing else watches this handshake:
      // the session came back to a Host that does not answer it.
      tauriLog.warn("TransportRtc: the session could not be resumed", { error: err.message })
      this.restartSession()
      return
    }
    this.fail(err)
  }

  /**
   * Drop the peer connection but keep the session: the relay is carrying
   * frames, so a failed or lost DataChannel is a downgrade, not an outage.
   * The next P2P attempt is scheduled on the reconnect backoff.
   */
  private abandonP2p(err: Error): void {
    tauriLog.warn("TransportRtc: P2P unavailable, staying on the relay", { error: err.message })
    const deadDc = this.dc
    this.cancelIceRestart()
    this.cancelRecoveryTimers()
    if (this.negotiationTimer) {
      clearTimeout(this.negotiationTimer)
      this.negotiationTimer = null
    }
    this.negotiationKickedOff = false
    this.pendingRemoteIce = []
    this.closePeerConnection()
    if (deadDc) {
      this.rejectPending(
        new RtcCarrierError(`TransportRtc: peer data channel closed mid-session (${err.message})`),
        deadDc
      )
    }
    if (this.eventCarrier === "datachannel") {
      // Events the Host put into the lost channel went with it; the relay
      // replays them from our cursor.
      this.beginEventObservation()
    }
    this.scheduleP2pRetry()
    if (this.state === "open") {
      // Giving up on P2P cancelled the timer, but the session stays healthy.
      this.armHealthyReset()
      this.notifyStateListeners()
    }
  }

  /** Take a request off the books: its timer stops and nothing more of it goes out. */
  private release<P extends Outbound>(requests: Map<string, P>, id: string): P | undefined {
    const request = requests.get(id)
    if (!request) return undefined
    requests.delete(id)
    if (request.timer) clearTimeout(request.timer)
    request.relayFrameIds?.clear()
    request.settled.abort()
    return request
  }

  /**
   * Fail in-flight requests at once so callers can retry or fall back instead
   * of hanging for up to 65 minutes. With `carrier`, only the requests bound to
   * that data channel, or to the relay when it is `null`.
   */
  private rejectPending(error: Error, carrier?: RTCDataChannel | null, frameId?: string): void {
    for (const requests of [this.pending, this.pendingBinary] as Array<Map<string, Outbound>>) {
      for (const [id, request] of requests) {
        if (carrier !== undefined && request.dc !== carrier) continue
        if (frameId !== undefined && !request.relayFrameIds?.has(frameId)) continue
        this.release(requests, id)?.reject(
          error instanceof RtcRelayQuotaError && !request.sent
            ? new RtcRelayQuotaError(error.retryAt, "not_sent")
            : error
        )
      }
    }
  }

  /** The Host refused one of our chunked messages: it never became a request there. */
  private rejectRefusedChunks(messageId: string, reason: string): void {
    for (const requests of [this.pending, this.pendingBinary] as Array<Map<string, Outbound>>) {
      for (const [id, request] of requests) {
        if (request.chunkMessageId !== messageId) continue
        request.chunkMessageId = undefined
        this.release(requests, id)?.reject(
          new RtcCarrierError(
            `TransportRtc: the Host dropped the request before running it (${reason})`
          )
        )
        return
      }
    }
  }

  /** The relay half of the session is gone until the next `hello`. */
  private closeRelayLane(): void {
    this.relayOpen = false
    this.relayBinaryData = false
    this.cancelIceRestart()
    this.relayMuxSupported = false
    this.relayMuxHub?.closeAll()
    this.relayMuxHub = null
    this.relayTerminalChannel = null
    this.helloSent = false
    if (this.relayHandshakeTimer) {
      clearTimeout(this.relayHandshakeTimer)
      this.relayHandshakeTimer = null
    }
  }

  /** Close pc/dc only (signaling and pending RPCs untouched). */
  private closePeerConnection(): void {
    this.stopLiveness()
    if (this.dc) {
      const dc = this.dc
      this.dc = null
      try {
        dc.close()
      } catch {
        /* ignored */
      }
    }
    if (this.terminalDc) {
      try {
        this.terminalDc.close()
      } catch {
        /* ignored */
      }
      this.terminalDc = null
    }
    if (this.pc) {
      const pc = this.pc
      this.pc = null
      try {
        pc.close()
      } catch {
        /* ignored */
      }
      this.pc = null
    }
  }

  private scheduleP2pRetry(): void {
    if (!this.opts.p2p || this.p2pRetryTimer) return
    const schedule = this.p2pRetryBackoffMs
    const delay = schedule[Math.min(this.p2pRetryAttempt, schedule.length - 1)]
    this.p2pRetryAttempt += 1
    const jitter = Math.min(0.999_999, Math.max(0, this.opts.reconnectRandom()))
    this.p2pRetryTimer = setTimeout(
      () => {
        this.p2pRetryTimer = null
        if (this.state !== "open" || !this.relayOpen || this.pc) return
        void this.beginNegotiation()
      },
      Math.max(1, Math.floor(delay * jitter))
    )
  }

  private cancelP2pRetry(): void {
    if (this.p2pRetryTimer) {
      clearTimeout(this.p2pRetryTimer)
      this.p2pRetryTimer = null
    }
  }

  /** Re-emit the current state so tier consumers recompute (carrier changed). */
  private notifyStateListeners(): void {
    for (const l of this.stateListeners) {
      try {
        l(this.state)
      } catch (error) {
        tauriLog.warn("TransportRtc: state listener threw", { error })
      }
    }
  }

  /**
   * The Host's `hello` acknowledged the relay lane: the session is open now,
   * whatever ICE does later. Idempotent per signaling session.
   */
  private openRelay(supportsMux: boolean = false): void {
    if (supportsMux) {
      this.relayMuxSupported = true
      if (!this.relayMuxHub) {
        this.relayMuxHub = new RelayMuxHub(async (frame) => {
          const signaling = this.signaling
          if (!this.relayUsable() || !signaling) {
            throw new RtcCarrierError("TransportRtc: relay unavailable for mux frame")
          }
          if (this.relayBinaryData) {
            await signaling.sendBinaryData("mux", encodeBinaryMuxFrame(frame))
          } else {
            await signaling.send("data", {
              mux: ensureRelayMuxFrameJsonB64(frame),
            } satisfies DataBody)
          }
        })
      }
    }
    if (this.relayOpen) return
    this.relayOpen = true
    if (this.relayHandshakeTimer) {
      clearTimeout(this.relayHandshakeTimer)
      this.relayHandshakeTimer = null
    }
    if (this.state !== "open") {
      // Subscribe before resuming, so the replay already covers our channels.
      this.beginEventObservation()
      this.setState("open")
      this.armHealthyReset()
      this.settleOpen()
    } else {
      // Already open on the DataChannel: the relay is now the fallback.
      this.notifyStateListeners()
    }
  }

  /** Resolve the pending connect() promise (first settle only). */
  private settleOpen(): void {
    // The bridges pushed by connect() flip `negotiationSettled` themselves
    // (first settle wins), so they must run before this method touches the
    // flag, or every one of them sees "already settled" and connect() hangs.
    const resolvers = this.onDcOpenResolvers
    this.onDcOpenResolvers = []
    for (const r of resolvers) r()
    if (this.negotiationSettled) return
    this.negotiationSettled = true
    this.negotiationCleanup?.()
  }

  /**
   * The signaling socket dropped (its client is reconnecting on its own).
   * The relay half is gone until the next `subscribed` + `hello`; a live
   * DataChannel keeps serving because DTLS does not need the rendezvous.
   */
  private handleSignalingLost(): void {
    this.signalingGeneration += 1
    if (this.state === "closing" || this.state === "closed" || this.state === "failed") return
    this.closeRelayLane()
    this.rejectPending(
      new RtcCarrierError("TransportRtc: the signaling connection was lost mid-request"),
      null
    )
    if (this.openDataChannel()) return
    // The Host may never have seen a half-done offer; the next `subscribed`
    // starts a new one.
    this.dropPeerAttempt()
    this.setState(this.negotiationSettled ? "reconnecting" : "signaling-connecting")
  }

  /** Close an unfinished peer connection and forget its negotiation. */
  private dropPeerAttempt(): void {
    if (this.negotiationTimer) {
      clearTimeout(this.negotiationTimer)
      this.negotiationTimer = null
    }
    this.negotiationKickedOff = false
    this.closePeerConnection()
  }

  /** The opposite peer left the rendezvous. */
  private handlePeerLeft(): void {
    this.closeRelayLane()
    if (this.state === "open") {
      this.rejectPending(
        new RtcCarrierError("TransportRtc: peer left the rendezvous mid-session"),
        null
      )
      if (this.dc?.readyState === "open") {
        // The DataChannel survives a Host signaling restart (ADR-0021
        // tore everything down here; with the relay the Host coming back
        // simply re-runs `hello` and the lane reopens).
        this.notifyStateListeners()
        return
      }
      this.dropPeerAttempt()
      this.setState("reconnecting")
      return
    }
    this.settleNegotiationFailure(new Error("peer left the rendezvous before the channel opened"))
  }

  /**
   * Force a fresh handshake immediately, regardless of current state. Wired
   * to the "Reconnect WebRTC" button on the mobile settings panel and the
   * desktop WebRTC card.
   *
   * - From `open`: tears down the current peer/data channel and starts a
   *   new negotiation (treated as a mid-session disconnect with a zero-
   *   length backoff because the user explicitly asked).
   * - From `reconnecting`: cancels the pending backoff timer, or closes the
   *   signaling client still waiting for the Host, and tries immediately;
   *   resets the attempt counter so subsequent automatic retries start at the
   *   smallest delay again.
   * - From `idle` / `closed` / `failed`: equivalent to calling `connect()`.
   * - From `signaling-connecting` / `negotiating` / `closing`: no-op; an
   *   action is already in flight.
   */
  reconnectNow(): "started" | "busy" | "throttled" {
    // An action already in flight can't be accelerated — report `busy`
    // WITHOUT consuming the throttle window, so this early return never
    // blocks a genuine reconnect the user attempts moments later. (Before
    // ADR-0021 this returned `true` here, so the UI toasted "reconnect
    // started" for a no-op and burned the 5 s window on the way out.)
    if (
      this.state === "signaling-connecting" ||
      this.state === "awaiting-peer" ||
      this.state === "negotiating" ||
      this.state === "closing"
    ) {
      return "busy"
    }

    // Throttle: defend against XSS or runaway UI loops calling this in a
    // tight cycle. Genuine user double-taps land within ~300 ms so the
    // 5 s window doesn't block them on the first click; subsequent
    // accidental clicks are silently dropped.
    const now = Date.now()
    if (now - this.lastManualReconnectMs < RECONNECT_NOW_MIN_SPACING_MS) {
      return "throttled"
    }
    this.lastManualReconnectMs = now

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.reconnectAttempt = 0

    if (this.state === "open" || this.state === "reconnecting") {
      // A `reconnecting` session may still hold a live signaling client. Left
      // attached, its late events would act on the connection made below.
      this.teardownPeer()
      this.setState("reconnecting")
      // Fall through to the connect() below.
    }

    void this.connect().catch((err) => {
      // Surface via state transitions; nothing else to do here.
      tauriLog.warn("TransportRtc.reconnectNow: connect rejected", { error: err })
    })
    return "started"
  }

  /** Send an RPC; resolves with the result payload. */
  async call<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    options: RtcCallOptions = {}
  ): Promise<T> {
    if (!this.carrierOpen()) {
      return Promise.reject(
        new RtcCarrierError("TransportRtc: DataChannel not open and no relay carrier")
      )
    }
    if (options.deadlineAt !== undefined && options.deadlineAt <= Date.now()) {
      return Promise.reject(new Error(`TransportRtc: RPC '${method}' timed out`))
    }
    if (this.pending.size >= MAX_CONCURRENT_RPCS) {
      return Promise.reject(new Error("TransportRtc: too many concurrent RPCs"))
    }
    const id = `rpc-${this.nextRpcId++}`
    const largeResultId = crypto.randomUUID()
    const message: RtcMessage = {
      id,
      largeResultId,
      method,
      params,
      ...(options.controlKind ? { kind: options.controlKind } : {}),
      idempotencyKey: options.idempotencyKey,
      ...(options.traceparent ? { traceparent: options.traceparent } : {}),
      protocolVersion: 2,
    }
    options.signal?.throwIfAborted()
    return new Promise<T>((resolve, reject) => {
      const request: Pending = {
        resolve: (value) => resolve(value as T),
        reject,
        timer: null,
        dc: this.openDataChannel(),
        settled: new AbortController(),
        sent: false,
        largeResultId,
        ...(options.deadlineAt === undefined ? {} : { deadlineAt: options.deadlineAt }),
      }
      const interrupt = (reason: unknown) => {
        const released = this.release(this.pending, id)
        if (!released) return
        if (!released.sent) {
          released.reject(reason as Error)
          return
        }
        const message = reason instanceof Error ? reason.message : String(reason)
        released.reject(
          Object.assign(new Error(`${message} (request outcome unknown)`, { cause: reason }), {
            name: reason instanceof Error ? reason.name : "Error",
            outcome: "unknown",
          })
        )
      }
      request.timer = setTimeout(
        () =>
          interrupt(
            new Error(
              `TransportRtc: RPC '${method}' timed out${request.sent ? "" : " before it was sent"}`
            )
          ),
        Math.max(
          0,
          Math.min(
            transportCommandTimeoutMs(method, params),
            (options.deadlineAt ?? Infinity) - Date.now()
          )
        )
      )
      this.pending.set(id, request)
      options.signal?.addEventListener("abort", () => interrupt(options.signal!.reason), {
        once: true,
        signal: request.settled.signal,
      })
      void this.sendRequest(JSON.stringify(message), request).catch((error) => {
        this.release(this.pending, id)?.reject(
          error instanceof Error ? error : new Error(String(error))
        )
      })
    })
  }

  /**
   * The Host's command catalog for this device, read over this lane
   * (ADR-0175). The relay carries at most one MiB per message and the whole
   * document is larger, so the Host answers `catalog-get` in pages; they are
   * joined here into the document `GET /api/catalog` serves. A list that
   * changes while it is read (a grant changed) is read again once.
   */
  async catalog(options: { deadlineAt?: number } = {}): Promise<RtcCommandCatalog> {
    for (let attempt = 0; ; attempt++) {
      const commands: CommandDescriptor[] = []
      const schemas: RtcCommandCatalog["schemas"] = {}
      let first: RtcCatalogPage | null = null
      let cursor: number | undefined = 0
      let changed = false
      for (let pages = 0; cursor !== undefined; pages++) {
        if (pages >= MAX_RTC_CATALOG_PAGES)
          throw new Error("TransportRtc: the Host's catalog did not end")
        let answer: unknown
        try {
          answer = await this.call(
            RTC_CATALOG_METHOD,
            { cursor },
            {
              controlKind: "catalog-get",
              ...(options.deadlineAt !== undefined ? { deadlineAt: options.deadlineAt } : {}),
            }
          )
        } catch (error) {
          if ((error as { code?: unknown })?.code === "unknown_command")
            throw new RtcCatalogUnsupportedError()
          throw error
        }
        const page = catalogPage(answer, cursor)
        if (first && page.etag !== first.etag) {
          changed = true
          break
        }
        first ??= page
        commands.push(...page.commands)
        Object.assign(schemas, page.schemas)
        cursor = page.nextCursor
      }
      if (changed) {
        if (attempt === 0) continue
        throw new Error("TransportRtc: the Host's catalog kept changing while it was read")
      }
      const head = first!
      return {
        contractVersion: head.contractVersion,
        catalogHash: head.catalogHash,
        plane: head.plane,
        commands,
        schemas,
      }
    }
  }

  /** Read one authenticated transcript media resource over raw binary frames. */
  readBinary(resource: TransportBinaryResource): Promise<TransportBinaryResponse> {
    if (!this.carrierOpen()) {
      return Promise.reject(
        new RtcCarrierError("TransportRtc: DataChannel not open and no relay carrier")
      )
    }
    if (this.pendingBinary.size >= MAX_CONCURRENT_BINARY_RESOURCES) {
      return Promise.reject(new Error("TransportRtc: too many concurrent binary resources"))
    }
    const id = crypto.randomUUID()
    return new Promise((resolve, reject) => {
      const request: PendingBinary = {
        dc: this.openDataChannel(),
        deadlineAt: Date.now() + BINARY_RESOURCE_DEADLINE_MS,
        resolve,
        reject,
        timer: setTimeout(() => {
          this.rejectPendingBinary(id, new Error("TransportRtc: binary resource timed out"))
        }, BINARY_RESOURCE_DEADLINE_MS),
        settled: new AbortController(),
        sent: false,
        receivedBytes: 0,
        chunks: new Map(),
      }
      this.pendingBinary.set(id, request)
      void this.sendRequest(
        JSON.stringify({ kind: "binary-resource", id, protocolVersion: 2, resource }),
        request
      ).catch((error) => {
        this.rejectPendingBinary(id, error)
      })
    })
  }

  /**
   * Subscribe to an event channel sent over the data channel or relay lane.
   *
   * The first handler on a channel asks the Host for it; the last one leaving
   * tells the Host to drop it. While no lane is open the request is not sent:
   * the lane's open re-sends the whole set.
   */
  subscribe<T = unknown>(event: string, handler: (payload: T) => void): () => void {
    const isNewChannel = !this.channels.has(event)
    if (isNewChannel) {
      this.channels.set(event, new Set())
    }
    this.channels.get(event)!.add(handler as EventHandler)
    if (isNewChannel) this.sendSubscribeFrame("add", [event])
    let unsubscribed = false
    return () => {
      if (unsubscribed) return
      unsubscribed = true
      const set = this.channels.get(event)
      if (!set) return
      set.delete(handler as EventHandler)
      if (set.size === 0) {
        this.channels.delete(event)
        // A later re-subscribe must be acknowledged on its own `add`.
        this.acknowledgedChannels.delete(event)
        this.acceptedChannels.delete(event)
        this.sendSubscribeFrame("remove", [event])
      }
    }
  }

  /**
   * Resolve once the Host has answered for every named channel on the current
   * lane, or after `timeoutMs`. Mirrors `CompanionTransport.whenSubscribed`:
   * `subscribe()` is synchronous, so a caller that subscribes and immediately
   * starts the work it wants to watch would otherwise race its own request.
   * Resolves rather than rejects; the caller's own deadline decides what a
   * silent Host means.
   */
  async whenSubscribed(channels: readonly string[], timeoutMs = 5_000): Promise<void> {
    const pending = channels.filter((channel) => !this.acknowledgedChannels.has(channel))
    if (pending.length === 0) return
    await new Promise<void>((resolve) => {
      let settled = false
      const waiter = {
        channels: pending,
        done: () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          this.subscribeWaiters.delete(waiter)
          resolve()
        },
      }
      const timer = setTimeout(waiter.done, timeoutMs)
      this.subscribeWaiters.add(waiter)
    })
  }

  hasSubscribedChannels(channels: readonly string[]): boolean {
    return this.laneOpen() && channels.every((channel) => this.acceptedChannels.has(channel))
  }

  /** The Host's `event-subscribe` control frame (dispatch.rs `EventControl`). */
  private sendSubscribeFrame(mode: "add" | "remove", channels: string[]): void {
    if (channels.length === 0) return
    if (!this.laneOpen()) return
    this.sendRawFrame(JSON.stringify({ kind: "event-subscribe", mode, channels }))
  }

  /** A lane just opened: whatever the last one was told is not this one's. */
  private beginEventObservation(): void {
    this.eventCarrier = this.getCarrier()
    if (this.opts.atomicEventWatch) {
      this.watchReady = false
      this.acknowledgedChannels.clear()
      this.acceptedChannels.clear()
      this.sendRawFrame(
        JSON.stringify({
          kind: "watch",
          channels: [...this.channels.keys()],
          ...(this.watchHasCursor ? { since: this.eventCursor } : {}),
        })
      )
    } else {
      this.resendSubscriptions()
      const barrier = this.eventBarrierSupported ? this.awaitEventBarrier() : undefined
      this.sendRawFrame(JSON.stringify({ kind: "event-resume", since: this.eventCursor, barrier }))
      // An older Host names no barrier: asking is all there is to wait for.
      if (!barrier) this.eventsCaughtUp = true
    }
    this.announceEventStream()
  }

  /** Name the next `event-resume`, and ask again if the Host never answers it. */
  private awaitEventBarrier(): string {
    this.clearEventBarrier()
    const barrier = `r${++this.eventBarrierCount}`
    this.awaitedEventBarrier = barrier
    this.eventBarrierTimer = setTimeout(() => {
      this.eventBarrierTimer = null
      if (this.awaitedEventBarrier === barrier && this.getCarrier()) this.beginEventObservation()
    }, EVENT_BARRIER_TIMEOUT_MS)
    return barrier
  }

  private clearEventBarrier(): void {
    this.awaitedEventBarrier = null
    if (this.eventBarrierTimer) {
      clearTimeout(this.eventBarrierTimer)
      this.eventBarrierTimer = null
    }
  }

  private acceptWatchReady(frame: {
    cursor?: unknown
    channels?: unknown
    rejected?: unknown
  }): void {
    if (
      !this.opts.atomicEventWatch ||
      !Number.isSafeInteger(frame.cursor) ||
      (frame.cursor as number) < 0
    )
      return
    this.eventCursor = frame.cursor as number
    this.watchHasCursor = true
    this.watchReady = true
    this.eventsCaughtUp = true
    this.announceEventStream()
    this.acceptSubscribed(frame)
  }

  private resendSubscriptions(): void {
    this.acknowledgedChannels.clear()
    this.acceptedChannels.clear()
    const channels = Array.from(this.channels.keys())
    if (channels.length === 0) return
    this.sendRawFrame(JSON.stringify({ kind: "event-subscribe", mode: "add", channels }))
  }

  private laneOpen(): boolean {
    return this.dc?.readyState === "open" || this.relayUsable()
  }

  /**
   * The Host's answer to `event-subscribe`: the resulting set and the
   * channels it refused. Both count as answered, for exactly the channels
   * they name; a refusal parked forever would turn into a hang.
   */
  private acceptSubscribed(frame: { channels?: unknown; rejected?: unknown }): void {
    this.opts.subscriptionObserver(frame)
    if (Array.isArray(frame.channels)) {
      this.acceptedChannels.clear()
      for (const channel of frame.channels) {
        if (typeof channel === "string") {
          this.acceptedChannels.add(channel)
          this.acknowledgedChannels.add(channel)
        }
      }
    }
    if (Array.isArray(frame.rejected)) {
      for (const entry of frame.rejected) {
        const channel =
          entry && typeof entry === "object" ? (entry as { channel?: unknown }).channel : null
        if (typeof channel === "string") this.acknowledgedChannels.add(channel)
      }
    }
    for (const waiter of [...this.subscribeWaiters]) {
      if (waiter.channels.every((channel) => this.acknowledgedChannels.has(channel))) waiter.done()
    }
  }

  /** Highest seq observed on each subscribed channel — used during reconnect. */
  getSeqCursor(): Record<string, number> {
    const out: Record<string, number> = {}
    for (const [name, seq] of this.highestSeq) out[name] = seq
    return out
  }

  /**
   * Inspect the currently-selected ICE candidate pair and return the local
   * candidate's type. This is how the renderer distinguishes a direct
   * WebRTC connection (`host` / `srflx` / `prflx`) from one that fell
   * through to a TURN relay (`relay`) for UI labeling. Returns
   * `"unknown"` when the data channel isn't open, when stats aren't
   * available, or when no nominated pair has been chosen yet.
   *
   * The result is intentionally not cached on `TransportRtc` itself —
   * callers (e.g. `CompanionTransport.computeTier`) cache at their own
   * cadence so different consumers can choose their own staleness budget.
   */
  async getSelectedCandidateKind(): Promise<"host" | "srflx" | "prflx" | "relay" | "unknown"> {
    if (this.state !== "open" || !this.pc) return "unknown"
    let report: RTCStatsReport
    try {
      report = await this.pc.getStats()
    } catch (err) {
      tauriLog.warn("TransportRtc.getSelectedCandidateKind: getStats failed", { error: err })
      return "unknown"
    }
    let selectedPair:
      | { localCandidateId?: string; selected?: boolean; nominated?: boolean; state?: string }
      | undefined
    const localCandidates = new Map<string, { candidateType?: string }>()
    report.forEach((entry: { type?: string; id?: string } & Record<string, unknown>) => {
      if (entry.type === "candidate-pair") {
        const pair = entry as typeof selectedPair
        // Prefer an explicitly-`selected` pair (Chrome) but accept any
        // `nominated && state === "succeeded"` pair (Firefox/Safari).
        if (pair?.selected || (pair?.nominated && pair?.state === "succeeded")) {
          selectedPair = pair
        }
      } else if (entry.type === "local-candidate" && entry.id) {
        localCandidates.set(entry.id, entry as { candidateType?: string })
      }
    })
    if (!selectedPair?.localCandidateId) return "unknown"
    const local = localCandidates.get(selectedPair.localCandidateId)
    const kind = local?.candidateType
    if (kind === "host" || kind === "srflx" || kind === "prflx" || kind === "relay") {
      return kind
    }
    return "unknown"
  }

  close(): void {
    if (this.state === "closed") return
    this.setState("closing")
    this.stopLiveness()
    this.cancelIceRestart()
    this.cancelRecoveryTimers()
    this.cancelP2pRetry()
    this.closeRelayLane()
    this.clearEventBarrier()
    this.eventCarrier = null
    this.acknowledgedChannels.clear()
    this.acceptedChannels.clear()
    if (this.negotiationTimer) {
      clearTimeout(this.negotiationTimer)
      this.negotiationTimer = null
    }
    if (this.peerWaitTimer) {
      clearTimeout(this.peerWaitTimer)
      this.peerWaitTimer = null
    }
    this.negotiationCleanup = null
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.relayQuotaTimer) {
      clearTimeout(this.relayQuotaTimer)
      this.relayQuotaTimer = null
    }
    this.rejectPending(new RtcCarrierError("TransportRtc: connection closing"))
    const waiting = this.onDcFailResolvers.splice(0)
    this.onDcOpenResolvers = []
    for (const reject of waiting) reject(new RtcCarrierError("TransportRtc: connection closing"))

    if (this.dc) {
      try {
        this.dc.close()
      } catch {
        // ignored
      }
      this.dc = null
    }
    if (this.terminalDc) {
      try {
        this.terminalDc.close()
      } catch {
        // ignored
      }
      this.terminalDc = null
    }
    if (this.pc) {
      try {
        this.pc.close()
      } catch {
        // ignored
      }
      this.pc = null
    }
    // Best-effort graceful shutdown: tell the peer before tearing the
    // signaling WS down so the desktop's `rtc:close` handler can release its
    // PeerSession + dispatcher immediately instead of waiting for ICE/state
    // failure. The signed frame is async (SubtleCrypto), so close the WS only
    // after the send settles. Failures (already-broken channel) are ignored.
    const sig = this.signaling
    this.signaling = null
    this.signalingDetach?.()
    if (sig) {
      void sig
        .send("rtc:close", { reason: "client closing" } satisfies RtcCloseBody)
        .catch(() => {})
        .finally(() => {
          try {
            sig.close()
          } catch {
            // ignored
          }
        })
    }
    this.setState("closed")
  }

  // ── Negotiation state machine ──────────────────────────────────────────

  private onDcOpenResolvers: Array<() => void> = []
  private onDcFailResolvers: Array<(err: Error) => void> = []

  private async startNegotiation(): Promise<void> {
    if (this.state !== "open") this.setState("negotiating")
    this.pendingRemoteIce = []
    // `hello` (identity + relay opt-in) already went out in `beginHandshake`,
    // once per signaling session; the offer below is per peer connection.
    if (!this.signaling) {
      throw new Error("TransportRtc: signaling closed before negotiation")
    }

    const pc = this.opts.peerConnectionFactory(this.opts.rtcConfiguration)
    this.pc = pc

    pc.onicecandidate = (event: RTCPeerConnectionIceEvent) => {
      if (this.pc !== pc || !event.candidate || !this.signaling) return
      const body: RtcIceBody = { candidate: event.candidate.toJSON() }
      void this.signaling.send("rtc:ice", body).catch((error) => {
        tauriLog.warn("TransportRtc: failed to queue local ICE candidate", { error })
      })
    }
    pc.oniceconnectionstatechange = () => {
      if (this.pc !== pc) return
      const ice = pc.iceConnectionState
      // ICE recovered (possibly via an in-flight restart) — stop the
      // watchdog and stay open. The attempt counter is NOT reset here: a
      // link that flaps connected↔failed must still escalate to a full
      // reconnect once the budget is spent. Only a healthy DataChannel
      // (re)open resets it (see attachDataChannel.onopen).
      if (ice === "connected" || ice === "completed") {
        this.cancelDisconnectedGrace()
        if (this.iceRestart) {
          this.cancelIceRestart()
          // ICE is back, but a restart answered by a Host that rebuilt its
          // peer leaves this channel pointing at nothing. Check now rather
          // than at the next interval.
          this.probeLiveness()
        }
        return
      }
      if (ice === "disconnected" || ice === "failed") {
        if (this.state !== "open" || this.dc?.readyState !== "open") {
          if (ice === "failed") this.settleNegotiationFailure(new Error(`ICE state ${ice}`))
          return
        }
        this.scheduleIceRecovery(pc)
        return
      }
      if (ice !== "closed") return
      if (this.state !== "open" || this.dc?.readyState !== "open") {
        // ICE collapse during initial negotiation is a hard failure for the
        // P2P attempt (the relay, if open, keeps the session).
        this.settleNegotiationFailure(new Error(`ICE state ${ice}`))
        return
      }
      this.handleMidSessionDisconnect()
    }
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "failed") {
        if (this.pc !== pc) return
        const err = new Error("peer connection failed")
        if (this.state === "open" && this.dc?.readyState === "open") {
          this.scheduleIceRecovery(pc)
        } else {
          this.settleNegotiationFailure(err)
        }
      }
    }

    // Mobile is the offerer; desktop answers.
    const dc = pc.createDataChannel(DATACHANNEL_LABEL, { ordered: true })
    this.attachDataChannel(dc)
    this.terminalDc = pc.createDataChannel(TERMINAL_DATACHANNEL_LABEL, { ordered: true })

    try {
      const offer = await pc.createOffer()
      if (this.pc !== pc) return
      await pc.setLocalDescription(offer)
      if (this.pc !== pc) return
      if (!this.signaling) throw new Error("TransportRtc: signaling closed during negotiation")
      const body: RtcOfferBody = { sdp: offer.sdp ?? "" }
      await this.signaling.send("rtc:offer", body)
    } catch (error) {
      if (this.pc !== pc) return
      throw error
    }
  }

  private async handleSignalingEnvelope(envelope: Envelope): Promise<void> {
    if (envelope.kind === "hello") {
      const body = envelope.body as HelloBody | null
      if (body && typeof body === "object" && body.relay === true) {
        this.eventBarrierSupported = body.eventBarrier === true
        this.relayBinaryData =
          body.relayBinaryData === true && this.signaling?.isBinaryDataLaneReady?.() === true
        this.openRelay(body.relayMux === true)
      }
      return
    }
    if (envelope.kind === "data") {
      this.handleRelayData(envelope.body as DataBody)
      return
    }
    const pc = this.pc
    if (!pc) return
    switch (envelope.kind) {
      case "rtc:answer": {
        const body = envelope.body as RtcAnswerBody
        await pc.setRemoteDescription({ type: "answer", sdp: body.sdp })
        if (this.pc !== pc) return
        await this.flushPendingRemoteIce(pc)
        break
      }
      case "rtc:ice": {
        const body = envelope.body as RtcIceBody
        if (!pc.remoteDescription) {
          const cutoff = Date.now() - PENDING_REMOTE_ICE_TTL_MS
          this.pendingRemoteIce = this.pendingRemoteIce.filter(
            (entry) => entry.receivedAt >= cutoff
          )
          if (this.pendingRemoteIce.length >= MAX_PENDING_REMOTE_ICE) {
            throw new Error("TransportRtc: pending remote ICE queue overflow")
          }
          this.pendingRemoteIce.push({
            candidate: body.candidate,
            receivedAt: Date.now(),
          })
          break
        }
        try {
          await pc.addIceCandidate(body.candidate)
        } catch (err) {
          // Late candidates after ICE is complete throw; non-fatal.
          tauriLog.warn("TransportRtc: addIceCandidate failed", { error: err })
        }
        break
      }
      case "rtc:close": {
        const reason = (envelope.body as RtcCloseBody | null)?.reason
        if (reason === RTC_CLOSE_REASON_RESTART_WITHOUT_PEER) {
          // The Host no longer has the peer connection this side tried to
          // ICE-restart (its `peer-left` teardown ran while we kept ours).
          // Nothing on this pc can be resumed: negotiate a new one.
          tauriLog.warn("TransportRtc: Host has no peer to ICE-restart; renegotiating")
          this.cancelIceRestart()
          if (this.state === "open") {
            this.handleMidSessionDisconnect()
          } else {
            this.settleNegotiationFailure(new Error("Host has no peer connection to restart"))
          }
          break
        }
        if (this.relayOpen) {
          this.abandonP2p(new Error("peer closed the peer connection"))
        } else {
          this.fail(new Error("peer closed the connection"))
        }
        break
      }
      case "rtc:offer":
        // We initiate offers; desktop should never re-offer for now.
        tauriLog.warn("TransportRtc: unexpected rtc:offer from peer")
        break
    }
  }

  private async flushPendingRemoteIce(pc: RTCPeerConnection): Promise<void> {
    const pending = this.pendingRemoteIce
    this.pendingRemoteIce = []
    const cutoff = Date.now() - PENDING_REMOTE_ICE_TTL_MS
    for (const entry of pending) {
      if (entry.receivedAt < cutoff) continue
      try {
        await pc.addIceCandidate(entry.candidate)
      } catch (err) {
        tauriLog.warn("TransportRtc: queued addIceCandidate failed", { error: err })
      }
    }
  }

  /** One `data` envelope from the Host: exactly one DataChannel frame. */
  private handleRelayData(body: (DataBody & { raw?: Uint8Array }) | null | undefined): void {
    if (!body || typeof body !== "object") return
    if (body.mux && typeof body.mux === "object") {
      this.relayMuxHub?.handleInbound(body.mux as RelayMuxFrame)
      return
    }
    if (typeof body.text === "string") {
      this.handleDataChannelMessage(body.text)
      return
    }
    if (body.raw instanceof Uint8Array) {
      const buf =
        body.raw.byteOffset === 0 &&
        body.raw.byteLength === body.raw.buffer.byteLength &&
        body.raw.buffer instanceof ArrayBuffer
          ? body.raw.buffer
          : body.raw.buffer.slice(body.raw.byteOffset, body.raw.byteOffset + body.raw.byteLength)
      this.handleBinaryDataChannelMessage(buf as ArrayBuffer)
      return
    }
    if (typeof body.b64 === "string") {
      let bytes: Uint8Array
      try {
        bytes = base64UrlToBytes(body.b64)
      } catch {
        tauriLog.warn("TransportRtc: dropped undecodable relay binary frame")
        return
      }
      const copy = new ArrayBuffer(bytes.byteLength)
      new Uint8Array(copy).set(bytes)
      this.handleBinaryDataChannelMessage(copy)
    }
  }

  /**
   * Put one physical frame on whichever carrier is open: the DataChannel
   * when it is, else the relay data lane. Acks and event cursors go through
   * here so they follow the same path as the frames they answer.
   */
  private sendRawFrame(frame: string | ArrayBuffer): void {
    const dc = this.dc
    if (dc && dc.readyState === "open") {
      dc.send(frame as string)
      return
    }
    const signaling = this.signaling
    if (this.relayUsable() && signaling) {
      if (this.relayBinaryData) {
        const sendPromise =
          typeof frame === "string"
            ? signaling.sendBinaryData("text", RELAY_TEXT_ENCODER.encode(frame), {
                allowCompression: !isSensitiveJsonPayload(frame),
              })
            : signaling.sendBinaryData("binary", new Uint8Array(frame))
        void sendPromise.catch((error) => {
          tauriLog.warn("TransportRtc: relay binary frame send failed", { error })
        })
      } else {
        const body: DataBody =
          typeof frame === "string"
            ? { text: frame }
            : { b64: bytesToBase64Url(new Uint8Array(frame)) }
        void signaling.send("data", body).catch((error) => {
          tauriLog.warn("TransportRtc: relay frame send failed", { error })
        })
      }
    }
  }

  private attachDataChannel(dc: RTCDataChannel): void {
    this.dc = dc
    dc.binaryType = "arraybuffer"
    dc.bufferedAmountLowThreshold = BUFFERED_AMOUNT_LOW_WATER
    dc.onopen = () => {
      if (this.dc !== dc) return
      // `sendRawFrame` prefers this channel now that it is open, so the
      // subscription lands on the dispatcher the resume does.
      this.beginEventObservation()
      this.cancelP2pRetry()
      this.p2pRetryAttempt = 0
      if (this.negotiationTimer) {
        clearTimeout(this.negotiationTimer)
        this.negotiationTimer = null
      }
      const wasOpen = this.state === "open"
      this.setState("open")
      this.armHealthyReset()
      this.cancelIceRestart()
      this.startLiveness(dc)
      this.settleOpen()
      // Promoted from the relay: same state, new carrier. Re-notify so the
      // tier flips to `rtc-*`.
      if (wasOpen) this.notifyStateListeners()
    }
    dc.onclose = () => {
      if (this.dc !== dc) return
      if (this.state === "open") {
        this.handleMidSessionDisconnect()
      }
    }
    dc.onerror = () => {
      if (this.dc !== dc) return
      if (this.state === "open") {
        this.handleMidSessionDisconnect()
      } else {
        this.settleNegotiationFailure(new Error("DataChannel error"))
      }
    }
    dc.onmessage = (event: MessageEvent) => {
      if (this.liveness?.dc === dc) this.liveness.lastInboundAt = Date.now()
      if (typeof event.data === "string") {
        // Only a pong that arrived on this channel speaks for it; the relay
        // lane never carries one.
        if (this.acceptLivenessPong(dc, event.data)) return
        this.handleDataChannelMessage(event.data)
      } else if (event.data instanceof ArrayBuffer) {
        this.handleBinaryDataChannelMessage(event.data)
      } else if (event.data instanceof Blob) {
        void event.data.arrayBuffer().then((data) => this.handleBinaryDataChannelMessage(data))
      }
    }
  }

  /** Put one request on the carrier it is bound to, chunked when it needs to be. */
  private async sendRequest(text: string, request: Outbound): Promise<void> {
    const messageId = crypto.randomUUID()
    const frames = encodeRtcLogicalMessage(
      text,
      messageId,
      request.dc || this.relayBinaryData ? "raw" : "relay-json"
    )
    // Evaluate BREACH sensitivity on the unchunked logical payload BEFORE Base64 chunking.
    const allowCompression = !isSensitiveJsonPayload(text)
    if (frames.length === 1) {
      await this.sendRequestFrames(frames, request, allowCompression)
      return
    }
    const previous = this.chunkedSend
    let done!: () => void
    const turn = new Promise<void>((resolve) => {
      done = resolve
    })
    this.chunkedSend = turn
    try {
      if (previous) await previous
      request.chunkMessageId = messageId
      await this.sendRequestFrames(frames, request, allowCompression)
    } finally {
      done()
      if (this.chunkedSend === turn) this.chunkedSend = null
    }
  }

  /**
   * Send a request's frames in order. Returns early once the request is
   * settled: its caller has an answer, and half a message is withdrawn so it
   * does not hold one of the Host's reassembly slots until it expires there.
   */
  private async sendRequestFrames(
    frames: readonly string[],
    request: Outbound,
    allowCompression: boolean
  ): Promise<void> {
    const signaling = this.signaling
    const settled = request.settled.signal
    const options = {
      allowCompression,
      signal: settled,
      onFrameSent(frameId: string) {
        if (settled.aborted) return
        request.relayFrameIds ??= new Set()
        request.relayFrameIds.add(frameId)
      },
    }
    for (const [index, frame] of frames.entries()) {
      if (request.dc && request.dc.bufferedAmount > BUFFERED_AMOUNT_HIGH_WATER) {
        await this.waitForDataChannelCapacity(request.dc, settled)
      }
      if (settled.aborted) {
        if (index > 0 && request.chunkMessageId) {
          this.sendRawFrame(encodeRtcChunkCancel(request.chunkMessageId, "request_settled"))
        }
        return
      }
      if (request.dc) this.sendDataChannelFrame(request.dc, frame)
      else await this.sendRelayFrame(signaling, frame, options)
    }
    request.sent = true
  }

  private sendDataChannelFrame(dc: RTCDataChannel, frame: string): void {
    if (this.dc !== dc || dc.readyState !== "open") {
      throw new RtcCarrierError("TransportRtc: DataChannel changed during send")
    }
    try {
      dc.send(frame)
    } catch (error) {
      throw new RtcCarrierError(error instanceof Error ? error.message : String(error))
    }
  }

  /**
   * One `data` envelope per frame, so the Host's single reassembler sees the
   * same input from both paths. Awaits the socket write, which is the relay's
   * backpressure.
   */
  private async sendRelayFrame(
    signaling: SignalingClient | null,
    frame: string,
    options: {
      allowCompression: boolean
      signal: AbortSignal
      onFrameSent: (frameId: string) => void
    }
  ): Promise<void> {
    if (!this.relayOpen || !signaling || this.signaling !== signaling) {
      throw new RtcCarrierError("TransportRtc: relay changed during send")
    }
    if (!this.relayUsable()) throw new RtcRelayQuotaError(this.relayQuotaUntil)
    try {
      if (this.relayBinaryData) {
        await signaling.sendBinaryData("text", RELAY_TEXT_ENCODER.encode(frame), options)
      } else {
        await signaling.send(
          "data",
          { text: frame } satisfies DataBody,
          options.signal,
          options.onFrameSent
        )
      }
    } catch (error) {
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "signaling_queue_full"
      ) {
        throw error
      }
      throw new RtcCarrierError(error instanceof Error ? error.message : String(error))
    }
  }

  /** Resolves once the channel drained, or once `settled` aborts. */
  private async waitForDataChannelCapacity(
    dc: RTCDataChannel,
    settled: AbortSignal
  ): Promise<void> {
    if (settled.aborted) return
    await new Promise<void>((resolve, reject) => {
      const stop = () => {
        clearTimeout(timeout)
        dc.removeEventListener("bufferedamountlow", proceed)
        settled.removeEventListener("abort", proceed)
      }
      const proceed = () => {
        stop()
        resolve()
      }
      const timeout = setTimeout(() => {
        stop()
        reject(new RtcCarrierError("TransportRtc: DataChannel backpressure timed out"))
      }, 15_000)
      dc.addEventListener("bufferedamountlow", proceed)
      settled.addEventListener("abort", proceed, { once: true })
    })
  }

  /**
   * Tear down the current peer/dc/signaling triple without flipping to
   * `failed`. Used by both auto-reconnect and `reconnectNow()` so the state
   * machine can re-enter `connect()` cleanly.
   */
  private teardownPeer(): void {
    this.stopLiveness()
    this.cancelIceRestart()
    this.cancelRecoveryTimers()
    if (this.negotiationTimer) {
      clearTimeout(this.negotiationTimer)
      this.negotiationTimer = null
    }
    if (this.peerWaitTimer) {
      clearTimeout(this.peerWaitTimer)
      this.peerWaitTimer = null
    }
    // A fresh connect() installs a new cleanup + kickoff guard.
    this.negotiationCleanup = null
    this.negotiationKickedOff = false
    this.cancelP2pRetry()
    this.p2pRetryAttempt = 0
    this.closeRelayLane()
    this.clearEventBarrier()
    this.eventCarrier = null
    // The dispatcher these answered for is gone with the peer. Parked waiters
    // keep their own timeout; the next lane re-sends their channels.
    this.acknowledgedChannels.clear()
    this.acceptedChannels.clear()
    this.rejectPending(new RtcCarrierError("TransportRtc: connection reset"))
    if (this.dc) {
      const dc = this.dc
      this.dc = null
      try {
        dc.close()
      } catch {
        /* ignored */
      }
    }
    if (this.terminalDc) {
      try {
        this.terminalDc.close()
      } catch {
        /* ignored */
      }
      this.terminalDc = null
    }
    if (this.pc) {
      try {
        this.pc.close()
      } catch {
        /* ignored */
      }
      this.pc = null
    }
    this.signalingDetach?.()
    if (this.signaling) {
      try {
        this.signaling.close()
      } catch {
        /* ignored */
      }
      this.signaling = null
    }
    // Stale resolvers from any previous connect() call must not fire
    // against a future cycle — clear them so each connect() gets fresh
    // open/fail bridges.
    this.onDcOpenResolvers = []
    this.onDcFailResolvers = []
  }

  /** The main data channel when it is open, else `null`. */
  private openDataChannel(): RTCDataChannel | null {
    return this.dc && this.dc.readyState === "open" ? this.dc : null
  }

  /** Probe `dc` every `dcLivenessIntervalMs` for as long as it is the main channel. */
  private startLiveness(dc: RTCDataChannel): void {
    if (this.liveness?.dc === dc) return
    this.stopLiveness()
    if (this.opts.dcLivenessIntervalMs <= 0) return
    this.liveness = {
      dc,
      interval: setInterval(() => this.probeLiveness(), this.opts.dcLivenessIntervalMs),
      probe: null,
      confirmed: false,
      misses: 0,
      unanswered: 0,
      lastInboundAt: Date.now(),
    }
  }

  private stopLiveness(): void {
    const liveness = this.liveness
    if (!liveness) return
    this.liveness = null
    if (liveness.interval) clearInterval(liveness.interval)
    if (liveness.probe) clearTimeout(liveness.probe.timer)
  }

  /** Send one `dc-ping` down the main channel, unless one is outstanding. */
  private probeLiveness(): void {
    const liveness = this.liveness
    if (!liveness || liveness.probe || this.state !== "open") return
    const dc = liveness.dc
    if (this.dc !== dc || dc.readyState !== "open") return
    // Queued outbound bytes sit ahead of the probe on this ordered stream;
    // a probe behind them measures the upload, not the Host.
    if (dc.bufferedAmount > BUFFERED_AMOUNT_LOW_WATER) return
    const nonce = `p${++this.livenessNonce}`
    try {
      dc.send(JSON.stringify({ kind: DC_LIVENESS_PING_KIND, nonce }))
    } catch {
      return
    }
    const sentAt = Date.now()
    liveness.probe = {
      nonce,
      sentAt,
      timer: setTimeout(
        () => this.livenessProbeExpired(liveness, nonce),
        this.opts.dcLivenessTimeoutMs
      ),
    }
  }

  /** True when `raw` was a pong (consumed here, never an RPC frame). */
  private acceptLivenessPong(dc: RTCDataChannel, raw: string): boolean {
    if (raw.length > 256 || !raw.includes(DC_LIVENESS_PONG_KIND)) return false
    let frame: unknown
    try {
      frame = JSON.parse(raw)
    } catch {
      return false
    }
    if (
      !frame ||
      typeof frame !== "object" ||
      (frame as { kind?: unknown }).kind !== DC_LIVENESS_PONG_KIND
    ) {
      return false
    }
    const liveness = this.liveness
    if (!liveness || liveness.dc !== dc) return true
    const nonce = (frame as { nonce?: unknown }).nonce
    if (liveness.probe && liveness.probe.nonce === nonce) {
      clearTimeout(liveness.probe.timer)
      liveness.probe = null
    }
    liveness.confirmed = true
    liveness.misses = 0
    liveness.unanswered = 0
    return true
  }

  private livenessProbeExpired(
    liveness: NonNullable<TransportRtc["liveness"]>,
    nonce: string
  ): void {
    if (this.liveness !== liveness || liveness.probe?.nonce !== nonce) return
    const sentAt = liveness.probe.sentAt
    liveness.probe = null
    const dc = liveness.dc
    if (this.dc !== dc || dc.readyState !== "open" || this.state !== "open") return
    // Frames still arriving mean the Host is reaching us on this channel and
    // the pong is queued behind them (or was dropped by a full Host buffer).
    // Not proof the other direction works, but not a miss either.
    if (liveness.lastInboundAt > sentAt) return
    if (!liveness.confirmed) {
      liveness.unanswered += 1
      if (liveness.unanswered >= DC_LIVENESS_UNSUPPORTED_AFTER) {
        // A Host that predates the probe never answers; stop asking.
        this.stopLiveness()
      }
      return
    }
    liveness.misses += 1
    if (liveness.misses >= DC_LIVENESS_MAX_MISSES) {
      this.handleDeadDataChannel(dc)
      return
    }
    // One miss: confirm or clear it without waiting a whole interval.
    this.probeLiveness()
  }

  /**
   * The Host stopped answering on a channel that still reads `open` here.
   * Fail the requests that went out on it (they will not be answered), then
   * recover exactly as for a dropped channel: fall back to the relay and
   * retry P2P, or tear down and renegotiate.
   */
  private handleDeadDataChannel(dc: RTCDataChannel): void {
    tauriLog.warn("TransportRtc: the Host stopped answering on the data channel; recovering")
    this.stopLiveness()
    this.rejectPending(
      new RtcCarrierError("TransportRtc: the Host stopped answering on the data channel"),
      dc
    )
    this.handleMidSessionDisconnect()
  }

  /**
   * Attempt a true ICE restart on the live peer connection. Reuses the
   * existing `RTCPeerConnection`, DataChannel, DTLS transport, and signaling
   * session — only ICE re-gathers. The desktop answerer reuses its existing
   * `PeerSession` when it sees `iceRestart: true` (see
   * `src-tauri/.../signaling/client.rs`), so the data channel survives.
   *
   * The new answer flows back through the existing `rtc:answer` handler and
   * fresh candidates through the existing `onicecandidate` relay — no new
   * wiring. A watchdog escalates to a full teardown reconnect if ICE doesn't
   * re-converge within `iceRestartTimeoutMs`.
   */
  private async attemptIceRestart(): Promise<void> {
    const pc = this.pc
    const signaling = this.signaling
    if (!pc || !signaling || this.state !== "open") return
    const restart = new AbortController()
    this.iceRestart = restart
    const generation = this.signalingGeneration
    const active = () =>
      this.iceRestart === restart &&
      this.pc === pc &&
      this.signaling === signaling &&
      this.signalingGeneration === generation &&
      this.state === "open"
    this.iceRestartAttempt += 1
    this.iceRestartTimer = setTimeout(() => {
      if (!active()) return
      this.cancelIceRestart()
      this.handleMidSessionDisconnect()
    }, this.opts.iceRestartTimeoutMs)
    try {
      const offer = await pc.createOffer({ iceRestart: true })
      if (!active()) return
      await pc.setLocalDescription(offer)
      if (!active()) return
      const body: RtcOfferBody = { sdp: offer.sdp ?? "", iceRestart: true }
      await signaling.send("rtc:offer", body, restart.signal)
    } catch (err) {
      if (!active()) return
      tauriLog.warn("TransportRtc: ICE restart failed to start", { error: err })
      this.cancelIceRestart()
      if (this.state === "open") this.handleMidSessionDisconnect()
    }
  }

  private scheduleIceRecovery(pc: RTCPeerConnection): void {
    if (this.disconnectedGraceTimer || this.iceRestart || this.state !== "open") return
    const recover = () => {
      this.disconnectedGraceTimer = null
      if (this.pc !== pc || this.state !== "open") return
      if (pc.iceConnectionState === "connected" || pc.iceConnectionState === "completed") return
      if (this.iceRestartAttempt < this.opts.iceRestartMaxAttempts) {
        void this.attemptIceRestart()
      } else {
        this.handleMidSessionDisconnect()
      }
    }
    if (this.opts.disconnectedGraceMs === 0) {
      recover()
      return
    }
    this.disconnectedGraceTimer = setTimeout(recover, this.opts.disconnectedGraceMs)
  }

  private cancelDisconnectedGrace(): void {
    if (this.disconnectedGraceTimer) {
      clearTimeout(this.disconnectedGraceTimer)
      this.disconnectedGraceTimer = null
    }
  }

  private armHealthyReset(): void {
    if (this.healthyResetTimer) clearTimeout(this.healthyResetTimer)
    if (this.opts.healthyResetMs === 0) {
      this.reconnectAttempt = 0
      this.iceRestartAttempt = 0
      return
    }
    this.healthyResetTimer = setTimeout(() => {
      this.healthyResetTimer = null
      if (this.state !== "open") return
      this.reconnectAttempt = 0
      this.iceRestartAttempt = 0
    }, this.opts.healthyResetMs)
  }

  private cancelRecoveryTimers(): void {
    this.cancelDisconnectedGrace()
    if (this.healthyResetTimer) {
      clearTimeout(this.healthyResetTimer)
      this.healthyResetTimer = null
    }
  }

  /** Clear ICE-restart bookkeeping (flag + watchdog timer). */
  private cancelIceRestart(): void {
    this.iceRestart?.abort()
    this.iceRestart = null
    if (this.iceRestartTimer) {
      clearTimeout(this.iceRestartTimer)
      this.iceRestartTimer = null
    }
  }

  /**
   * Schedule a reconnection attempt after the DataChannel dropped post-open.
   * After exhausting [`RECONNECT_BACKOFF_MS`] we surface `failed` so the
   * outer `CompanionTransport` drops its RTC reference and the UI falls
   * back to HTTPS+WS.
   */
  private handleMidSessionDisconnect(): void {
    if (this.state !== "open") return
    if (this.relayOpen && this.signaling) {
      // The DataChannel is gone but the relay still carries the session:
      // downgrade the carrier and try P2P again in the background.
      this.abandonP2p(new Error("DataChannel dropped mid-session"))
      return
    }
    this.restartSession()
  }

  /** Tear the session down and connect again after the next backoff step. */
  private restartSession(): void {
    // A full teardown (via teardownPeer below) supersedes any in-flight ICE
    // restart and cancels its watchdog.
    const schedule = this.opts.reconnectBackoffMs
    const willExhaust = this.reconnectAttempt >= schedule.length

    // Set state BEFORE teardown so the synchronous `dc.close()` /
    // `pc.close()` reentrancy through onclose/onicestatechange handlers
    // hits the `if (this.state !== "open")` guard and bails out.
    this.setState(willExhaust ? "failed" : "reconnecting")
    this.teardownPeer()

    if (willExhaust) return

    const delay = schedule[this.reconnectAttempt]
    this.reconnectAttempt += 1
    const jitter = Math.min(0.999_999, Math.max(0, this.opts.reconnectRandom()))
    const jitteredDelay = Math.floor(delay * jitter)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (this.state !== "reconnecting") return
      void this.connect().catch((err) => {
        tauriLog.warn("TransportRtc: scheduled reconnect rejected", { error: err })
      })
    }, jitteredDelay)
  }

  private handleDataChannelMessage(raw: string): void {
    const reassembled = this.reassembler.accept(raw)
    if (reassembled.kind === "partial" || reassembled.kind === "ack") return
    if (reassembled.kind === "peer-cancel") {
      this.rejectRefusedChunks(reassembled.messageId, reassembled.reason)
      return
    }
    if (reassembled.kind === "cancel") {
      if (reassembled.messageId) {
        this.sendRawFrame(encodeRtcChunkCancel(reassembled.messageId, reassembled.reason))
      }
      return
    }
    let frame: unknown
    try {
      raw = this.reassembler.decode(reassembled)
      frame = JSON.parse(raw)
    } catch {
      if (reassembled.messageId) {
        this.sendRawFrame(encodeRtcChunkCancel(reassembled.messageId, "invalid_utf8"))
      }
      tauriLog.warn("TransportRtc: dropped invalid/non-JSON DC frame")
      return
    }
    if (reassembled.messageId) {
      this.sendRawFrame(encodeRtcChunkAck(reassembled.messageId))
    }
    if (!frame || typeof frame !== "object") return

    if ("kind" in frame && (frame as { kind: string }).kind === "binary-resource-start") {
      const start = frame as {
        id?: unknown
        mediaType?: unknown
        totalBytes?: unknown
        totalChunks?: unknown
      }
      if (typeof start.id !== "string") return
      const pending = this.pendingBinary.get(start.id) ?? this.expectLargeResult(start.id)
      if (!pending || pending.totalBytes !== undefined) return
      if (
        typeof start.mediaType !== "string" ||
        !Number.isSafeInteger(start.totalBytes) ||
        (start.totalBytes as number) < 0 ||
        (start.totalBytes as number) > MAX_BINARY_RESOURCE_BYTES ||
        !Number.isSafeInteger(start.totalChunks) ||
        (start.totalChunks as number) < 1 ||
        (start.totalChunks as number) > 512
      ) {
        this.rejectPendingBinary(start.id, new Error("invalid binary resource metadata"))
        return
      }
      pending.mediaType = start.mediaType
      pending.totalBytes = start.totalBytes as number
      pending.totalChunks = start.totalChunks as number
      this.refreshBinaryIdleTimer(start.id, pending)
      return
    }

    if ("kind" in frame && (frame as { kind: string }).kind === "resync_required") {
      const notice = frame as {
        kind: "resync_required"
        domains?: string[]
        cursor?: number
      }
      this.startAuthoritativeResync(notice)
      return
    }

    if ("kind" in frame && (frame as { kind: string }).kind === "event-resumed") {
      if ((frame as { barrier?: unknown }).barrier === this.awaitedEventBarrier) {
        this.clearEventBarrier()
        this.eventsCaughtUp = true
        this.announceEventStream()
      }
      return
    }

    if ("kind" in frame && (frame as { kind: string }).kind === "event-watch-ready") {
      this.acceptWatchReady(frame as { cursor?: unknown; channels?: unknown; rejected?: unknown })
      return
    }

    if ("kind" in frame && (frame as { kind: string }).kind === "event-subscribed") {
      this.acceptSubscribed(frame as { channels?: unknown; rejected?: unknown })
      return
    }

    if ("kind" in frame && (frame as { kind: string }).kind === "event") {
      this.acceptRtcEvents([frame as RtcEvent])
      return
    }

    if ("kind" in frame && (frame as { kind: string }).kind === "event-batch") {
      const batch = frame as RtcEventBatch
      if (!Array.isArray(batch.frames)) return
      this.acceptRtcEvents(
        batch.frames.filter((inner) => inner && typeof inner === "object" && inner.kind === "event")
      )
      return
    }

    if ("id" in frame && typeof (frame as { id: unknown }).id === "string") {
      const resp = frame as RtcResponse
      const binary = this.pendingBinary.get(resp.id)
      if (binary) {
        if (resp.ok) {
          this.rejectPendingBinary(resp.id, new Error("unexpected binary resource response"))
        } else {
          this.rejectPendingBinary(resp.id, rtcHostError(resp.error))
        }
        return
      }
      this.settleResponse(resp)
    }
  }

  private settleResponse(resp: RtcResponse): void {
    const pending = this.release(this.pending, resp.id)
    if (!pending) return
    if (resp.ok) pending.resolve(resp.result)
    else pending.reject(rtcHostError(resp.error))
  }

  /**
   * Take the answer of an RPC as the resource the Host announces it to be. From
   * here on the transfer's own idle budget applies: the answer is arriving, so
   * the time an RPC waits for a first byte no longer measures anything.
   */
  private expectLargeResult(resultId: string): PendingBinary | undefined {
    for (const [rpcId, request] of this.pending) {
      if (request.largeResultId !== resultId) continue
      if (request.timer) clearTimeout(request.timer)
      request.timer = null
      const transfer: PendingBinary = {
        dc: request.dc,
        sent: true,
        settled: new AbortController(),
        timer: null,
        deadlineAt: Math.min(
          Date.now() + BINARY_RESOURCE_DEADLINE_MS,
          request.deadlineAt ?? Infinity
        ),
        receivedBytes: 0,
        chunks: new Map(),
        reject: (error) => this.release(this.pending, rpcId)?.reject(error),
        resolve: ({ bytes }) => {
          let response: RtcResponse
          try {
            response = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
            if (response?.id !== rpcId) throw new Error("answers another request")
          } catch (error) {
            transfer.reject(
              new Error(
                `TransportRtc: unreadable large answer: ${error instanceof Error ? error.message : String(error)}`
              )
            )
            return
          }
          this.settleResponse(response)
        },
      }
      // The caller may give up first; what is still arriving is then dropped.
      request.settled.signal.addEventListener(
        "abort",
        () => this.release(this.pendingBinary, resultId),
        { once: true }
      )
      this.pendingBinary.set(resultId, transfer)
      return transfer
    }
    return undefined
  }

  private handleBinaryDataChannelMessage(data: ArrayBuffer): void {
    let chunk: ReturnType<typeof decodeRtcBinaryResourceChunk>
    try {
      chunk = decodeRtcBinaryResourceChunk(data)
    } catch {
      return
    }
    const pending = this.pendingBinary.get(chunk.requestId)
    if (!pending || pending.totalBytes === undefined || pending.totalChunks === undefined) return
    if (chunk.totalChunks !== pending.totalChunks) {
      this.rejectPendingBinary(chunk.requestId, new Error("binary resource chunk count mismatch"))
      return
    }
    if (pending.chunks.has(chunk.index)) return
    pending.receivedBytes += chunk.bytes.byteLength
    if (pending.receivedBytes > pending.totalBytes) {
      this.rejectPendingBinary(chunk.requestId, new Error("binary resource length mismatch"))
      return
    }
    pending.chunks.set(chunk.index, chunk.bytes)
    this.refreshBinaryIdleTimer(chunk.requestId, pending)
    if (pending.chunks.size !== pending.totalChunks) return

    const bytes = new Uint8Array(pending.totalBytes)
    let offset = 0
    for (let index = 0; index < pending.totalChunks; index += 1) {
      const part = pending.chunks.get(index)
      if (!part || offset + part.byteLength > bytes.byteLength) {
        this.rejectPendingBinary(chunk.requestId, new Error("binary resource length mismatch"))
        return
      }
      bytes.set(part, offset)
      offset += part.byteLength
    }
    if (offset !== bytes.byteLength || !pending.mediaType) {
      this.rejectPendingBinary(chunk.requestId, new Error("binary resource length mismatch"))
      return
    }
    this.release(this.pendingBinary, chunk.requestId)
    pending.resolve({ bytes, mediaType: pending.mediaType })
  }

  /** Valid progress extends the idle budget, never the bounded transfer lifetime. */
  private refreshBinaryIdleTimer(requestId: string, pending: PendingBinary): void {
    if (pending.timer) clearTimeout(pending.timer)
    pending.timer = setTimeout(
      () => {
        this.rejectPendingBinary(requestId, new Error("TransportRtc: binary resource timed out"))
      },
      Math.max(0, Math.min(RPC_TIMEOUT_MS, pending.deadlineAt - Date.now()))
    )
  }

  private rejectPendingBinary(requestId: string, error: unknown): void {
    this.release(this.pendingBinary, requestId)?.reject(
      error instanceof Error ? error : new Error(String(error))
    )
  }

  private startAuthoritativeResync(notice: { domains?: string[]; cursor?: number }): void {
    this.opts.resyncObserver(notice)
    if (this.opts.atomicEventWatch) return
    if (this.resyncInFlight) return
    const domains = notice.domains?.length ? notice.domains : ["*"]
    this.resyncInFlight = remoteEventResyncCoordinator
      .resolve(domains, this.opts.resyncSource)
      .then(() => {
        if (!Number.isSafeInteger(notice.cursor) || (notice.cursor ?? -1) < 0) {
          throw new Error("resync notice omitted a valid cursor")
        }
        // The notice's cursor replaces ours rather than raising it. Within one
        // Host process it is that bus's high-water mark, which a cursor of ours
        // can never exceed; above it, ours was issued by a Host process that has
        // since restarted, and keeping it dropped every new event as already
        // seen until the new numbering caught up.
        this.eventCursor = notice.cursor!
        this.highestSeq.clear()
        for (const handlers of this.channels.values()) {
          for (const handler of handlers) {
            try {
              handler(createResyncNotice(domains))
            } catch (error) {
              tauriLog.warn("TransportRtc: resync handler threw", { error })
            }
          }
        }
        const queued = this.pendingEventsDuringResync
          .splice(0)
          .sort((left, right) => left.seq - right.seq)
        for (const event of queued) this.deliverRtcEvent(event)
        this.confirmEventCursor()
      })
      .catch((error) => {
        this.pendingEventsDuringResync = []
        this.fail(
          new Error(
            `TransportRtc: authoritative event resync failed: ${
              error instanceof Error ? error.message : String(error)
            }`
          )
        )
      })
      .finally(() => {
        this.resyncInFlight = null
        this.announceEventStream()
      })
    this.announceEventStream()
  }

  /**
   * The events of one frame: queued while an authoritative resync is in flight,
   * else delivered and then confirmed together. A frame carries up to a whole
   * batch, and its last delivered event speaks for all before it.
   */
  private acceptRtcEvents(events: readonly RtcEvent[]): void {
    const before = this.eventCursor
    for (const ev of events) {
      // A handler can close this transport or start a resync midway.
      if (this.opts.atomicEventWatch && !this.watchReady) break
      if (this.awaitedEventBarrier) break
      if (this.resyncInFlight) {
        if (this.pendingEventsDuringResync.length >= 128) {
          this.fail(new Error("TransportRtc: event queue overflow during resync"))
          return
        }
        this.pendingEventsDuringResync.push(ev)
      } else {
        this.deliverRtcEvent(ev)
      }
    }
    if (this.eventCursor > before) this.confirmEventCursor()
  }

  /**
   * Record how far delivery got, here and with the Host. After the handlers: a
   * process that dies inside a batch is sent it again rather than missing it.
   */
  private confirmEventCursor(): void {
    this.saveEventCursor()
    this.sendRawFrame(JSON.stringify({ kind: "event-ack", seq: this.eventCursor }))
  }

  /** Highest delivered EventBus `seq` for `channel` on this RTC transport. */
  public getChannelSeq(channel: string): number {
    return this.highestSeq.get(channel) ?? 0
  }

  /** Record an EventBus `seq` already delivered over a sibling lane (e.g. WS). */
  public advanceChannelSeq(channel: string, seq: number): void {
    if (!Number.isSafeInteger(seq) || seq <= 0) return
    const prev = this.highestSeq.get(channel) ?? 0
    if (seq > prev) this.highestSeq.set(channel, seq)
  }

  private deliverRtcEvent(ev: RtcEvent): void {
    const prev = this.highestSeq.get(ev.event) ?? 0
    if (!Number.isSafeInteger(ev.seq) || ev.seq <= prev || ev.seq <= this.eventCursor) return
    this.highestSeq.set(ev.event, ev.seq)
    this.eventCursor = ev.seq
    this.opts.eventObserver(ev)
    const handlers = this.channels.get(ev.event)
    if (handlers) {
      for (const handler of handlers) {
        try {
          handler(ev.payload)
        } catch (error) {
          tauriLog.warn("TransportRtc: event handler threw", { error })
        }
      }
    }
  }

  private eventCursorStorageKey(): string {
    return `cognia:rtc-event-cursor:${this.opts.rendezvousId}`
  }

  private loadEventCursor(): number {
    if (!this.opts.persistEventCursor) return 0
    try {
      if (typeof localStorage === "undefined") return 0
      const value = Number(localStorage.getItem(this.eventCursorStorageKey()))
      return Number.isSafeInteger(value) && value >= 0 ? value : 0
    } catch {
      return 0
    }
  }

  private saveEventCursor(): void {
    if (!this.opts.persistEventCursor) return
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem(this.eventCursorStorageKey(), String(this.eventCursor))
      }
    } catch {
      // Cursor persistence is best-effort; the live in-memory cursor remains valid.
    }
  }

  private fail(err: Error): void {
    if (this.state === "failed" || this.state === "closed") return
    this.setState("failed")
    this.stopLiveness()
    this.cancelIceRestart()
    this.cancelRecoveryTimers()
    this.cancelP2pRetry()
    if (this.negotiationTimer) {
      clearTimeout(this.negotiationTimer)
      this.negotiationTimer = null
    }
    if (this.peerWaitTimer) {
      clearTimeout(this.peerWaitTimer)
      this.peerWaitTimer = null
    }
    if (this.relayQuotaTimer) {
      clearTimeout(this.relayQuotaTimer)
      this.relayQuotaTimer = null
    }
    this.closeRelayLane()
    this.clearEventBarrier()
    this.eventCarrier = null
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.rejectPending(new RtcCarrierError(err.message))
    this.pendingRemoteIce = []
    const resolvers = this.onDcFailResolvers
    this.onDcFailResolvers = []
    for (const r of resolvers) r(err)
    if (this.terminalDc) {
      const terminalDc = this.terminalDc
      this.terminalDc = null
      try {
        terminalDc.close()
      } catch {
        /* ignored */
      }
    }
    if (this.dc) {
      const dc = this.dc
      this.dc = null
      try {
        dc.close()
      } catch {
        /* ignored */
      }
    }
    if (this.pc) {
      try {
        this.pc.close()
      } catch {
        /* ignored */
      }
      this.pc = null
    }
    this.signalingDetach?.()
    if (this.signaling) {
      this.signaling.close()
      this.signaling = null
    }
  }

  private setState(next: RtcState): void {
    if (this.state === next) return
    this.state = next
    this.announceEventStream()
    for (const l of this.stateListeners) {
      try {
        l(next)
      } catch (err) {
        tauriLog.warn("TransportRtc: state listener threw", { error: err })
      }
    }
  }
}

/** Keep host refusals distinct from transport failures, including legacy backoff metadata. */
function rtcHostError(error: RtcResponseErr["error"]): Error {
  const seconds = /retry_after_seconds=(\d+)/.exec(error.message)
  const retryAfterMs = error.retryAfterMs ?? (seconds ? Number(seconds[1]) * 1_000 : undefined)
  return Object.assign(new Error(error.message), {
    code: error.code,
    ...(error.retryable === undefined ? {} : { retryable: error.retryable }),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  })
}
