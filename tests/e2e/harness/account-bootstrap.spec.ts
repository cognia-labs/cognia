/** E2E harness contract: account seeding waits for the registry schema. */

import { expect, test } from "@/tests/e2e/fixtures/test"

import { bootstrapStandaloneMobile, readDexieRow } from "../helpers/db-reset"

const ACCOUNT_ID = "acct_e2e_seed_account"

test("@smoke @critical account bootstrap persists the active unlocked account", async ({
  page,
}) => {
  await bootstrapStandaloneMobile(page, "android")
  await expect(page.getByTestId("mobile-new-conversation")).toBeVisible()
  const saved = await readDexieRow<{ activeAccountId: string }>(page, {
    db: "cognia-account-registry",
    table: "state",
    key: "singleton",
  })
  expect(saved?.activeAccountId).toBe(ACCOUNT_ID)
  const runtime = await page.evaluate(async () => ({
    unlocked: window.__cogniaAccountUnlocked,
    accountId: (await window.__cogniaE2ECompanion!.runtime())?.accountId,
  }))
  expect(runtime).toEqual({ unlocked: true, accountId: ACCOUNT_ID })
})
