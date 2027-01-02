import { expect, type Page, type Route } from "@playwright/test"
import {
  createTelegramMockServer,
  type TelegramMockServer,
} from "../connectors/telegram-mock-server"
import { waitForTestGlobals } from "./db-reset"

export async function withTelegramAdapter(
  page: Page,
  mode: "manual" | "auto",
  exercise: (server: TelegramMockServer) => Promise<void>
) {
  await waitForTestGlobals(page, 30_000, true)
  const target = await page.evaluate(
    async () => (await window.__cogniaE2ECompanion?.runtime())?.targetId
  )
  if (target !== "local-host") throw new Error("Telegram E2E needs a local desktop runtime")

  // After navigation the previous renderer may still own its 15s Rust lease.
  // ConnectorBusProvider waits 30s after Busy before its first reclaim attempt.
  await expect
    .poll(() => page.evaluate(async () => (await window.__cogniaE2ETelegram!()).ready()), {
      timeout: 45_000,
      message: "The main desktop window must own the connector runtime",
    })
    .toBe(true)

  const server = createTelegramMockServer()
  const pattern = new URL("/__e2e/telegram/**", page.url()).href
  const forward = async (route: Route) => {
    const url = new URL(route.request().url())
    const method = url.pathname.split("/").at(-1)
    const response = await route.fetch({
      url: `http://127.0.0.1:${server.port}/botfixture/${method}${url.search}`,
      headers: { "content-type": "application/json" },
      timeout: 3_000,
      maxRedirects: 0,
    })
    await route.fulfill({ response })
  }

  await server.start(0)
  try {
    await page.route(pattern, forward)
    await page.evaluate(async (mode) => (await window.__cogniaE2ETelegram!()).start(mode), mode)
    try {
      await exercise(server)
    } finally {
      await expect
        .poll(() => page.evaluate(async () => (await window.__cogniaE2ETelegram!()).stop()))
        .toBe(true)
    }
  } finally {
    try {
      await page.unroute(pattern, forward)
    } finally {
      await server.stop()
    }
  }
}
