// The pet figure's channel to the main window (ADR-0273). Only the main window
// opens the account database, so it hands the figure window what to draw (the
// look and do not disturb) and runs what the figure asks for: a tap toggling
// the pet card, the bubble or the native menu opening it, do not disturb,
// Settings → Pet.
// The pet card's conversation bridge is a separate channel.
//
// Main → figure: `snapshot` (null when the pet goes away): the look, do not
// disturb, what the pet conversation is doing (`PetFigureActivity`, which
// drives the figure's expression), and its unread count with the latest
// message's preview for the figure's badge and bubble.
// Figure → main: `request-snapshot` on connect, `card` (open or toggle the
// pet card), `dnd`, `open-settings`.
//
// Both sides degrade to inert disposers without `BroadcastChannel` (SSR, old
// runtimes), so callers never feature-check.

import type { PetSkinSelection } from "@cognia/plugin-contract/types/pet/index"
import { isPetFigureActivity, type PetFigureActivity } from "./activity"
import { isPetBones, parsePetSkinSelection, type PetFigureLook } from "./look"

/** Longest reply preview the figure's bubble carries. */
export const PET_FIGURE_REPLY_MAX = 200

export interface PetFigureMessageTarget {
  conversationId: string
  messageId: string
}

/** What is unread in the pet conversation, for the figure's badge and bubble. */
export interface PetFigureUnread {
  /** Unread messages in the pet conversation. */
  count: number
  target?: PetFigureMessageTarget
  reply: { at: number; text: string } | null
}

export const NO_PET_FIGURE_UNREAD: PetFigureUnread = Object.freeze({ count: 0, reply: null })

/** What the figure window draws. */
export interface PetFigureSnapshot {
  characterId?: string
  look: PetFigureLook
  /** When do not disturb ends (epoch ms), or null. */
  dndUntil: number | null
  /** What the pet conversation is doing. */
  activity: PetFigureActivity
  unread: PetFigureUnread
}

export function petFigureUnreadOf(input: {
  unreadCount: number | undefined
  target?: PetFigureMessageTarget
  lastMessagePreview: string | undefined
  lastMessageAt: number | undefined
}): PetFigureUnread {
  const count = Math.max(0, Math.floor(input.unreadCount ?? 0))
  if (count === 0) return NO_PET_FIGURE_UNREAD
  const text = (input.lastMessagePreview ?? "").trim().slice(0, PET_FIGURE_REPLY_MAX)
  const at = input.lastMessageAt
  return {
    count,
    ...(input.target && { target: input.target }),
    reply: text && typeof at === "number" && Number.isFinite(at) ? { at, text } : null,
  }
}

/** Whether two unread views draw the same badge and bubble. */
export function samePetFigureUnread(a: PetFigureUnread, b: PetFigureUnread): boolean {
  return (
    a.count === b.count &&
    a.target?.conversationId === b.target?.conversationId &&
    a.target?.messageId === b.target?.messageId &&
    (a.reply === b.reply ||
      (a.reply !== null &&
        b.reply !== null &&
        a.reply.at === b.reply.at &&
        a.reply.text === b.reply.text))
  )
}

export type PetFigureDndRequest = { action: "start"; durationMs: number } | { action: "end" }

/** What the figure asks of the pet card: open it, or toggle it (a tap). */
export type PetFigureCardAction = "open" | "toggle"

export type PetFigureMessage =
  | { v: 1; t: "snapshot"; snapshot: PetFigureSnapshot | null }
  | { v: 1; t: "request-snapshot" }
  | { v: 1; t: "visibility"; hidden: boolean }
  | ({ v: 1; t: "dnd" } & PetFigureDndRequest)
  | { v: 1; t: "card"; action: PetFigureCardAction; target?: PetFigureMessageTarget }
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

function isId(value: unknown): value is string {
  return typeof value === "string" && value.length <= 512 && value.trim().length > 0
}

function isMessageTarget(value: unknown): value is PetFigureMessageTarget {
  return isRecord(value) && isId(value.conversationId) && isId(value.messageId)
}

