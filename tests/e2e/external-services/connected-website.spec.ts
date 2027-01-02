import { expect, test as base, type Page } from "@/tests/e2e/fixtures/test"

import { startExternalServiceFixture } from "../fixtures/external-service-site/server"
import { seedRawWorkflow } from "../helpers/seed-workflow"
import {
  assertLatestRunStatus,
  readLatestRun,
  readStepOutput,
} from "../helpers/workflow-spec-helpers"
import { startDesktopBrowser } from "./desktop-browser"

const SITE = "http://fixture.example"
const NAME = "Fixture shop"

const test = base.extend<{ siteOrigin: string }>({
  siteOrigin: async ({}, provide) => {
    const fixture = await startExternalServiceFixture({ persistentLogin: true })
    try {
      await provide(fixture.origin)
    } finally {
      await fixture.close()
    }
  },
})

test.use({ serviceWorkers: "block" })
// Starting the desktop shell, a real sign-in and two workflow runs.
test.setTimeout(180_000)

/** A new desktop profile, past its first-run screens. */
async function openDesktop(page: Page): Promise<void> {
  await page.goto("/", { waitUntil: "domcontentloaded" })
  const offline = page.getByRole("button", { name: "Continue offline" })
  const welcome = page.getByTestId("onboarding-welcome-customise")
  await expect(offline.or(welcome)).toBeVisible({ timeout: 45_000 })
  if (await offline.isVisible()) await offline.click()
  await welcome.click()
  await page.getByTestId("onboarding-skip").click()
  await expect(page).not.toHaveURL(/\/onboarding/)
}

async function openServices(page: Page) {
  await page.goto("/settings?section=services", { waitUntil: "domcontentloaded" })
  await expect(page.getByTestId("external-services-connect")).toBeVisible()
}

async function openWebsite(page: Page) {
  await openServices(page)
  await page
    .getByRole("navigation", { name: "Services" })
    .getByRole("button", { name: NAME })
    .click()
}

async function runWorkflow(page: Page, id: string, status: "succeeded" | "failed") {
  await page.goto(`/workflows/editor?id=${id}`, { waitUntil: "domcontentloaded" })
  await page.getByTestId("workflow-run").click()
  await assertLatestRunStatus(page, id, status)
}

/** A new workflow each time, so that its latest run is the one just started. */
function seedRead(page: Page): Promise<string> {
  const node = (id: string, type: string, x: number, params: object) => ({
    id,
    type,
    typeVersion: 1,
    position: { x, y: 80 },
    data: { label: id, params },
  })
  return seedRawWorkflow(page, {
    name: "Read the dashboard",
    nodes: [
      node("n_start", "trigger.manual", 60, {}),
      node("n_open", "action.browser.open", 340, { url: `${SITE}/dashboard` }),
      node("n_read", "action.browser.readPage", 620, {}),
    ],
    edges: [
      { id: "e1", source: "n_start", target: "n_open" },
      { id: "e2", source: "n_open", target: "n_read" },
    ],
  })
}

