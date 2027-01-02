/**
 * The browser a chat uses on the domains of a website its project is connected
 * to: that site's own profile, where the person signed in.
 *
 * Routing is synchronous and a chat's project is not, so this engine stands in
 * for the routed one and decides per call. A chat of another project, and a site
 * that was paused, get the routed browser exactly as before.
 *
 * The site's browser is given back when the chat has left it alone for a while.
 * The next call opens it again on the page the chat was on.
 */

import { loggers } from "@cognia/logging"
import { createMutex, type Mutex } from "@cognia/primitives"

import type { BrowserEngine } from "@/lib/browser/agent-engine"
import { REMOTE_BROWSER_APPROVAL_OPERATIONS } from "@/lib/browser/remote-chromium-engine"
import { holdReadySite, type SiteSession } from "@/lib/browser/site-session"
import { requireBrowserAction } from "@/lib/browser/action-outcome"
import { decodeSubSession } from "@/lib/ai/agent/team/session-id"
import { findProjectBrowserSite } from "@/lib/db/browser-sites"
import { getSession } from "@/lib/db/sessions"
import { createInteractiveApprovalScope } from "@/lib/tauri/interactive-approval"

export const SITE_CHAT_IDLE_MS = 120_000

interface ChatSite {
  /** The browser the router picked for the latest call, and the address it was for. */
  routed: BrowserEngine
  url: string
  session?: SiteSession
  /** Calls under way. Other work takes the site over only when there are none. */
  calls: number
  idleTimer?: ReturnType<typeof setTimeout>
  /** Calls made together open the site once. */
  picking: Mutex
  engine: BrowserEngine
}

const chats = new Map<string, ChatSite>()

/** Calls that bring their own address. Any other acts on the page the chat is on. */
const OPENS_ADDRESS: ReadonlySet<PropertyKey> = new Set(["navigate", "createPage"])

async function projectOf(chatSessionId: string): Promise<string | undefined> {
  const owner = decodeSubSession(chatSessionId)?.teamSessionId ?? chatSessionId
  return (await getSession(owner))?.projectId
}

async function letGo(chat: ChatSite): Promise<void> {
  const { session } = chat
  chat.session = undefined
  try {
    await session?.release()
  } catch (error) {
    // The chat is done with it either way. The browser reaps what it still holds.
    loggers.network.warn("closing a website's browser failed", { error: String(error) })
  }
}

async function pick(
  chatSessionId: string,
  chat: ChatSite,
  property: PropertyKey,
  target: string,
  page: string
): Promise<BrowserEngine | null> {
  const site = await findProjectBrowserSite(await projectOf(chatSessionId), target)
  if (!site || site.status === "suspended") {
    await letGo(chat)
    return null
  }
  if (chat.session?.isOpen() && chat.session.connectionId === site.id) return chat.session.engine
  await letGo(chat)
  const session = await holdReadySite(site.id, "chat", {
    caller: createInteractiveApprovalScope(REMOTE_BROWSER_APPROVAL_OPERATIONS),
    workspaceId: site.providerRef.projectId,
    idle: () => chat.calls === 0,
  })
  chat.session = session
  if (!OPENS_ADDRESS.has(property) && page) {
    requireBrowserAction(await session.engine.navigate(page), "Opening the page again")
    await session.engine.waitForLoad()
  }
  return session.engine
}

/** The engine for one call of `chatSessionId` at `url`, which the router sent to `routed`. */
export function siteChatEngine(
  chatSessionId: string,
  url: string,
  routed: BrowserEngine
): BrowserEngine {
  const known = chats.get(chatSessionId)
  if (known) {
    known.routed = routed
    known.url = url
    return known.engine
  }
  // One object per chat: the submission gate keeps a page's answers by engine.
  const engine = new Proxy({} as BrowserEngine, {
    get(_target, property) {
      if (property === "then") return undefined
      const { routed: current, url: page, session } = chat
      if (property === "credentialFilled")
        return session?.isOpen() ? false : current.credentialFilled
      if (typeof Reflect.get(current, property) !== "function")
        return Reflect.get(current, property)
      return async (...args: unknown[]) => {
        chat.calls += 1
        clearTimeout(chat.idleTimer)
        try {
          const target = OPENS_ADDRESS.has(property) && args[0] ? String(args[0]) : page
          const used =
            (await chat.picking.runExclusive(() =>
              pick(chatSessionId, chat, property, target, page)
            )) ?? current
          const method: unknown = Reflect.get(used, property)
          if (typeof method !== "function")
            throw new TypeError(`This browser has no ${String(property)}`)
          return await Reflect.apply(method, used, args)
        } finally {
          chat.calls -= 1
          if (chat.session && chat.calls === 0)
            chat.idleTimer = setTimeout(() => void letGo(chat), SITE_CHAT_IDLE_MS)
        }
      }
    },
  })
  const chat: ChatSite = { routed, url, calls: 0, picking: createMutex(), engine }
  chats.set(chatSessionId, chat)
  return engine
}

/** Test seam. */
export function resetSiteChatEnginesForTests(): void {
  for (const chat of chats.values()) clearTimeout(chat.idleTimer)
  chats.clear()
}
