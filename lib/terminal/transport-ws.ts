"use client"

/** LAN terminal session adapter backed by the durable terminal host. */

import { BaseTerminalSession, TerminalSessionError } from "./base-session"
import { unlessAborted } from "@/lib/utils/abort"
import {
  LanTerminalHostConnection,
  WanTerminalHostConnection,
  type TerminalHostConnection,
} from "./host-connection"
import {
  decodeTerminalJson,
  EMPTY_SESSION_ID,
  makeTerminalJsonFrame,
  makeTerminalFrame,
  splitTerminalStreamFrames,
  TerminalFrameKind,
  type TerminalErrorCode,
  type TerminalFrame,
} from "./protocol"
import {
  currentTerminalHostKey,
  recordHostCapabilities,
  recordProtocolFeatures,
} from "./host-capabilities"
import type { BoundTerminalRemoteTarget } from "./host-target"
import { toWebSocketBase } from "@/lib/network/ws-url"
import { hasWebCompanionTarget } from "@/lib/platform/web-companion"
import { isCapacitor } from "@/lib/tauri"
import {
  defaultCompanionEndpointResolver,
  type CompanionEndpoint,
  type CompanionEndpointResolver,
} from "@/lib/tauri/companion-endpoint"
import { companionErrorCode, issueSocketTicket } from "@/lib/tauri/companion-auth"

import type { IntegrationEvent, SessionInfo, SpawnRequest, TerminalReplayGap } from "./types"

/**
 * Re-exported so existing terminal consumers keep their import path. The
 * resolver itself moved to `lib/tauri/companion-endpoint.ts` when the remote
 * browser needed the same answer — a desktop driving a remote host keeps its
 * identity in the remote-host store, not the companion cache.
 */
export type { CompanionEndpoint, CompanionEndpointResolver } from "@/lib/tauri/companion-endpoint"

const defaultResolver = defaultCompanionEndpointResolver

let endpointResolver: CompanionEndpointResolver = defaultResolver

/** Capture the endpoint, never the host active after a network await finishes. */
function endpointHost(endpoint: CompanionEndpoint): NonNullable<SessionInfo["remoteHost"]> {
  const baseUrl = endpoint.baseUrl.replace(/\/+$/, "")
  return endpoint.remoteHost ? { ...endpoint.remoteHost } : { id: null, label: baseUrl }
}

interface TerminalDataChannelBinding {
  channel: RTCDataChannel
  clientId?: string
  remoteHost?: SessionInfo["remoteHost"]
  /** Reads a replacement channel from the same captured transport, never the active host. */
  getChannel?: () => RTCDataChannel | null
  /** Releases the retained remote transport when the session disposes. */
  release?: () => void
}

type TerminalDataChannelResolver = () => Promise<TerminalDataChannelBinding | null>

const defaultTerminalDataChannelResolver: TerminalDataChannelResolver = async () => {
  const [
    { getActiveRemoteTransport, getActiveRemoteEndpoint, retainRemoteTransport },
    transportModule,
  ] = await Promise.all([
    import("@/lib/tauri/transport-routing"),
    import("@/lib/tauri/transport-instance"),
  ])
  const activeRemote = getActiveRemoteTransport()
  const candidate = activeRemote ?? transportModule.transport
  const endpoint = getActiveRemoteEndpoint()
  const capable = candidate as {
    getTerminalDataChannel?: () => RTCDataChannel | null
    getTerminalClientId?: () => string | null
  }
  const channel = capable.getTerminalDataChannel?.() ?? null
  if (!channel) return null
  // Retain the active remote transport for the session lifetime so
  // switching hosts or disconnecting does not tear down this WAN channel early.
  const release = activeRemote ? retainRemoteTransport(activeRemote) : undefined
  return {
    channel,
    clientId: capable.getTerminalClientId?.() ?? undefined,
    remoteHost: endpoint ? endpointHost(endpoint) : undefined,
    getChannel: () => capable.getTerminalDataChannel?.() ?? null,
    release,
  }
}

let terminalDataChannelResolver = defaultTerminalDataChannelResolver
const wanConnections = new WeakMap<RTCDataChannel, WanTerminalHostConnection>()

export function getConfiguredCompanionEndpointResolver(): CompanionEndpointResolver {
  return endpointResolver
}

export function configureCompanionEndpointResolver(resolver: CompanionEndpointResolver): void {
  endpointResolver = resolver
}

export function __resetEndpointResolverForTesting(): void {
  endpointResolver = defaultResolver
}

export function __setTerminalDataChannelResolverForTesting(
  resolver?: () => RTCDataChannel | null | Promise<RTCDataChannel | null>
): void {
  terminalDataChannelResolver = resolver
    ? async () => {
        const channel = await resolver()
        return channel ? { channel } : null
      }
    : defaultTerminalDataChannelResolver
}

interface SocketTicket {
  ticket: string
  expiresAt: number
}

type SocketTicketIssuer = (endpoint: CompanionEndpoint) => Promise<SocketTicket>

