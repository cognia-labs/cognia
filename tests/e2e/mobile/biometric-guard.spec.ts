import { expect, test, type Page } from "@/tests/e2e/fixtures/test"
import { bootstrapStandaloneMobile, setCogniaSettings } from "../helpers/db-reset"

interface BackupBridge {
  __cogniaCapMock: {
    biometricAttempts(): number
    setBiometricVerify(ok: boolean): void
    filesystemSnapshot(): Record<string, string>
  }
}

async function exportWithVerification(page: Page, ok: boolean) {
  await page.evaluate((allow) => {
    const { __cogniaCapMock: mock } = window as unknown as BackupBridge
    mock.setBiometricVerify(allow)
  }, ok)
  await page.getByLabel(/^Passphrase/).fill("e2e-backup-pass")
  await page.getByRole("button", { name: "Back up now" }).tap()
  await expect
    .poll(() =>
      page.evaluate(() => (window as unknown as BackupBridge).__cogniaCapMock.biometricAttempts())
    )
    .toBe(1)
}

async function exportState(page: Page) {
  return page.evaluate(() => {
    const { __cogniaCapMock: mock } = window as unknown as BackupBridge
    const backups = Object.entries(mock.filesystemSnapshot()).filter(([path]) =>
      path.includes("backups")
    )
    return {
      prompts: mock.biometricAttempts(),
      archives: backups.map(([path, bytes]) => ({
        path,
        version: JSON.parse(atob(bytes)).version,
      })),
    }
  })
}

test.describe("mobile — biometric guard", () => {
  test.beforeEach(async ({ page }) => {
    await bootstrapStandaloneMobile(page)
    await setCogniaSettings(page, { biometricRequiredFor: { exportBackup: true } })
    await page.goto("/me/backup")
  })

  test("export is blocked when biometric verification fails", async ({ page }) => {
    await exportWithVerification(page, false)
    await expect(page.getByText(/biometric check failed/i)).toBeVisible({ timeout: 10_000 })
    expect(await exportState(page)).toEqual({ prompts: 1, archives: [] })
  })

  test("export proceeds when biometric verification succeeds", async ({ page }) => {
    await exportWithVerification(page, true)
    await expect.poll(() => exportState(page), { timeout: 15_000 }).toEqual({
      prompts: 1,
      archives: [
        { path: expect.stringMatching(/cognia\/backups\/[^/]+\.cog\.bak$/), version: "enc-v1" },
      ],
    })
  })
})
