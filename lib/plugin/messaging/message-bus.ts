/**
 * Plugin Message Bus
 *
 * Global event bus for cross-plugin and system-wide events.
 * Provides typed event handling with namespacing and filtering.
 */

import { withLogEgressSource } from "@cognia/logging/context"
import { personalLogEgressSource } from "@/lib/execution/personal-egress"
import { loggers } from "../core/logger"
import { isBootCapabilityReady } from "@/lib/boot/capabilities"
import { pluginHasApiPermission } from "@/lib/plugin/api/permission-api"
import { PLUGIN_MESSAGE_HISTORY_MAX, PLUGIN_MESSAGE_MAX_BYTES } from "./constants"
import type {
  BusEvent,
  EventSource,
  EventFilter,
  PluginEventAPI,
} from "@cognia/plugin-contract/types/plugin/plugin-messaging"
import type { EventSubscription } from "@cognia/plugin-contract/lib/plugin/messaging/message-bus"
export type { EventSubscription } from "@cognia/plugin-contract/lib/plugin/messaging/message-bus"

// Re-export the messaging type contracts (single source of truth in `types/`).
export type { BusEvent, EventSource, EventFilter, PluginEventAPI }

// =============================================================================
// Types
// =============================================================================

export interface MessageBusConfig {
  maxHistory: number
  enableLogging: boolean
  enableReplay: boolean
  replayWindow: number
}

type EventHandler<T = unknown> = (event: BusEvent<T>) => void

/**
 * The `system:` topic prefix is reserved for host-published events
 * ({@link MessageBus.emitFromSystem}). A plugin emitting under it would be
 * able to forge trustworthy-looking lifecycle signals (e.g.
 * `system:agent:completed`) since subscribers key on the event type, not the
 * source. {@link MessageBus.emit} rejects plugin-sourced `system:*` emits so a
 * `system:*` event provably came from the host.
 */
export const RESERVED_EVENT_NAMESPACE = "system:"

/**
 * Thrown when a plugin tries to publish under the reserved `system:` namespace.
 * Mirrors the IPC layer's typed errors so callers can pattern-match by `name`.
 */
export class BusNamespaceError extends Error {
  constructor(
    public readonly pluginId: string,
    public readonly eventType: string
  ) {
    super(
      `Plugin "${pluginId}" may not emit reserved "${eventType}" — the "${RESERVED_EVENT_NAMESPACE}" namespace is host-only.`
    )
    this.name = "BusNamespaceError"
  }
}

/** Thrown when an emitted payload exceeds {@link PLUGIN_MESSAGE_MAX_BYTES}. */
export class BusPayloadTooLargeError extends Error {
  constructor(
    public readonly eventType: string,
    public readonly size: number
  ) {
    super(`Event "${eventType}" payload size ${size} exceeds maximum ${PLUGIN_MESSAGE_MAX_BYTES}`)
    this.name = "BusPayloadTooLargeError"
  }
}

/** A `g` or `y` expression remembers where it last matched; each type is matched from its start. */
function typeMatcher(eventType: string | RegExp): (type: string) => boolean {
  if (typeof eventType === "string") return (type) => type === eventType
  const pattern = new RegExp(eventType)
  return (type) => {
    pattern.lastIndex = 0
    return pattern.test(type)
  }
}

/** Serialized byte length of a payload (mirrors IPC `validateMessage`). */
function byteLengthOf(payload: unknown): number {
  const serialized = JSON.stringify(payload) ?? ""
  return typeof Buffer !== "undefined"
    ? Buffer.byteLength(serialized, "utf8")
    : new Blob([serialized]).size
}

// =============================================================================
// Predefined Event Types
// =============================================================================

