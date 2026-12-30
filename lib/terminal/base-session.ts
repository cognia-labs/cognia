"use client"

/**
 * Shared listener / exit-state plumbing for every terminal transport.
 *
 * Before Wave 2 the listener fan-out + exit bookkeeping lived inline in
 * both `lib/terminal/session.ts` (Tauri Channel) and
 * `lib/terminal/transport-ws.ts` (LAN WebSocket). The two copies were
 * ~80 LOC of byte-for-byte duplication. Adding `transport-webrtc.ts`
 * would have made it three. This base class collapses them into one
 * surface so each transport only owns its connection lifecycle and the
 * adapter that converts wire frames to typed `dispatch*` calls.
 *
 * Subclass contract:
 *   * Implement `write`, `resize`, `kill` against the transport.
 *   * Call `dispatchData(bytes)` / `dispatchIntegration(event)` from
 *     the wire-decode loop.
 *   * Call `handleExit(code)` exactly once when the underlying
 *     connection closes (clean exit or transport failure).
 */

import { loggers } from "@cognia/logging"
import type { TerminalErrorCode } from "./protocol"

const terminalLog = loggers.shell.child("terminal")
import type {
  IntegrationEvent,
  SessionInfo,
  TerminalControlState,
  TerminalParticipant,
  TerminalReplayGap,
} from "./types"

export type DataListener = (bytes: Uint8Array) => void
export type IntegrationListener = (event: IntegrationEvent) => void
export type ExitListener = (code: number | null) => void
export type ControlStateListener = (state: TerminalControlState) => void
export type ReplayGapListener = (gap: TerminalReplayGap) => void
/** Fired after `info` was refreshed from a host snapshot (roster / lease moved). */
export type InfoListener = (info: SessionInfo) => void

export class TerminalSessionError extends Error {
  constructor(
    readonly code: TerminalErrorCode,
    message: string
  ) {
    super(message)
    this.name = "TerminalSessionError"
  }
}

/**
 * Abstract base for every `*TerminalSession` class.
 *
 * Subclasses must expose `info`, implement the three transport
 * primitives, and drive the protected `dispatch*` / `handleExit`
 * helpers from their own decoders.
 */
export abstract class BaseTerminalSession {
  abstract readonly info: SessionInfo

  protected readonly dataListeners = new Set<DataListener>()
  private readonly dataTaps = new Set<DataListener>()
  protected readonly integrationListeners = new Set<IntegrationListener>()
  protected readonly exitListeners = new Set<ExitListener>()
  protected readonly controlStateListeners = new Set<ControlStateListener>()
  protected readonly replayGapListeners = new Set<ReplayGapListener>()
  protected readonly infoListeners = new Set<InfoListener>()
  protected exited = false
  private confirmedProcessExit = false
  private seenPromptStart = false
  private inCommand = false
  protected exitCode: number | null = null
  protected controlState: TerminalControlState = {
    role: "controller",
    controllerId: null,
  }

  // Early-data buffer: bytes that arrive while there is NO data listener are
  // held here and replayed to the next subscriber instead of being dropped.
  // This is what makes a reattached session (webview reload) repaint — Rust
  // replays the retained scrollback the instant the Channel is wired, long
  // before the dock mounts the xterm and calls `onData`. It also restores the
  // last screen when switching back to a background tab (the dock only mounts
  // the active tab's instance). Bounded so a chatty unwatched shell can't grow
  // it without limit — the oldest chunks are dropped, which is harmless since
  // a fresh xterm only renders the latest screen anyway.
  private pendingData: Uint8Array[] = []
  private pendingBytes = 0
  private replayData: Uint8Array[] = []
  private replayBytes = 0
  private recentData: Uint8Array[] = []
  private recentBytes = 0
  private pendingReplayGap: TerminalReplayGap | null = null
  private static readonly MAX_PENDING_BYTES = 1024 * 1024
  private static readonly MAX_RECENT_BYTES = 256 * 1024

  /** Stable session id from the info block. */
  get id(): string {
    return this.info.id
  }

