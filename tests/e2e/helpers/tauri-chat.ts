import type { Page } from "@playwright/test"
import { composerHost } from "@/tests/dual-host/hosts/composer"
import { resetCogniaDb, setCogniaSettings, waitForTestGlobals } from "./db-reset"
import { getActiveAccountId } from "./subscription"
import { tauriAnthropicMockUrl } from "./tauri-cdp-launch"
import { gotoTauri } from "./tauri-page"

export async function configureTauriChat(page: Page) {
  const endpoint = tauriAnthropicMockUrl()
  if (await getActiveAccountId(page, "anthropic")) {
    throw new Error("Desktop E2E needs a disposable workspace without an active Anthropic account")
  }
  await setCogniaSettings(page, {
    defaultProvider: "anthropic",
    providerSettings: {
      anthropic: { enabled: true, apiKey: "test-e2e-key", baseURL: `${endpoint}/v1` },
    },
  })
}

export function tauriChatHost(page: Page) {
  return composerHost(page, "desktop", async () => {
    await resetCogniaDb(page)
    await configureTauriChat(page)
    await gotoTauri(page, "/")
    await waitForTestGlobals(page, 30_000, true)
  })
}