const defaultTicketIssuer: SocketTicketIssuer = async (endpoint) => {
  try {
    return await issueSocketTicket(endpoint, "terminal")
  } catch (error) {
    const message = error instanceof Error ? error.message : "terminal socket ticket request failed"
    // Keep the refusal code in the message. `classifyTerminalHostError` reads
    // it to tell "the host's remote-terminal switch is off" (fixed in settings)
    // apart from "this device lacks the grant" (fixed by an owner) — two 403s
    // with opposite remedies that the human copy alone cannot separate.
    const code = companionErrorCode(error)
    throw new TerminalSessionError("unauthorized", code ? `${code}: ${message}` : message)
  }
}

let ticketIssuer: SocketTicketIssuer = defaultTicketIssuer
let webSocketFactory: (url: string) => WebSocket = (url) => new WebSocket(url)

export function __setSocketTicketIssuerForTesting(issuer?: SocketTicketIssuer): void {
  ticketIssuer = issuer ?? defaultTicketIssuer
}

export function __setWebSocketFactoryForTesting(
  factory: (url: string) => WebSocket | null = (url) => new WebSocket(url)
): void {
  webSocketFactory = (url) => {
    const socket = factory(url)
    if (!socket) throw new Error("test factory returned null")
    return socket
  }
}

export type TransportState = "connected" | "reconnecting" | "gone"
type TransportStateListener = (state: TransportState) => void

const BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000, 60_000]
const RECONNECT_BUDGET_MS = 5 * 60 * 1_000
const REQUEST_TIMEOUT_MS = 15_000
const encoder = new TextEncoder()

type PendingRequest = {
  resolve: (frame: TerminalFrame) => void
  reject: (error: Error) => void
  timeout: ReturnType<typeof setTimeout>
}

type RemoteConnectionFactory = () => Promise<TerminalHostConnection>

export class RemoteTerminalSession extends BaseTerminalSession {
  info: SessionInfo

  private connection: TerminalHostConnection
  private readonly req: SpawnRequest
  private readonly connectionFactory: RemoteConnectionFactory
  private sequence = BigInt(1)
  private lastOutputSequence = BigInt(0)
  private readonly pending = new Map<bigint, PendingRequest>()
  private readonly transportStateListeners = new Set<TransportStateListener>()
  private pendingWrites: Uint8Array[] = []
  private flushingPending = false
  private flushPromise: Promise<void> | null = null
  private intentionalClose = false
  private detaching = false
  private attachInFlight = false
  private reconnectStartedAt: number | null = null
  private backoffIndex = 0
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private ownedControllerId: string | null = null
  private takingControl = false
  private flowControlUnsupported = false
  private logicalProfileId?: string
  private onSessionDispose?: () => void
  private connectionUnsubscribers: Array<() => void> = []

  private constructor(
    req: SpawnRequest,
    connection: TerminalHostConnection,
    connectionFactory: RemoteConnectionFactory,
    options?: { logicalProfileId?: string; onSessionDispose?: () => void }
  ) {
    super()
    this.req = req
    this.connection = connection
    this.connectionFactory = connectionFactory
    this.logicalProfileId = options?.logicalProfileId
    this.onSessionDispose = options?.onSessionDispose
    this.info = {
      id: EMPTY_SESSION_ID,
      projectId: req.projectId ?? null,
      extensionId: req.extensionId ?? null,
      origin: "remote",
      shell: req.shell,
    }
    this.wireConnection(connection)
  }

  static async spawn(
    req: SpawnRequest,
    options?: { requestId?: string; logicalProfileId?: string }
  ): Promise<RemoteTerminalSession> {
    const endpoint = await endpointResolver()
    if (!endpoint) {
      throw new TerminalSessionError("unpaired", "terminal host is not paired")
    }
    const connectionFactory = () => openLanConnection(endpoint)
    const remoteHost = endpointHost(endpoint)
    const session = await RemoteTerminalSession.spawnWithConnection(req, connectionFactory, options)
    session.info = {
      ...session.info,
      remoteHost,
      ...(options?.logicalProfileId ? { profileId: options.logicalProfileId } : {}),
    }
    return session
  }

  static async spawnBound(
    req: SpawnRequest,
    target: BoundTerminalRemoteTarget,
    options?: { requestId?: string; logicalProfileId?: string }
  ): Promise<RemoteTerminalSession> {
    await target.assertCurrent()
    const endpoint = target.endpoint
    const connectionFactory = () => openLanConnection(endpoint)
    const session = await RemoteTerminalSession.spawnWithConnection(req, connectionFactory, options)
    session.info = {
      ...session.info,
      remoteHost: target.remoteHost,
      ...(options?.logicalProfileId ? { profileId: options.logicalProfileId } : {}),
    }
    return session
  }

  static async spawnWan(
    req: SpawnRequest,
    options?: { requestId?: string; logicalProfileId?: string }
  ): Promise<RemoteTerminalSession> {
    const target = await captureWanTarget()
    try {
      const session = await RemoteTerminalSession.spawnWithConnection(
        req,
        target.connectionFactory,
        {
          ...options,
          ...(target.release ? { onSessionDispose: target.release } : {}),
        }
      )
      session.info = {
        ...session.info,
        remoteHost: target.remoteHost,
        ...(options?.logicalProfileId ? { profileId: options.logicalProfileId } : {}),
      }
      return session
    } catch (error) {
      target.release?.()
      throw error
    }
  }

