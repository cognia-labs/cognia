/**
 * Plugin Automation API (`ctx.automation`) — drives the real desktop through
 * the Computer Use surface (ADR-0020). Wraps the `lib/automation/client.ts`
 * `desktop.*` command set, tagging every call with `surface: "plugin"` + the
 * plugin id so the Rust per-surface permission gate (tier / whitelist /
 * per-call consent overlay) fires for the plugin surface.
 *
 * TWO gates stack here:
 *   1. The TS PermissionGuard (`createGuardedAPI`) — the plugin must declare
 *      the matching `automation:*` manifest permission, or the call throws.
 *   2. The Rust automation policy — even with the manifest permission, the
 *      host's per-plugin tier / whitelist / per-call consent still applies,
 *      the global kill-switch hard-stops everything, and `enabled: false`
 *      keeps the whole surface off. The plugin never sees the host's settings.
 *
 * Deliberately exposes ONLY the action surface. Host-admin operations
 * (settings get/set, kill-switch, consent respond, virtual-display setup,
 * audit snapshot) are NOT exposed — a plugin must not reconfigure or disarm
 * the user's automation guardrails (parity with `ctx.perf` omitting sampler
 * control). Every permission here is classified DANGEROUS.
 *
 * Desktop-only: on web / mobile the underlying transport rejects with
 * UNSUPPORTED_PLATFORM.
 */

import { backgroundWindow, desktop, type CallContext } from "@/lib/automation/client"
import { useChatStore } from "@/stores/chat"
import { getActiveComputerUseSettings } from "@/lib/plugin/security/computer-use-active-settings"
import { captureScreenshot } from "@/lib/ui/screenshot"
import {
  HOST_FALLBACK_RUNTIME_REF,
  sandboxSessionRuntime,
  type SandboxRuntimeRef,
} from "@/lib/sandbox/session-runtime"
import { clickScreenText, findScreenText } from "@/lib/automation/ocr-click"
import { desktopWindowOf, type DesktopWindow } from "@/lib/automation/desktop-window"
import {
  withComputerUsePipActivity as withPipActivity,
  publishComputerUsePipFrame,
  suppressComputerUsePipForCapture,
  setComputerUsePipTarget,
} from "@/lib/automation/computer-use-pip"
import { createGuardedAPI } from "@/lib/plugin/security/permission-guard"
import { sessionDesktopElementPins } from "@/lib/chat/desktop-element-pins"
import { desktopElementTitle } from "@/lib/chat/desktop-element-selection"
import type { HostGetAppStateOptions, PinnedElementRequest } from "@/lib/automation/types"
import type {
  PluginAutomationAPI,
  PluginComputerUseOrigin,
} from "@cognia/plugin-contract/lib/plugin/api/automation-api"
export type {
  PluginAutomationAPI,
  PluginComputerUseOrigin,
} from "@cognia/plugin-contract/lib/plugin/api/automation-api"

interface AutomationRuntime {
  desktop: typeof desktop
  captureDisplay: typeof captureScreenshot
  getComputerUseSettings: typeof getActiveComputerUseSettings
  /** Focused chat session, used ONLY to scope consent — never placement. */
  focusedSessionId: () => string | undefined
  sandbox: Pick<
    typeof sandboxSessionRuntime,
    "activeRefForSession" | "decorateComputerUseContext"
  > & { hostFallbackRuntimeRef: SandboxRuntimeRef }
  /**
   * The desktop controls a conversation pinned with the region picker, as the
   * automation worker looks them up (`lib/chat/desktop-element-pins.ts`).
   */
  pinnedElements: (sessionId: string) => Promise<PinnedElementRequest[]>
  /** The only window the conversation may use, `null` for none, absent for no limit. */
  chosenWindow: (sessionId: string) => Promise<DesktopWindow | null | undefined>
}

async function conversationPinnedElements(sessionId: string): Promise<PinnedElementRequest[]> {
  return (await sessionDesktopElementPins(sessionId)).map((pin) => ({
    referenceId: pin.referenceId,
    locator: pin.reference.locator,
    fingerprint: pin.reference.fingerprint,
    label: desktopElementTitle(pin.reference),
  }))
}

const defaultAutomationRuntime: AutomationRuntime = {
  desktop,
  captureDisplay: captureScreenshot,
  getComputerUseSettings: getActiveComputerUseSettings,
  focusedSessionId: () => useChatStore.getState().activeSessionId ?? undefined,
  sandbox: {
    hostFallbackRuntimeRef: HOST_FALLBACK_RUNTIME_REF,
    activeRefForSession: (sessionId) => sandboxSessionRuntime.activeRefForSession(sessionId),
    decorateComputerUseContext: (ref, base) =>
      sandboxSessionRuntime.decorateComputerUseContext(ref, base),
  },
  pinnedElements: conversationPinnedElements,
  chosenWindow: async (sessionId) =>
    desktopWindowOf(await (await import("@/lib/db/sessions")).getSession(sessionId)),
}

