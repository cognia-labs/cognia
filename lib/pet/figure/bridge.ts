// The pet figure's channel to the main window (ADR-0273). Only the main window
// opens the account database, so it hands the figure window what to draw (the
// look and do not disturb) and runs what the figure asks for: a tap or the
// native menu opening the pet conversation, do not disturb, Settings → Pet.
// The pet card's conversation bridge is a separate channel.
//
// Main → figure: `snapshot` (null when the pet goes away).
// Figure → main: `request-snapshot` on connect, `open-conversation`, `dnd`,
// `open-settings`.
//
// Both sides degrade to inert disposers without `BroadcastChannel` (SSR, old
// runtimes), so callers never feature-check.

import type { PetSkinSelection } from "@cognia/plugin-contract/types/pet/index"
import { isPetBones, parsePetSkinSelection, type PetFigureLook } from "./look"

/** What the figure window draws. */
export interface PetFigureSnapshot {
  look: PetFigureLook
  /** When do not disturb ends (epoch ms), or null. */
  dndUntil: number | null
}

export type PetFigureDndRequest = { action: "start"; durationMs: number } | { action: "end" }

export type PetFigureMessage =
  | { v: 1; t: "snapshot"; snapshot: PetFigureSnapshot | null }
  | { v: 1; t: "request-snapshot" }
  | ({ v: 1; t: "dnd" } & PetFigureDndRequest)
  | { v: 1; t: "open-conversation" }
  | { v: 1; t: "open-settings" }

/** The `BroadcastChannel` name both window sides share. */
export const PET_FIGURE_CHANNEL = "cognia-pet-figure"

/** Minimal `BroadcastChannel` surface for DI in tests. */
export interface BroadcastChannelLike {
  postMessage(message: unknown): void
  close(): void
  onmessage: ((event: { data: unknown }) => void) | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function decodeSnapshot(value: unknown): PetFigureSnapshot | null | undefined {
  if (value === null) return null
  if (!isRecord(value) || !isRecord(value.look)) return undefined
  const selection: PetSkinSelection | null = parsePetSkinSelection(value.look.selection)
  if (!selection || !isPetBones(value.look.bones)) return undefined
  const dndUntil = value.dndUntil
  if (dndUntil !== null && (typeof dndUntil !== "number" || !Number.isFinite(dndUntil))) {
    return undefined
  }
  return { look: { bones: value.look.bones, selection }, dndUntil }
}

/** Anything malformed (wrong version, unknown type, bad payload) → `null`. */
export function decodePetFigureMessage(raw: unknown): PetFigureMessage | null {
  if (!isRecord(raw) || raw.v !== 1 || typeof raw.t !== "string") return null
  switch (raw.t) {
    case "snapshot": {
      const snapshot = decodeSnapshot(raw.snapshot)
      return snapshot === undefined ? null : { v: 1, t: "snapshot", snapshot }
    }
    case "request-snapshot":
      return { v: 1, t: "request-snapshot" }
    case "open-settings":
      return { v: 1, t: "open-settings" }
    case "open-conversation":
      return { v: 1, t: "open-conversation" }
    case "dnd":
      if (raw.action === "end") return { v: 1, t: "dnd", action: "end" }
      if (
        raw.action === "start" &&
        typeof raw.durationMs === "number" &&
        Number.isFinite(raw.durationMs) &&
        raw.durationMs > 0
      ) {
        return { v: 1, t: "dnd", action: "start", durationMs: raw.durationMs }
      }
      return null
    default:
      return null
  }
}

function openChannel(provided?: BroadcastChannelLike): BroadcastChannelLike | null {
  if (provided) return provided
  if (typeof BroadcastChannel === "undefined") return null
  return new BroadcastChannel(PET_FIGURE_CHANNEL) as unknown as BroadcastChannelLike
}

export interface MainFigureBridge {
  /** Send the figure what to draw now (null when the pet goes away). */
  publish(snapshot: PetFigureSnapshot | null): void
  dispose(): void
}

export interface MainFigureBridgeDeps {
  channel?: BroadcastChannelLike
  /** The latest snapshot, answered to a figure that connects late. */
  current: () => PetFigureSnapshot | null
  onDnd: (request: PetFigureDndRequest) => void
  onOpenConversation: () => void
  onOpenSettings: () => void
}

/** The main window's side. Publishes on start so an early figure catches up. */
export function startMainFigureBridge(deps: MainFigureBridgeDeps): MainFigureBridge {
  const channel = openChannel(deps.channel)
  if (!channel) return { publish: () => {}, dispose: () => {} }
  const post = (snapshot: PetFigureSnapshot | null) =>
    channel.postMessage({ v: 1, t: "snapshot", snapshot } satisfies PetFigureMessage)
  channel.onmessage = (event) => {
    const message = decodePetFigureMessage(event.data)
    if (!message) return
    if (message.t === "request-snapshot") post(deps.current())
    else if (message.t === "dnd") {
      deps.onDnd(
        message.action === "start"
          ? { action: "start", durationMs: message.durationMs }
          : { action: "end" }
      )
    } else if (message.t === "open-conversation") deps.onOpenConversation()
    else if (message.t === "open-settings") deps.onOpenSettings()
  }
  post(deps.current())
  return {
    publish: post,
    dispose: () => {
      post(null)
      channel.onmessage = null
      channel.close()
    },
  }
}

export interface FigureBridge {
  requestDnd(request: PetFigureDndRequest): void
  openConversation(): void
  openSettings(): void
  dispose(): void
}

/** The figure window's side. Asks for the current snapshot on start. */
export function startFigureBridge(deps: {
  channel?: BroadcastChannelLike
  onSnapshot: (snapshot: PetFigureSnapshot | null) => void
}): FigureBridge {
  const channel = openChannel(deps.channel)
  if (!channel) {
    return {
      requestDnd: () => {},
      openConversation: () => {},
      openSettings: () => {},
      dispose: () => {},
    }
  }
  channel.onmessage = (event) => {
    const message = decodePetFigureMessage(event.data)
    if (message?.t === "snapshot") deps.onSnapshot(message.snapshot)
  }
  channel.postMessage({ v: 1, t: "request-snapshot" } satisfies PetFigureMessage)
  return {
    requestDnd: (request) =>
      channel.postMessage({ v: 1, t: "dnd", ...request } satisfies PetFigureMessage),
    openConversation: () =>
      channel.postMessage({ v: 1, t: "open-conversation" } satisfies PetFigureMessage),
    openSettings: () =>
      channel.postMessage({ v: 1, t: "open-settings" } satisfies PetFigureMessage),
    dispose: () => {
      channel.onmessage = null
      channel.close()
    },
  }
}
