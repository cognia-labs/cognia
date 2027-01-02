"use client"

/**
 * Dev-only bridge that hangs E2E test helpers off `window`. Mounts at the
 * root of `app/layout.tsx` and no-ops in production builds. The Playwright
 * specs in `tests/e2e/` invoke these from page context to seed and reset
 * client-side state without re-implementing the Dexie + companion-storage
 * APIs in JavaScript fixtures.
 *
 * Gating: `process.env.NEXT_PUBLIC_E2E === "1"`. The Playwright config
 * injects this env var when it boots `pnpm dev`; if you run `pnpm dev`
 * manually you can set it yourself. Production bundles never include this
 * code path because the gate is dead-code-eliminated at build time: the
 * `env` block in `next.config.ts` always defines `NEXT_PUBLIC_E2E` (as `""`
 * when unset), so the check compiles to a constant and the bundler drops the
 * effect body, lazy fixture chunks included.
 */

import { useEffect } from "react"
import type { ChatSession } from "@cognia/agent-config-types"
import type { AgentTeamExecutionConstraints } from "@cognia/plugin-contract/types/agent/agent-team-runtime"
import type { OutboundJobRow, ConnectorAuditRow } from "@/lib/db/connector-types"
import type { MobileOutboundCommand, MobileOutboundJobRow } from "@/lib/db/mobile-outbound-types"
import type { TeamDraft } from "@/lib/db/teams"
import type { SeededWorkflowKind } from "./workflow-fixtures"
import type { ChatPerfMediaOptions, PerfWorkload } from "./chat-perf-fixtures"
import type { ReplayResult } from "./replay-turn"
import type { StagedConversation, StagedConversationScript } from "./demo-stage-seed"
import type { ExecutionRun, RunEvent } from "@cognia/plugin-contract/types/execution/run"
import type { DesktopElementReference } from "@cognia/plugin-contract/types/artifact/index"
import type { RegionDeliveryOutcome } from "@/lib/chat/desktop-region-delivery"
import type { RegionPickerCapabilities, RegionPickerPreferences } from "@/lib/tauri/region-picker"
import type { E2EIssueFixtures } from "./issue-fixtures"

export interface E2ERegionPickerDeliverInput {
  resultId?: string
  mime?: string
  bytesBase64?: string
  /** Allocate an N-byte buffer with a PNG signature for attachment size-limit E2E tests. */
  oversizedBytes?: number
  width?: number
  height?: number
  capturedAt?: number
  element?: DesktopElementReference
}

export type MockBaseUrls = {
  anthropic?: string
  github?: string
  lark?: string
  vectorDb?: string
}