test("connects a website, reads it signed in, pauses, survives a browser runtime restart and removes it", async ({
  page,
  siteOrigin,
}) => {
  const desktop = await startDesktopBrowser({ "fixture.example": siteOrigin })
  try {
    await desktop.install(page)
    await openDesktop(page)
    await openServices(page)
    const website = page.getByTestId(/^website-browser:/)
    const inUse = website.getByRole("switch", { name: `Use ${NAME}` })

    await test.step("connect", async () => {
      await page.getByTestId("external-services-connect").click()
      const chooser = page.getByRole("dialog", { name: "Connect a service" })
      await chooser.getByRole("button", { name: "Connect a website" }).click()
      const form = page.getByRole("dialog", { name: "Connect a website" })
      await form.getByLabel("Name").fill(NAME)
      await form.getByLabel("Allowed domains").fill("fixture.example")
      await form.getByLabel("Sign-in address").fill(`${SITE}/`)
      await expect(form.getByLabel("Workspace")).not.toHaveText("No workspace")
      await form.getByRole("button", { name: "Create connection" }).click()
      await expect(website.getByText("Sign-in needed")).toBeVisible()
    })

    const window = page.getByRole("dialog", { name: NAME })
    const confirm = window.getByRole("button", { name: "I’m signed in" })
    await test.step("do not take the person's word for the sign-in", async () => {
      await website.getByRole("button", { name: "Sign in" }).click()
      await expect(window.getByRole("application", { name: "Website page" })).toBeVisible()
      await confirm.click()
      await expect(window.getByRole("alert")).toContainText("still asks to sign in")
    })

    await test.step("sign in on the site's own page", async () => {
      await expect(window.getByRole("application", { name: "Website page" })).toBeVisible()
      const canvas = window.getByTestId("website-local-browser").locator("canvas").first()
      const site = desktop.sitePage()
      // The person sees frames of the page and acts on them. It takes input once
      // the frame that is shown has the size the page has.
      await expect(canvas).toHaveCSS("pointer-events", "auto")
      const click = async (target: ReturnType<Page["getByLabel"]>) => {
        const [frame, box, size] = await Promise.all([
          canvas.boundingBox(),
          target.boundingBox(),
          site.evaluate(() => ({ width: innerWidth, height: innerHeight })),
        ])
        if (!frame || !box) throw new Error("The website is not on screen")
        await page.mouse.click(
          frame.x + ((box.x + box.width / 2) * frame.width) / size.width,
          frame.y + ((box.y + box.height / 2) * frame.height) / size.height
        )
      }
      await click(site.getByLabel("Email"))
      await page.keyboard.type("person@example.test")
      await expect(site.getByLabel("Email")).toHaveValue("person@example.test")
      await click(site.getByLabel("Password"))
      await page.keyboard.type("person-only")
      await click(site.getByRole("button", { name: "Sign in" }))
      await expect(site).toHaveURL(`${SITE}/dashboard`)
      await confirm.click()
      await expect(window).toBeHidden()
      await expect(website.getByText("Ready", { exact: true })).toBeVisible()
      expect(desktop.events).toContain("pages.changed")
      expect(desktop.events).not.toContain("credential.submitted")
    })

    await test.step("a workflow reads the page behind the sign-in", async () => {
      const id = await seedRead(page)
      await runWorkflow(page, id, "succeeded")
      expect(await readStepOutput(page, id, "n_read")).toMatchObject({
        url: `${SITE}/dashboard`,
        title: "Fixture dashboard",
      })
    })

    await test.step("a paused website stays paused through a browser runtime restart", async () => {
      await openWebsite(page)
      await inUse.click()
      await expect(website.getByText("Paused", { exact: true })).toBeVisible()
      await desktop.restart(page)
      await openWebsite(page)
      await expect(website.getByText("Paused", { exact: true })).toBeVisible()
      const id = await seedRead(page)
      await runWorkflow(page, id, "failed")
      expect(JSON.stringify((await readLatestRun(page, id))?.error)).toContain("is paused")
    })

    await test.step("resumed, it is checked before it is called ready", async () => {
      await openWebsite(page)
      await inUse.click()
      await expect(website.getByText("Signed in earlier")).toBeVisible()
      await website.getByRole("button", { name: "Check", exact: true }).click()
      await expect(website.getByText("Ready", { exact: true })).toBeVisible()
    })

    await test.step("remove it with its browser data", async () => {
      await website.getByRole("button", { name: `More actions for ${NAME}` }).click()
      await page.getByRole("menuitem", { name: "Remove" }).click()
      const dialog = page.getByRole("alertdialog")
      await expect(dialog.getByRole("radio", { name: "Delete its browser data" })).toBeChecked()
      await dialog.getByRole("button", { name: "Remove" }).click()
      // The page behind an open dialog is hidden too.
      await expect(dialog).toBeHidden()
      await expect(website).toBeHidden()
      await expect.poll(desktop.profiles).toEqual([])
      expect(desktop.events).not.toContain("credential.submitted")
    })
  } finally {
    await desktop.close()
  }
})
