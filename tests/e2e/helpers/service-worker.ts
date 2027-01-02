import { expect, type Page } from "@/tests/e2e/fixtures/test"

export async function waitForServiceWorker(page: Page) {
  await expect
    .poll(
      () =>
        page.evaluate(
          async () => (await navigator.serviceWorker?.getRegistration())?.active?.state
        ),
      { message: "The static export must register and activate its service worker" }
    )
    .toBe("activated")
}
