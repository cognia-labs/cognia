// Wires the desktop-pet cross-window protocol over a `BroadcastChannel`.
//
// Two roles:
//  - main side (`startMainPetBridge`): the controller window. Subscribes the
//    pet store and broadcasts visual-state / bubble / newly-enqueued one-shots
//    so the overlay mirrors the controller's truth. Listens for "interaction"
//    (replays it as a user `PetEvent`, so XP is awarded exactly once, in the
//    main window) and "request-state" (re-broadcasts the current snapshot for a
//    freshly-opened overlay).
//  - overlay side (`startOverlayPetBridge`): the transparent window. Applies
//    inbound visual-state / one-shot / bubble into its own per-window store and
//    posts "request-state" on start. Exposes `sendInteraction` for the menu.
//
// Both guard environments without `BroadcastChannel` (SSR / older runtimes):
// they degrade to inert disposers so callers never need to feature-check.

import { usePetStore, type PetBubble } from "@/stores/pet/pet-store"
import { emitPetEvent } from "@/lib/pet/events/pet-event-bus"
import {
  decodePetBridgeMessage,
  encodePetBridgeMessage,
  PET_BRIDGE_CHANNEL,
  type PetBridgeBubble,
  type PetBridgeInteractionKind,
  type PetBridgeMessage,
} from "./cross-window-protocol"
import type { PetConsoleTab } from "@/lib/pet/console-tabs"
import type { PetBubbleAction } from "@/lib/pet/bubbles/action"
import type { PetTaskTarget } from "@/lib/pet/tasks/task-list"
import { liveQuery } from "dexie"
import { getPetModel } from "@/lib/db/pet-models"
import { getPetSpritePack } from "@/lib/db/pet-sprite-packs"
import { loadLive2dSkinAsset } from "@/lib/pet/skin-assets"
import { startMainLive2dAssets } from "@/lib/pet/live2d/asset-bridge"
import { startMainSpriteAssets } from "@/lib/pet/sprite-v2/asset-bridge"
import { getWindowRole } from "@/lib/platform/window-role"
import { startMainMediaAssets } from "@/lib/pet/media-packs/asset-bridge"

/** Minimal `BroadcastChannel` surface for DI in tests. */
export interface BroadcastChannelLike {
  postMessage(message: unknown): void
  close(): void
  onmessage: ((event: { data: unknown }) => void) | null
}

/** The slice of the pet store the bridge depends on (subset for DI in tests). */
type PetStoreApi = typeof usePetStore

function createChannel(provided?: BroadcastChannelLike): BroadcastChannelLike | null {
  if (provided) return provided
  if (typeof BroadcastChannel === "undefined") return null
  return new BroadcastChannel(PET_BRIDGE_CHANNEL) as unknown as BroadcastChannelLike
}

function post(channel: BroadcastChannelLike, msg: PetBridgeMessage): void {
  channel.postMessage(encodePetBridgeMessage(msg))
}

/** The store bubble as it crosses the wire: text, provenance and any action. */
function toBridgeBubble(bubble: PetBubble | null): PetBridgeBubble | null {
  if (!bubble) return null
  return {
    text: bubble.text,
    origin: bubble.origin,
    ...(bubble.action ? { action: bubble.action } : {}),
  }
}

export type PetOpenAttentionTarget = Extract<PetBubbleAction, { kind: "open-attention" }>

export interface MainPetBridgeDeps {
  channel?: BroadcastChannelLike
  store?: PetStoreApi
  /** DI seam for the user-event replay (defaults to the real pet event bus). */
  emit?: typeof emitPetEvent
  /** Popup/overlay asked to open the pet console at a tab (main window routes). */
  onOpenConsole?: (tab: PetConsoleTab) => void
  /** Overlay bubble asked to open a specific pending attention item (F6). */
  onOpenAttention?: (target: PetOpenAttentionTarget) => void
  /** Popup/overlay asked to start or end pet focus (ADR-0058 D18). */
  onFocus?: (request: PetFocusRequest) => void
  /** The quick menu's task list asked to open a row's place (pet audit F35). */
  onOpenTask?: (target: PetTaskTarget) => void
}

/** What a secondary window asks of pet focus; the main window writes it. */
export type PetFocusRequest = { action: "start"; durationMs: number } | { action: "end" }

/**
 * Start the main-window bridge side. Returns a `dispose()` that tears down both
 * the store subscription and the channel.
 */
