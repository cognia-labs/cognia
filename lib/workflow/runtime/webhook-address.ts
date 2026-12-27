/**
 * Tells the person when the address of this computer's webhooks has moved.
 *
 * The receiver keeps its port between starts and moves only when another
 * program took it. Every sender that was given the old address then calls a
 * closed port, and nothing here would notice: the requests never arrive.
 *
 * The last address lives in browser storage, so this speaks up on the desktop.
 * A headless Host has no person watching it and reports the move in its log.
 */

import { explicitHostPersonalSinkContext } from "@/lib/execution/personal-sink"
import type { NotificationInput } from "@/types/notifications"
import type { NotifyHostOptions } from "@/lib/notifications/notify"
import { getRuntimeTranslator } from "@/lib/i18n/runtime-translator"

const STORAGE_KEY = "cognia:workflow-webhook-address"

export interface WebhookAddressDeps {
  notify?: (input: NotificationInput, host: NotifyHostOptions) => Promise<unknown>
}

async function defaultNotify(input: NotificationInput, host: NotifyHostOptions): Promise<unknown> {
  const { notify } = await import("@/lib/notifications/runtime")
  return notify(input, host)
}

/** Remembers the address and returns the one it replaces, if it moved. */
function rememberAddress(address: string): string | undefined {
  try {
    const previous = localStorage.getItem(STORAGE_KEY)
    if (previous === address) return undefined
    localStorage.setItem(STORAGE_KEY, address)
    return previous ?? undefined
  } catch {
    // Storage is blocked or absent: there is no earlier address to compare.
    return undefined
  }
}

/** Compare a registered webhook's URL with the address known so far. */
export async function noteWebhookAddress(
  workflowId: string,
  url: string,
  deps: WebhookAddressDeps = {}
): Promise<void> {
  const address = new URL(url).origin
  const previous = rememberAddress(address)
  if (!previous) return
  const t = await getRuntimeTranslator("workflows.forms.webhookBanner.moved")
  await (deps.notify ?? defaultNotify)(
    {
      source: "workflow",
      level: "warning",
      title: t("title"),
      body: t("body", { previous, address }),
      href: `/workflows/editor?id=${encodeURIComponent(workflowId)}`,
      dedupeKey: `workflow-webhook-address:${address}`,
      directed: true,
    },
    { personalContext: explicitHostPersonalSinkContext("background-service") }
  )
}
