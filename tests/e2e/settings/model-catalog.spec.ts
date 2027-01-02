import { expect, test } from "@/tests/e2e/fixtures/test"
import { ensureAppMounted, readDexieRow, setCogniaSettings } from "../helpers/db-reset"
import { createMockAnthropicServer } from "../mocks/anthropic/server"

test.use({ serviceWorkers: "block" })

test.describe("settings — AI Connections and Model Catalog", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/")
    await ensureAppMounted(page)
    await setCogniaSettings(page, {
      defaultProvider: "openai",
      onboardingProgress: {
        version: 2,
        path: "completed",
        completedAt: "2026-01-01T00:00:00.000Z",
      },
    })
    await page.goto("about:blank")
  })

  test("@smoke keeps the legacy providers deep link compatible", async ({ page }) => {
    await page.goto("/settings?section=providers")

    await expect.poll(() => new URL(page.url()).searchParams.get("section")).toBe("ai-connections")
    await expect(page.getByText("AI Connections", { exact: true }).first()).toBeVisible()
  })

  test("searches the active catalog and exposes the routed upstream id", async ({ page }) => {
    await page.goto("/settings?section=model-catalog", {
      waitUntil: "domcontentloaded",
    })

    await expect(page.locator('[data-slot="feature-page-header"]').first()).toHaveAttribute(
      "data-variant",
      "compact"
    )
    await expect(page.getByRole("heading", { name: "Model Catalog" })).toBeVisible({
      timeout: 30_000,
    })
    const search = page.getByPlaceholder(
      "Search name, canonical ID, upstream ID, alias, or provider…"
    )
    await search.fill("gpt-5.6-sol")

    const model = page
      .getByRole("button")
      .filter({ has: page.getByText("openai:gpt-5.6-sol", { exact: true }) })
    await expect(model).toBeVisible()
    await model.click()
    await expect(page.getByText("Routed ID: gpt-5.6-sol")).toBeVisible()
  })

  test("@critical a rejected connection can be fixed and used by a new chat after reload", async ({
    page,
  }) => {
    const server = createMockAnthropicServer()
    await server.start()
    try {
      const baseURL = `${server.baseUrl}/v1`
      const rejectedKey = "e2e-invalid"
      const correctedKey = "test-e2e-key"
      const submissions: string[] = []
      page.on("request", (request) => {
        if (request.method() !== "POST" || request.url() !== `${baseURL}/messages`) return
        const submitted = request.headers()["x-api-key"]
        submissions.push(
          submitted === rejectedKey
            ? "rejected"
            : submitted === correctedKey
              ? "corrected"
              : "other"
        )
      })
      const settings = async () => {
        const row = await readDexieRow<{
          defaultProvider: string
          providerSettings?: Record<string, { baseURL?: string; verificationStatus?: string }>
        }>(page, { table: "settings", key: "singleton" })
        return {
          provider: row?.defaultProvider,
          endpoint: row?.providerSettings?.anthropic?.baseURL,
          status: row?.providerSettings?.anthropic?.verificationStatus,
        }
      }
      await page.route("https://api.anthropic.com/**", (route) => route.abort())
      await page.goto("/settings?section=ai-connections&provider=anthropic", {
        waitUntil: "domcontentloaded",
      })
      await expect(page.getByRole("heading", { name: "Anthropic", exact: true })).toBeVisible()
      const testConnection = page.getByTestId("config-test-connection")
      const key = page.getByLabel("API Key", { exact: true })
      const address = page.getByRole("textbox", { name: /^Base URL/ })
      const enabled = page.getByRole("switch", { name: "Enable provider", exact: true })
      await expect(testConnection).toBeDisabled()
      await address.fill(baseURL)
      await address.blur()
      await expect.poll(settings).toMatchObject({ provider: "openai", endpoint: baseURL })

      await test.step("Report a rejected probe without switching providers", async () => {
        server.setMessagesScenario({ kind: "auth-error" })
        await key.fill(rejectedKey)
        await key.blur()
        await testConnection.click()
        await expect(page.getByText("Connection failed", { exact: true }).first()).toBeVisible()
        await expect.poll(settings).toMatchObject({ provider: "openai", status: "unverified" })
        expect(server.messagesCalls).toHaveLength(1)
        expect(submissions).toEqual(["rejected"])
      })

      await test.step("Correct the credential and make this connection the default", async () => {
        server.setMessagesScenario({ kind: "echo" })
        await key.fill(correctedKey)
        await key.blur()
        await testConnection.click()
        await expect.poll(settings).toMatchObject({ status: "verified", endpoint: baseURL })
        await expect(page.getByText("Connected", { exact: true }).first()).toBeVisible()
        expect(submissions).toEqual(["rejected", "corrected"])
        await enabled.check()
        await page
          .getByRole("button", { name: "Use this provider for new conversations by default" })
          .click()
        await expect(page.getByTestId("provider-default-badge")).toBeVisible()
        await expect.poll(settings).toMatchObject({ provider: "anthropic" })
        await page.reload({ waitUntil: "domcontentloaded" })
        await expect(page.getByTestId("provider-default-badge")).toBeVisible()
        await expect(enabled).toBeChecked()
        await expect(address).toHaveValue(baseURL)
      })

      await test.step("Route a new turn to the same provider endpoint", async () => {
        await page.goto("/", { waitUntil: "domcontentloaded" })
        const composer = page
          .getByTestId("welcome-composer")
          .getByRole("textbox", { name: /message/i })
        await composer.fill("Check my saved connection")
        await composer.press("Enter")
        await expect(page.getByText(/mock-anthropic-echo.*Check my saved connection/)).toBeVisible()
        expect(server.messagesCalls.filter((call) => call.stream)).toHaveLength(1)
        expect(new Set(submissions.slice(2))).toEqual(new Set(["corrected"]))
      })
    } finally {
      await server.stop()
    }
  })
})