  static async spawnWanBound(
    req: SpawnRequest,
    target: BoundTerminalRemoteTarget,
    options?: { requestId?: string; logicalProfileId?: string }
  ): Promise<RemoteTerminalSession> {
    await target.assertCurrent()
    // Claim a session-scoped WAN binding that stays valid after
    // `spawnFromDock` releases the spawn target, and release it when this
    // session closes/detaches/exits.
    const claimed = target.claimWanReconnect?.() ?? null
    const initialChannel = claimed ? claimed.getChannel() : target.getWanChannel()
    if (!initialChannel) {
      claimed?.release()
      throw new TerminalSessionError("host_offline", "terminal WebRTC channel is unavailable")
    }
    let first = true
    const connectionFactory: RemoteConnectionFactory = () => {
      const channel = first
        ? initialChannel
        : claimed
          ? claimed.getChannel()
          : target.getWanChannel()
      first = false
      if (!channel) {
        return Promise.reject(
          new TerminalSessionError("host_offline", "terminal WebRTC channel is unavailable")
        )
      }
      return openBoundWanConnection({
        channel,
        clientId: claimed ? claimed.getClientId() : target.getWanClientId(),
        remoteHost: target.remoteHost,
      })
    }
    try {
      const session = await RemoteTerminalSession.spawnWithConnection(req, connectionFactory, {
        ...options,
        onSessionDispose: claimed ? () => claimed.release() : undefined,
      })
      session.info = {
        ...session.info,
        remoteHost: target.remoteHost,
        ...(options?.logicalProfileId ? { profileId: options.logicalProfileId } : {}),
      }
      return session
    } catch (error) {
      claimed?.release()
      throw error
    }
  }

  static async listLan(): Promise<SessionInfo[]> {
    const hostKey = currentTerminalHostKey()
    const endpoint = await endpointResolver()
    if (!endpoint) throw new TerminalSessionError("unpaired", "terminal host is not paired")
    const remoteHost = endpointHost(endpoint)
    const infos = await RemoteTerminalSession.listWithConnection(
      () => openLanConnection(endpoint),
      hostKey
    )
    return infos.map((info) => ({ ...info, remoteHost }))
  }

  static async listWan(): Promise<SessionInfo[]> {
    const hostKey = currentTerminalHostKey()
    const target = await captureWanTarget()
    try {
      const infos = await RemoteTerminalSession.listWithConnection(
        target.connectionFactory,
        hostKey
      )
      return infos.map((info) => ({ ...info, remoteHost: target.remoteHost }))
    } finally {
      target.release?.()
    }
  }

  static async reattachLan(sessionId: string, resumeAfter = 0): Promise<RemoteTerminalSession> {
    const endpoint = await endpointResolver()
    if (!endpoint) throw new TerminalSessionError("unpaired", "terminal host is not paired")
    const remoteHost = endpointHost(endpoint)
    const session = await RemoteTerminalSession.reattachWithConnection(sessionId, resumeAfter, () =>
      openLanConnection(endpoint)
    )
    session.info = { ...session.info, remoteHost }
    return session
  }

  static async reattachWan(sessionId: string, resumeAfter = 0): Promise<RemoteTerminalSession> {
    const target = await captureWanTarget()
    try {
      const session = await RemoteTerminalSession.reattachWithConnection(
        sessionId,
        resumeAfter,
        target.connectionFactory,
        target.release ? { onSessionDispose: target.release } : undefined
      )
      session.info = { ...session.info, remoteHost: target.remoteHost }
      return session
    } catch (error) {
      target.release?.()
      throw error
    }
  }

  private static async spawnWithConnection(
    req: SpawnRequest,
    connectionFactory: RemoteConnectionFactory,
    options?: { requestId?: string; logicalProfileId?: string; onSessionDispose?: () => void }
  ): Promise<RemoteTerminalSession> {
    const connection = await connectionFactory()
    const session = new RemoteTerminalSession(req, connection, connectionFactory, options)
    try {
      const response = await session.sendCommand(TerminalFrameKind.Spawn, EMPTY_SESSION_ID, {
        profileId: req.profileId ?? "default",
        ...(options?.requestId ? { requestId: options.requestId } : {}),
      })
      session.info = decodeTerminalJson<SessionInfo>(response)
      if (options?.logicalProfileId) {
        session.info = { ...session.info, profileId: options.logicalProfileId }
      }
      session.ownedControllerId = session.info.currentController ?? null
      session.dispatchControlState({
        role: "controller",
        controllerId: session.info.currentController ?? null,
      })
      return session
    } catch (error) {
      session.intentionalClose = true
      session.disposeConnectionListeners()
      await session.closeOwnedConnection()
      throw error
    }
  }

