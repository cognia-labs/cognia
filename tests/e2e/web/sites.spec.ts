import type { SiteProjectRow } from "@cognia/plugin-contract/types/sites"

import { expect, test, type Page } from "@/tests/e2e/fixtures/test"
import { readDexieRows, ensureAppMounted } from "../helpers/db-reset"

const workspace = "Sites E2E"
const sourceRoot = "/tmp/cognia-sites-e2e"
const siteName = "Project documentation"
const provider = { accountId: "e2e-account", workerName: "e2e-docs" }

async function createWorkspace(page: Page) {
  await page.getByRole("button", { name: /^Active workspace:/ }).click()
  await page.getByTestId("workspace-switcher-manage").click()
  const manager = page.getByRole("dialog", { name: "Workspaces" })
  await manager.getByTestId("workspace-new").click()
  await manager.getByRole("textbox", { name: "Name", exact: true }).fill(workspace)
  await manager.getByPlaceholder("Type an absolute path…").fill(sourceRoot)
  await manager.getByRole("button", { name: "Add folder" }).click()
  await manager.getByTestId("workspace-save").click()
  await expect(page.getByText("Workspace created")).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(manager).toBeHidden()
}

async function newSite(page: Page) {
  await page.getByRole("button", { name: "New Site" }).click()
  const dialog = page.getByRole("dialog", { name: "New Site" })
  const create = dialog.getByRole("button", { name: "Create Site" })
  await expect(create).toBeDisabled()
  await dialog.getByRole("textbox", { name: "Site name" }).fill(siteName)
  await dialog.getByRole("textbox", { name: "Source subpath" }).fill("docs")
  await dialog.getByRole("textbox", { name: "Cloudflare account ID" }).fill(provider.accountId)
  await dialog.getByRole("textbox", { name: "Worker name" }).fill(provider.workerName)
  return { dialog, create }
}

function sites(page: Page) {
  return readDexieRows<SiteProjectRow>(page, { table: "siteProjects" })
}

async function createLocalSite(page: Page) {
  await createWorkspace(page)
  const { dialog, create } = await newSite(page)
  const project = dialog.getByRole("combobox", { name: "Project" })
  await project.click()
  await page.getByRole("option", { name: workspace }).click()
  await expect(dialog.getByText(sourceRoot, { exact: true })).toBeVisible()
  const projectId = await project.getAttribute("value")
  await create.click()
  await expect(dialog).toBeHidden()
  await expect(page.getByRole("heading", { name: siteName })).toBeVisible()
  return projectId
}

test.use({ serviceWorkers: "block" })