export const SystemEvents = {
  PLUGIN_LOADED: "system:plugin:loaded",
  PLUGIN_ENABLED: "system:plugin:enabled",
  PLUGIN_DISABLED: "system:plugin:disabled",
  PLUGIN_UNLOADED: "system:plugin:unloaded",
  PLUGIN_ERROR: "system:plugin:error",
  SESSION_CREATED: "system:session:created",
  SESSION_SWITCHED: "system:session:switched",
  SESSION_DELETED: "system:session:deleted",
  AGENT_STARTED: "system:agent:started",
  AGENT_COMPLETED: "system:agent:completed",
  AGENT_ERROR: "system:agent:error",
  MESSAGE_SENT: "system:message:sent",
  MESSAGE_RECEIVED: "system:message:received",
  // Per-tool-call lifecycle for the MAIN interactive Claude SDK chat. Emitted
  // by lib/agent-trace/chat-tool-spans.ts at the execute_tool span open/close.
  // ids + tool name + isError only (PII red-line) — never tool input/output.
  // Observability plugins (audit log / cost tracker / tool-usage analytics)
  // subscribe to react to per-tool execution in the primary chat.
  TOOL_CALL_STARTED: "system:tool:started",
  TOOL_CALL_COMPLETED: "system:tool:completed",
  THEME_CHANGED: "system:theme:changed",
  SETTINGS_CHANGED: "system:settings:changed",
  // The plugin runtime is up, on the desktop and on a headless Host. A plugin
  // that subscribes later (`createEventAPI`) is told at once.
  APP_READY: "system:app:ready",
  APP_CLOSING: "system:app:closing",
} as const

// =============================================================================
// Message Bus
// =============================================================================

export class MessageBus {
  private readonly executions = new WeakMap<BusEvent, PersonalCredentialContext>()
  private config: MessageBusConfig
  private subscriptions: Map<string, EventSubscription> = new Map()
  private exactSubscriptionsByType: Map<string, Set<EventSubscription>> = new Map()
  private eventHistory: BusEvent[] = []
  private wildcardSubscriptions: EventSubscription[] = []
  private patternSubscriptions: Array<{
    matches: (eventType: string) => boolean
    subscription: EventSubscription
  }> = []

  constructor(config: Partial<MessageBusConfig> = {}) {
    this.config = {
      // PR-C: source the default cap from `constants.ts` so PluginIPC
      // and MessageBus stay in lockstep. Tests / multi-tenant tweaks
      // can still override via `config.maxHistory`.
      maxHistory: PLUGIN_MESSAGE_HISTORY_MAX,
      enableLogging: false,
      enableReplay: true,
      replayWindow: 60000, // 1 minute
      ...config,
    }
  }

  // ===========================================================================
  // Event Publishing
  // ===========================================================================

  emit<T = unknown>(
    eventType: string,
    payload: T,
    source: EventSource,
    metadata?: Record<string, unknown>
  ): string {
    // Anti-spoof: only the host may publish under the reserved namespace.
    if (source.type === "plugin" && eventType.startsWith(RESERVED_EVENT_NAMESPACE)) {
      throw new BusNamespaceError(source.id, eventType)
    }
    // Parity with IPC `validateMessage` — bound the payload size so a buggy or
    // hostile plugin can't flood subscribers with an oversized event.
    const size = byteLengthOf(payload)
    if (size > PLUGIN_MESSAGE_MAX_BYTES) {
      throw new BusPayloadTooLargeError(eventType, size)
    }

    const event: BusEvent<T> = {
      id: this.generateId(),
      type: eventType,
      source,
      payload,
      timestamp: Date.now(),
      metadata,
    }

    this.executions.set(
      event,
      source.type === "plugin"
        ? (pluginExecutionContext(source.id) ?? HOST_BACKGROUND)
        : HOST_BACKGROUND
    )
    this.recordEvent(event)
    this.log("emit", event)
    this.deliverEvent(event)

    return event.id
  }

  emitFromPlugin<T = unknown>(
    pluginId: string,
    eventType: string,
    payload: T,
    metadata?: Record<string, unknown>
  ): string {
    return this.emit(eventType, payload, { type: "plugin", id: pluginId }, metadata)
  }

  emitFromSystem<T = unknown>(
    eventType: string,
    payload: T,
    metadata?: Record<string, unknown>
  ): string {
    return this.emit(eventType, payload, { type: "system", id: "cognia" }, metadata)
  }