/**
 * The pins a read of an application's state carries: the conversation's own,
 * never the caller's, so a node marked `pinned` is always one the person
 * pointed at. Only this desktop's: a sandbox or managed desktop is another
 * machine, where a locator minted here finds nothing. A failed lookup leaves
 * them out rather than failing the read.
 */
async function hostPinnedElements(
  runtime: AutomationRuntime,
  origin: PluginComputerUseOrigin | undefined,
  callCtx: CallContext
): Promise<PinnedElementRequest[]> {
  if (!origin?.sessionId || callCtx.sandboxConnectionId) return []
  try {
    return await runtime.pinnedElements(origin.sessionId)
  } catch (error) {
    console.warn("computer use: the conversation's pinned controls could not be read", error)
    return []
  }
}

function requireUnboundSession(sessionId?: string) {
  if (sessionId && backgroundWindow.reserved({ source: "chat", sessionId })) {
    throw new Error("WINDOW_HOST_ONLY")
  }
}

// A legacy Host can silently ignore unknown fields. Reject window mode at
// the plugin boundary, including a handle nested in an action target.
function appOnly<T>(input: T, depth = 0): T {
  if (!input || typeof input !== "object") return input
  for (const field of [
    "windowRef",
    "candidateId",
    "strictBackgroundWindow",
    "strictBackgroundWindowSlots",
    "strictBackgroundWindowFind",
    "findText",
    "slot",
    "bindingGeneration",
    "includeScreenshot",
    "operationId",
    "waitId",
    "goal",
    "alias",
  ]) {
    if (field in input) throw new Error("WINDOW_HOST_ONLY")
  }
  if (depth < 3)
    for (const key of ["state", "target", "handle", "action", "from", "opts", "elementRef"]) {
      if (key in input) appOnly((input as Record<string, unknown>)[key], depth + 1)
    }
  return input
}

async function buildComputerUseCallContext(
  pluginId: string,
  origin: PluginComputerUseOrigin | undefined,
  runtime: AutomationRuntime,
  fallbackScope?: { sessionId: string | undefined }
): Promise<CallContext> {
  const context: CallContext = { surface: "computerUse", pluginId }
  // Consent scoping falls back to the focused session when the caller has no
  // session of its own (workflow node, plan step, External Bridge, a
  // plugin-to-plugin call). Without the fallback a character configured with
  // `requireConsent: true` silently loses the per-call overlay for exactly
  // those callers, because `forceTier` is only ever set from a session id.
  const focusedSessionId = runtime.focusedSessionId()
  const consentSessionId =
    origin?.sessionId ?? (fallbackScope ? fallbackScope.sessionId : focusedSessionId)
  appOnly(origin)
  requireUnboundSession(consentSessionId)
  if (consentSessionId) {
    context.sessionKey = consentSessionId
    // A plugin-provided session id is provenance, not authority: it may not be
    // used to LOWER the tier, so the focused session's stricter setting still
    // applies when the two disagree. It must not RAISE the tier either.
    // Treating the mere presence of an origin as a consent demand upgrades
    // every `Decision::Allow` to `RequireConsent`, which puts an approval
    // overlay in front of every step of a chat-driven run and makes the
    // Whitelist / Off tiers unreachable. Only `requireConsent` decides.
    if (
      runtime.getComputerUseSettings(consentSessionId)?.requireConsent === true ||
      (focusedSessionId !== consentSessionId &&
        runtime.getComputerUseSettings(focusedSessionId)?.requireConsent === true)
    ) {
      context.forceTier = "perCall"
    }
  }
  if (origin?.messageId) context.turnKey = origin.messageId
  // Read for every call, so work can never outlive or miss its limit.
  const window = origin?.sessionId ? await runtime.chosenWindow(origin.sessionId) : undefined
  if (window === null) {
    throw new Error("No window was chosen for this work, so it may not use the desktop.")
  }
  if (window) {
    context.onlyWindow = { processId: window.processId, windowId: window.windowId }
    // The chat does not ask about these steps (`leaveAskingToDesktop`).
    context.forceTier = "perCall"
  }

  // Placement deliberately does NOT take the focused-session fallback: it is
  // fine for scoping consent, but here it would borrow another conversation's
  // binding and drive the operator's own desktop for a session bound to a
  // remote target. Callers with no session keep the host/local placement.
  // The send's own immutable binding wins; the session's current binding is
  // the recovery for a ref that did not survive the hop (the CLI rail).
  const runtimeRef =
    origin?.sandboxRuntimeRef ??
    runtime.sandbox.activeRefForSession(origin?.sessionId) ??
    runtime.sandbox.hostFallbackRuntimeRef
  // Preserve the bound record's characterId as well as its routing id. The
  // focused session scopes consent only and cannot supply delegation identity.
  const resolved = await runtime.sandbox.decorateComputerUseContext(runtimeRef, context)
  requireUnboundSession(consentSessionId)
  origin?.signal?.throwIfAborted()
  // Which screen a call uses is placement too: only the conversation that
  // makes it decides, and a sandbox has its own screen.
  if (
    !resolved.sandboxConnectionId &&
    runtime.getComputerUseSettings(origin?.sessionId)?.screenOffMode === true
  ) {
    return { ...resolved, screenOffMode: true }
  }
  return resolved
}

