"use client"

/**
 * Where something captured outside the chat lands: the composer the user is
 * typing in, else the one they used last in this conversation, else the
 * active conversation's.
 *
 * Shared by the smart snapshot (`chat.captureSmartSnapshot`) and the desktop
 * region picker (`chat.captureDesktopRegion`) so the two can never disagree
 * about which draft an image goes into (region picker plan D6). Every mounted
 * composer registers itself; split panes, sidechats and a composer that is
 * still animating out all stay registered, and the resolution below picks the
 * one the user means.
 */

import { useChatStore } from "@/stores/chat"

export interface ComposerDestinationAcceptOptions {
  isCurrent?: () => boolean
  beforeCommit?: () => Promise<boolean>
  onStale?: () => void
}

export interface ComposerDestination {
  textarea: () => HTMLTextAreaElement | null
  /**
   * The composer's single attachment gate. Resolves to the files it actually
   * staged: one it refused (type, size, count) is absent, and its toast has
   * already said why.
   */
  acceptFiles: (files: File[], options?: ComposerDestinationAcceptOptions) => Promise<File[]>
  /** Capture the focused window into this composer (the smart snapshot). */
  captureSmartSnapshot: () => Promise<void>
}

const destinations = new Set<ComposerDestination>()
const listeners = new Set<() => void>()
let lastFocused: { destination: ComposerDestination; activeSessionId: string | null } | undefined

function composerRoot(destination: ComposerDestination): HTMLElement | null {
  const textarea = destination.textarea()
  if (!textarea?.isConnected || textarea.disabled) return null
  const root = textarea.closest<HTMLElement>("[data-composer-root]") ?? textarea
  if (root.closest('[hidden], [inert], [aria-hidden="true"]')) return null
  for (let node: HTMLElement | null = textarea; node; node = node.parentElement) {
    const style = getComputedStyle(node)
    if (style.display === "none" || style.visibility === "hidden") return null
  }
  return root
}

function destinationContaining(target: EventTarget | null): ComposerDestination | undefined {
  if (!(target instanceof Node)) return undefined
  return [...destinations].reverse().find((entry) => composerRoot(entry)?.contains(target))
}

function rememberFocus(event: Event): void {
  const destination = destinationContaining(event.target)
  if (destination) {
    lastFocused = { destination, activeSessionId: useChatStore.getState().activeSessionId }
  }
}

function notify(): void {
  for (const listener of [...listeners]) listener()
}

/**
 * The conversation a destination drafts into, or `null` for the home
 * composer that has no conversation yet.
 */
export function composerDestinationSession(destination: ComposerDestination): string | null {
  return composerRoot(destination)?.dataset.composerSession ?? null
}

/** The composer the user means right now, if one is mounted and usable. */
export function resolveComposerDestination(): ComposerDestination | undefined {
  const activeSessionId = useChatStore.getState().activeSessionId
  const focused = destinationContaining(document.activeElement)
  // Keep the last destination while a global shortcut runs from another app,
  // but stop using it when the user switches conversations elsewhere.
  const remembered =
    lastFocused?.activeSessionId === activeSessionId && composerRoot(lastFocused.destination)
      ? lastFocused.destination
      : undefined
  const active = [...destinations].reverse().find((entry) => {
    const root = composerRoot(entry)
    return root && (root.dataset.composerSession ?? null) === activeSessionId
  })
  return focused ?? remembered ?? active
}

/** Called when a composer mounts or unmounts. */
export function subscribeComposerDestinations(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function registerComposerDestination(destination: ComposerDestination): () => void {
  if (typeof document === "undefined") return () => {}
  const entry = { ...destination }
  if (destinations.size === 0) {
    document.addEventListener("focusin", rememberFocus)
    document.addEventListener("pointerdown", rememberFocus, true)
  }
  destinations.add(entry)
  notify()
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    destinations.delete(entry)
    if (lastFocused?.destination === entry) lastFocused = undefined
    if (destinations.size === 0) {
      document.removeEventListener("focusin", rememberFocus)
      document.removeEventListener("pointerdown", rememberFocus, true)
    }
    notify()
  }
}