  /**
   * Ask the host to introduce itself, for callers that need its platform and
   * shells *before* there is anything to list or attach to.
   *
   * A bare hello: the payload is empty, so the host applies nothing (config,
   * PATH and profile mutations are refused for remote identities anyway) and
   * answers with the ack that carries its description.
   */
  static async describeHost(hostKey: string = currentTerminalHostKey()): Promise<void> {
    for (const connectionFactory of RemoteTerminalSession.connectionFactoryChain()) {
      try {
        await RemoteTerminalSession.describeHostWithConnection(connectionFactory, hostKey)
        return
      } catch {
        // Fall through to the next transport; the caller treats a fully failed
        // probe as "host unknown" and keeps its own fallback.
      }
    }
  }

  private static async describeHostWithConnection(
    connectionFactory: RemoteConnectionFactory,
    hostKey: string
  ): Promise<void> {
    const connection = await connectionFactory()
    const session = new RemoteTerminalSession(
      { shell: "", rows: 1, cols: 1 },
      connection,
      connectionFactory
    )
    try {
      const response = await session.sendCommand(TerminalFrameKind.Hello, EMPTY_SESSION_ID)
      const ack = decodeTerminalJson<{
        hostId?: string
        host?: unknown
        protocolFeatures?: unknown
      }>(response)
      // Stamped with the host the probe set out for: a switch while it was in
      // flight must not file this answer under the newly selected host.
      recordHostCapabilities(ack.host, hostKey, ack.hostId)
      // The hello ack is the only frame that carries the feature list (Rust
      // pins that), so this is the one place it can be learned. Reading it here
      // rather than at each call site means the probe the spawn path already
      // runs doubles as the protocol negotiation `protocol.rs` requires.
      recordProtocolFeatures(ack.protocolFeatures, hostKey, ack.hostId)
    } finally {
      session.intentionalClose = true
      session.disposeConnectionListeners()
      await session.closeOwnedConnection()
    }
  }

  /**
   * The connection factories for the current shell, in the same priority order
   * `selectTerminalTransportChain()` gives the spawn path — so a probe reaches
   * the host over whichever leg is actually up.
   */
  private static connectionFactoryChain(): RemoteConnectionFactory[] {
    return [
      async () => {
        const endpoint = await endpointResolver()
        if (!endpoint) throw new TerminalSessionError("unpaired", "terminal host is not paired")
        return openLanConnection(endpoint)
      },
      openWanConnection,
    ]
  }

  private static async listWithConnection(
    connectionFactory: RemoteConnectionFactory,
    hostKey: string
  ): Promise<SessionInfo[]> {
    const connection = await connectionFactory()
    const session = new RemoteTerminalSession(
      { shell: "", rows: 1, cols: 1 },
      connection,
      connectionFactory
    )
    try {
      const response = await session.sendCommand(TerminalFrameKind.List, EMPTY_SESSION_ID)
      const snapshot = decodeTerminalJson<{
        hostId?: string
        sessions: SessionInfo[]
        host?: unknown
      }>(response)
      // The snapshot describes the host it snapshots. Recording it here is what
      // makes the reattach-at-mount path double as the capability probe, so the
      // dock's first spawn already knows which shell the host has.
      recordHostCapabilities(snapshot.host, hostKey, snapshot.hostId)
      return snapshot.sessions
    } finally {
      session.intentionalClose = true
      session.disposeConnectionListeners()
      await session.closeOwnedConnection()
    }
  }

  private static async reattachWithConnection(
    sessionId: string,
    resumeAfter: number,
    connectionFactory: RemoteConnectionFactory,
    options?: { onSessionDispose?: () => void }
  ): Promise<RemoteTerminalSession> {
    const connection = await connectionFactory()
    const session = new RemoteTerminalSession(
      { shell: "", rows: 1, cols: 1 },
      connection,
      connectionFactory,
      options
    )
    try {
      const response = await session.sendCommand(TerminalFrameKind.Attach, sessionId, {
        resumeAfter: Math.max(0, Math.floor(resumeAfter)),
      })
      session.info = decodeTerminalJson<SessionInfo>(response)
      session.ownedControllerId =
        session.info.currentController === connection.clientId
          ? (session.info.currentController ?? null)
          : null
      session.dispatchControlState({
        role: session.ownedControllerId ? "controller" : "viewer",
        controllerId: session.info.currentController ?? null,
      })
      return session
    } catch (error) {
      session.intentionalClose = true
      session.disposeConnectionListeners()
      await session.closeOwnedConnection()
      throw error
    }
  }

  onTransportState(listener: TransportStateListener): () => void {
    this.transportStateListeners.add(listener)
    return () => this.transportStateListeners.delete(listener)
  }

  override get supportsFlowControl(): boolean {
    return !this.flowControlUnsupported
  }

  /**
   * B05: forward renderer backpressure watermarks over the terminal wire
   * (`FrameKind::FlowControl`), latching off if an older host refuses it.
   */
  override async setFlowControl(paused: boolean): Promise<boolean> {
    if (this.flowControlUnsupported || this.isExited || this.connection.state !== "connected") {
      return false
    }
    try {
      await this.sendCommand(TerminalFrameKind.FlowControl, this.info.id, { paused })
      return true
    } catch (error) {
      if (
        error instanceof TerminalSessionError &&
        (error.code === "invalid_request" || error.code === "permission_denied")
      ) {
        this.flowControlUnsupported = true
      }
      return false
    }
  }