  /**
   * Whether this session can be found and reattached after {@link detach}.
   *
   * True for host-owned processes (the durable host lists them). A session
   * that answers `false` closes on detach, and the dock does not offer
   * "detach" as a way of closing it.
   */
  get reattachable(): boolean {
    return true
  }

  /** True once an `exit` event has been observed. */
  /** Transport loss alone cannot prove that the Host process stopped. */
  get processExitConfirmed(): boolean {
    return this.confirmedProcessExit
  }

  get isExited(): boolean {
    return this.exited
  }

  /** True once the shell has emitted at least one OSC 633 `prompt_start`. */
  get hasSeenPromptStart(): boolean {
    return this.seenPromptStart
  }

  /** True when the shell is currently idle at a prompt (after `prompt_start`, not mid-command). */
  get isAtPrompt(): boolean {
    return this.seenPromptStart && !this.inCommand
  }

  /** Exit code, or `null` if the process was killed by signal / not yet exited. */
  get lastExitCode(): number | null {
    return this.exitCode
  }

  /** Recent terminal output retained for context-aware features such as AI Shell. */
  getLastOutput(): string {
    if (this.recentData.length === 0) return ""
    const bytes = new Uint8Array(this.recentBytes)
    let offset = 0
    for (const chunk of this.recentData) {
      bytes.set(chunk, offset)
      offset += chunk.length
    }
    return new TextDecoder().decode(bytes)
  }

  private readonly listenerErrorRate = new Map<string, { lastAt: number; suppressed: number }>()

  /**
   * Rate-limited structured warning for throwing terminal listeners so a
   * faulty data/integration listener cannot flood logs on every PTY chunk.
   */
  protected logListenerError(kind: string, err: unknown): void {
    const now = Date.now()
    const state = this.listenerErrorRate.get(kind)
    if (state && now - state.lastAt < 1000) {
      state.suppressed += 1
      return
    }
    const suppressed = state?.suppressed ?? 0
    this.listenerErrorRate.set(kind, { lastAt: now, suppressed: 0 })
    terminalLog.warn(`Terminal ${kind} threw.`, {
      terminalId: this.info.id,
      error: err instanceof Error ? err.message : String(err),
      ...(suppressed > 0 ? { suppressedCount: suppressed } : {}),
    })
  }

  // ── Subscriber API ────────────────────────────────────────────────

  onData(listener: DataListener): () => void {
    const wasEmpty = this.dataListeners.size === 0
    this.dataListeners.add(listener)
    // B02: when mounting the first renderer (initial mount or remount after a
    // tab switch), replay the bounded screen history so switching tabs never
    // wipes already-displayed output or background chunks. A second concurrent
    // subscriber while a renderer is already attached gets live chunks only.
    if (wasEmpty) {
      const toReplay =
        this.replayData.length > 0 ? this.replayData.slice() : this.pendingData.slice()
      this.pendingData = []
      this.pendingBytes = 0
      for (const chunk of toReplay) {
        try {
          listener(chunk)
        } catch (err) {
          this.logListenerError("data listener (replay)", err)
        }
      }
    }
    return () => {
      this.dataListeners.delete(listener)
    }
  }

  /**
   * Observe output without becoming a data subscriber.
   *
   * `onData` is the renderer's subscription: the first subscriber drains the
   * early-data buffer, and while one is attached nothing is buffered for the
   * xterm that mounts later. A caller that only needs to *read* what a command
   * printed (`awaitCommandEnd`) must not take either away from the dock, so a
   * tap sees every chunk from now on, gets no replay, and leaves buffering
   * exactly as it was.
   */
  tapData(listener: DataListener): () => void {
    this.dataTaps.add(listener)
    return () => {
      this.dataTaps.delete(listener)
    }
  }

  onIntegration(listener: IntegrationListener): () => void {
    this.integrationListeners.add(listener)
    return () => {
      this.integrationListeners.delete(listener)
    }
  }

  onExit(listener: ExitListener): () => void {
    // Late subscriber after exit — fire on next microtask so the
    // caller can `await` without missing the event.
    if (this.exited) {
      queueMicrotask(() => listener(this.exitCode))
      return () => undefined
    }
    this.exitListeners.add(listener)
    return () => {
      this.exitListeners.delete(listener)
    }
  }