  // ===========================================================================
  // Subscriptions
  // ===========================================================================

  on<T = unknown>(
    eventType: string | RegExp,
    handler: EventHandler<T>,
    options: {
      source?: EventSource
      filter?: EventFilter
      priority?: number
      missed?: BusEvent
    } = {}
  ): () => void {
    return this.subscribe(eventType, handler as EventHandler, options, false)
  }

  once<T = unknown>(
    eventType: string | RegExp,
    handler: EventHandler<T>,
    options: {
      source?: EventSource
      filter?: EventFilter
      priority?: number
      missed?: BusEvent
    } = {}
  ): () => void {
    return this.subscribe(eventType, handler as EventHandler, options, true)
  }

  /** `missed` is an event from before the subscription that it alone is still given. */
  private subscribe(
    eventType: string | RegExp,
    handler: EventHandler,
    options: { source?: EventSource; filter?: EventFilter; priority?: number; missed?: BusEvent },
    once: boolean
  ): () => void {
    const subscription: EventSubscription = {
      id: this.generateId(),
      eventType,
      handler,
      source: options.source || { type: "system", id: "anonymous" },
      filter: options.filter,
      priority: options.priority || 0,
      once,
    }

    this.addSubscription(subscription)
    const { missed } = options
    if (missed && this.matchesFilter(missed, subscription.filter)) {
      // Not before the subscriber has its unsubscribe function.
      queueMicrotask(() => {
        if (this.subscriptions.has(subscription.id)) this.deliverTo(subscription, missed)
      })
    }

    return () => void this.removeSubscription(subscription.id)
  }

  off(subscriptionId: string): void {
    this.removeSubscription(subscriptionId)
  }

  /** Remove a subscription only when `ownerId` created it (W3.7). */
  offOwned(ownerId: string, subscriptionId: string): void {
    const owns = (sub: EventSubscription) => sub.id === subscriptionId && sub.source.id === ownerId
    const direct = this.subscriptions.get(subscriptionId)
    if (direct && owns(direct)) {
      this.removeExactSubscription(direct)
      return
    }
    if (this.wildcardSubscriptions.some(owns)) {
      this.wildcardSubscriptions = this.wildcardSubscriptions.filter((sub) => !owns(sub))
      return
    }
    this.patternSubscriptions = this.patternSubscriptions.filter(
      ({ subscription }) => !owns(subscription)
    )
  }

  offAll(sourceId: string): void {
    for (const sub of this.subscriptions.values()) {
      if (sub.source.id === sourceId) {
        this.removeExactSubscription(sub)
      }
    }

    this.wildcardSubscriptions = this.wildcardSubscriptions.filter(
      (sub) => sub.source.id !== sourceId
    )

    this.patternSubscriptions = this.patternSubscriptions.filter(
      ({ subscription }) => subscription.source.id !== sourceId
    )
  }

  private removeExactSubscription(subscription: EventSubscription): void {
    this.subscriptions.delete(subscription.id)
    if (typeof subscription.eventType === "string") {
      const bucket = this.exactSubscriptionsByType.get(subscription.eventType)
      if (bucket) {
        bucket.delete(subscription)
        if (bucket.size === 0) {
          this.exactSubscriptionsByType.delete(subscription.eventType)
        }
      }
    }
  }

  private addSubscription(subscription: EventSubscription): void {
    if (typeof subscription.eventType === "string") {
      if (subscription.eventType === "*") {
        this.wildcardSubscriptions.push(subscription)
        this.wildcardSubscriptions.sort((a, b) => b.priority - a.priority)
      } else {
        this.subscriptions.set(subscription.id, subscription)
        let bucket = this.exactSubscriptionsByType.get(subscription.eventType)
        if (!bucket) {
          bucket = new Set()
          this.exactSubscriptionsByType.set(subscription.eventType, bucket)
        }
        bucket.add(subscription)
      }
    } else {
      this.patternSubscriptions.push({ matches: typeMatcher(subscription.eventType), subscription })
      this.patternSubscriptions.sort((a, b) => b.subscription.priority - a.subscription.priority)
    }
  }

