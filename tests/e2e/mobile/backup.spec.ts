/**
 * E2E: mobile backup — export → wipe → import round-trip (ADR-0001).
 *
 * This is the highest-consequence subsystem in the app (irreversible user
 * data loss) and its previous E2E was the shallowest test in the suite: one
 * assertion that an export button was visible and enabled — on /me, where
 * the backup surface doesn't even live (it's /me/backup). This spec drives
 * the full loop through real product code: seed distinctive data → encrypted
 * export lands in the (mock) filesystem → wipe the database → import the
 * exported envelope back through the file input, decrypting with the
 * passphrase → the seeded data exists again.
 *
 * Writing it immediately exposed a real data-loss defect: the mobile import
 * path never decrypted (mobile exports are ALWAYS encrypted), so a phone
 * could never restore its own backup. Fixed alongside this spec in
 * components/mobile/backup/mobile-backup-section.tsx.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import {
  bootstrapCogniaMobile,
  readDexieRow,
  setCogniaSettings,
  waitForTestGlobals,
} from "../helpers/db-reset"
import { decryptBackupPackage } from "@/lib/data/crypto"
import type { BackupPackageV3, EncryptedEnvelopeV1 } from "@/lib/data/types"
import { injectCapacitor } from "../helpers/inject-capacitor"
import { seedCharacter } from "../helpers/seed-workflow"

const PASSPHRASE = "e2e-roundtrip-pass"
const CHARACTER_NAME = "E2E Backup Round-Trip Character"

async function readBackupFiles(
  page: import("@playwright/test").Page
): Promise<Record<string, string>> {
  return page.evaluate(() => {
    const snap = (
      window as unknown as {
        __cogniaCapMock: { filesystemSnapshot(): Record<string, string> }
      }
    ).__cogniaCapMock.filesystemSnapshot()
    return Object.fromEntries(Object.entries(snap).filter(([path]) => path.includes("backups")))
  })
}

async function readBackupFile(
  page: import("@playwright/test").Page,
  before: Record<string, string> = {}
): Promise<string | null> {
  return (
    Object.entries(await readBackupFiles(page)).find(
      ([path, data]) => before[path] !== data
    )?.[1] ?? null
  )
}

test.describe("mobile — backup round-trip", () => {
  test.beforeEach(async ({ page }) => {
    await injectCapacitor(page)
    await page.goto("/onboarding")
    await bootstrapCogniaMobile(page, "standalone", {
      onboardingProgress: {
        version: 2,
        path: "completed",
        completedAt: "2026-09-28T00:00:00.000Z",
      },
    })
    await expect(page.getByRole("tablist", { name: "Main navigation" })).toBeVisible()
    await waitForTestGlobals(page, 30_000)
  })

  test("@critical export → wipe → retry a failed restore → recover the seeded data", async ({
    page,
  }) => {
    // 1. Seed a distinctive row the round-trip must preserve.
    const charId = await seedCharacter(page, {
      name: CHARACTER_NAME,
      systemPrompt: "backup-roundtrip-marker",
    })
    expect(charId).toBeTruthy()

    // 2. Export with a passphrase; the mobile saveExport path writes the
    //    encrypted envelope into the Capacitor Filesystem (mocked, so the
    //    spec can read the bytes back).
    await page.goto("/me/backup")
    const passphrase = page.getByTestId("backup-passphrase")
    await expect(passphrase).toBeVisible({ timeout: 15_000 })
    await passphrase.fill(PASSPHRASE)
    await page.getByTestId("backup-export").click()

    await expect
      .poll(async () => (await readBackupFile(page)) !== null, { timeout: 20_000 })
      .toBe(true)
    // Capacitor Filesystem writes base64 payloads — decode to the envelope JSON.
    const envelope = Buffer.from((await readBackupFile(page))!, "base64").toString("utf-8")

    // The export is an encrypted envelope, never plaintext.
    const parsedEnvelope = JSON.parse(envelope) as EncryptedEnvelopeV1
    expect(parsedEnvelope.version).toBe("enc-v1")
    expect(envelope).not.toContain(CHARACTER_NAME)

    // 3. Wipe. The seeded character must be gone.
    await waitForTestGlobals(page, 30_000)
    await page.evaluate(async () => {
      if (!window.__cogniaResetDb) throw new Error("Database reset bridge unavailable")
      await window.__cogniaResetDb()
    })
    await setCogniaSettings(page, {
      mobileRuntimeMode: "standalone",
      onboardingProgress: {
        version: 2,
        path: "completed",
        completedAt: "2026-09-28T00:00:00.000Z",
      },
    })
    expect(
      await readDexieRow<{ name?: string }>(page, { table: "characters", key: charId })
    ).toBeUndefined()

    await page.goto("/me/backup")
    const local = await seedCharacter(page, { name: "Only on the restored phone" })
    const localRow = () => readDexieRow(page, { table: "characters", key: local })
    const original = await localRow()
    expect(original).toBeDefined()
    const input = page.getByTestId("backup-import-input")
    const choose = (data: string) =>
      input.setInputFiles({
        name: "roundtrip.cog.bak",
        mimeType: "application/octet-stream",
        buffer: Buffer.from(data, "utf-8"),
      })

    for (const [label, secret, data, error] of [
      ["truncated file", PASSPHRASE, envelope.slice(0, -16), /^Restore failed:/],
      ["missing passphrase", "", envelope, /^Enter the backup passphrase/],
      ["incorrect passphrase", "unrelated-test-pass", envelope, /^Wrong passphrase/],
    ] as const) {
      await test.step(`Preserve local data after a rejected import (${label})`, async () => {
        await passphrase.fill(secret)
        await choose(data)
        await expect(page.getByText(error)).toBeVisible()
        await expect(input).toHaveValue("")
        expect(await localRow()).toEqual(original)
        expect(await readDexieRow(page, { table: "characters", key: charId })).toBeUndefined()
      })
    }

    await passphrase.fill(PASSPHRASE)
    await choose(envelope)
    await expect(page.getByText(/restore complete|恢复完成/i)).toBeVisible({ timeout: 30_000 })

    // Re-export the restored database through the real product path. Raw
    // IndexedDB contains ciphertext, so verify its decrypted persisted content
    // through the portable backup rather than expecting plaintext storage.
    const beforeReexport = await readBackupFiles(page)
    await page.getByTestId("backup-export").click()
    await expect
      .poll(() => readBackupFile(page, beforeReexport), { timeout: 20_000 })
      .not.toBeNull()
    const restoredEnvelopeText = Buffer.from(
      (await readBackupFile(page, beforeReexport))!,
      "base64"
    ).toString("utf-8")
    expect(restoredEnvelopeText).not.toContain(CHARACTER_NAME)
    const restoredPackage = JSON.parse(
      await decryptBackupPackage(
        JSON.parse(restoredEnvelopeText) as EncryptedEnvelopeV1,
        PASSPHRASE
      )
    ) as BackupPackageV3
    expect(
      restoredPackage.payload.characters?.find((character) => character.id === charId)
    ).toMatchObject({
      id: charId,
      name: CHARACTER_NAME,
      systemPrompt: "backup-roundtrip-marker",
    })
  })
})