  async write(data: Uint8Array | string): Promise<void> {
    const bytes = typeof data === "string" ? encoder.encode(data) : data
    // C05: during reconnect (including the Attach RTT) or while queued offline
    // writes exist, enqueue strictly behind `pendingWrites` to preserve FIFO.
    if (
      this.connection.state !== "connected" ||
      this.reconnectStartedAt !== null ||
      this.attachInFlight ||
      this.flushingPending ||
      this.pendingWrites.length > 0
    ) {
      if (this.isExited) {
        throw new TerminalSessionError("session_not_found", "terminal session has exited")
      }
      if (this.pendingWrites.length >= 256) {
        // B04: surface queue exhaustion instead of silently dropping writes.
        throw new TerminalSessionError("resource_limit", "offline terminal input queue is full")
      }
      this.pendingWrites.push(bytes)
      if (
        this.connection.state === "connected" &&
        this.reconnectStartedAt === null &&
        !this.attachInFlight &&
        !this.flushingPending
      ) {
        void this.flushPendingWrites()
      }
      return
    }
    await this.sendStdinBytes(bytes, false)
  }

  /**
   * B04 / A10: await Host Ack for every chunk so programmatic callers detect
   * rejected or partial writes instead of assuming delivery.
   */
  override async writeConfirmed(data: Uint8Array | string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    const bytes = typeof data === "string" ? encoder.encode(data) : data
    if (this.isExited) {
      throw new TerminalSessionError("session_not_found", "terminal session has exited")
    }
    // C05: never flush or send confirmed stdin while reconnect / Attach RTT is still in flight.
    if (
      this.connection.state !== "connected" ||
      this.reconnectStartedAt !== null ||
      this.attachInFlight
    ) {
      throw new TerminalSessionError("host_offline", "terminal connection is not open")
    }
    if (this.flushingPending || this.pendingWrites.length > 0) {
      await unlessAborted(this.flushPendingWrites(), signal)
      signal?.throwIfAborted()
      if (this.pendingWrites.length > 0) {
        throw new TerminalSessionError("host_offline", "pending terminal writes failed to flush")
      }
    }
    await this.sendStdinBytes(bytes, true)
  }

  private async sendStdinBytes(bytes: Uint8Array, awaitAck: boolean): Promise<void> {
    // B04: split into <=64 KiB chunks with a DISTINCT sequence per frame so
    // Host Ack/Error unambiguously identifies each chunk.
    const chunks = splitTerminalStreamFrames(
      TerminalFrameKind.Stdin,
      this.info.id,
      BigInt(0),
      bytes
    )
    for (const chunk of chunks) {
      const sequence = this.nextSequence()
      const frame: TerminalFrame = { ...chunk, sequence }
      if (awaitAck) {
        await this.sendRawCommand(frame)
      } else {
        await this.connection.send(frame)
      }
    }
  }

  async resize(rows: number, cols: number): Promise<void> {
    await this.sendCommand(TerminalFrameKind.Resize, this.info.id, {
      rows: Math.max(1, Math.floor(rows)),
      cols: Math.max(1, Math.floor(cols)),
    })
  }

  async detach(): Promise<void> {
    if (this.intentionalClose) return
    // If disconnected or mid-reconnect (including Attach RTT / flush),
    // stop reconnect cleanly and drop offline queued writes so an in-flight
    // reconnect can never re-attach or race with Detach.
    if (
      this.connection.state !== "connected" ||
      this.reconnectStartedAt !== null ||
      this.attachInFlight
    ) {
      // On shared WAN during an in-flight Attach RTT, keep listeners until
      // `attemptReconnect` receives SessionSnapshot and sends a compensating
      // Detach (or fails/times out), avoiding a host-side orphan attachment.
      const deferWanCleanup = this.attachInFlight && this.connection.transport === "wan"
      this.intentionalClose = true
      this.cancelReconnect()
      this.pendingWrites = []
      if (!deferWanCleanup) {
        this.rejectPending(new TerminalSessionError("host_offline", "terminal session detached"))
        this.disposeConnectionListeners()
        await this.closeOwnedConnection().catch(() => undefined)
        this.disposeSessionBinding()
      }
      return
    }
    // C10: pause reconnect while detaching, but only commit intentionalClose
    // and dispose listeners AFTER Detach succeeds — if Detach fails, the UI
    // tab remains live and a retry actually sends Detach again.
    this.detaching = true
    this.cancelReconnect()
    try {
      await this.sendCommand(TerminalFrameKind.Detach, this.info.id)
      this.intentionalClose = true
      this.pendingWrites = []
      this.disposeConnectionListeners()
      await this.closeOwnedConnection()
      this.disposeSessionBinding()
    } catch (error) {
      // C10: clear `this.detaching` BEFORE scheduling reconnect when the socket
      // dropped mid-Detach so `scheduleReconnect` is not short-circuited.
      this.detaching = false
      if (this.isConnectionClosed() && !this.isExited) {
        this.scheduleReconnect()
      }
      throw error
    } finally {
      this.detaching = false
    }
  }