declare global {
  interface Window {
    /** Bundled native IPC client; exposed only by the build-time E2E gate. */
    __cogniaE2EAutomation?: typeof import("@/lib/automation/client").desktop
    /** Region picker E2E helper: IPC capabilities/preferences + synthetic result delivery. */
    __cogniaE2ERegionPicker?: {
      capabilities: () => Promise<RegionPickerCapabilities>
      setPreferences: (preferences: RegionPickerPreferences) => Promise<RegionPickerCapabilities>
      deliver: (input?: E2ERegionPickerDeliverInput) => Promise<{
        outcome: RegionDeliveryOutcome
        navigatedToChat: boolean
      }>
      activeSessionId: () => Promise<string | null>
      setActiveSession: (sessionId: string | null) => Promise<void>
    }
    /** Rebind the local desktop stream for native listener-race regression tests. */
    __cogniaE2ERestartLocalTransport?: (options?: {
      delayConsentListener?: boolean
    }) => Promise<boolean>
    __consentListenerGate?: { held: boolean; release: () => void }
    __cogniaResetDb?: () => Promise<void>
    __cogniaAccountUnlocked?: boolean
    __cogniaSeedWorkflow?: (
      kind: SeededWorkflowKind,
      /** Replaces params of the fixture's only action. */
      params?: Record<string, unknown>
    ) => Promise<string>
    __cogniaSeedRawWorkflow?: (draft: unknown) => Promise<string>
    __cogniaDeleteWorkflow?: (workflowId: string) => Promise<void>
    __cogniaReadRuns?: (workflowId: string) => Promise<
      Array<{
        id: string
        status: string
        startedAt?: number
        completedAt?: number
        error?: unknown
        events: Array<Record<string, unknown>>
      }>
    >
    /**
     * Every persisted chat message as the app reads it back: through the
     * active account database, so its at-rest content cipher is undone. A raw
     * IndexedDB read of an `-encrypted-v1` database sees only the envelope, so
     * a spec asserting what a turn durably wrote needs this.
     */
    __cogniaReadMessages?: () => Promise<
      Array<{ database: string; sessionId: string; role: string; text: string }>
    >
    /** Persisted session metadata through the active account's content cipher. */
    __cogniaReadSessions?: () => Promise<
      Array<Pick<ChatSession, "id" | "projectId" | "executionContext"> & { database: string }>
    >
    /** Canonical execution journal through the active account/target's content cipher. */
    __cogniaReadExecutionRuns?: (
      sessionId?: string
    ) => Promise<Array<ExecutionRun & { events: RunEvent[] }>>
    /** Account-scoped encrypted fixtures for operator recovery checks. */
    __cogniaE2ETelegram?: () => Promise<typeof import("./e2e-telegram").telegramFixture>
    __cogniaE2EOutbound?: {
      seed(rows: OutboundJobRow[]): Promise<void>
      read(): Promise<{ jobs: OutboundJobRow[]; audit: ConnectorAuditRow[] }>
    }
    __cogniaSeedCharacter?: (draft: {
      name: string
      role?: string
      systemPrompt?: string
    }) => Promise<string>
    __cogniaSeedTeam?: (draft: TeamDraft) => Promise<string>
    /**
     * Seed a Squad definition (ADR-0169) with no bindings, so its readiness
     * card has blockers to show. Returns the team id.
     */
    __cogniaSeedSquad?: (draft: { name: string; task: string }) => Promise<string>
    /**
     * Seed a durable Squad run plus its canonical execution run, optionally
     * parked on a pending review, so the cockpit has a controllable row.
     */
    __cogniaSeedSquadRun?: (draft: {
      teamId: string
      objective: string
      status?: "running" | "paused" | "needs_input"
      review?: "budget_extension" | "team_recovery"
      seedActiveChild?: boolean
    }) => Promise<{ runId: string; executionRunId: string }>
    __cogniaSeedSidebarHistory?: (
      rows: readonly { title: string; folderId?: string }[]
    ) => Promise<string[]>
    /**
     * Seed a conversation of `turns` user/assistant pairs and return its id.
     * Long enough to exercise the virtualized path and the timeline minimap,
     * which is what the conversation-anchor specs need and what no amount of
     * jsdom can produce (it has no layout).
     *
     * `media` loads the conversation with the payload the render-performance
     * benchmark measures — agent-sized screenshots as `file` parts, mermaid
     * fences, and oversized table / code blocks. Omit it and the shape is
     * exactly what it was before the benchmark existed.
     */
    __cogniaSeedConversation?: (draft: {
      turns: number
      title?: string
      teamId?: string
      /** File it into this conversation folder. */
      folderId?: string
      media?: ChatPerfMediaOptions
    }) => Promise<{
      sessionId: string
      messageIds: string[]
      /** What the conversation actually carries (`measurePerfWorkload`). */
      workload: PerfWorkload
    }>
    /**
     * Stream one scripted reply into an open session as a real turn does:
     * engine events through the adapter, the frame coalescer, the message
     * table and completion (`replay-turn.ts`). Resolves with what was sent and
     * what landed once the turn has ended.
     */
    __cogniaStreamReply?: (draft: {
      sessionId: string
      chars: number
      /** Default 100, the rate ADR-0127 measures at. */
      tokensPerSecond?: number
      toolCalls?: number
      toolOutputLines?: number
    }) => Promise<ReplayResult>
    __cogniaSeedSkill?: (draft: {
      name: string
      trigger?: string
      body?: string
    }) => Promise<string>
    /**
     * Seed an `AgentPlan` row (+ its `plan_created` event) for a session the
     * spec already seeded. Used by the plan-panel / document-surface specs.
     */
    __cogniaSeedPlan?: (draft: {
      sessionId: string
      title?: string
      status?: "draft" | "awaiting_approval" | "completed" | "failed" | "cancelled"
      source?: "exit_plan_mode" | "agent_tool" | "manual"
      planText?: string
      stepTitles?: string[]
    }) => Promise<string>
    /**
     * Create a session and arm a staged conversation over it
     * (`demo-stage-seed.ts`). Nothing is written until the first
     * `__cogniaAdvanceStage`; the website's recorder opens `/?session=<id>`
     * first so the camera sees every stage land in the real renderers.
     */
    __cogniaSeedStagedConversation?: (
      script: StagedConversationScript
    ) => Promise<{ sessionId: string; stageCount: number }>
    /** Play the next stage of a staged conversation to completion. */
    __cogniaAdvanceStage?: (sessionId: string) => Promise<{ index: number; done: boolean }>
    __cogniaSeedConnectorDraft?: (draft: {
      adapterId: string
      conversationKey: string
      content: string
    }) => Promise<string>
    __cogniaEnqueueOutbound?: (job: {
      command: MobileOutboundCommand
      payload?: Record<string, unknown>
    }) => Promise<string>
    __cogniaReadMobileOutbound?: () => Promise<MobileOutboundJobRow[]>
    __cogniaSeedRun?: (
      workflowId: string,
      status?: "succeeded" | "failed" | "running",
      /** Steps the run reports as finished, in this order. */
      completedStepIds?: string[]
    ) => Promise<string>
    __cogniaSetMockBaseUrls?: (urls: MockBaseUrls) => Promise<void>
    __cogniaMockBaseUrls?: MockBaseUrls
    /**
     * Captures URLs that the renderer asks the OS to open. When set, the
     * native `openUrl` helper invokes this instead of dispatching to the
     * Tauri opener plugin — specs use it to assert the OAuth authorize
     * URL was built correctly without popping a real browser window.
     */
    __cogniaE2EOpenUrl?: (url: string) => void
    __cogniaE2EOpenUrlCalls?: string[]
    /**
     * E2E override consulted by `discoverCodexAuth`. When set (even to
     * `null`) the renderer skips the Rust `codex_oauth_discover` command
     * and returns the override verbatim — lets specs drive the codex
     * "Reuse" adopt flow without writing to `~/.codex/auth.json`.
     */
    __cogniaE2ECodexDiscovery?: unknown
    /**
     * E2E short-circuit for `lib/ocr/extract()`. When set to a function,
     * `extract()` skips provider selection / cache / credentials entirely
     * and returns whatever the mock produces. Specs use this to drive UI
     * flow without depending on cloud keys or native binaries.
     */
    __cogniaE2EOcrMock?: (input: unknown) => unknown
    /**
     * Issue state-flow fixtures (`./issue-fixtures.ts`): a fake engine behind
     * the agent-task run adapter, and agent tasks for the federated board.
     */
    __cogniaE2EIssues?: E2EIssueFixtures
    __cogniaSaveCompanionConfig?: (config: {
      baseUrl: string
      devicePrivateKeyJwk: JsonWebKey
      deviceKeyThumbprint: string
      deviceId: string
      serverVersion: string
      serverFingerprint?: string
    }) => Promise<void>
    __cogniaClearCompanionConfig?: () => Promise<void>
    /**
     * Real Web Companion E2E seam. It always resolves the live module transport
     * so a first-time pairing that replaces `WebStubTransport` is visible
     * without reloading the page.
     */
    __cogniaE2ECompanion?: {
      call(method: string, params?: Record<string, unknown>): Promise<unknown>
      request(
        method: "GET" | "POST" | "PUT" | "DELETE",
        path: string,
        body?: unknown
      ): Promise<{ status: number; body: unknown }>
      pair(pairPayload: string): Promise<{
        accountId: string
        targetId: string
        databaseName: string
        deviceId: string
        baseUrl: string
      }>
      targets(): Promise<
        Array<{
          id: string
          kind: "standalone" | "companion" | "legacy-readonly"
          baseUrl?: string
          deviceId?: string
        }>
      >
      switchTarget(targetId: string): Promise<void>
      runtime(): Promise<{
        accountId: string
        targetId: string
        databaseName: string
        deviceId: string | null
        baseUrl: string | null
      } | null>
      subscribe(event: string): void
      unsubscribe(event: string): void
      events(event: string): unknown[]
      connectionState(): string | null
      activeTier(): string | null
      reconnectWs(): void
      reconnectRtc(): string
      disableRtc(): void
    }
    /**
     * Patch the AppSettings singleton through the settings store (memory +
     * Dexie). Specs need this because `__cogniaResetDb` wipes the settings
     * row, and on the Capacitor shell an unset `mobileRuntimeMode` makes
     * CompanionBootProvider bounce every route to /welcome — mobile specs
     * seed `{ mobileRuntimeMode: "standalone" }` (or "paired") right after
     * a reset. Also the only way specs can flip policy toggles like
     * `biometricRequiredFor` that have no dedicated onboarding UI hook.
     */
    __cogniaSetSettings?: (patch: Record<string, unknown>) => Promise<void>
    /**
     * ADR-0021 real-pair harness seam. Constructs a REAL `TransportRtc`
     * (real `RTCPeerConnection` + real `SignalingClient`, no mock factories)
     * so `pnpm webrtc:pair` can drive the browser offerer against a live
     * `cognia-webrtc-peer` answerer through a live signaling server. Only the
     * mobile (offerer) role is exercised here — the desktop answerer is the
     * Rust harness binary. All methods are page-context callable via
     * `page.evaluate`; received events accumulate in
     * {@link __cogniaE2EWebRtcEvents} for the driver to poll.
     */
    __cogniaE2EWebRtc?: {
      connect(opts: {
        signalingUrl: string
        rendezvousId: string
        signalingRoomDescriptor: import("@/lib/signaling/crypto").RoomDescriptor
        signalingPrivateKeyJwk: JsonWebKey
        deviceId: string
        /** Loopback harness → host candidates suffice; default no STUN. */
        iceServers?: RTCIceServer[]
        /** Short peer-wait / negotiation windows keep the harness snappy. */
        peerWaitTimeoutMs?: number
        negotiationTimeoutMs?: number
      }): Promise<void>
      getState(): string
      getSelectedCandidateKind(): Promise<string>
      call(method: string, params?: Record<string, unknown>): Promise<unknown>
      /** Resolves once the Host accepts the channel on this connection. */
      subscribe(event: string): Promise<void>
      reconnectNow(): "started" | "busy" | "throttled" | "no-instance"
      close(): void
    }
    /** Per-channel event log populated by `__cogniaE2EWebRtc.subscribe`. */
    __cogniaE2EWebRtcEvents?: Record<string, Array<{ seq: number; payload: unknown; at: number }>>
    /** WebRTC-only seam readiness, independent of the much larger Dexie fixture bridge. */
    __cogniaE2EWebRtcReady?: boolean
    __cogniaE2ECpuSlowdown?: number
    __cogniaTestGlobalsReady?: boolean
    __cogniaTestGlobalsFailure?: "account" | "plugin-runtime" | "bridge"
  }
}

