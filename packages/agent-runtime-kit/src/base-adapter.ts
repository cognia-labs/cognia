/**
 * The shared base for external-agent protocol adapters (ADR-0217).
 *
 * Holds what every adapter would otherwise re-implement: connection status,
 * the session cache, the collect-all `execute()` over `prompt()`, and the
 * command-advertised compaction/undo routes. Protocol specifics stay in the
 * subclasses, which live in their integration packages.
 */

import { contentBlocksText, externalContentFromBlock } from "./content-blocks"
import { createTurnAccumulator } from "./turn-accumulator"
import type {
  ExternalAgentAdapterCore,
  SessionCreateOptions,
  SessionRegistryCapability,
} from "@cognia/agent-contracts/adapter"
import type {
  AcpAvailableCommand,
  AcpCapabilities,
  AcpElicitationResponse,
  AcpPermissionResponse,
  AcpToolInfo,
  ExternalAgentConfig,
  ExternalAgentConnectionStatus,
  ExternalAgentEvent,
  ExternalAgentExecutionOptions,
  ExternalAgentMessage,
  ExternalAgentResult,
  ExternalAgentSession,
} from "@cognia/agent-contracts/external-agent"
import {
  resolveCommandCompactionCapability,
  resolveProviderUndoCapability,
  type ExternalAgentCompactionCapability,
  type ExternalAgentCompactionOptions,
  type ExternalAgentProviderUndoCapability,
  type ExternalAgentSessionInputQueue,
} from "@cognia/agent-contracts/session-operations"

/**
 * Base class for protocol adapters providing common functionality.
 */
