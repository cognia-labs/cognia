// The way back from a delivery to what sent it (ADR-0273 §10).

import { focusSessionInItsWorkspace } from "@/lib/chat/focus-session"
import { showMainWindow } from "@/lib/tauri/overlay-windows"
import type { PetDeliverySource } from "@cognia/plugin-contract/types/pet/index"

/** The window event that asks the main window's shell to go somewhere. */
const SOURCE_REQUEST_EVENT = "cognia:pet-delivery-source:request"

function ask(href: string): void {
  window.dispatchEvent(new CustomEvent(SOURCE_REQUEST_EVENT, { detail: { href } }))
}

/** Subscribe the shell, which holds the router. Returns the unsubscribe. */
export function onDeliverySourceRequest(navigate: (href: string) => void): () => void {
  const listener = (event: Event) => {
    const href = (event as CustomEvent<{ href?: unknown }>).detail?.href
    if (typeof href === "string") navigate(href)
  }
  window.addEventListener(SOURCE_REQUEST_EVENT, listener)
  return () => window.removeEventListener(SOURCE_REQUEST_EVENT, listener)
}

export async function openDeliverySource(source: PetDeliverySource): Promise<void> {
  // The card may have asked while the main window is hidden.
  void showMainWindow()
  switch (source.kind) {
    case "agent":
      await focusSessionInItsWorkspace(source.id)
      return
    case "workflow":
      ask(`/workflows/editor?id=${encodeURIComponent(source.id)}`)
      return
    case "plugin":
      ask(`/plugins?plugin=${encodeURIComponent(source.id)}`)
  }
}
