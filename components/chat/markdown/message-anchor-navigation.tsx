"use client"

/**
 * Following a link to another place in the same chat message. The transcript
 * owns its scrolling and the page's address, so the app goes to the element
 * itself instead of changing the URL fragment. Ids come from
 * `message-anchors.ts`.
 */

import { createContext } from "react"

import { markdownHeadingSlug } from "./message-anchors"

/**
 * Mount the part of a lazily drawn message that holds an anchor, by the
 * anchor's name. Returns whether the message has one; its element is in the
 * document by then.
 */
export const MessageAnchorRevealContext = createContext<((name: string) => boolean) | null>(null)

/**
 * The element with one of `ids` nearest to `from`: the same message may be on
 * the page twice, in two panes.
 */
function nearestById(from: Element, ids: readonly string[]): HTMLElement | null {
  const found = [...from.ownerDocument.querySelectorAll<HTMLElement>("[id]")].filter((element) =>
    ids.includes(element.id)
  )
  if (!found.length) return null
  for (let root: Element | null = from; root; root = root.parentElement) {
    for (const id of ids) {
      const element = found.find((candidate) => candidate.id === id && root.contains(candidate))
      if (element) return element
    }
  }
  return null
}

/** The scopes of every part the message called `message` is drawn in. */
function messageScopes(page: Document, message: string): string[] {
  const parts = [...page.querySelectorAll("[data-anchor-message]")].filter(
    (part) => part.getAttribute("data-anchor-message") === message
  )
  return [...new Set(parts.map((part) => part.getAttribute("data-anchor-scope") ?? ""))]
}

/**
 * Scroll to the element `target` names and move focus there, as following a
 * fragment does. Looks in the link's own part first, then in the message's
 * other parts. Returns whether there was one.
 */
export function goToMessageAnchor(
  link: Element,
  target: string,
  reveal: ((name: string) => boolean) | null
): boolean {
  const part = link.closest("[data-anchor-scope]")
  const scope = part?.getAttribute("data-anchor-scope") ?? ""
  const name = target.startsWith(`${scope}-`) ? target.slice(scope.length + 1) : target
  // `#Setup` for a heading whose name is `setup`.
  const names = [...new Set([name, markdownHeadingSlug(name)])].filter(Boolean)
  const idsIn = (prefix: string) => names.map((candidate) => `${prefix}-${candidate}`)

  let element = nearestById(link, idsIn(scope))
  if (!element && reveal && names.some((candidate) => reveal(candidate))) {
    element = nearestById(link, idsIn(scope))
  }
  const message = part?.getAttribute("data-anchor-message")
  if (!element && message) {
    element = nearestById(link, messageScopes(link.ownerDocument, message).flatMap(idsIn))
  }
  if (!element) return false

  element.scrollIntoView({ block: "start" })
  if (element.tabIndex < 0) element.tabIndex = -1
  element.focus({ preventScroll: true })
  return true
}