  async takeControl(): Promise<void> {
    this.takingControl = true
    try {
      await this.sendCommand(TerminalFrameKind.TakeControl, this.info.id)
    } finally {
      this.takingControl = false
    }
  }

  async releaseControl(): Promise<void> {
    await this.sendCommand(TerminalFrameKind.ReleaseControl, this.info.id)
    this.ownedControllerId = null
    this.dispatchControlState({ role: "viewer", controllerId: null, reason: "released" })
  }

  /**
   * Read this session's SSH tunnels, or change one and read them back.
   *
   * Frames 24/25 have been implemented host-side since forwarding shipped, and
   * `TerminalHost::forward_status` deliberately admits *any* attached
   * connection, local or remote — only `set_forward_enabled` is local-identity
   * only (ADR-0082, forwarding amendment). Nothing in TypeScript ever sent
   * them, so `lib/terminal/ssh-forward-control.ts` called the Tauri-only RPCs
   * from every shell and a paired phone got `command_transport_forbidden` every
   * two seconds instead of the read the host was willing to answer.
   *
   * The reply is the post-change truth for both payloads, which is why a toggle
   * returns a snapshot rather than an ack: binding a socket happens on its own
   * schedule and can fail.
   */
  async sshForwardControl(
    payload: { kind: "status" } | { kind: "setEnabled"; forwardId: string; enabled: boolean }
  ): Promise<unknown> {
    const response = await this.sendCommand(
      TerminalFrameKind.SshForwardControl,
      this.info.id,
      payload
    )
    return decodeTerminalJson<{ forwards?: unknown }>(response).forwards
  }

  async kill(): Promise<void> {
    if (this.isExited) return
    await this.sendCommand(TerminalFrameKind.Kill, this.info.id)
    this.intentionalClose = true
    this.cancelReconnect()
    this.disposeConnectionListeners()
    await this.closeOwnedConnection()
    this.disposeSessionBinding()
    this.handleExit(null, false)
  }

  private wireConnection(connection: TerminalHostConnection): void {
    this.connectionUnsubscribers.push(
      connection.onFrame((frame) => this.onFrame(frame)),
      connection.onState((state) => {
        if (state === "closed" && !this.intentionalClose && !this.isExited) {
          this.rejectPending(new TerminalSessionError("host_offline", "terminal connection closed"))
          this.scheduleReconnect()
        }
      })
    )
  }

  protected override mergeSessionSnapshot(next: SessionInfo): SessionInfo {
    // Preserve client-side endpoint attribution and logical profile id
    // when unsolicited Host snapshots omit or rewrite them.
    return {
      ...next,
      ...(next.remoteHost === undefined && this.info.remoteHost !== undefined
        ? { remoteHost: this.info.remoteHost }
        : {}),
      ...(this.logicalProfileId ? { profileId: this.logicalProfileId } : {}),
    }
  }

  private onFrame(frame: TerminalFrame): void {
    const pending = this.pending.get(frame.sequence)
    if (pending && isResponse(frame.kind)) {
      this.pending.delete(frame.sequence)
      clearTimeout(pending.timeout)
      if (frame.kind === TerminalFrameKind.Error) {
        const error = decodeTerminalJson<{ code: TerminalErrorCode; message: string }>(frame)
        pending.reject(new TerminalSessionError(error.code, error.message))
      } else {
        pending.resolve(frame)
      }
      return
    }
    // B01: filter by sessionId BEFORE advancing `lastOutputSequence` so
    // sibling tabs sharing one multiplexed WAN connection cannot cross-pollute
    // each other's replay cursor.
    if (frame.sessionId !== this.info.id) return

    if (isStreamEvent(frame.kind)) {
      // C03: drop duplicate or out-of-order stream frames whose sequence has
      // already been processed on this session.
      if (frame.sequence > BigInt(0) && frame.sequence <= this.lastOutputSequence) {
        return
      }
      if (frame.sequence > this.lastOutputSequence) {
        this.lastOutputSequence = frame.sequence
      }
    }

    switch (frame.kind) {
      case TerminalFrameKind.Stdout:
        this.dispatchData(frame.payload)
        break
      case TerminalFrameKind.Integration:
        this.dispatchIntegration(decodeTerminalJson<IntegrationEvent>(frame))
        break
      case TerminalFrameKind.Exit: {
        const { code } = decodeTerminalJson<{ code: number | null }>(frame)
        this.intentionalClose = true
        this.cancelReconnect()
        this.handleExit(code)
        this.disposeConnectionListeners()
        void this.closeOwnedConnection()
        this.disposeSessionBinding()
        break
      }
      case TerminalFrameKind.ControllerChanged: {
        const { controller } = decodeTerminalJson<{ controller: string | null }>(frame)
        if (controller === this.connection.clientId || (controller && this.takingControl)) {
          this.ownedControllerId = controller
        } else if (controller !== this.ownedControllerId) {
          this.ownedControllerId = null
        }
        this.dispatchControlState({
          role:
            controller !== null && controller === this.ownedControllerId ? "controller" : "viewer",
          controllerId: controller,
          reason: controller === null ? "released" : "takeover",
        })
        break
      }
      case TerminalFrameKind.ReplayGap:
        this.dispatchReplayGap(decodeTerminalJson<TerminalReplayGap>(frame))
        break
      case TerminalFrameKind.SessionSnapshot:
        // Sequence 0 is the host's unsolicited roster / lease refresh
        // (ADR-0133); replies to our own requests carry the request's
        // sequence and are settled by `sendCommand`.
        if (frame.sequence === BigInt(0)) {
          this.applySessionSnapshot(decodeTerminalJson<SessionInfo>(frame))
        }
        break
      case TerminalFrameKind.Error: {
        const error = decodeTerminalJson<{ code: TerminalErrorCode; message: string }>(frame)
        if (error.code === "replay_gap") return
        console.warn(`remote-terminal(${this.info.id}): ${error.code}: ${error.message}`)
        break
      }
      default:
        break
    }
  }