/** Push a captured frame to the live view, skipping withheld (deduped) ones. */
function publishFrame(
  sessionKey: string | undefined,
  screenshot: {
    bytes: string
    width: number
    height: number
    capturedAt?: number
    format?: "png" | "jpeg"
  } | null,
  activityId: number | null,
  targetConnectionId: string | null = null
): void {
  if (!screenshot?.bytes) return
  publishComputerUsePipFrame(
    sessionKey,
    {
      output: screenshot.bytes,
      width: screenshot.width,
      height: screenshot.height,
      capturedAt: screenshot.capturedAt,
      format: screenshot.format,
      targetConnectionId,
    },
    activityId
  )
}

/** Create a permission-gated plugin API with run-scoped operator feedback. */
export function createAutomationAPI(
  pluginId: string,
  runtime: AutomationRuntime = defaultAutomationRuntime
): PluginAutomationAPI {
  // The plugin never supplies the call context — we always stamp the plugin
  // surface + id so it can neither impersonate another surface nor drop its id.
  const ctx = { surface: "plugin", pluginId } as const
  const legacyRead = async <T>(run: () => Promise<T>) => {
    requireUnboundSession(runtime.focusedSessionId())
    return run()
  }

  const appActivity = <T>(
    action: string,
    origin: PluginComputerUseOrigin | undefined,
    run: (context: CallContext, activityId: number | null) => Promise<T>,
    appSessionId = "desktop",
    label?: string
  ) => {
    const sessionKey = origin?.sessionId ?? runtime.focusedSessionId()
    const runtimeRef =
      origin?.sandboxRuntimeRef ??
      runtime.sandbox.activeRefForSession(origin?.sessionId) ??
      runtime.sandbox.hostFallbackRuntimeRef
    return withPipActivity(
      sessionKey,
      action,
      async (activityId) => {
        const context = await buildComputerUseCallContext(
          pluginId,
          { ...origin, sandboxRuntimeRef: runtimeRef },
          runtime,
          { sessionId: sessionKey }
        )
        setComputerUsePipTarget(sessionKey, activityId, context.sandboxConnectionId ?? null)
        return run(context, activityId)
      },
      undefined,
      { id: JSON.stringify([pluginId, appSessionId, runtimeRef]), label }
    )
  }

  const api: PluginAutomationAPI = {
    // read
    capabilities: () => runtime.desktop.capabilities(),
    getFocus: () => legacyRead(() => runtime.desktop.getFocus(ctx)),
    readTree: (root = null, opts = {}) =>
      legacyRead(() => runtime.desktop.readTree(appOnly(root), appOnly(opts), ctx)),
    cursorPosition: () => legacyRead(() => runtime.desktop.cursorPosition(ctx)),
    pickAtPoint: (point) => legacyRead(() => runtime.desktop.pickAtPoint(appOnly(point), ctx)),
    // screenshot
    screenshot: async (opts = {}) => {
      const sessionKey = runtime.focusedSessionId()
      requireUnboundSession(sessionKey)
      appOnly(opts)
      return withPipActivity(
        sessionKey,
        "screenshot",
        async (activityId) => {
          const release = await suppressComputerUsePipForCapture(sessionKey, "local-desktop")
          try {
            requireUnboundSession(sessionKey)
            const screenshot = await runtime.desktop.screenshot(opts, ctx)
            publishFrame(sessionKey, screenshot, activityId)
            return screenshot
          } finally {
            release()
          }
        },
        null
      )
    },
    captureDisplay: () => legacyRead(() => runtime.captureDisplay()),
    listApps: async (origin) =>
      runtime.desktop.listApps(
        await buildComputerUseCallContext(pluginId, origin, runtime),
        origin?.signal
      ),
    getAppState: (sessionId, locator, options = {}, origin) =>
      appActivity(
        "get_app_state",
        origin,
        async (callCtx, activityId) => {
          appOnly(locator)
          appOnly(options)
          const release = await suppressComputerUsePipForCapture(
            callCtx.sessionKey,
            callCtx.sandboxConnectionId ? "none" : "local-desktop"
          )
          const { pinnedElements: _callerPins, ...callerOptions } =
            options as HostGetAppStateOptions
          const pinnedElements = await hostPinnedElements(runtime, origin, callCtx)
          const hostOptions: HostGetAppStateOptions =
            pinnedElements.length > 0 ? { ...callerOptions, pinnedElements } : callerOptions
          let revision
          try {
            requireUnboundSession(callCtx.sessionKey)
            revision = await runtime.desktop.getAppState(
              sessionId,
              locator,
              hostOptions,
              callCtx,
              origin?.signal
            )
          } finally {
            release()
          }
          publishFrame(
            callCtx.sessionKey,
            revision.screenshot,
            activityId,
            callCtx.sandboxConnectionId ?? null
          )
          return revision
        },
        sessionId,
        locator.kind === "displayName"
          ? locator.displayName
          : locator.kind === "bundleId"
            ? locator.bundleId
            : locator.kind === "path"
              ? locator.path.split("/").at(-1)
              : undefined
      ),
    queryElements: async (state, locator, limit = 100, origin) =>
      runtime.desktop.queryElements(
        appOnly(state),
        appOnly(locator),
        limit,
        await buildComputerUseCallContext(pluginId, origin, runtime),
        origin?.signal
      ),
    findText: (args, origin) =>
      appActivity(
        "find_text",
        origin,
        (ctx, activityId) =>
          findScreenText(
            { ...appOnly(args), signal: args.signal ?? origin?.signal, ctx },
            activityId
          ),
        args.state?.sessionId
      ),
    clickText: (args, origin) =>
      appActivity(
        "click_text",
        origin,
        (ctx, activityId) =>
          clickScreenText(
            { ...appOnly(args), signal: args.signal ?? origin?.signal, ctx },
            activityId
          ),
        args.state?.sessionId
      ),
    zoom: (state, region, origin) =>
      appActivity(
        "zoom",
        origin,
        async (callCtx, activityId) => {
          const zoomed = await runtime.desktop.zoom(
            appOnly(state),
            appOnly(region),
            callCtx,
            origin?.signal
          )
          publishFrame(
            callCtx.sessionKey,
            zoomed.screenshot,
            activityId,
            callCtx.sandboxConnectionId ?? null
          )
          return zoomed
        },
        state.sessionId
      ),
    expandElement: async (handle, continuationToken = null, limit = 250, origin) =>
      runtime.desktop.expandElement(
        appOnly(handle),
        continuationToken,
        limit,
        await buildComputerUseCallContext(pluginId, origin, runtime),
        origin?.signal
      ),
    performAction: (request, origin) =>
      appActivity(
        "perform_action",
        origin,
        (ctx) => runtime.desktop.performAction(appOnly(request), ctx, origin?.signal),
        request.target?.kind === "element"
          ? request.target.handle.sessionId
          : request.target?.kind === "pixel"
            ? request.target.target.sessionId
            : undefined
      ),
  }

  return createGuardedAPI(
    pluginId,
    api,
    {
      capabilities: "automation:read",
      getFocus: "automation:read",
      readTree: "automation:read",
      cursorPosition: "automation:read",
      pickAtPoint: "automation:read",
      screenshot: "automation:screenshot",
      captureDisplay: "automation:screenshot",
      listApps: "automation:read",
      getAppState: ["automation:read", "automation:screenshot"],
      queryElements: "automation:read",
      // A zoom hands back screen pixels, so it needs the screenshot permission
      // even though it only re-crops a frame the caller has already been shown.
      zoom: ["automation:read", "automation:screenshot"],
      findText: ["automation:read", "automation:screenshot"],
      clickText: ["automation:read", "automation:screenshot", "automation:click"],
      expandElement: "automation:read",
      performAction: [
        "automation:click",
        "automation:type",
        "automation:pointer",
        "automation:window",
      ],
    },
    {
      egressMethods: [
        "capabilities",
        "getFocus",
        "readTree",
        "cursorPosition",
        "pickAtPoint",
        "screenshot",
        "captureDisplay",
        "listApps",
        "getAppState",
        "queryElements",
        "zoom",
        "findText",
        "clickText",
        "expandElement",
        "performAction",
      ],
    }
  )
}
