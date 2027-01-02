import { expect, test } from "./fixtures"
import { configureTauriChat } from "../helpers/tauri-chat"
import { resetCogniaDb, waitForTestGlobals } from "../helpers/db-reset"
import { uploadLibraryFiles } from "../helpers/files-library"
import { gotoTauri } from "../helpers/tauri-page"

test("@critical Files stages a desktop upload in chat and the sent attachment survives reopening", async ({
  page,
}) => {
  await resetCogniaDb(page)
  await configureTauriChat(page)
  await gotoTauri(page, "/files")
  const sidebar = page.getByTestId("files-sidebar")
  const workspace = sidebar.getByTestId("files-place-group-workspace")
  await expect(workspace).toHaveRole("button")
  await expect(workspace).toBeEnabled()
  await workspace.click()
  await expect(workspace).toHaveAttribute("aria-current", "page")
  await sidebar.getByTestId("files-place-group-uploads").click()

  const name = "desktop-notes.txt"
  const content = "Loopback release notes for the desktop"
  await uploadLibraryFiles(page, {
    name,
    mimeType: "text/plain",
    buffer: Buffer.from(content),
  })
  await page
    .getByTestId("files-body")
    .getByRole("button", { name: `Open ${name}`, exact: true })
    .click()
  await page
    .getByTestId("files-preview")
    .getByRole("button", { name: "Use in a conversation" })
    .click()
  const draft = page.getByTestId("composer-attachment-chip")
  await expect(draft).toHaveCount(1)
  await expect(draft).toContainText(name)
  expect(
    await page.evaluate(async () =>
      (await window.__cogniaReadMessages!()).filter((row) => row.role === "user")
    )
  ).toEqual([])

  const prompt = "check these desktop notes"
  const composer = page.getByRole("textbox", { name: /message/i }).first()
  await composer.fill(prompt)
  await composer.press("Enter")
  await expect(
    page.getByText(/mock-anthropic-echo.*check these desktop notes/i).first()
  ).toBeVisible({ timeout: 60_000 })
  await expect(draft).toHaveCount(0)
  const sessions = () =>
    page.evaluate(
      async (text) =>
        (await window.__cogniaReadMessages!())
          .filter((row) => row.role === "user" && row.text.includes(text))
          .map((row) => row.sessionId),
      prompt
    )
  await expect.poll(sessions).toHaveLength(1)
  const [sessionId] = await sessions()
  await expect
    .poll(() =>
      page.evaluate(
        async (id) =>
          (await window.__cogniaReadExecutionRuns!(id))
            .filter((run) => run.kind === "agent-turn")
            .map((run) => run.status),
        sessionId
      )
    )
    .toEqual(["completed"])

  await gotoTauri(page, `/?session=${encodeURIComponent(sessionId)}`)
  await waitForTestGlobals(page, 30_000, true)
  const file = page.getByTestId(/^(attachment-text-card|file-part-card)$/).filter({ hasText: name })
  await expect(file).toHaveCount(1)
  await file.getByRole("button", { name }).click()
  await expect(file).toContainText(content)
  await expect(draft).toHaveCount(0)
})