function decodeUnread(value: unknown): PetFigureUnread | undefined {
  if (!isRecord(value)) return undefined
  const { count, reply, target } = value
  if (typeof count !== "number" || !Number.isInteger(count) || count < 0) return undefined
  if (target !== undefined && !isMessageTarget(target)) return undefined
  const badge = { count, ...(target && { target }) }
  if (reply === null) return { ...badge, reply: null }
  if (
    !isRecord(reply) ||
    typeof reply.at !== "number" ||
    !Number.isFinite(reply.at) ||
    typeof reply.text !== "string" ||
    reply.text.length === 0 ||
    reply.text.length > PET_FIGURE_REPLY_MAX
  ) {
    return undefined
  }
  return { ...badge, reply: { at: reply.at, text: reply.text } }
}

function decodeSnapshot(value: unknown): PetFigureSnapshot | null | undefined {
  if (value === null) return null
  if (!isRecord(value) || !isRecord(value.look)) return undefined
  const { characterId } = value
  if (characterId !== undefined && !isId(characterId)) return undefined
  const selection: PetSkinSelection | null = parsePetSkinSelection(value.look.selection)
  if (!selection || !isPetBones(value.look.bones)) return undefined
  const dndUntil = value.dndUntil
  if (dndUntil !== null && (typeof dndUntil !== "number" || !Number.isFinite(dndUntil))) {
    return undefined
  }
  if (!isPetFigureActivity(value.activity)) return undefined
  const unread = decodeUnread(value.unread)
  if (!unread) return undefined
  return {
    ...(characterId && { characterId }),
    look: { bones: value.look.bones, selection },
    dndUntil,
    activity: value.activity,
    unread,
  }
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
    case "visibility":
      return typeof raw.hidden === "boolean" ? { v: 1, t: "visibility", hidden: raw.hidden } : null
    case "open-settings":
      return { v: 1, t: "open-settings" }
    case "card":
      if (raw.target !== undefined) {
        return raw.action === "open" && isMessageTarget(raw.target)
          ? { v: 1, t: "card", action: raw.action, target: raw.target }
          : null
      }
      return raw.action === "open" || raw.action === "toggle"
        ? { v: 1, t: "card", action: raw.action }
        : null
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
  onVisibility: (hidden: boolean) => void
  onCard: (action: PetFigureCardAction, target?: PetFigureMessageTarget) => void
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
    else if (message.t === "visibility") deps.onVisibility(message.hidden)
    else if (message.t === "dnd") {
      deps.onDnd(
        message.action === "start"
          ? { action: "start", durationMs: message.durationMs }
          : { action: "end" }
      )
    } else if (message.t === "card") {
      if (message.target) deps.onCard(message.action, message.target)
      else deps.onCard(message.action)
    } else if (message.t === "open-settings") deps.onOpenSettings()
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
  setHidden(hidden: boolean): void
  requestDnd(request: PetFigureDndRequest): void
  /** Open the pet card, or bring it forward (the bubble, the menu). */
  openCard(target?: PetFigureMessageTarget): void
  /** Collapse the pet card when it shows, open it otherwise (a tap). */
  toggleCard(): void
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
      setHidden: () => {},
      requestDnd: () => {},
      openCard: () => {},
      toggleCard: () => {},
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
    setHidden: (hidden) =>
      channel.postMessage({ v: 1, t: "visibility", hidden } satisfies PetFigureMessage),
    requestDnd: (request) =>
      channel.postMessage({ v: 1, t: "dnd", ...request } satisfies PetFigureMessage),
    openCard: (target) =>
      channel.postMessage({ v: 1, t: "card", action: "open", target } satisfies PetFigureMessage),
    toggleCard: () =>
      channel.postMessage({ v: 1, t: "card", action: "toggle" } satisfies PetFigureMessage),
    openSettings: () =>
      channel.postMessage({ v: 1, t: "open-settings" } satisfies PetFigureMessage),
    dispose: () => {
      channel.onmessage = null
      channel.close()
    },
  }
}