  /** Whether it was still subscribed. */
  private removeSubscription(subscriptionId: string): boolean {
    const direct = this.subscriptions.get(subscriptionId)
    if (direct) {
      this.removeExactSubscription(direct)
      return true
    }

    const wildcardIndex = this.wildcardSubscriptions.findIndex((s) => s.id === subscriptionId)
    if (wildcardIndex !== -1) {
      this.wildcardSubscriptions.splice(wildcardIndex, 1)
      return true
    }

    const patternIndex = this.patternSubscriptions.findIndex(
      ({ subscription }) => subscription.id === subscriptionId
    )
    if (patternIndex === -1) return false
    this.patternSubscriptions.splice(patternIndex, 1)
    return true
  }

  // ===========================================================================
  // Event Delivery
  // ===========================================================================

  /**
   * Synchronous delivery depth. Handlers may emit while being delivered to;
   * beyond MAX_SYNC_DELIVER_DEPTH the nested emit is deferred to a microtask
   * so a re-emitting handler pair can't blow the stack (W3.7).
   */
  private deliverDepth = 0
  private static readonly MAX_SYNC_DELIVER_DEPTH = 16

  private deliverEvent(event: BusEvent): void {
    if (this.deliverDepth >= MessageBus.MAX_SYNC_DELIVER_DEPTH) {
      queueMicrotask(() => this.deliverEvent(event))
      return
    }
    this.deliverDepth++
    try {
      this.deliverEventNow(event)
    } finally {
      this.deliverDepth--
    }
  }

  private deliverEventNow(event: BusEvent): void {
    // Collect matching subscriptions
    const matchingSubscriptions: EventSubscription[] = []

    // Check exact matches in O(1) via type index
    const exactBucket = this.exactSubscriptionsByType.get(event.type)
    if (exactBucket) {
      for (const subscription of exactBucket) {
        if (this.matchesFilter(event, subscription.filter)) {
          matchingSubscriptions.push(subscription)
        }
      }
    }

    // Check pattern matches
    for (const { matches, subscription } of this.patternSubscriptions) {
      if (matches(event.type) && this.matchesFilter(event, subscription.filter)) {
        matchingSubscriptions.push(subscription)
      }
    }

    // Check wildcard subscriptions
    for (const subscription of this.wildcardSubscriptions) {
      if (this.matchesFilter(event, subscription.filter)) {
        matchingSubscriptions.push(subscription)
      }
    }

    // Sort by priority and deliver
    matchingSubscriptions.sort((a, b) => b.priority - a.priority)

    for (const subscription of matchingSubscriptions) this.deliverTo(subscription, event)
  }

  private deliverTo(subscription: EventSubscription, event: BusEvent): void {
    // Off the list before it is called: a handler may emit the same event, or an
    // earlier one may have, and then it was heard already.
    if (subscription.once && !this.removeSubscription(subscription.id)) return
    try {
      if (subscription.source.type === "plugin")
        withPluginExecutionContext(
          subscription.source.id,
          this.executions.get(event) ?? HOST_BACKGROUND,
          () => subscription.handler(event)
        )
      else subscription.handler(event)
    } catch (error) {
      loggers.manager.error(`[MessageBus] Handler error for ${event.type}:`, error)
    }
  }

  private matchesFilter(event: BusEvent, filter?: EventFilter): boolean {
    if (!filter) return true

    if (filter.sourceType && event.source.type !== filter.sourceType) {
      return false
    }

    if (filter.sourceId && event.source.id !== filter.sourceId) {
      return false
    }

    if (filter.metadata) {
      for (const [key, value] of Object.entries(filter.metadata)) {
        if (event.metadata?.[key] !== value) {
          return false
        }
      }
    }

    return true
  }

  // ===========================================================================
  // Event Replay
  // ===========================================================================