  onControlState(listener: ControlStateListener): () => void {
    this.controlStateListeners.add(listener)
    queueMicrotask(() => {
      if (this.controlStateListeners.has(listener)) listener(this.controlState)
    })
    return () => {
      this.controlStateListeners.delete(listener)
    }
  }

  onReplayGap(listener: ReplayGapListener): () => void {
    this.replayGapListeners.add(listener)
    // B03: deliver a replay gap that arrived before the terminal mounted.
    if (this.pendingReplayGap) {
      const gap = this.pendingReplayGap
      this.pendingReplayGap = null
      try {
        listener(gap)
      } catch (err) {
        this.logListenerError("replay-gap listener (replay)", err)
      }
    }
    return () => {
      this.replayGapListeners.delete(listener)
    }
  }

  /**
   * Subscribe to `info` refreshes. The host re-sends the session snapshot
   * whenever the participant roster or the controller lease changes
   * (ADR-0133); `info` is updated in place BEFORE listeners run, so a
   * listener may read `session.info.participants` directly.
   */
  onInfo(listener: InfoListener): () => void {
    this.infoListeners.add(listener)
    return () => {
      this.infoListeners.delete(listener)
    }
  }

  /** The host's roster for this session; `[]` when the host predates it. */
  get participants(): readonly TerminalParticipant[] {
    return this.info.participants ?? []
  }

  // ── Transport surface ────────────────────────────────────────────
  abstract write(data: Uint8Array | string): Promise<void>

  /**
   * Write input and await host-level acceptance when the transport supports
   * explicit ACKs (B04 / A10). Local IPC already awaits the host; remote
   * transports override this to wait for per-chunk Host Ack/Error frames.
   */
  async writeConfirmed(data: Uint8Array | string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    return this.write(data)
  }
  abstract resize(rows: number, cols: number): Promise<void>
  /** Stop viewing this session without terminating its process. */
  abstract detach(): Promise<void>
  /** Acquire the single controller lease after user confirmation. */
  abstract takeControl(): Promise<void>
  /** Voluntarily become read-only while keeping the attachment alive. */
  abstract releaseControl(): Promise<void>
  abstract kill(): Promise<void>

  /**
   * Ask the producer to stop (or resume) sending output.
   *
   * Concrete no-op by default, and deliberately so: transports without
   * end-to-end flow control (LAN/WAN WebSocket, WebRTC, SSH) degrade to
   * renderer-side buffering only — `TerminalBackpressure` still coalesces and
   * holds the output, it simply cannot stop it at the source. The UI says which
   * of the two is happening (`terminal.sessionState.outputThrottled` vs
   * `outputThrottledBuffered`) rather than pretending they are the same.
   *
   * @returns `true` when the transport actually applied the request.
   */
  setFlowControl(_paused: boolean): Promise<boolean> {
    return Promise.resolve(false)
  }

  /** True when {@link setFlowControl} reaches the producer rather than no-opping. */
  get supportsFlowControl(): boolean {
    return false
  }

  // ── Fan-out helpers for subclasses ───────────────────────────────

  protected dispatchData(bytes: Uint8Array): void {
    this.bufferReplayData(bytes)
    this.bufferRecentData(bytes)
    for (const tap of this.dataTaps) {
      try {
        tap(bytes)
      } catch (err) {
        this.logListenerError("data tap", err)
      }
    }
    if (this.dataListeners.size === 0) {
      this.bufferPendingData(bytes)
      return
    }
    for (const listener of this.dataListeners) {
      try {
        listener(bytes)
      } catch (err) {
        this.logListenerError("data listener", err)
      }
    }
  }

  private bufferReplayData(bytes: Uint8Array): void {
    if (bytes.length === 0) return
    const retained = bytes.slice()
    this.replayData.push(retained)
    this.replayBytes += retained.length
    while (this.replayBytes > BaseTerminalSession.MAX_PENDING_BYTES && this.replayData.length > 1) {
      const dropped = this.replayData.shift()
      if (dropped) this.replayBytes -= dropped.length
    }
  }

