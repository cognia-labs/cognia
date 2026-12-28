/** Real settings IPC round-trip; preserves the operator's policy and kill state. */
import type { Tier } from "@/lib/automation/client"
import { test, expect } from "./fixtures"

test("a settings change keeps the other fields and never ends an emergency stop", async ({
  page,
  automationSettings,
}) => {
  const tier: Tier =
    automationSettings.perSurface.workflow.tier === "perCall" ? "whitelist" : "perCall"
  await page.evaluate(async (next) => {
    await window.__cogniaE2EAutomation!.settingsSet({ perSurface: { workflow: { tier: next } } })
  }, tier)
  expect(await page.evaluate(() => window.__cogniaE2EAutomation!.settingsGet())).toEqual({
    ...automationSettings,
    perSurface: {
      ...automationSettings.perSurface,
      workflow: { ...automationSettings.perSurface.workflow, tier },
    },
  })

  await page.evaluate(() => window.__cogniaE2EAutomation!.killSwitch())
  // A whole settings document from an older view, as the switch would be in it.
  const refused = await page.evaluate(async () => {
    const api = window.__cogniaE2EAutomation!
    const patch = { enabled: true } as Parameters<typeof api.settingsSet>[0]
    return api.settingsSet(patch).then(
      () => false,
      () => true
    )
  })
  expect(refused).toBe(true)
  expect(await page.evaluate(() => window.__cogniaE2EAutomation!.killSwitchEngaged())).toBe(true)
  await page.evaluate(() => window.__cogniaE2EAutomation!.setEnabled(true))
  expect(await page.evaluate(() => window.__cogniaE2EAutomation!.killSwitchEngaged())).toBe(false)
})