export function startMainPetBridge(deps: MainPetBridgeDeps = {}): () => void {
  const channel = createChannel(deps.channel)
  if (!channel) return () => {}
  const store = deps.store ?? usePetStore
  const emit = deps.emit ?? emitPetEvent
  const mediaAssets =
    getWindowRole() === "main"
      ? startMainMediaAssets({
          selectedPack: () => {
            const state = store.getState()
            return state.profileSnapshot && state.appearanceSelection?.skinId === "media"
              ? state.appearanceSelection.packId
              : undefined
          },
        })
      : undefined
  const spriteAssets =
    getWindowRole() === "main"
      ? startMainSpriteAssets({
          selectedPack: () => {
            const state = store.getState()
            return state.profileSnapshot && state.appearanceSelection?.skinId === "sprite-v2"
              ? state.appearanceSelection.packId
              : undefined
          },
          readPack: getPetSpritePack,
          watchRow: (id, next) => {
            const subscription = liveQuery(() => getPetSpritePack(id)).subscribe({
              next,
              error: () => next(undefined),
            })
            return () => subscription.unsubscribe()
          },
        })
      : undefined
  const assets =
    getWindowRole() === "main"
      ? startMainLive2dAssets({
          selectedModel: () => {
            const state = store.getState()
            return state.profileSnapshot && state.appearanceSelection?.skinId === "live2d"
              ? state.appearanceSelection.modelId
              : undefined
          },
          readAsset: loadLive2dSkinAsset,
          watchRow: (id, next) => {
            const subscription = liveQuery(() => getPetModel(id)).subscribe({
              next,
              error: () => next(undefined),
            })
            return () => subscription.unsubscribe()
          },
        })
      : undefined

  // Broadcast the current snapshot so a late-opening overlay catches up.
  const broadcastSnapshot = () => {
    const s = store.getState()
    post(channel, { v: 1, t: "profile", snapshot: s.profileSnapshot })
    post(channel, { v: 1, t: "visual-state", state: s.visualState })
    post(channel, { v: 1, t: "bubble", bubble: toBridgeBubble(s.bubble) })
    if (s.appearanceSelection) {
      post(channel, { v: 1, t: "appearance", selection: s.appearanceSelection })
    }
    post(channel, { v: 1, t: "look-target", target: s.lookTarget })
    post(channel, { v: 1, t: "tasks", list: s.taskList })
  }

  const unsub = store.subscribe((state, prev) => {
    assets?.sync()
    mediaAssets?.sync()
    spriteAssets?.sync()
    if (state.profileSnapshot !== prev.profileSnapshot) {
      post(channel, { v: 1, t: "profile", snapshot: state.profileSnapshot })
    }
    if (state.visualState !== prev.visualState) {
      post(channel, { v: 1, t: "visual-state", state: state.visualState })
    }
    if (state.bubble !== prev.bubble) {
      post(channel, { v: 1, t: "bubble", bubble: toBridgeBubble(state.bubble) })
    }
    if (state.appearanceSelection !== prev.appearanceSelection && state.appearanceSelection) {
      post(channel, { v: 1, t: "appearance", selection: state.appearanceSelection })
    }
    if (state.lookTarget !== prev.lookTarget) {
      post(channel, { v: 1, t: "look-target", target: state.lookTarget })
    }
    if (state.taskList !== prev.taskList) {
      post(channel, { v: 1, t: "tasks", list: state.taskList })
    }
    // One-shots are an append-only queue drained by the animation hook; detect
    // growth and forward only the newly-appended shots.
    if (state.oneShotQueue.length > prev.oneShotQueue.length) {
      const added = state.oneShotQueue.slice(prev.oneShotQueue.length)
      for (const shot of added) post(channel, { v: 1, t: "one-shot", shot })
    }
  })

  channel.onmessage = (event) => {
    const msg = decodePetBridgeMessage(event.data)
    if (!msg) return
    if (msg.t === "interaction") {
      // Forward overlay-typed talk text as event meta so `use-pet-speak` (main
      // window) can run the LLM side channel for it.
      emit({
        source: "user",
        kind: msg.kind,
        meta: msg.text ? { userText: msg.text } : undefined,
      })
    } else if (msg.t === "request-state") {
      broadcastSnapshot()
    } else if (msg.t === "open-console") {
      deps.onOpenConsole?.(msg.tab)
    } else if (msg.t === "open-task") {
      deps.onOpenTask?.(msg.target)
    } else if (msg.t === "focus") {
      deps.onFocus?.(
        msg.action === "start" ? { action: "start", durationMs: msg.durationMs } : { action: "end" }
      )
    } else if (msg.t === "open-attention") {
      deps.onOpenAttention?.({
        kind: "open-attention",
        source: msg.source,
        ...(msg.attentionId ? { attentionId: msg.attentionId } : {}),
        ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
        ...(msg.teamId ? { teamId: msg.teamId } : {}),
        ...(msg.runId ? { runId: msg.runId } : {}),
        ...(msg.fleetAgent ? { fleetAgent: msg.fleetAgent } : {}),
      })
    }
  }

  // An overlay can request state before account unlock mounts this listener.
  // Publish on connect too, so that first request cannot be lost forever.
  broadcastSnapshot()

  return () => {
    assets?.dispose()
    mediaAssets?.dispose()
    spriteAssets?.dispose()
    post(channel, { v: 1, t: "profile", snapshot: null })
    unsub()
    channel.onmessage = null
    channel.close()
  }
}