export abstract class BaseProtocolAdapter
  implements ExternalAgentAdapterCore, SessionRegistryCapability
{
  respondToElicitation?(response: AcpElicitationResponse): Promise<void>
  abstract readonly protocol: string

  protected _connectionStatus: ExternalAgentConnectionStatus = "disconnected"
  protected _capabilities?: AcpCapabilities
  protected _tools?: AcpToolInfo[]
  protected _config?: ExternalAgentConfig
  protected _sessions: Map<string, ExternalAgentSession> = new Map()

  get connectionStatus(): ExternalAgentConnectionStatus {
    return this._connectionStatus
  }

  get capabilities(): AcpCapabilities | undefined {
    return this._capabilities
  }

  get tools(): AcpToolInfo[] | undefined {
    return this._tools
  }

  abstract connect(config: ExternalAgentConfig): Promise<void>
  abstract disconnect(): Promise<void>
  abstract createSession(options?: SessionCreateOptions): Promise<ExternalAgentSession>
  abstract closeSession(sessionId: string): Promise<void>
  abstract prompt(
    sessionId: string,
    message: ExternalAgentMessage,
    options?: ExternalAgentExecutionOptions
  ): AsyncIterable<ExternalAgentEvent>
  abstract respondToPermission(sessionId: string, response: AcpPermissionResponse): Promise<void>
  abstract cancel(sessionId: string): Promise<void | ExternalAgentSessionInputQueue>

  isConnected(): boolean {
    return this._connectionStatus === "connected"
  }

  getSession(sessionId: string): ExternalAgentSession | undefined {
    return this._sessions.get(sessionId)
  }

  getSessions(): ExternalAgentSession[] {
    return Array.from(this._sessions.values())
  }

  /**
   * Drop every session this adapter remembers.
   *
   * These ids name state inside an agent PROCESS. When that process is gone
   * the ids are gone with it, so a reconnect to a fresh process must not be
   * able to hand one back as a session to resume. `disconnect()` already
   * clears them on the paths it owns; this is for the ones it does not, where
   * the process died on its own and the adapter is reused as-is.
   */
  forgetSessions(): void {
    this._sessions.clear()
  }

  async healthCheck(): Promise<boolean> {
    return this.isConnected()
  }

  protected async getAdvertisedCommandCompactionCapability(
    sessionId: string
  ): Promise<ExternalAgentCompactionCapability> {
    const session = this.getSession(sessionId)
    if (!session) {
      return { status: "unknown", routes: [], reason: "session_not_found" }
    }
    return resolveCommandCompactionCapability(
      (session.metadata?.availableCommands as AcpAvailableCommand[] | undefined) ?? []
    )
  }

  protected async compactWithAdvertisedCommand(
    sessionId: string,
    options: ExternalAgentCompactionOptions = {}
  ): Promise<void> {
    const capability = await this.getAdvertisedCommandCompactionCapability(sessionId)
    const route = capability.routes.find(
      (candidate) => candidate.kind === "command" && (!options.focus || candidate.supportsFocus)
    )
    if (!route || route.kind !== "command") {
      throw new Error("Agent does not support context compaction")
    }
    const text = options.focus ? `/${route.command} ${options.focus}` : `/${route.command}`
    const result = await this.execute(sessionId, {
      id: this.generateMessageId(),
      role: "user",
      content: [{ type: "text", text }],
      timestamp: new Date(),
    })
    if (!result.success) {
      throw new Error(result.error || "Context compaction failed")
    }
  }

  protected async getAdvertisedProviderUndoCapability(
    sessionId: string
  ): Promise<ExternalAgentProviderUndoCapability> {
    const session = this.getSession(sessionId)
    if (!session) {
      return { status: "unknown", reason: "session_not_found" }
    }
    return resolveProviderUndoCapability(
      (session.metadata?.availableCommands as AcpAvailableCommand[] | undefined) ?? []
    )
  }

  protected async undoWithAdvertisedCommand(sessionId: string): Promise<void> {
    const capability = await this.getAdvertisedProviderUndoCapability(sessionId)
    if (capability.status !== "supported") {
      throw new Error("Agent does not support provider undo")
    }
    const result = await this.execute(sessionId, {
      id: this.generateMessageId(),
      role: "user",
      content: [{ type: "text", text: "/undo" }],
      timestamp: new Date(),
    })
    if (!result.success) {
      throw new Error(result.error || "Provider undo failed")
    }
  }

  /**
   * Execute a complete interaction by collecting all events from prompt
   */
  async execute(
    sessionId: string,
    message: ExternalAgentMessage,
    options?: ExternalAgentExecutionOptions
  ): Promise<ExternalAgentResult> {
    const startTime = Date.now()
    const steps: ExternalAgentResult["steps"] = []
    const turn = createTurnAccumulator()
    // The reply as far as it got: a turn that fails half-way keeps its text.
    const collected = () => {
      const media = turn.mediaBlocks()
      const messages: ExternalAgentMessage[] = [message]
      if (turn.text || turn.thinking || media.length) {
        messages.push({
          id: this.generateMessageId(),
          role: "assistant",
          content: [
            ...(turn.thinking ? [{ type: "thinking" as const, thinking: turn.thinking }] : []),
            ...(turn.text ? [{ type: "text" as const, text: turn.text }] : []),
            ...media.map(externalContentFromBlock),
          ],
          timestamp: new Date(),
        })
      }
      return {
        sessionId,
        finalResponse: turn.text + contentBlocksText(media),
        messages,
        steps,
        toolCalls: turn.toolCalls(),
        duration: Date.now() - startTime,
      }
    }

    try {
      for await (const event of this.prompt(sessionId, message, options)) {
        // Call event callback if provided
        options?.onEvent?.(event)
        turn.observe(event)

        switch (event.type) {
          case "permission_request":
            if (options?.onPermissionRequest) {
              const response = await options.onPermissionRequest(event.request)
              await this.respondToPermission(sessionId, response)
            }
            break

          case "elicitation_request":
            if (options?.onElicitationRequest && this.respondToElicitation) {
              const response = await options.onElicitationRequest(event.request)
              await this.respondToElicitation(response)
            }
            break

          case "plan_update":
            options?.onProgress?.(event.progress)
            break

          case "progress":
            options?.onProgress?.(event.progress, event.message)
            break
        }
      }

      const { status: _status, success, error, ...outcome } = turn.outcome()
      return { ...collected(), success, tokenUsage: turn.usage(), error, ...outcome }
    } catch (err) {
      // A turn that throws mid-stream has still spent what it reported.
      const spent = turn.usage()
      const caughtErrorCode =
        err &&
        typeof err === "object" &&
        typeof (err as { errorCode?: unknown }).errorCode === "string"
          ? (err as { errorCode: string }).errorCode
          : undefined
      return {
        ...collected(),
        success: false,
        ...(spent ? { tokenUsage: spent } : {}),
        error: err instanceof Error ? err.message : String(err),
        ...(caughtErrorCode ? { errorCode: caughtErrorCode } : {}),
      }
    }
  }

  /**
   * Update session in the map
   */
  protected updateSession(
    sessionId: string,
    updates: Partial<ExternalAgentSession>
  ): ExternalAgentSession | undefined {
    const session = this._sessions.get(sessionId)
    if (session) {
      const updated = { ...session, ...updates, lastActivityAt: new Date() }
      this._sessions.set(sessionId, updated)
      return updated
    }
    return undefined
  }

  /**
   * Generate a unique session ID
   */
  protected generateSessionId(): string {
    return `session_${Date.now()}_${Math.random().toString(36).substring(2, 11)}`
  }

  /**
   * Generate a unique message ID
   */
  protected generateMessageId(): string {
    return `msg_${Date.now()}_${Math.random().toString(36).substring(2, 11)}`
  }
}