export function ExposeTestGlobals(): null {
  useEffect(() => {
    // A positive block, not an early `return`: webpack only skips walking the
    // dead branch of a constant `if`, so after a `return` every lazy fixture
    // `import()` below would still be emitted as an (unreferenced) chunk.
    if (process.env.NEXT_PUBLIC_E2E === "1" && typeof window !== "undefined") {
      let cancelled = false
      let restartInFlight = false
      let ownedConsentGate: Window["__consentListenerGate"]
      const releaseConsentGate = () => {
        ownedConsentGate?.release()
        if (ownedConsentGate && window.__consentListenerGate === ownedConsentGate) {
          delete window.__consentListenerGate
        }
        ownedConsentGate = undefined
      }
      let detachCompanionE2E = () => {}
      let unsubscribeAccountUnlocked: (() => void) | undefined
      delete window.__cogniaTestGlobalsFailure

      void (async () => {
        // Install the real-pair WebRTC seam before opening Dexie. The broader
        // E2E fixture bridge below can legitimately wait on a plugin schema
        // upgrade, but that unrelated database work must not block a transport-
        // only smoke test from opening a DataChannel.
        {
          const [{ TransportRtc }, { importSigningPrivateKey }] = await Promise.all([
            import("@/lib/tauri/transport-rtc"),
            import("@/lib/signaling/crypto"),
          ])
          if (cancelled) return
          let rtc: InstanceType<typeof TransportRtc> | null = null
          window.__cogniaE2EWebRtcEvents = {}
          window.__cogniaE2EWebRtc = {
            async connect(opts) {
              rtc?.close()
              const signalingPrivateKey = await importSigningPrivateKey(opts.signalingPrivateKeyJwk)
              if (cancelled) throw new Error("E2E transport was unmounted")
              rtc = new TransportRtc({
                signalingUrl: opts.signalingUrl,
                rendezvousId: opts.rendezvousId,
                signalingRoomDescriptor: opts.signalingRoomDescriptor,
                signalingPrivateKey,
                deviceId: opts.deviceId,
                role: "mobile",
                rtcConfiguration: { iceServers: opts.iceServers ?? [] },
                peerWaitTimeoutMs: opts.peerWaitTimeoutMs,
                negotiationTimeoutMs: opts.negotiationTimeoutMs,
              })
              await rtc.connect()
            },
            getState() {
              return rtc?.getState() ?? "idle"
            },
            async getSelectedCandidateKind() {
              return rtc ? rtc.getSelectedCandidateKind() : "unknown"
            },
            async call(method, params) {
              if (!rtc) throw new Error("__cogniaE2EWebRtc: not connected")
              return rtc.call(method, params)
            },
            async subscribe(event) {
              const connection = rtc
              if (!connection) throw new Error("__cogniaE2EWebRtc: not connected")
              const log = (window.__cogniaE2EWebRtcEvents![event] ??= [])
              const unsubscribe = connection.subscribe(event, (payload) => {
                const seq = connection.getSeqCursor()[event] ?? 0
                log.push({ seq, payload, at: Date.now() })
              })
              await connection.whenSubscribed([event])
              if (connection !== rtc || !connection.hasSubscribedChannels([event])) {
                unsubscribe()
                throw new Error(`WebRTC subscription not accepted for ${event}`)
              }
            },
            reconnectNow() {
              return rtc ? rtc.reconnectNow() : "no-instance"
            },
            close() {
              rtc?.close()
              rtc = null
            },
          }
          window.__cogniaE2EWebRtcReady = true
        }

        // Plugin discovery can add dynamic Dexie tables. Wait for AccountStore
        // to settle first, and if an unlocked account sits on a route that
        // activates `plugin-runtime`, or the profile brings it up by itself,
        // wait until `PluginRuntimeInitializer` finishes its dynamic schema
        // upgrade before opening `getDb()` here. Otherwise two same-page
        // connections can collide across versions N and N+1 and abort Squad
        // hydration with `DatabaseClosedError`.
        const [
          { useAccountStore },
          { getBootProfile, isBootCapabilityRequested },
          { resolveRouteBootCapabilities },
        ] = await Promise.all([
          import("@/stores/account/account-store"),
          import("@/lib/boot/capabilities"),
          import("@/lib/boot/route-capabilities"),
        ])
        const accountDeadline = Date.now() + 15_000
        while (!cancelled && Date.now() < accountDeadline) {
          const acct = useAccountStore.getState()
          if (acct.loaded && !acct.loading) break
          await new Promise((resolve) => window.setTimeout(resolve, 25))
        }
        if (cancelled) return
        const account = useAccountStore.getState()
        if (!account.loaded || account.loading) {
          window.__cogniaTestGlobalsFailure = "account"
          return
        }
        window.__cogniaAccountUnlocked = Boolean(account.unlockedAccountId)
        unsubscribeAccountUnlocked = useAccountStore.subscribe((state) => {
          window.__cogniaAccountUnlocked = Boolean(state.unlockedAccountId)
        })
        const routeCaps = resolveRouteBootCapabilities(
          window.location.pathname,
          window.location.search
        )
        const pluginRequested = isBootCapabilityRequested("plugin-runtime")
        const routeNeedsPluginRuntime =
          getBootProfile() === "eager" || pluginRequested || routeCaps.length > 0
        const waitingForPlugin = () =>
          window.__cogniaPluginRuntimeReady === false ||
          (account.unlockedAccountId &&
            routeNeedsPluginRuntime &&
            window.__cogniaPluginRuntimeReady !== true)
        const pluginDeadline = Date.now() + (window.__cogniaE2ECpuSlowdown === 4 ? 80_000 : 20_000)
        while (!cancelled && waitingForPlugin() && Date.now() < pluginDeadline) {
          const started = pluginRequested || window.__cogniaPluginRuntimeReady === false
          if (started && !isBootCapabilityRequested("plugin-runtime")) break
          await new Promise((resolve) => window.setTimeout(resolve, 25))
        }
        if (cancelled) return
        if (waitingForPlugin()) {
          window.__cogniaTestGlobalsFailure = "plugin-runtime"
          return
        }

        const [
          { __resetDbForTesting, getDb, whenSeeded, activateAccountDatabase, captureDatabaseScope },
          // Route through the transport module, NOT companionStorage() directly:
          // the transport's hot path reads a module-level in-memory cache that
          // only saveCompanionConfig/clearCompanionConfig update. A raw storage
          // write leaves that cache null and every transport.call() rejects
          // with not_paired even though storage holds the config.
          { saveCompanionConfig, clearCompanionConfig, loadCompanionConfig },
          { buildWorkflowFixture },
          transportModule,
          { desktop },
          { useProjectStore },
          { createE2EIssueFixtures },
        ] = await Promise.all([
          import("@/lib/db/schema"),
          import("@/lib/tauri/transport-companion"),
          import("./workflow-fixtures"),
          import("@/lib/tauri/transport-instance"),
          import("@/lib/automation/client"),
          import("@/stores/project/project-store"),
          import("./issue-fixtures"),
        ])

        if (cancelled) return
        window.__cogniaE2EAutomation = desktop
        // Valid 1x1 opaque PNG for deterministic A6 draft-delivery E2E specs.
        const SAMPLE_PNG_BASE64 =
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
        window.__cogniaE2ERegionPicker = {
          capabilities: async () => {
            const { getRegionPickerCapabilities } = await import("@/lib/tauri/region-picker")
            return getRegionPickerCapabilities()
          },
          setPreferences: async (preferences) => {
            const { setRegionPickerPreferences } = await import("@/lib/tauri/region-picker")
            return setRegionPickerPreferences(preferences)
          },
          activeSessionId: async () => {
            const { useChatStore } = await import("@/stores/chat")
            return useChatStore.getState().activeSessionId
          },
          setActiveSession: async (sessionId) => {
            const { useChatStore } = await import("@/stores/chat")
            useChatStore.getState().setActiveSession(sessionId)
          },
          deliver: async (input = {}) => {
            const { deliverRegionPickResult } = await import("@/lib/chat/desktop-region-delivery")
            const resultId =
              input.resultId ?? `e2e-region-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
            const mime = input.mime ?? "image/png"
            let bytes: ArrayBuffer
            if (typeof input.oversizedBytes === "number" && input.oversizedBytes > 0) {
              const buffer = new Uint8Array(input.oversizedBytes)
              buffer.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
              bytes = buffer.buffer
            } else {
              const raw = atob(input.bytesBase64 ?? SAMPLE_PNG_BASE64)
              const buffer = new Uint8Array(raw.length)
              for (let i = 0; i < raw.length; i += 1) buffer[i] = raw.charCodeAt(i)
              bytes = buffer.buffer
            }
            let navigatedToChat = false
            const outcome = await deliverRegionPickResult(resultId, {
              navigateToChat: () => {
                navigatedToChat = true
              },
              loadResult: async () => ({
                meta: {
                  resultId,
                  sessionId: `e2e-pick-${resultId}`,
                  source: "composer",
                  mime,
                  width: input.width ?? 1,
                  height: input.height ?? 1,
                  byteLength: bytes.byteLength,
                  displayId: "e2e-display",
                  rect: { x: 0, y: 0, width: input.width ?? 1, height: input.height ?? 1 },
                  capturedAt: input.capturedAt ?? Date.now(),
                  ...(input.element ? { element: input.element } : {}),
                },
                bytes,
              }),
            })
            return { outcome, navigatedToChat }
          },
        }
        window.__cogniaE2ERestartLocalTransport = async (options) => {
          if (cancelled || restartInFlight) return false
          if (!("__TAURI_INTERNALS__" in window) || !window.__TAURI_INTERNALS__) return false
          restartInFlight = true
          try {
            const { getActiveRemoteTransport, RoutingTransport } =
              await import("@/lib/tauri/transport-routing")
            if (cancelled || getActiveRemoteTransport()) return false
            let local = transportModule.localTransport
            if (options?.delayConsentListener) {
              const [{ TauriTransport }, { listen }] = await Promise.all([
                import("@/lib/tauri/transport-tauri"),
                import("@tauri-apps/api/event"),
              ])
              if (cancelled || getActiveRemoteTransport()) return false
              releaseConsentGate()
              let release!: () => void
              const ready = new Promise<void>((resolve) => {
                release = resolve
              })
              const gate = { held: false, release }
              ownedConsentGate = gate
              window.__consentListenerGate = gate
              local = new TauriTransport(async (event, handler, options) => {
                if (event === "automation:consent-request") {
                  gate.held = true
                  await ready
                }
                return listen(event, handler, options)
              })
            } else {
              releaseConsentGate()
            }
            transportModule.setTransport(new RoutingTransport(local))
            return true
          } finally {
            restartInFlight = false
          }
        }

        const ACCOUNT_DB_PREFIX = "cognia-account-"

        window.__cogniaResetDb = async () => {
          // The main Dexie db is account-scoped (`cognia-account-<id>`). When the
          // active account DB is already open in this document, clear every table
          // in-place instead of calling `indexedDB.deleteDatabase()`: deleting an
          // open DB triggers IDB `onblocked` against live hydrators/bridges and
          // discards dynamic plugin tables registered by `PluginRuntimeInitializer`.
          const currentDb = getDb()
          const prevName = currentDb.name
          if (currentDb.isOpen() && prevName.startsWith(ACCOUNT_DB_PREFIX)) {
            await Promise.all(currentDb.tables.map((table) => table.clear().catch(() => undefined)))
            const { seedBuiltIns } = await import("@/lib/db/seed")
            await seedBuiltIns().catch(() => undefined)
          } else {
            try {
              await currentDb.delete()
            } catch {
              // DatabaseClosedError is normal during repeated resets; the cache
              // drop below recovers.
            }
            __resetDbForTesting()
            if (prevName.startsWith(ACCOUNT_DB_PREFIX)) {
              let slug = prevName.slice(ACCOUNT_DB_PREFIX.length)
              if (slug.endsWith("-encrypted-v1")) {
                slug = slug.slice(0, -"-encrypted-v1".length)
              }
              const targetIdx = slug.indexOf("-target-")
              activateAccountDatabase(
                targetIdx === -1 ? slug : slug.slice(0, targetIdx),
                targetIdx === -1 ? undefined : slug.slice(targetIdx + "-target-".length)
              )
            }
            getDb()
            await whenSeeded()
          }
          const db = getDb()
          await db.workflows.clear()
          await db.workflowRuns.clear()
          await db.workflowRunEvents.clear().catch(() => undefined)
          await db.characters.clear().catch(() => undefined)
          await db.teams.clear().catch(() => undefined)
          await db.skills.clear().catch(() => undefined)
          await db.connectorDrafts.clear().catch(() => undefined)
          const { useAgentTeamStore } = await import("@/stores/squads/agent-team-store/store")
          useAgentTeamStore.setState({
            teams: {},
            teammates: {},
            tasks: {},
            messages: {},
            events: [],
            consensus: {},
            sharedMemory: {},
            delegations: {},
            activeTeamId: null,
          })
          // Safe to wipe wholesale: the unlocked-account state the gate reads is
          // never stored here. The dedicated E2E browser artifact re-derives it
          // from the account registry (a separate DB, untouched by this reset)
          // on every load — see `lib/accounts/dev-auto-unlock.ts`.
          window.localStorage.clear()
          window.sessionStorage.clear()
          // Mock base URLs survive a reset by design — specs configure them
          // once via __cogniaSetMockBaseUrls and expect them to stick.
        }

        window.__cogniaSeedWorkflow = async (kind, params) => {
          const { createWorkflow } = await import("@/lib/db/workflows")
          const draft = buildWorkflowFixture(kind, params)
          const wf = await createWorkflow(draft)
          return wf.id
        }

        // Seed an ARBITRARY workflow graph (not a predefined fixture kind). Runs
        // inside the app bundle so `@/`-aliased imports resolve — they do NOT in
        // raw page.evaluate under Turbopack dev. Specs that need a bespoke graph
        // (e.g. a node engineered to fail) use this instead of `import()`ing
        // `@/lib/db/workflows` from page context.
        window.__cogniaSeedRawWorkflow = async (draft) => {
          const { createWorkflow } = await import("@/lib/db/workflows")
          const wf = await createWorkflow(draft as Parameters<typeof createWorkflow>[0])
          return wf.id
        }

        // Native fixtures share an account DB; cleanup must not reset it.
        window.__cogniaDeleteWorkflow = async (workflowId) => {
          const { deleteWorkflow } = await import("@/lib/db/workflows")
          await deleteWorkflow(workflowId)
        }

        // Read a workflow's runs (with embedded events) straight from the
        // account-scoped Dexie db. The bridge runs in the app bundle, so this
        // works where a page.evaluate `import("@/lib/db/schema")` would fail to
        // resolve. Lets specs assert REAL run outcomes (status / events / branch
        // arm / iteration count) instead of pill visibility.
        window.__cogniaReadRuns = async (workflowId) => {
          const db = getDb()
          const rows = await db.workflowRuns
            .where("workflowId")
            .equals(workflowId)
            .sortBy("startedAt")
          // The per-step timeline lives in a SEPARATE table (`workflowRunEvents`,
          // keyed by `runId`), not embedded on the run row — so a spec asserting
          // "the failing step carries an error" must read both. We fold the
          // timeline (oldest → newest) plus the run-level `error` into each run.
          return Promise.all(
            rows.map(async (r) => {
              const row = r as unknown as {
                id: string
                status: string
                startedAt?: number
                completedAt?: number
                error?: unknown
              }
              const events = await db.workflowRunEvents
                .where("runId")
                .equals(row.id)
                .sortBy("sequence")
              return {
                id: row.id,
                status: row.status,
                startedAt: row.startedAt,
                completedAt: row.completedAt,
                error: row.error,
                events: events as unknown as Array<Record<string, unknown>>,
              }
            })
          )
        }

        window.__cogniaReadExecutionRuns = async (sessionId) => {
          const { listExecutionRuns, listExecutionRunEvents } =
            await import("@/lib/db/execution-runs")
          const runs = await listExecutionRuns({ sessionId, limit: Number.MAX_SAFE_INTEGER })
          return Promise.all(
            runs.map(async (run) => ({ ...run, events: await listExecutionRunEvents(run.id) }))
          )
        }

        window.__cogniaReadMessages = async () => {
          const db = getDb()
          const rows = await db.messages.toArray()
          return rows.map((row) => ({
            database: db.name,
            sessionId: row.sessionId,
            role: row.role,
            text: (row.parts ?? []).map((part) => (part.type === "text" ? part.text : "")).join(""),
          }))
        }

        window.__cogniaReadSessions = async () => {
          const db = getDb()
          return (await db.sessions.toArray()).map((row) => ({
            database: db.name,
            id: row.id,
            projectId: row.projectId,
            executionContext: row.executionContext,
          }))
        }

        window.__cogniaE2ETelegram = async () => (await import("./e2e-telegram")).telegramFixture
        window.__cogniaE2EOutbound = {
          async seed(rows) {
            await getDb().outboundQueue.bulkPut(rows)
          },
          async read() {
            const db = getDb()
            const [jobs, audit] = await Promise.all([
              db.outboundQueue.toArray(),
              db.connectorAudit.toArray(),
            ])
            return { jobs, audit }
          },
        }

        window.__cogniaSeedCharacter = async (draft) => {
          const { createCharacter } = await import("@/lib/db/characters")
          const c = await createCharacter({
            name: draft.name,
            systemPrompt: draft.systemPrompt ?? "You are helpful.",
          })
          return c.id
        }

        window.__cogniaE2EIssues = createE2EIssueFixtures({
          activeWorkspaceId: () => useProjectStore.getState().activeProjectId,
        })

        window.__cogniaSeedSidebarHistory = async (rows) => {
          const last = rows.at(-1)
          if (!last) return []
          const scope = { ...captureDatabaseScope(), db: getDb() }
          const [{ createSession }, { newRowId }] = await Promise.all([
            import("@/lib/db/sessions"),
            import("@/lib/db/row-id"),
          ])
          const newest = await createSession(
            { title: last.title, folderId: last.folderId, programmaticCreator: "dev-fixture" },
            scope
          )
          const history = rows.slice(0, -1).map(({ title, folderId }, index) => {
            const time = newest.createdAt - (rows.length - 1 - index)
            return {
              ...newest,
              id: newRowId("s", time),
              title,
              folderId,
              createdAt: time,
              updatedAt: time,
            }
          })
          scope.assertActive()
          if (history.length) await scope.db.sessions.bulkAdd(history)
          scope.assertActive()
          return [...history.map((row) => row.id), newest.id]
        }

        window.__cogniaSeedConversation = async (draft) => {
          const { createSession } = await import("@/lib/db/sessions")
          const { buildPerfConversation, createNoiseImageDataUrl, measurePerfWorkload } =
            await import("./chat-perf-fixtures")
          const session = await createSession({
            title: draft.title ?? "Anchors spec",
            ...(draft.folderId ? { folderId: draft.folderId } : {}),
            ...(draft.teamId ? { kind: "team" as const, teamId: draft.teamId } : {}),
            programmaticCreator: "dev-fixture",
          })
          const longEdge = draft.media?.imageLongEdge ?? 1568
          const { messages } = buildPerfConversation({
            sessionId: session.id,
            turns: draft.turns,
            media: draft.media,
            makeImage: (index) => createNoiseImageDataUrl(longEdge, index + 1),
            baseTime: Date.now(),
          })
          if (messages.length > 0) {
            const { persistMessages } = await import("@/lib/db/messages")
            await persistMessages(session.id, messages as never)
          }
          return {
            sessionId: session.id,
            messageIds: messages.map((m) => m.id),
            workload: measurePerfWorkload(messages),
          }
        }

        window.__cogniaStreamReply = async ({
          sessionId,
          chars,
          tokensPerSecond = 100,
          ...tools
        }) => {
          const [{ playTurn, scriptTurn }, { buildStreamingReply }] = await Promise.all([
            import("./replay-turn"),
            import("./chat-perf-fixtures"),
          ])
          const turnId = `stream-reply-${Date.now()}`
          const text = buildStreamingReply(chars)
          return playTurn(
            sessionId,
            scriptTurn({ sessionId, turnId, text, ...tools }),
            tokensPerSecond
          )
        }

        const seedPlan: NonNullable<Window["__cogniaSeedPlan"]> = async (draft) => {
          const { createPlan, appendPlanEvent } = await import("@/lib/db/plans")
          const { materializeSteps, linearAgentTurnSteps } = await import("@/lib/agent/plan/steps")
          const { computePlanCounts, DEFAULT_PLAN_CONFIG } =
            await import("@cognia/plugin-contract/types/agent/plan")
          const titles = draft.stepTitles ?? ["Seed the data", "Verify the result"]
          const steps = materializeSteps(linearAgentTurnSteps(titles))
          const status = draft.status ?? "awaiting_approval"
          const plan = await createPlan({
            id: crypto.randomUUID(),
            sessionId: draft.sessionId,
            title: draft.title ?? "Seeded plan",
            source: draft.source ?? "manual",
            executionMode: "in_session",
            steps,
            status,
            ...computePlanCounts(steps),
            config: DEFAULT_PLAN_CONFIG,
            refinementCount: 0,
            generationId: crypto.randomUUID(),
            ...(status !== "awaiting_approval" && status !== "draft"
              ? { endedAt: Date.now() }
              : {}),
            metadata: draft.planText ? { planText: draft.planText } : {},
          })
          await appendPlanEvent({
            planId: plan.id,
            kind: "plan_created",
            ts: Date.now(),
            payload: {
              kind: "plan_created",
              source: plan.source,
              totalSteps: plan.totalSteps,
              executionMode: plan.executionMode,
            },
          })
          return plan.id
        }
        window.__cogniaSeedPlan = seedPlan

        const stagedConversations = new Map<string, StagedConversation>()
        window.__cogniaSeedStagedConversation = async (script) => {
          const [
            { createSession },
            { commitMessageDelta },
            { useChatStore },
            { useArtifactStore },
            { createStagedConversation },
          ] = await Promise.all([
            import("@/lib/db/sessions"),
            import("@/lib/db/messages"),
            import("@/stores/chat/chat-store"),
            import("@/stores/artifact/artifact-store"),
            import("./demo-stage-seed"),
          ])
          // Same readiness rule as `__cogniaSeedSquad`: until the account is
          // unlocked the session would land in the pre-unlock database, and the
          // chat list the camera films would never show it.
          const { useAccountStore } = await import("@/stores/account/account-store")
          const readyBy = Date.now() + 20_000
          while (!useAccountStore.getState().unlockedAccountId && Date.now() < readyBy) {
            await new Promise((resolve) => setTimeout(resolve, 100))
          }
          if (!useAccountStore.getState().unlockedAccountId) {
            throw new Error("Staged conversation: the account did not unlock within 20s")
          }
          const session = await createSession({
            title: script.title,
            programmaticCreator: "dev-fixture",
          })
          const conversation = createStagedConversation(session.id, script, {
            persist: (sessionId, upserts) =>
              commitMessageDelta(sessionId, { upserts: upserts as never }),
            publish: (sessionId, messages) =>
              useChatStore.getState().replaceMessagesForSession(sessionId, messages as never),
            seedPlan: (draft) =>
              seedPlan({ ...draft, status: "awaiting_approval", source: "exit_plan_mode" }),
            requestApproval: (approval) => useChatStore.getState().pushApproval(approval),
            createArtifact: (params) =>
              useArtifactStore.getState().createArtifact(params as never).id,
            sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
            now: () => Date.now(),
          })
          stagedConversations.set(session.id, conversation)
          return { sessionId: session.id, stageCount: conversation.stageCount }
        }
        window.__cogniaAdvanceStage = async (sessionId) => {
          const conversation = stagedConversations.get(sessionId)
          if (!conversation) throw new Error(`No staged conversation for session ${sessionId}`)
          return conversation.advance()
        }

        window.__cogniaSeedTeam = async (draft) => {
          const { createTeam } = await import("@/lib/db/teams")
          return (await createTeam(draft)).id
        }

        window.__cogniaSeedSquad = async (draft) => {
          const { useAgentTeamStore } = await import("@/stores/squads/agent-team-store/store")
          const [{ useAccountStore }, { getSquadRuntimeState, runSquadBootstrap }] =
            await Promise.all([
              import("@/stores/account/account-store"),
              import("@/lib/squads/bootstrap"),
            ])
          // The bootstrap runs once the account is unlocked and the mirror is
          // written against the account database. Seeding before both would
          // put the row in memory only (or in the legacy database).
          const readyBy = Date.now() + 20_000
          while (Date.now() < readyBy) {
            const state = getSquadRuntimeState()
            if (useAccountStore.getState().unlockedAccountId && state === "ready") {
              break
            }
            if (useAccountStore.getState().unlockedAccountId && state === "failed") {
              await runSquadBootstrap().done.catch(() => undefined)
              if (getSquadRuntimeState() === "ready") break
            }
            await new Promise((resolve) => setTimeout(resolve, 100))
          }
          const team = useAgentTeamStore.getState().createTeam({
            name: draft.name,
            task: draft.task,
            description: "",
          })
          // The fleet list is workspace-scoped. A row with no projectId is
          // filtered out of the very list the spec is looking at.
          if (!team.projectId) {
            const { useProjectStore } = await import("@/stores/project/project-store")
            const activeProjectId = useProjectStore.getState().activeProjectId
            if (activeProjectId) {
              useAgentTeamStore.getState().updateTeam(team.id, { projectId: activeProjectId })
            }
          }
          // The mirror debounces store writes by 400 ms. A spec that navigates
          // right after seeding must find the row in Dexie, not only in memory.
          const { getDb, withDbReopenRetry } = await import("@/lib/db/schema")
          const deadline = Date.now() + 5_000
          let mirrored = false
          while (Date.now() < deadline) {
            const found = await withDbReopenRetry(() => getDb().agentTeams.get(team.id)).catch(
              () => undefined
            )
            if (found) {
              mirrored = true
              break
            }
            await new Promise((resolve) => setTimeout(resolve, 100))
          }
          if (!mirrored) {
            const [{ getSquadRuntimeState }, { useAccountStore }, bridge] = await Promise.all([
              import("@/lib/squads/bootstrap"),
              import("@/stores/account/account-store"),
              import("@/stores/squads/agent-team-store/dexie-bridge"),
            ])
            throw new Error(
              `seeded squad ${team.id} never reached Dexie (projectId=${String(team.projectId)}, runtime=${getSquadRuntimeState()}, unlocked=${String(useAccountStore.getState().unlockedAccountId)}, db=${getDb().name}, bridge=${JSON.stringify(bridge.getAgentTeamDexieBridgeDiagnostics())})`
            )
          }
          return team.id
        }

        window.__cogniaSeedSquadRun = async (draft) => {
          const [
            { createSquadRunRecords },
            { getDb },
            { runEventJournal, semanticRunEvent },
            { useAgentTeamStore },
            { AGENT_TEAM_SECURITY_CONFIG_KEYS },
            { deriveExternalSessionPermission, teamPermissionCeiling },
          ] = await Promise.all([
            import("@/lib/squads/squad/squad-run-records"),
            import("@/lib/db/schema"),
            import("@/lib/db/execution-runs"),
            import("@/stores/squads/agent-team-store/store"),
            import("@cognia/plugin-contract/types/agent/agent-team-runtime"),
            import("@/lib/ai/agent/external/policy/permission-cascade"),
          ])
          const team = useAgentTeamStore.getState().getTeam(draft.teamId)
          if (!team) throw new Error(`Cannot seed a run for missing Squad ${draft.teamId}`)
          const permissionCeiling = deriveExternalSessionPermission(
            {},
            teamPermissionCeiling(team.config)
          )
          permissionCeiling.permissionMode ??= "default"
          // Match the real launch seam: recovery must read the launch authority,
          // never silently inherit later changes to the Squad's live config.
          const executionConstraints: AgentTeamExecutionConstraints = JSON.parse(
            JSON.stringify({
              version: 1,
              origin: "interactive",
              triggeredFrom: { source: "ui" },
              requirePlanApprovalFloor: team.config?.requirePlanApproval === true,
              permissionCeiling,
              teamConfig: Object.fromEntries(
                AGENT_TEAM_SECURITY_CONFIG_KEYS.map((key) => [key, team.config?.[key]])
              ),
            })
          )
          const runId = `run_team_e2e_${Date.now().toString(36)}`
          const startedAt = Date.now()
          const { executionRunId } = await createSquadRunRecords({
            runId,
            teamId: draft.teamId,
            objective: draft.objective,
            origin: "interactive",
            executionConstraints,
            ...(team.projectId ? { projectId: team.projectId } : {}),
            priority: executionConstraints.teamConfig?.resourcePolicy?.priority ?? 0,
            ...(executionConstraints.teamConfig?.environmentRef
              ? { environmentVersionId: executionConstraints.teamConfig.environmentRef.versionId }
              : {}),
            startedAt,
          })
          const status = draft.status ?? "running"
          await getDb().agentTeamRuns.update(runId, {
            status,
            ...(status === "needs_input" ? { recoveryReason: "uncertain_side_effect" } : {}),
            updatedAt: startedAt,
          })
          if (status === "paused") {
            await runEventJournal.append(
              executionRunId,
              semanticRunEvent(
                "run.paused",
                { reason: "operator_pause" },
                { ts: startedAt + 1, sourceEventId: `e2e:${runId}:paused` }
              )
            )
          }
          if (draft.review) {
            const { armSquadReview } = await import("@/lib/squads/gates/squad-review-gate")
            await armSquadReview({
              runId,
              teamId: draft.teamId,
              kind: draft.review,
              instance: "e2e-1",
              subject:
                draft.review === "team_recovery"
                  ? {
                      reason: "uncertain_side_effect",
                      choices: ["retry_same_host", "retry_host", "restart_run", "terminate"],
                      uncertainChildIds: [],
                    }
                  : { crossing: 1 },
            })
          }
          if (draft.seedActiveChild) {
            await getDb().agentTeamChildRuns.put({
              id: `child_e2e_${runId}`,
              runId,
              teamId: draft.teamId,
              teammateId: team.leadId,
              taskId: `task_e2e_${runId}`,
              repositoryId: "primary",
              status: "running",
              attempt: 1,
              startedAt,
              resourceUsage: {
                promptTokens: 0,
                completionTokens: 0,
                totalTokens: 0,
                wallTimeMs: 0,
                toolTimeMs: 0,
                attempts: 1,
                failures: 0,
              },
              createdAt: startedAt,
              updatedAt: startedAt,
            })
          }
          return { runId, executionRunId }
        }

        window.__cogniaSeedSkill = async (draft) => {
          const { createSkill } = await import("@/lib/db/skills")
          const s = await createSkill({
            name: draft.name,
            content: draft.body ?? "",
          })
          return s.id
        }

        window.__cogniaSeedConnectorDraft = async (draft) => {
          const { createDraft } = await import("@/lib/db/connector-drafts")
          const { parseConversationKey } =
            await import("@cognia/plugin-contract/types/connectors/event")
          const parsed = parseConversationKey(draft.conversationKey)
          if (parsed.adapterId !== draft.adapterId) {
            throw new Error(
              `connector draft adapter mismatch: ${draft.adapterId} !== ${parsed.adapterId}`
            )
          }
          const segments: Parameters<typeof createDraft>[0]["segments"] = [
            { type: "text", text: draft.content },
          ]
          const d = await createDraft({
            conversationKey: draft.conversationKey,
            sessionId: "sess_e2e",
            segments,
            outboundPreview: {
              conversationRef: {
                platform: parsed.platform,
                adapterId: parsed.adapterId,
                chatId: parsed.remoteChatId,
                ...(parsed.threadId ? { threadId: parsed.threadId } : {}),
              },
              segments,
              metadata: { idempotencyKey: crypto.randomUUID() },
            },
          })
          return d.id
        }

        window.__cogniaEnqueueOutbound = async (job) => {
          const { enqueue } = await import("@/lib/db/mobile-outbound-queue")
          const row = await enqueue({ command: job.command, payload: job.payload ?? {} })
          return row.id
        }

        window.__cogniaReadMobileOutbound = () => getDb().mobileOutboundQueue.toArray()

        window.__cogniaSeedRun = async (
          workflowId,
          status = "succeeded",
          completedStepIds = []
        ) => {
          const db = getDb()
          const { getWorkflow } = await import("@/lib/db/workflows")
          const workflow = await getWorkflow(workflowId)
          if (!workflow) throw new Error(`No workflow ${workflowId} to seed a run for`)
          const id = `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
          const now = Date.now()
          await db.workflowRuns.put({
            id,
            workflowId,
            status,
            triggerKind: "trigger.manual",
            triggerPayload: {},
            startedAt: now,
            ...(status === "running" ? {} : { completedAt: now + 1000 }),
            workflowSnapshot: workflow,
          })
          await db.workflowRunEvents.bulkPut(
            completedStepIds.map((stepId, index) => ({
              id: `${id}_step_${index}`,
              runId: id,
              stepId,
              sequence: index + 1,
              ts: now + index,
              type: "step_completed" as const,
              payload: { output: { ok: true } },
            }))
          )
          return id
        }

        window.__cogniaSetMockBaseUrls = async (urls) => {
          window.__cogniaMockBaseUrls = { ...window.__cogniaMockBaseUrls, ...urls }
          try {
            window.localStorage.setItem(
              "cognia.e2e.mockBaseUrls.v1",
              JSON.stringify(window.__cogniaMockBaseUrls)
            )
          } catch {
            // localStorage may be quota-limited in mobile-viewport runs.
          }
        }

        window.__cogniaSaveCompanionConfig = async (config) => {
          await saveCompanionConfig(config)
        }
        window.__cogniaClearCompanionConfig = async () => {
          await clearCompanionConfig()
        }
        const companionEventLogs = new Map<string, unknown[]>()
        const companionEventUnsubscribers = new Map<string, () => void>()
        detachCompanionE2E = () => {
          for (const unsubscribe of companionEventUnsubscribers.values()) unsubscribe()
          companionEventUnsubscribers.clear()
          companionEventLogs.clear()
        }
        const liveCompanionTransport = () =>
          transportModule.transport as typeof transportModule.transport & {
            getConnectionState?: () => string
            getActiveTier?: () => string
            reconnectWs?: () => void
            reconnectRtc?: () => string
            disableWebRtcTier?: () => void
          }
        const companionRequest = async (
          method: "GET" | "POST" | "PUT" | "DELETE",
          path: string,
          body?: unknown
        ): Promise<{ status: number; body: unknown }> => {
          if (!path.startsWith("/") || path.includes("#")) {
            throw new Error("Companion E2E request path must be absolute and fragment-free")
          }
          const config = loadCompanionConfig()
          if (!config) throw new Error("Companion E2E request requires an active pairing")
          const [{ companionAuthorizationHeaders }, { pinnedFetch }] = await Promise.all([
            import("@/lib/tauri/companion-auth"),
            import("@/lib/tauri/pinned-fetch"),
          ])
          const headers: Record<string, string> = await companionAuthorizationHeaders(
            config,
            method,
            new URL(path, config.baseUrl).pathname
          )
          let serializedBody: string | undefined
          if (body !== undefined) {
            headers["Content-Type"] = "application/json"
            serializedBody = JSON.stringify(body)
          }
          const response = await pinnedFetch(`${config.baseUrl.replace(/\/+$/, "")}${path}`, {
            method,
            headers,
            body: serializedBody,
            serverFingerprint: config.serverFingerprint,
          })
          const responseBody = await response.json().catch(() => null)
          return { status: response.status, body: responseBody }
        }
        const runtimeSummary = async () => {
          const { getActiveRuntimeTargetContext } =
            await import("@/lib/runtime/runtime-target-context")
          const context = getActiveRuntimeTargetContext()
          if (!context) return null
          const config = loadCompanionConfig()
          return {
            accountId: context.accountId,
            targetId: context.targetId,
            databaseName: getDb().name,
            deviceId: config?.deviceId ?? null,
            baseUrl: config?.baseUrl ?? null,
          }
        }
        window.__cogniaE2ECompanion = {
          call(method, params) {
            return liveCompanionTransport().call(method, params)
          },
          request: companionRequest,
          async pair(pairPayload) {
            const { registerPairPayload } = await import("@/components/connectivity/pair/pair-api")
            const result = await registerPairPayload(pairPayload)
            if (result.kind !== "ok") throw new Error(result.message)
            await saveCompanionConfig(result.config)
            const summary = await runtimeSummary()
            if (!summary || !summary.deviceId || !summary.baseUrl) {
              throw new Error("Pairing completed without an active Companion runtime target")
            }
            return {
              ...summary,
              deviceId: summary.deviceId,
              baseUrl: summary.baseUrl,
            }
          },
          async targets() {
            const [{ getActiveRuntimeTargetContext }, { RuntimeTargetRegistry }] =
              await Promise.all([
                import("@/lib/runtime/runtime-target-context"),
                import("@/lib/runtime/target-registry"),
              ])
            const context = getActiveRuntimeTargetContext()
            if (!context) return []
            const registry = new RuntimeTargetRegistry()
            try {
              return (await registry.listTargets(context.accountId)).map((target) => ({
                id: target.id,
                kind: target.kind,
                baseUrl: target.baseUrl,
                deviceId: target.deviceId,
              }))
            } finally {
              registry.close()
            }
          },
          async switchTarget(targetId) {
            const [{ getActiveRuntimeTargetContext }, { switchAccountRuntimeTarget }] =
              await Promise.all([
                import("@/lib/runtime/runtime-target-context"),
                import("@/lib/runtime/account-runtime-target"),
              ])
            const context = getActiveRuntimeTargetContext()
            if (!context) throw new Error("Runtime target switching requires an active account")
            await switchAccountRuntimeTarget(context.accountId, targetId)
          },
          runtime: runtimeSummary,
          subscribe(event) {
            if (companionEventUnsubscribers.has(event)) return
            const log = companionEventLogs.get(event) ?? []
            companionEventLogs.set(event, log)
            companionEventUnsubscribers.set(
              event,
              liveCompanionTransport().subscribe(event, (payload) => log.push(payload))
            )
          },
          unsubscribe(event) {
            companionEventUnsubscribers.get(event)?.()
            companionEventUnsubscribers.delete(event)
          },
          events(event) {
            return [...(companionEventLogs.get(event) ?? [])]
          },
          connectionState() {
            return liveCompanionTransport().getConnectionState?.() ?? null
          },
          activeTier() {
            return liveCompanionTransport().getActiveTier?.() ?? null
          },
          reconnectWs() {
            liveCompanionTransport().reconnectWs?.()
          },
          reconnectRtc() {
            return liveCompanionTransport().reconnectRtc?.() ?? "no-tier"
          },
          disableRtc() {
            liveCompanionTransport().disableWebRtcTier?.()
          },
        }
        window.__cogniaSetSettings = async (patch) => {
          const { useSettingsStore } = await import("@/stores/settings")
          type SavePatch = Parameters<ReturnType<typeof useSettingsStore.getState>["save"]>[0]
          await useSettingsStore.getState().save(patch as SavePatch)
        }

        window.__cogniaE2EOpenUrlCalls = []
        window.__cogniaE2EOpenUrl = (url) => {
          window.__cogniaE2EOpenUrlCalls!.push(url)
        }
        // Rehydrate any previously-set mock base URLs so a navigation that
        // re-mounts the bridge doesn't drop the configuration.
        try {
          const raw = window.localStorage.getItem("cognia.e2e.mockBaseUrls.v1")
          if (raw) window.__cogniaMockBaseUrls = JSON.parse(raw) as MockBaseUrls
        } catch {
          // ignore malformed storage
        }

        if (!cancelled) {
          window.__cogniaTestGlobalsReady = true
        }
      })().catch((err) => {
        if (cancelled) return
        window.__cogniaTestGlobalsFailure = "bridge"
        console.error("expose-test-globals failed to wire", err)
      })

      return () => {
        cancelled = true
        unsubscribeAccountUnlocked?.()
        delete window.__cogniaTestGlobalsFailure
        detachCompanionE2E()
        delete window.__cogniaE2EAutomation
        delete window.__cogniaE2ERegionPicker
        delete window.__cogniaE2ERestartLocalTransport
        releaseConsentGate()
        delete window.__cogniaResetDb
        delete window.__cogniaSeedWorkflow
        delete window.__cogniaDeleteWorkflow
        delete window.__cogniaReadMessages
        delete window.__cogniaReadSessions
        delete window.__cogniaReadExecutionRuns
        delete window.__cogniaE2EOutbound
        delete window.__cogniaE2ETelegram
        delete window.__cogniaSeedCharacter
        delete window.__cogniaSeedConversation
        delete window.__cogniaSeedSidebarHistory
        delete window.__cogniaStreamReply
        delete window.__cogniaSeedPlan
        delete window.__cogniaSeedTeam
        delete window.__cogniaSeedSquad
        delete window.__cogniaSeedSquadRun
        delete window.__cogniaSeedSkill
        delete window.__cogniaSeedConnectorDraft
        delete window.__cogniaSeedStagedConversation
        delete window.__cogniaAdvanceStage
        delete window.__cogniaReadMobileOutbound
        delete window.__cogniaEnqueueOutbound
        delete window.__cogniaSeedRun
        delete window.__cogniaSetMockBaseUrls
        delete window.__cogniaMockBaseUrls
        delete window.__cogniaSaveCompanionConfig
        delete window.__cogniaClearCompanionConfig
        delete window.__cogniaE2ECompanion
        delete window.__cogniaSetSettings
        delete window.__cogniaE2EOpenUrl
        delete window.__cogniaE2EOpenUrlCalls
        delete window.__cogniaE2ECodexDiscovery
        delete window.__cogniaE2EOcrMock
        delete window.__cogniaE2EIssues
        window.__cogniaE2EWebRtc?.close()
        delete window.__cogniaE2EWebRtc
        delete window.__cogniaE2EWebRtcEvents
        window.__cogniaE2EWebRtcReady = false
        window.__cogniaTestGlobalsReady = false
        delete window.__cogniaAccountUnlocked
      }
    }
  }, [])

  return null
}