export interface OverlayPetBridgeDeps {
  channel?: BroadcastChannelLike
  store?: PetStoreApi
  /**
   * Main-window user-activity ping (Smart-Moving). The wire `at` is epoch ms;
   * callers should stamp their own clock on receipt — the wander gate runs on
   * `performance.now()`, a different clock domain.
   */
  onActivity?: (at: number) => void
  /**
   * Main-window keyboard reposition/reset notification (F56) so the overlay
   * settles its locomotion anchor at the new desktop coordinates.
   */
  onReposition?: (x: number, y: number) => void
}

/**
 * Broadcast an imperative window reposition from the main window (keyboard move
 * or reset) so the overlay's locomotion engine adopts the new resting spot (F56).
 */
export function broadcastPetReposition(
  x: number,
  y: number,
  providedChannel?: BroadcastChannelLike
): void {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return
  const channel = createChannel(providedChannel)
  if (!channel) return
  try {
    post(channel, { v: 1, t: "reposition", x, y })
  } finally {
    if (!providedChannel) channel.close()
  }
}

export interface OverlayPetBridge {
  dispose: () => void
  /** Post an interaction to the main window; talk may carry typed text. */
  sendInteraction: (kind: PetBridgeInteractionKind, text?: string) => void
  /** Ask the main window to open the pet console at `tab`. */
  sendOpenConsole: (tab: PetConsoleTab) => void
  /** Ask the main window to jump directly to a pending attention target (F6). */
  sendOpenAttention: (target: PetOpenAttentionTarget) => void
  /** Ask the main window to start or end pet focus (ADR-0058 D18). */
  sendFocus: (request: PetFocusRequest) => void
  /** Ask the main window to open a task row's place (pet audit F35). */
  sendOpenTask: (target: PetTaskTarget) => void
}

/**
 * Start the overlay-window bridge side. Applies inbound messages into the
 * overlay's per-window store and posts "request-state" so the main side
 * immediately re-broadcasts its snapshot. Returns `{ dispose, sendInteraction }`.
 */
export function startOverlayPetBridge(deps: OverlayPetBridgeDeps = {}): OverlayPetBridge {
  const channel = createChannel(deps.channel)
  if (!channel) {
    return {
      dispose: () => {},
      sendInteraction: () => {},
      sendOpenConsole: () => {},
      sendOpenAttention: () => {},
      sendFocus: () => {},
      sendOpenTask: () => {},
    }
  }
  const store = deps.store ?? usePetStore

  store.getState().setProfileSnapshot(null)
  store.getState().setBubble(null)
  store.getState().setTaskList(null)
  channel.onmessage = (event) => {
    const msg = decodePetBridgeMessage(event.data)
    if (!msg) return
    const api = store.getState()
    switch (msg.t) {
      case "profile":
        api.setProfileSnapshot(msg.snapshot)
        if (!msg.snapshot) api.setBubble(null)
        break
      case "visual-state":
        api.setVisualState(msg.state)
        break
      case "one-shot":
        api.enqueueOneShot(msg.shot)
        break
      case "bubble": {
        const next: PetBubble | null = msg.bubble
          ? {
              text: msg.bubble.text,
              origin: msg.bubble.origin ?? "system",
              ...(msg.bubble.action ? { action: msg.bubble.action } : {}),
            }
          : null
        api.setBubble(next)
        break
      }
      case "activity":
        deps.onActivity?.(msg.at)
        break
      case "reposition":
        deps.onReposition?.(msg.x, msg.y)
        break
      case "appearance":
        api.setAppearanceSelection(msg.selection)
        break
      case "look-target":
        api.setLookTarget(msg.target)
        break
      case "tasks":
        api.setTaskList(msg.list)
        break
      // interaction / request-state are main-side concerns; ignore here.
    }
  }

  // Pull the current snapshot from the main side on connect.
  post(channel, { v: 1, t: "request-state" })

  return {
    dispose: () => {
      store.getState().setProfileSnapshot(null)
      store.getState().setBubble(null)
      store.getState().setTaskList(null)
      channel.onmessage = null
      channel.close()
    },
    sendInteraction: (kind, text) =>
      post(channel, {
        v: 1,
        t: "interaction",
        kind,
        ...(text && text.trim() ? { text: text.slice(0, 500) } : {}),
      }),
    sendOpenConsole: (tab) => post(channel, { v: 1, t: "open-console", tab }),
    sendFocus: (request) => post(channel, { v: 1, t: "focus", ...request }),
    sendOpenTask: (target) => post(channel, { v: 1, t: "open-task", target }),
    sendOpenAttention: (target) =>
      post(channel, {
        v: 1,
        t: "open-attention",
        source: target.source,
        ...(target.attentionId ? { attentionId: target.attentionId } : {}),
        ...(target.sessionId ? { sessionId: target.sessionId } : {}),
        ...(target.teamId ? { teamId: target.teamId } : {}),
        ...(target.runId ? { runId: target.runId } : {}),
        ...(target.fleetAgent ? { fleetAgent: target.fleetAgent } : {}),
      }),
  }
}
