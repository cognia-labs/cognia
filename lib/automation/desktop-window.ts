/**
 * Where the work of one conversation may use this computer's desktop
 * (ADR-0290 §7). The person picks a window on a call, the conversation made for
 * the work carries it, and every turn and every desktop call reads it there. So
 * a restart, a second attempt or a message written by hand keeps the same limit.
 */

import type { ChatSession } from "@cognia/agent-config-types"
import { hasNoLeakingPii } from "@cognia/redact"
import type { CaptureTarget } from "@cognia/plugin-contract/lib/skills/recording/types"

export type DesktopWindow = Pick<CaptureTarget, "processId" | "windowId" | "appName" | "title">

/** What a conversation row says about it. This computer's own: it is not synced. */
export interface SessionDesktopWindow {
  /**
   * The only window the work may use. `null`: none was chosen, so it may not
   * use the desktop. Absent: the conversation's agent decides, as ever.
   */
  desktopWindow?: DesktopWindow | null
}

export function desktopWindowOf(
  session: Pick<ChatSession, "id"> | null | undefined
): DesktopWindow | null | undefined {
  return (session as SessionDesktopWindow | null | undefined)?.desktopWindow
}

/** The same for a model, as far as it may read it: a title can hold a name or an address. */
export function windowNameForModel(window: DesktopWindow): string | undefined {
  return [desktopWindowLabel(window), window.appName].find((name) => hasNoLeakingPii(name))
}

/** The person took the desktop back: moved the mouse, or pressed Escape twice. */
export const TAKEOVER_EVENT = "automation:takeover"

/** Mirrors `takeover.rs`. */
export interface TakeoverEvent {
  /** The conversation whose work was at the desktop. */
  sessionKey: string
  /** When the run began that ended with this. Work begun later goes on. */
  runStartedAt: number
  cause: "pointer" | "escape"
  at: number
}

/**
 * What a helper agent of the work starts with. The desktop stays with the one
 * the window was given to, so that one hand moves at a time.
 */
export async function helperDesktopLimit(
  parentSessionId: string | undefined
): Promise<SessionDesktopWindow> {
  if (!parentSessionId) return {}
  const { getSession } = await import("@/lib/db/sessions")
  return desktopWindowOf(await getSession(parentSessionId)) === undefined
    ? {}
    : { desktopWindow: null }
}

/** The window as every desktop call carries it. */
export type OnlyWindow = Pick<DesktopWindow, "processId" | "windowId">

/** The application and title, as a person tells windows apart. */
export function desktopWindowLabel({ appName, title }: DesktopWindow): string {
  const name = title.trim()
  return !name || name === appName ? appName : `${appName}: ${name}`
}
