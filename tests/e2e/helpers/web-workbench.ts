import { expect, type Page } from "@/tests/e2e/fixtures/test"
import { completedOnboarding, ensureAppMounted, readDexieRows, setCogniaSettings } from "./db-reset"

export async function openWorkspaceManager(page: Page) {
  await page.getByRole("button", { name: /^Active workspace:/ }).click()
  await page.getByTestId("workspace-switcher-manage").click()
  const manager = page.getByRole("dialog", { name: "Workspaces" })
  await expect(manager).toBeVisible()
  return manager
}

export async function createActiveWorkspace(page: Page, name: string, root?: string) {
  const manager = await openWorkspaceManager(page)
  await manager.getByTestId("workspace-new").click()
  await manager.getByRole("textbox", { name: "Name", exact: true }).fill(name)
  if (root) {
    await manager.getByPlaceholder("Type an absolute path…").fill(root)
    await manager.getByRole("button", { name: "Add folder" }).click()
  }
  await manager.getByTestId("workspace-save").click()
  await expect(page.getByText("Workspace created")).toBeVisible()
  await manager.getByRole("button", { name: "Set active", exact: true }).click()
  await page.keyboard.press("Escape")
  await expect(manager).toBeHidden()
  await expect(
    page.getByRole("button", { name: `Active workspace: ${name}`, exact: true })
  ).toBeVisible()
  const projects = await readDexieRows<{ id: string; name: string }>(page, { table: "projects" })
  const matching = projects.filter((project) => project.name === name)
  expect(matching).toHaveLength(1)
  expect(matching[0].id).toBeTruthy()
  return matching[0].id
}

export async function prepareWebTitleBar(page: Page) {
  await page.addInitScript(() => {
    const raw = window.localStorage.getItem("cognia-ui")
    const persisted = raw
      ? (JSON.parse(raw) as { state?: Record<string, unknown>; version?: number })
      : { state: {}, version: 3 }
    if (persisted.state?.webTitleBarEnabled === true) return
    persisted.state = { ...persisted.state, webTitleBarEnabled: true }
    window.localStorage.setItem("cognia-ui", JSON.stringify(persisted))
  })
  await ensureAppMounted(page, { onboarding: "completed" })
  await setCogniaSettings(page, completedOnboarding)
}

export function dockToggle(page: Page) {
  return page.getByRole("button", { name: "Toggle Workbench", exact: true })
}

export async function setDockOpen(page: Page, open: boolean) {
  const toggle = dockToggle(page)
  await expect(toggle).toBeVisible()
  if ((await toggle.getAttribute("aria-pressed")) !== String(open)) await toggle.click()
  await expect(toggle).toHaveAttribute("aria-pressed", String(open))
  return toggle
}