  replay(
    eventType: string | RegExp,
    handler: EventHandler,
    options: {
      since?: number
      limit?: number
    } = {}
  ): number {
    if (!this.config.enableReplay) return 0

    const matches = typeMatcher(eventType)
    const since = options.since || Date.now() - this.config.replayWindow
    const limit = options.limit || this.eventHistory.length

    let count = 0
    const recentEvents = this.eventHistory
      .filter((e) => e.timestamp >= since)
      .filter((e) => matches(e.type))
      .slice(-limit)

    for (const event of recentEvents) {
      try {
        handler(event)
        count++
      } catch (error) {
        loggers.manager.error("[MessageBus] Replay handler error:", error)
      }
    }

    return count
  }

  // ===========================================================================
  // History Management
  // ===========================================================================

  private recordEvent(event: BusEvent): void {
    this.eventHistory.push(event)
    if (this.eventHistory.length > this.config.maxHistory) {
      this.eventHistory = this.eventHistory.slice(-this.config.maxHistory)
    }
  }

  getHistory(options?: {
    eventType?: string | RegExp
    sourceId?: string
    since?: number
    limit?: number
    /**
     * Plugin id asking for history (W3.6). When set, payloads of OTHER
     * plugins' events are stripped (replaced with undefined + a
     * `payloadRedacted` metadata flag) — the retention window is not a
     * cross-plugin data leak. System/user-sourced events keep their payloads
     * (they are ids-only by design; see adapter-hooks' PII note).
     */
    viewerId?: string
  }): BusEvent[] {
    let events = [...this.eventHistory]

    if (options?.eventType) {
      const matches = typeMatcher(options.eventType)
      events = events.filter((e) => matches(e.type))
    }

    if (options?.sourceId) {
      events = events.filter((e) => e.source.id === options.sourceId)
    }

    if (options?.since !== undefined) {
      const since = options.since
      events = events.filter((e) => e.timestamp >= since)
    }

    if (options?.limit) {
      events = events.slice(-options.limit)
    }

    const viewerId = options?.viewerId
    if (viewerId) {
      events = events.map((e) =>
        e.source.type === "plugin" && e.source.id !== viewerId
          ? {
              ...e,
              payload: undefined,
              metadata: { ...e.metadata, payloadRedacted: true },
            }
          : e
      )
    }

    return events
  }

  clearHistory(): void {
    this.eventHistory = []
  }

  // ===========================================================================
  // Utilities
  // ===========================================================================

  private generateId(): string {
    return `${Date.now()}-${Math.random().toString(36).slice(2, 11)}`
  }

  private log(action: string, data: unknown): void {
    if (this.config.enableLogging) {
      withLogEgressSource(
        personalLogEgressSource(
          data && typeof data === "object" ? this.executions.get(data as BusEvent) : undefined
        ),
        () => loggers.manager.debug(`[MessageBus] ${action}:`, data)
      )
    }
  }

  // ===========================================================================
  // Introspection
  // ===========================================================================

  getSubscriptionCount(): number {
    return (
      this.subscriptions.size + this.wildcardSubscriptions.length + this.patternSubscriptions.length
    )
  }

  getSubscriptionsBySource(sourceId: string): string[] {
    const types: string[] = []

    for (const sub of this.subscriptions.values()) {
      if (sub.source.id === sourceId && typeof sub.eventType === "string") {
        types.push(sub.eventType)
      }
    }

    return types
  }

  getStats(): {
    totalSubscriptions: number
    wildcardSubscriptions: number
    patternSubscriptions: number
    historySize: number
  } {
    return {
      totalSubscriptions: this.subscriptions.size,
      wildcardSubscriptions: this.wildcardSubscriptions.length,
      patternSubscriptions: this.patternSubscriptions.length,
      historySize: this.eventHistory.length,
    }
  }

  // ===========================================================================
  // Cleanup
  // ===========================================================================

  clear(): void {
    this.subscriptions.clear()
    this.exactSubscriptionsByType.clear()
    this.wildcardSubscriptions = []
    this.patternSubscriptions = []
    this.eventHistory = []
  }
}

// =============================================================================
// Singleton Instance
// =============================================================================

let messageBusInstance: MessageBus | null = null

