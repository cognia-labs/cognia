import { test as base, expect } from "../fixtures"
import { resetCogniaDb } from "../../helpers/db-reset"
import { prepareSubscriptionFixture } from "../../helpers/subscription"

export function subscriptionTest(provider: Parameters<typeof prepareSubscriptionFixture>[1]) {
  return base.extend<{ subscriptionVault: void }>({
    subscriptionVault: [
      async ({ page }, provide) => {
        const cleanup = await prepareSubscriptionFixture(page, provider)
        try {
          await resetCogniaDb(page)
          await provide()
        } finally {
          await cleanup()
        }
      },
      { auto: true },
    ],
  })
}

export { expect }
