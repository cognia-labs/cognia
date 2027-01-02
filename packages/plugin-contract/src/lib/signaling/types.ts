/**
 * Wire protocol shared between the cognia signaling server (Rust) and the
 * TypeScript clients (mobile + desktop transports). Mirror of
 * `cognia-services/services/signaling-server/src/proto.rs`. Keep the two files in sync — the
 * end-to-end tests in `tests/signaling-server` verify field names match.
 *
 * ADR-0021.
 */

export type PeerRole = "desktop" | "mobile"

// ---------------------------------------------------------------------------
// Server-visible envelope frames
// ---------------------------------------------------------------------------

/**
 * Which budget a `relay` frame draws from (ADR-0170). Declared in the clear so
 * the rendezvous can rate-limit and meter without decrypting: `signal` is the
 * SDP/ICE/`hello` handshake (the default, and what every pre-lane peer sends),
 * `data` is application frames carried through the rendezvous in place of a
 * DataChannel. Mirror of `RelayLane` in `cognia-services/services/signaling-server/core`.
 */
export type RelayLane = "signal" | "data"

export type ClientFrame =
  | { kind: "subscribe"; descriptor: RoomDescriptor; proof: SubscribeProof }
  | { kind: "unsubscribe"; rendezvousId: string }
  | { kind: "relay"; rendezvousId: string; payload: string; lane?: RelayLane; frameSeq?: number }
  | { kind: "ping" }

export interface PeerSnapshot {
  proof: SubscribeProof
  joinedAtMs: number
}

export type ServerFrame =
  | { kind: "challenge"; challenge: string; issuedAt: number; expiresAt: number }
  | {
      kind: "subscribed"
      rendezvousId: string
      peers: PeerSnapshot[]
      capabilities?: { relayBinaryData?: boolean }
    }
  | { kind: "peerJoined"; rendezvousId: string; peer: PeerSnapshot }
  | { kind: "peerLeft"; rendezvousId: string; role: PeerRole; sessionId: string }
  | {
      kind: "relay"
      rendezvousId: string
      fromRole: PeerRole
      fromSessionId: string
      payload: string
      lane?: RelayLane
    }
  | { kind: "pong" }
  | {
      kind: "error"
      code: string
      message: string
      retryAfterMs?: number
      lane?: RelayLane
      scope?: "room" | "connection" | "frame"
      frameId?: string
    }

// ---------------------------------------------------------------------------
// Application envelope (opaque to the signaling server)
// ---------------------------------------------------------------------------

/**
 * `data` (ADR-0170) carries one DataChannel frame through the rendezvous when
 * no DataChannel is open: the body is a {@link DataBody}. Always sent on the
 * `data` lane; everything else rides the `signal` lane.
 */
export type EnvelopeKind = "hello" | "rtc:offer" | "rtc:answer" | "rtc:ice" | "rtc:close" | "data"

/** The lane an envelope kind travels on. */
export function relayLaneFor(kind: EnvelopeKind): RelayLane {
  return kind === "data" ? "data" : "signal"
}

export interface Envelope {
  roomId: string
  senderRole: PeerRole
  sessionId: string
  epoch: string
  seq: number
  issuedAt: number
  kind: EnvelopeKind
  body: unknown
}

export interface RoomDescriptor {
  roomId: string
  roomNonce: string
  desktopSigningKey: string
  mobileSigningKey: string
  notAfter: number
}

export interface SubscribeProof {
  roomId: string
  role: PeerRole
  sessionId: string
  epoch: string
  issuedAt: number
  challenge: string
  ecdhPublicKey: string
  signature: string
}

// Specific body shapes (helpers, not enforced by the envelope type itself).

export interface HelloBody {
  deviceId: string
  /**
   * Optional list of ICE servers the sender prefers. Receivers may
   * combine, but the desktop is authoritative for the actual configuration
   * used in `RTCPeerConnection`.
   */
  iceServers?: RTCIceServer[]
  /**
   * ADR-0170: the sender can carry application frames over the rendezvous
   * (`data` envelopes) and is ready to do so now. A Host that agrees answers
   * with its own `hello` carrying the flag; one built before the relay never
   * answers, and the peer then waits for the DataChannel exactly as before.
   */
  relay?: boolean
  /** Both peers and the rendezvous must opt in before sending binary data. */
  relayBinaryData?: boolean
  /**
   * D2.1: the sender supports bounded byte-stream multiplexing (`data.mux`)
   * over the Signaling Relay data lane for `cognia.terminal`, `cognia.worker`,
   * and degraded `cognia.rfb`.
   */
  relayMux?: boolean
  /**
   * The Host answers an `event-resume` that names a `barrier` with
   * `event-resumed` before it replays. Everything that arrives ahead of that
   * answer predates the replay, so the peer can drop it and read the replay in
   * order. A Host without the flag starts replaying unannounced.
   */
  eventBarrier?: boolean
}

/**
 * Body of a `data` envelope: exactly one physical DataChannel frame, either a
 * text frame (JSON RPC / event / chunk frame from `datachannel-framing`), a
 * binary-resource chunk carried as base64url, or a bounded byte-stream mux frame.
 */
export interface DataBody {
  text?: string
  b64?: string
  mux?: unknown
}

export interface RtcOfferBody {
  sdp: string
  iceRestart?: boolean
}

export interface RtcAnswerBody {
  sdp: string
}

export interface RtcIceBody {
  candidate: RTCIceCandidateInit
}

export interface RtcCloseBody {
  reason?: string
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Maximum acceptable clock skew between sender and receiver, in ms. */
export const REPLAY_CLOCK_SKEW_MS = 5 * 60 * 1000

/** Per-room replay protection LRU capacity (entries). */
export const REPLAY_LRU_CAPACITY = 256

/** Outbound WSS reconnect backoff (ms), full-jitter exponential. */
export const SIGNALING_BACKOFF_MS = [1000, 2000, 4000, 8000, 16000, 30000, 60000] as const

/** Application-level ping cadence sent over the signaling WS (ms). */
export const SIGNALING_PING_INTERVAL_MS = 20_000

/** Default DataChannel label, matched on both sides. */
export const DATACHANNEL_LABEL = "cognia.signaling"

/**
 * Default public signaling rendezvous endpoint. Customizable on three levels:
 *  1. Build time — set `NEXT_PUBLIC_SIGNALING_URL` (inlined into the static
 *     export, so it applies to the browser, Tauri, and Capacitor shells alike).
 *  2. Runtime, per install — `AppSettings.signalingUrl` (Settings → Companion →
 *     WebRTC) overrides this default.
 *  3. The code fallback below is the only hard-coded value — change it (and the
 *     Worker's `wrangler.toml` route) if you operate a different domain.
 */
export const DEFAULT_SIGNALING_URL =
  process.env.NEXT_PUBLIC_SIGNALING_URL ?? "wss://signaling.cognia.cn/signaling"

/**
 * STUN servers a client peer uses when neither the pairing nor the settings
 * name any. Shared by the mobile signaling controller and the companion
 * transport, which opens the WAN tier itself when it is the only route to the
 * Host (ADR-0170).
 */
export const DEFAULT_STUN_SERVERS: RTCIceServer[] = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun.cloudflare.com:3478" },
]