export function getMessageBus(config?: Partial<MessageBusConfig>): MessageBus {
  if (!messageBusInstance) {
    messageBusInstance = new MessageBus(config)
  }
  return messageBusInstance
}

export function resetMessageBus(): void {
  if (messageBusInstance) {
    messageBusInstance.clear()
    messageBusInstance = null
  }
}

/**
 * Best-effort host publish of a `system:*` event. Wraps
 * {@link MessageBus.emitFromSystem} in a try/catch so a bus failure (a buggy
 * subscriber, a payload-bound violation) NEVER blocks the host action it rides
 * on — mirrors the lifecycle-event emit in `lib/plugin/core/manager.ts`.
 *
 * Payloads must carry ids only (sessionId / teamId / runId / agentId), never
 * message text or prompt content — the bus is reachable by any plugin holding
 * `events:subscribe`.
 */
export function emitSystemBusEvent(
  eventType: string,
  payload: unknown,
  metadata?: Record<string, unknown>
): void {
  try {
    getMessageBus().emitFromSystem(eventType, payload, metadata)
  } catch (error) {
    loggers.manager.error(`[MessageBus] system emit failed for "${eventType}":`, error)
  }
}

// =============================================================================
// Plugin Event API Factory
// =============================================================================

export function createEventAPI(pluginId: string): PluginEventAPI {
  const bus = getMessageBus()
  const source: EventSource = { type: "plugin", id: pluginId }

  // Pub/sub is permission-gated, mirroring the IPC façade. Publishing requires
  // `events:publish`; subscribing / reading history requires `events:subscribe`.
  // Cleanup (`off`/`offAll`) stays ungated so a revoked plugin can still tear
  // its own subscriptions down. Reserved-namespace + payload-size guards live
  // in `MessageBus.emit` so direct `emitFromPlugin` callers are covered too.
  const requirePerm = (permission: "events:publish" | "events:subscribe", method: string): void => {
    if (!pluginHasApiPermission(pluginId, permission)) {
      throw new Error(
        `events.${method} requires the "${permission}" permission — declare it in the plugin manifest.`
      )
    }
  }

  // The host says once that it is ready. A plugin that is enabled, updated or
  // restarted after that would wait for it for ever.
  const missedBy = (eventType: string | RegExp): { missed?: BusEvent } =>
    eventType === SystemEvents.APP_READY && isBootCapabilityReady("plugin-runtime")
      ? {
          missed: {
            id: `ready-${pluginId}`,
            type: SystemEvents.APP_READY,
            source: { type: "system", id: "cognia" },
            payload: {},
            timestamp: Date.now(),
          },
        }
      : {}

  return {
    emit: <T>(eventType: string, payload: T, metadata?: Record<string, unknown>) => {
      requirePerm("events:publish", "emit")
      return bus.emit(eventType, payload, source, metadata)
    },

    on: <T>(eventType: string | RegExp, handler: EventHandler<T>, filter?: EventFilter) => {
      requirePerm("events:subscribe", "on")
      return bus.on(eventType, handler, { source, filter, ...missedBy(eventType) })
    },

    once: <T>(eventType: string | RegExp, handler: EventHandler<T>, filter?: EventFilter) => {
      requirePerm("events:subscribe", "once")
      return bus.once(eventType, handler, { source, filter, ...missedBy(eventType) })
    },

    // Owner-scoped (W3.7): a plugin can only remove ITS OWN subscriptions —
    // `bus.off(id)` was owner-unaware, and the ids handed to plugins come from
    // the unsubscribe closures anyway.
    off: (subscriptionId: string) => bus.offOwned(pluginId, subscriptionId),

    offAll: () => bus.offAll(pluginId),

    getHistory: (eventType?: string | RegExp, limit?: number) => {
      requirePerm("events:subscribe", "getHistory")
      return bus.getHistory({ eventType, limit, viewerId: pluginId })
    },
  }
}
import {
  HOST_BACKGROUND,
  pluginExecutionContext,
  withPluginExecutionContext,
} from "../core/invocation-identity"
import type { PersonalCredentialContext } from "@/lib/execution/personal-credential"