test.describe("web — Sites", () => {
  test.beforeEach(async ({ page }) => {
    await ensureAppMounted(page, { entry: "/sites", onboarding: "completed" })
  })

  test("a workspace without a root keeps the draft open and creates no Site", async ({ page }) => {
    const { dialog, create } = await newSite(page)
    await create.click()
    await expect(page.getByText("The selected project has no workspace root.")).toBeVisible()
    await expect(dialog.getByRole("textbox", { name: "Site name" })).toHaveValue(siteName)
    await expect(create).toBeEnabled()
    await page.keyboard.press("Escape")
    await expect(dialog).toBeHidden()
    expect(await sites(page)).toEqual([])
    await expect(page.getByRole("tab", { name: "Publish flow" })).toBeDisabled()
  })

  test("@critical a local Site retains authoring access across reloads and gates desktop operations", async ({
    page,
  }) => {
    let providerCalls = 0
    await page.route("https://api.cloudflare.com/**", (route) => {
      providerCalls++
      return route.abort()
    })
    const projectId = await createLocalSite(page)
    const rows = await sites(page)
    expect(rows).toMatchObject([
      {
        projectId,
        name: siteName,
        sourceRoot,
        sourceSubpath: "docs",
        lifecycle: "active",
        provider: "cloudflare",
        providerConfig: provider,
        visitorPolicy: { mode: "private" },
        authoringPolicy: { editorAccountIds: [], deployerAccountIds: [] },
      },
    ])
    const site = rows[0]
    await expect(
      page.getByRole("status").filter({ hasText: "Publishing runs on the desktop host" })
    ).toBeVisible()
    for (const name of [
      "Take down",
      "Verify and save token",
      "Build saved version",
      "Start preview",
    ]) {
      const control = page.getByRole("button", { name, exact: true })
      await expect(control).toBeDisabled()
      await expect(control).toHaveAttribute("title", "Available in the Cognia desktop app")
    }

    await page.getByRole("tab", { name: "Access", exact: true }).click()
    const access = page.getByRole("tabpanel", { name: "Access", exact: true })
    const save = access.getByRole("button", { name: "Save authoring access" })
    await expect(save).toBeDisabled()
    await access.getByRole("textbox", { name: "Add editor" }).fill("editor-e2e")
    await access.getByRole("button", { name: "Add editor" }).click()
    await save.click()
    const editor = access.getByRole("button", { name: "Remove editor-e2e" })
    await expect
      .poll(() => sites(page))
      .toMatchObject([
        {
          id: site.id,
          visitorPolicy: { mode: "private" },
          authoringPolicy: { ...site.authoringPolicy, editorAccountIds: ["editor-e2e"] },
        },
      ])
    await expect(page).toHaveURL(
      (url) => url.searchParams.get("site") === site.id && url.searchParams.get("tab") === "access"
    )
    await page.reload()
    await expect(editor).toBeVisible()
    await expect(save).toBeDisabled()
    await editor.click()
    await save.click()
    await expect
      .poll(() => sites(page))
      .toMatchObject([
        {
          id: site.id,
          authoringPolicy: site.authoringPolicy,
          lifecycle: "active",
        },
      ])
    expect(await readDexieRows(page, { table: "siteDeployments" })).toEqual([])
    expect(providerCalls).toBe(0)
  })

  test("recovers from duplicate sources and Worker names, then shows both Sites in compact view", async ({
    page,
  }) => {
    await createLocalSite(page)
    const [original] = await sites(page)
    const { dialog, create } = await newSite(page)
    await dialog.getByRole("textbox", { name: "Site name" }).fill("Handbook")
    await create.click()
    await expect(
      page.getByText("a Site already exists for this project source and target")
    ).toBeVisible()
    await dialog.getByRole("textbox", { name: "Source subpath" }).fill("handbook")
    const worker = dialog.getByRole("textbox", { name: "Worker name" })
    await worker.fill(provider.workerName.toUpperCase())
    await create.click()
    await expect(
      page.getByText(`Site "${siteName}" already publishes to this Cloudflare Worker`)
    ).toBeVisible()
    expect(await sites(page)).toEqual([original])
    await worker.fill("e2e-handbook")
    await create.click()
    await expect(dialog).toBeHidden()
    await expect(page.getByRole("heading", { name: "Handbook" })).toBeVisible()
    const rows = await sites(page)
    expect(rows).toHaveLength(2)
    expect(rows).toContainEqual(original)
    expect(rows.find((row) => row.id !== original.id)).toMatchObject({
      name: "Handbook",
      sourceSubpath: "handbook",
      providerConfig: { ...provider, workerName: "e2e-handbook" },
    })
    const search = page.getByRole("textbox", { name: "Search Sites" })
    const docs = page.getByRole("button", { name: /Project documentation/ })
    await search.fill("handbook")
    await expect(docs).toBeHidden()
    await expect(page.getByRole("button", { name: /Handbook/ })).toBeVisible()
    await page.getByRole("button", { name: "Clear search", exact: true }).click()
    await docs.click()
    await expect(page.getByRole("heading", { name: siteName })).toBeVisible()
    await expect(page).toHaveURL((url) => url.searchParams.get("site") === original.id)
    await page.setViewportSize({ width: 390, height: 844 })
    await expect(page.getByText("Read-only on this device.", { exact: true })).toBeVisible()
    for (const row of rows) {
      const card = page.getByTestId(`sites-mobile-row-${row.id}`)
      await expect(card).toContainText(row.name)
      await expect(card).toContainText(row.providerConfig.workerName)
      await expect(card.getByRole("link")).toHaveCount(0)
    }
    await expect(page.getByRole("button", { name: "New Site" })).toHaveCount(0)
    await expect(page.getByRole("button", { name: "Take down" })).toHaveCount(0)
  })
})
