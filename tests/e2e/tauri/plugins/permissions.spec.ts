import { randomUUID } from "node:crypto"
import { expect, test } from "../fixtures"
import { invokeTauri } from "../../helpers/tauri-page"

type Grant = {
  plugin_id: string
  permission: string
  granted_by: string
  granted_at: string
  expires_at: string | null
}

test("@critical native plugin grants are idempotent and scoped to the unlocked account", async ({
  page,
}) => {
  const account = await page.evaluate(
    async () => (await window.__cogniaE2ECompanion!.runtime())?.accountId
  )
  if (!account) throw new Error("Native plugin permissions require an unlocked account")
  const pluginId = `e2e-permissions-${randomUUID()}`
  const permission = "filesystem:read"
  const list = () => invokeTauri<Grant[]>(page, "plugin_permission_list", { pluginId })
  const grant = (expectedAccountId: string) =>
    invokeTauri<Grant>(page, "plugin_permission_grant", {
      pluginId,
      permission,
      grantedBy: "user",
      expectedAccountId,
    })
  const revoke = (expectedAccountId: string) =>
    invokeTauri(page, "plugin_permission_revoke", {
      pluginId,
      permission,
      expectedAccountId,
    })
  expect(await list()).toEqual([])
  try {
    await expect(grant("other-e2e-account")).rejects.toThrow("plugin permission account changed")
    expect(await list()).toEqual([])
    const recorded = await grant(account)
    expect(recorded).toEqual({
      plugin_id: pluginId,
      permission,
      granted_by: "user",
      granted_at: expect.any(String),
      expires_at: null,
    })
    expect(await grant(account)).toEqual(recorded)
    expect(await list()).toEqual([recorded])
    await expect(revoke("other-e2e-account")).rejects.toThrow("plugin permission account changed")
    expect(await list()).toEqual([recorded])
  } finally {
    await revoke(account)
  }
  expect(await list()).toEqual([])
})
