/**
 * How the browser's answer to a sign-in comes back to the device the person
 * sits at (ADR-0279), which may not be the Host that keeps the token.
 *
 * A desktop listens on `127.0.0.1` for it. A phone or a browser cannot, so
 * there the person copies the address of the page that did not open.
 */

import { invoke } from "@tauri-apps/api/core"

import { isTauri } from "@/lib/tauri"

export interface SignInCallbackAnswer {
  code?: string
  state?: string
  iss?: string
  error?: string
}

/** Nothing listens there. The page fails to open and its address is copied. */
export const PASTED_CALLBACK_URL = "http://127.0.0.1:41873/callback"

export function canListenForSignIn(): boolean {
  return isTauri()
}

/** `page` is what the browser says afterwards. */
export function listenForSignIn(page: {
  done: string
  failed: string
}): Promise<{ listenerId: string; url: string }> {
  return invoke("mcp_sign_in_listen", { page })
}

/** What the browser brought back, or `null` when it never came. */
export function waitForSignIn(listenerId: string): Promise<SignInCallbackAnswer | null> {
  return invoke("mcp_sign_in_wait", { listenerId })
}

export async function stopListeningForSignIn(listenerId: string): Promise<void> {
  await invoke("mcp_sign_in_unlisten", { listenerId }).catch(() => undefined)
}

/** Reads the address that the person copied. `null` when it is another one. */
export function parsePastedCallback(text: string): SignInCallbackAnswer | null {
  const pasted = text.trim()
  let url: URL
  try {
    // Some browsers leave the scheme out of what they copy.
    url = new URL(pasted.includes("://") ? pasted : `http://${pasted}`)
  } catch {
    return null
  }
  const expected = new URL(PASTED_CALLBACK_URL)
  if (url.host !== expected.host || url.pathname !== expected.pathname) return null
  const answer: SignInCallbackAnswer = {}
  for (const name of ["code", "state", "iss", "error"] as const) {
    const value = url.searchParams.get(name)
    if (value) answer[name] = value
  }
  return answer.state && (answer.code || answer.error) ? answer : null
}