  private async sendCommand(
    kind: TerminalFrameKind,
    sessionId: string,
    value?: unknown
  ): Promise<TerminalFrame> {
    const sequence = this.nextSequence()
    const frame =
      value === undefined
        ? makeTerminalFrame(kind, { sessionId, sequence })
        : makeTerminalJsonFrame(kind, value, { sessionId, sequence })
    return this.sendRawCommand(frame)
  }

  private async sendRawCommand(frame: TerminalFrame): Promise<TerminalFrame> {
    if (this.connection.state !== "connected") {
      throw new TerminalSessionError("host_offline", "terminal connection is not open")
    }
    const { sequence } = frame
    const response = new Promise<TerminalFrame>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(sequence)
        reject(new TerminalSessionError("host_offline", "terminal host request timed out"))
      }, REQUEST_TIMEOUT_MS)
      this.pending.set(sequence, { resolve, reject, timeout })
    })
    try {
      await this.connection.send(frame)
    } catch (error) {
      const request = this.pending.get(sequence)
      if (request) {
        clearTimeout(request.timeout)
        this.pending.delete(sequence)
        request.reject(error instanceof Error ? error : new Error(String(error)))
      }
    }
    return response
  }

  private nextSequence(): bigint {
    if (this.connection.nextSequence) return this.connection.nextSequence()
    const current = this.sequence
    this.sequence += BigInt(1)
    return current
  }

  private rejectPending(error: Error): void {
    for (const request of this.pending.values()) {
      clearTimeout(request.timeout)
      request.reject(error)
    }
    this.pending.clear()
  }

  private scheduleReconnect(): void {
    if (this.intentionalClose || this.detaching || this.isExited || this.reconnectTimer) return
    if (this.reconnectStartedAt === null) {
      this.reconnectStartedAt = Date.now()
      this.backoffIndex = 0
      this.emitTransportState("reconnecting")
    }
    if (Date.now() - this.reconnectStartedAt >= RECONNECT_BUDGET_MS) {
      this.emitTransportState("gone")
      this.disposeSessionBinding()
      this.handleExit(null, false)
      return
    }
    const delay = BACKOFF_MS[Math.min(this.backoffIndex, BACKOFF_MS.length - 1)]!
    this.backoffIndex += 1
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      void this.attemptReconnect()
    }, delay)
  }

  private async attemptReconnect(): Promise<void> {
    // Abort if detach/exit happened before reconnect started.
    if (this.intentionalClose || this.detaching || this.isExited) return
    try {
      const connection = await this.connectionFactory()
      // Re-check after awaiting connectionFactory — a concurrent detach()
      // or exit must not let a late reconnect attach and flush queued input.
      if (this.intentionalClose || this.detaching || this.isExited) {
        if (connection.transport !== "wan") await connection.close().catch(() => undefined)
        return
      }
      this.disposeConnectionListeners()
      this.connection = connection
      this.wireConnection(connection)
      this.attachInFlight = true
      let response: TerminalFrame
      try {
        response = await this.sendCommand(TerminalFrameKind.Attach, this.info.id, {
          resumeAfter: Number(this.lastOutputSequence),
        })
      } finally {
        this.attachInFlight = false
      }
      if (this.intentionalClose || this.detaching || this.isExited) {
        try {
          await this.sendCommand(TerminalFrameKind.Detach, this.info.id)
        } catch {
          /* best effort */
        }
        this.disposeConnectionListeners()
        await this.closeOwnedConnection().catch(() => undefined)
        this.disposeSessionBinding()
        return
      }
      // Preserve both remoteHost and logicalProfileId across reconnects.
      this.info = this.mergeSessionSnapshot(decodeTerminalJson<SessionInfo>(response))
      this.backoffIndex = 0
      // C05 + A14: start draining queued writes BEFORE clearing
      // `reconnectStartedAt` so `flushingPending` is already true (preserving
      // FIFO for `write()` and letting `writeConfirmed()` await the flush), and
      // re-check `intentionalClose`/`detaching` before advertising "connected".
      const flush = this.flushPendingWrites()
      this.reconnectStartedAt = null
      await flush
      if (this.intentionalClose || this.detaching || this.isExited) {
        if (this.intentionalClose) {
          this.disposeConnectionListeners()
          await this.closeOwnedConnection().catch(() => undefined)
          this.disposeSessionBinding()
        }
        return
      }
      this.emitTransportState("connected")
    } catch {
      if (this.intentionalClose || this.isExited) {
        this.disposeConnectionListeners()
        this.disposeSessionBinding()
        return
      }
      if (!this.detaching) {
        this.scheduleReconnect()
      }
    }
  }

  private cancelReconnect(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    this.reconnectStartedAt = null
    this.backoffIndex = 0
  }

  private flushPendingWrites(): Promise<void> {
    // C05: return the in-flight flush promise so `writeConfirmed` genuinely waits
    // for queued offline writes to drain instead of returning immediately.
    if (this.flushPromise) return this.flushPromise
    this.flushingPending = true
    const run = (async () => {
      try {
        // C05: pop each queued chunk only AFTER sending succeeds so a mid-flush
        // transport error preserves the remaining tail for the next reconnect.
        while (this.pendingWrites.length > 0) {
          if (
            this.intentionalClose ||
            this.detaching ||
            this.isExited ||
            this.connection.state !== "connected"
          ) {
            break
          }
          const bytes = this.pendingWrites[0]!
          await this.sendStdinBytes(bytes, false)
          this.pendingWrites.shift()
        }
      } finally {
        this.flushingPending = false
        this.flushPromise = null
      }
    })()
    this.flushPromise = run
    return run
  }

  private isConnectionClosed(): boolean {
    return this.connection.state === "closed"
  }

  private disposeSessionBinding(): void {
    const release = this.onSessionDispose
    this.onSessionDispose = undefined
    release?.()
  }

  private emitTransportState(state: TransportState): void {
    for (const listener of this.transportStateListeners) listener(state)
  }

  private async closeOwnedConnection(): Promise<void> {
    // WAN is one multiplexed channel shared by every visible terminal tab.
    // Detaching one session must not disconnect its sibling attachments.
    if (this.connection.transport !== "wan") await this.connection.close()
  }

  private disposeConnectionListeners(): void {
    const unsubscribers = this.connectionUnsubscribers
    this.connectionUnsubscribers = []
    for (const unsubscribe of unsubscribers) unsubscribe()
  }
}