  private bufferRecentData(bytes: Uint8Array): void {
    if (bytes.length === 0) return
    const retained = bytes.slice()
    this.recentData.push(retained)
    this.recentBytes += retained.length
    while (this.recentBytes > BaseTerminalSession.MAX_RECENT_BYTES && this.recentData.length > 1) {
      const dropped = this.recentData.shift()
      if (dropped) this.recentBytes -= dropped.length
    }
  }

  /** Append to the early-data buffer, dropping oldest chunks past the cap. */
  private bufferPendingData(bytes: Uint8Array): void {
    if (bytes.length === 0) return
    this.pendingData.push(bytes)
    this.pendingBytes += bytes.length
    while (
      this.pendingBytes > BaseTerminalSession.MAX_PENDING_BYTES &&
      this.pendingData.length > 1
    ) {
      const dropped = this.pendingData.shift()
      if (dropped) this.pendingBytes -= dropped.length
    }
  }

  protected dispatchIntegration(event: IntegrationEvent): void {
    if (event.kind === "prompt_start") {
      this.seenPromptStart = true
      this.inCommand = false
    } else if (event.kind === "command_start") {
      this.inCommand = true
    } else if (event.kind === "command_end") {
      this.inCommand = false
    }
    for (const listener of this.integrationListeners) {
      try {
        listener(event)
      } catch (err) {
        this.logListenerError("integration listener", err)
      }
    }
  }

  protected dispatchControlState(state: TerminalControlState): void {
    this.controlState = state
    for (const listener of this.controlStateListeners) {
      try {
        listener(state)
      } catch (err) {
        this.logListenerError("control listener", err)
      }
    }
  }

  /**
   * Replace `info` with a fresh host snapshot and notify `onInfo` listeners.
   *
   * Mutates the existing object rather than swapping the reference: consumers
   * (dock, chip, store) hold `session.info` and read fields per render, and
   * `sessionFactsSnapshot` in the chip keys on field values, so in-place is
   * both cheaper and identity-safe. Keys absent from the snapshot are removed
   * so an SSH fingerprint (or any optional field) never lingers past the host
   * dropping it. Snapshots for another session id are ignored — a transport
   * that multiplexes sessions must route before calling this.
   */
  /**
   * Allow subclasses (e.g. `RemoteTerminalSession`) to preserve client-side
   * metadata (`remoteHost`, logical `profileId`) that Host snapshots omit.
   */
  protected mergeSessionSnapshot(next: SessionInfo): SessionInfo {
    if (next.remoteHost === undefined && this.info.remoteHost !== undefined) {
      return { ...next, remoteHost: this.info.remoteHost }
    }
    return next
  }

  protected applySessionSnapshot(next: SessionInfo): void {
    if (!next || next.id !== this.info.id) return
    const merged = this.mergeSessionSnapshot(next)
    const target = this.info as unknown as Record<string, unknown>
    for (const key of Object.keys(target)) {
      if (!(key in merged)) delete target[key]
    }
    Object.assign(target, merged)
    for (const listener of this.infoListeners) {
      try {
        listener(this.info)
      } catch (err) {
        this.logListenerError("info listener", err)
      }
    }
  }

  protected dispatchReplayGap(gap: TerminalReplayGap): void {
    if (this.replayGapListeners.size === 0) {
      this.pendingReplayGap = gap
      return
    }
    for (const listener of this.replayGapListeners) {
      try {
        listener(gap)
      } catch (err) {
        this.logListenerError("replay-gap listener", err)
      }
    }
  }

  /**
   * Mark the session exited and drain the exit listeners. Idempotent —
   * subsequent calls are silently ignored. Subclasses MUST funnel every
   * close (clean exit, transport drop, kill) through this so listeners
   * fire exactly once.
   */
  protected handleExit(code: number | null, processExitConfirmed = true): void {
    this.confirmedProcessExit ||= processExitConfirmed
    if (this.exited) return
    this.exited = true
    this.exitCode = code
    for (const listener of this.exitListeners) {
      try {
        listener(code)
      } catch (err) {
        this.logListenerError("exit listener", err)
      }
    }
    this.exitListeners.clear()
  }
}
