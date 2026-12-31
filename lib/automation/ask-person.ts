/**
 * Tells the desktop that a person is being asked something for work that has a
 * window there (ADR-0290 §7). Their hand on the mouse is then on its way to the
 * answer, and does not take the desktop over.
 */

import { resolveRootSessionId } from "@/lib/ai/agent/team/root-session"
import { getSession } from "@/lib/db/sessions"
import { transport } from "@/lib/tauri"
import { loggers } from "@cognia/logging"

import { desktopWindowOf } from "./desktop-window"

/** The desktop drops a question it does not hear of again (`QUESTION` in `takeover.rs`). */
const RENEW_MS = 30_000

/** Say it once the desktop was told. The result says that the question is over. */
export async function tellPersonAsked(
  sessionId: string,
  questionId: string
): Promise<() => Promise<void>> {
  // The window belongs to the work. A helper of it asks for the same work.
  const sessionKey = resolveRootSessionId(sessionId)
  // Whatever goes wrong here, the person is still asked.
  const untold = (error: unknown) =>
    loggers.scheduler.warn("the desktop was not told that a person is asked", {
      sessionId: sessionKey,
      error: String(error),
    })
  if (!(await getSession(sessionKey).then(desktopWindowOf, untold))) return async () => undefined
  const tell = (waiting: boolean) =>
    transport.call<void>("automation_ask_person", { sessionKey, questionId, waiting }).catch(untold)
  await tell(true)
  const renewal = setInterval(() => void tell(true), RENEW_MS)
  return () => {
    clearInterval(renewal)
    return tell(false)
  }
}

export async function whilePersonAsked<T>(
  sessionId: string | undefined,
  answer: () => Promise<T>
): Promise<T> {
  if (!sessionId) return answer()
  const over = await tellPersonAsked(sessionId, crypto.randomUUID())
  try {
    return await answer()
  } finally {
    await over()
  }
}
