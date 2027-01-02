import { test as tauriTest } from "../../e2e/tauri/fixtures"
import { tauriChatHost } from "../../e2e/helpers/tauri-chat"
import type { DualHost } from "../harness"

export const test = tauriTest.extend<{ host: DualHost }>({
  host: async ({ page }, provide) => {
    await provide(tauriChatHost(page))
  },
})