async function openLanConnection(endpoint: CompanionEndpoint): Promise<TerminalHostConnection> {
  const ticket = await ticketIssuer(endpoint)
  if (ticket.expiresAt <= Date.now()) {
    throw new TerminalSessionError("unauthorized", "terminal socket ticket expired")
  }
  const url = new URL("/ws/terminal", toWebSocketBase(endpoint.baseUrl))
  url.searchParams.set("ticket", ticket.ticket)
  const connection = new LanTerminalHostConnection(
    url.toString(),
    webSocketFactory,
    endpoint.deviceId ? `companion:${endpoint.deviceId}` : undefined
  )
  await connection.open()
  return connection
}

async function captureWanTarget(): Promise<{
  remoteHost: SessionInfo["remoteHost"]
  connectionFactory: RemoteConnectionFactory
  release?: () => void
}> {
  const binding = await terminalDataChannelResolver()
  if (!binding) {
    throw new TerminalSessionError("host_offline", "terminal WebRTC channel is unavailable")
  }
  let first = true
  return {
    remoteHost: binding.remoteHost,
    release: binding.release,
    connectionFactory: () => {
      const channel = first || !binding.getChannel ? binding.channel : binding.getChannel()
      first = false
      if (!channel) {
        return Promise.reject(
          new TerminalSessionError("host_offline", "terminal WebRTC channel is unavailable")
        )
      }
      return openBoundWanConnection({ ...binding, channel })
    },
  }
}

async function openWanConnection(): Promise<TerminalHostConnection> {
  const target = await captureWanTarget()
  try {
    return await target.connectionFactory()
  } finally {
    target.release?.()
  }
}

async function openBoundWanConnection(
  binding: TerminalDataChannelBinding
): Promise<TerminalHostConnection> {
  let connection = wanConnections.get(binding.channel)
  if (!connection) {
    connection = new WanTerminalHostConnection(binding.channel, binding.clientId)
    wanConnections.set(binding.channel, connection)
  }
  await connection.open()
  return connection
}

function isResponse(kind: TerminalFrameKind): boolean {
  return (
    kind === TerminalFrameKind.Ack ||
    kind === TerminalFrameKind.HostSnapshot ||
    kind === TerminalFrameKind.SessionSnapshot ||
    kind === TerminalFrameKind.SshForwardSnapshot ||
    kind === TerminalFrameKind.Error
  )
}

function isStreamEvent(kind: TerminalFrameKind): boolean {
  return (
    kind === TerminalFrameKind.Stdout ||
    kind === TerminalFrameKind.Integration ||
    kind === TerminalFrameKind.Exit
  )
}

export function pickRemoteSpawn(): typeof RemoteTerminalSession.spawn | null {
  if (!isCapacitor() && !hasWebCompanionTarget()) return null
  return RemoteTerminalSession.spawn.bind(RemoteTerminalSession)
}
