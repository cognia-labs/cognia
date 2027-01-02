import { expect, test } from "@/tests/e2e/fixtures/test"
import { bootstrapCogniaMobile } from "../helpers/db-reset"
import { injectCapacitor } from "../helpers/inject-capacitor"

test("the welcome composer enables Send only for a nonblank message", async ({ page }) => {
  const baseURL = process.env.E2E_ANTHROPIC_BASE_URL
  if (!baseURL) throw new Error("The E2E Anthropic mock was not started")
  await injectCapacitor(page)
  await page.goto("/onboarding")
  await bootstrapCogniaMobile(page, "standalone", {
    defaultProvider: "anthropic",
    providerSettings: {
      anthropic: { enabled: true, apiKey: "test-e2e-key", baseURL: `${baseURL}/v1` },
    },
  })
  const welcome = page.getByTestId("welcome-composer")
  const composer = welcome.getByRole("textbox", { name: /message/i })
  const send = welcome.getByRole("button", { name: "Send", exact: true })
  await expect(composer).toBeEditable()
  await expect(send).toBeDisabled()
  await composer.fill("Hello from mobile")
  await expect(send).toBeEnabled()
  await composer.fill("   ")
  await expect(send).toBeDisabled()
})
