import { expect, test } from "@/tests/e2e/fixtures/test"
import { bootstrapStandaloneMobile } from "../helpers/db-reset"

test.describe("mobile — responsive layout", () => {
  test("the pairing panel stays within the viewport and clears the top inset", async ({
    page,
    browserName,
  }) => {
    await bootstrapStandaloneMobile(page, undefined, "/pair")
    await expect(page.getByTestId("pair-onboarding")).toHaveAttribute("data-step", "discover")
    const shell = page.getByTestId("pair-shell")
    await expect(shell).toBeInViewport({ ratio: 0.99 })
    await page.getByTestId("pair-discover-skip").click({ trial: true })
    await expect(page.getByTestId("pair-discover-skip")).toBeInViewport()
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth
    )
    expect(overflow).toBeLessThanOrEqual(1)
    if (browserName === "chromium") {
      const topInset = 44
      const client = await page.context().newCDPSession(page)
      try {
        await client.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: topInset } })
        await expect(page.getByTestId("pair-window-bar-layer")).toHaveCSS("padding-top", "44px")
        await expect
          .poll(() =>
            page.getByTestId("pair-window-bar").evaluate((bar) => bar.getBoundingClientRect().top)
          )
          .toBeGreaterThanOrEqual(topInset)
      } finally {
        await client.detach()
      }
    }
    const windowBar = page.getByTestId("pair-window-bar")
    await expect(windowBar).toBeInViewport({ ratio: 0.99 })
  })

  test("@critical both New workflow actions fit the viewport and the empty state creates a draft", async ({
    page,
  }) => {
    await bootstrapStandaloneMobile(page, undefined, "/workflows")
    const toolbar = page.getByTestId("mobile-workflow-new")
    const empty = page.getByTestId("mobile-workflow-empty-create")
    for (const button of [toolbar, empty]) {
      await expect(button).toHaveAccessibleName("New workflow")
      await expect(button).toBeInViewport({ ratio: 0.99 })
      await expect(button).toBeEnabled()
    }
    const form = page.getByRole("dialog", { name: "Create workflow" })
    await toolbar.click()
    await form.getByRole("button", { name: "Cancel", exact: true }).click()
    await expect(form).toBeHidden()
    await empty.click()
    const title = "Mobile approval draft"
    await form.getByRole("textbox", { name: "Name", exact: true }).fill(title)
    await form.getByRole("button", { name: "Create", exact: true }).click()
    await expect(page).toHaveURL(
      (url) => url.pathname === "/workflows/editor" && Boolean(url.searchParams.get("id"))
    )
    const id = new URL(page.url()).searchParams.get("id")
    await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible()
    await page.goto("/workflows", { waitUntil: "domcontentloaded" })
    await expect(
      page.getByTestId(`workflow-row-${id}`).getByRole("link", { name: new RegExp(title) })
    ).toBeVisible()
    await expect(page.getByRole("link", { name: new RegExp(title) })).toHaveCount(1)
    await expect(empty).toHaveCount(0)
  })

  test("home exposes a usable composer without a render error", async ({ page }) => {
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    await bootstrapStandaloneMobile(page)
    const composer = page.getByTestId("welcome-composer").getByRole("textbox", { name: /message/i })
    await expect(composer).toBeEditable()
    await expect(composer).toBeInViewport()
    expect(errors).toEqual([])
  })
})

// A compact shell must paint each deep link inside the content column.
const UNBRANCHED_ROUTES = [
  "/a2ui",
  "/sites",
  "/integrations",
  "/agent-runs",
  "/browser",
  "/logs?channel=traces&tview=dashboard",
  "/workspace",
  "/skills",
  "/twin",
] as const

/**
 * Routes that redirect a compact layout somewhere phone-shaped instead of
 * rendering their desktop body at 375px. The assertion is the redirect: the
 * destination has its own tests, and leaving these in the list above would
 * check the wrong page while claiming they have no branch.
 */
const COMPACT_REDIRECTS: readonly (readonly [`/${string}`, string])[] = [
  ["/scheduler", "/me/scheduler"],
] as const

test.describe("mobile — desktop routes reached on a phone", () => {
  for (const [from, to] of COMPACT_REDIRECTS) {
    test(`${from} sends a phone to ${to}`, async ({ page }) => {
      await bootstrapStandaloneMobile(page, undefined, from)
      await expect.poll(() => new URL(page.url()).pathname, { timeout: 15_000 }).toBe(to)
    })
  }

  for (const route of UNBRANCHED_ROUTES) {
    test(`${route} survives a mobile viewport`, async ({ page }) => {
      const errors: string[] = []
      page.on("pageerror", (e) => errors.push(e.message))

      await bootstrapStandaloneMobile(page, undefined, route)
      await expect(page).toHaveURL((url) => url.pathname === route.split("?")[0])
      const shell = page.getByTestId("mobile-shell-wrapper")
      await expect
        .poll(
          () =>
            shell.evaluate((wrapper) => {
              const content = wrapper.firstElementChild
              if (!content) return false
              for (const child of content.querySelectorAll("*")) {
                if (child.closest('[data-testid="offline-banner"], script, style')) continue
                if (child.getBoundingClientRect().height > 0 && child.textContent?.trim())
                  return true
              }
              return false
            }),
          { message: `${route} never painted route content`, timeout: 15_000 }
        )
        .toBe(true)
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth
      )
      expect(errors, `${route} threw during render`).toEqual([])
      expect(overflow, `${route} scrolls horizontally`).toBeLessThanOrEqual(1)
    })
  }
})
