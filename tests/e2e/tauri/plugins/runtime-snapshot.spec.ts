import { randomUUID } from "node:crypto"
import { expect, test } from "../fixtures"
import { waitForTestGlobals } from "../../helpers/db-reset"
import { invokeTauri } from "../../helpers/tauri-page"

type InventoryEntry = { plugin_id: string; version: string; status: string }

test.describe("tauri: plugin runtime IPC", () => {
  test("@critical the plugin inventory preserves status across renderer reloads and drops unloaded entries", async ({
    page,
  }) => {
    const pluginId = `e2e-runtime-${randomUUID()}`
    const inventory = () => invokeTauri<InventoryEntry[]>(page, "plugin_get_all")
    const snapshot = (id: string) =>
      invokeTauri<InventoryEntry>(page, "plugin_runtime_snapshot", { pluginId: id })
    const entry = { plugin_id: pluginId, version: "", status: "enabled" }
    expect(await inventory()).not.toContainEqual(expect.objectContaining({ plugin_id: pluginId }))
    try {
      await invokeTauri(page, "plugin_set_status", { pluginId, status: "enabled" })
      const list = await inventory()
      expect(Array.isArray(list)).toBe(true)
      expect(new Set(list.map((item) => item.plugin_id)).size).toBe(list.length)
      expect(list).toContainEqual(expect.objectContaining(entry))
      for (let index = 0; index < list.length; index += 4) {
        const batch = list.slice(index, index + 4)
        const snapshots = await Promise.all(batch.map((item) => snapshot(item.plugin_id)))
        for (const [offset, item] of batch.entries()) {
          expect(item).toMatchObject({
            plugin_id: expect.any(String),
            version: expect.any(String),
            status: expect.any(String),
            install_path: expect.any(String),
          })
          expect(snapshots[offset]).toMatchObject({
            plugin_id: item.plugin_id,
            version: item.version,
            status: expect.any(String),
            install_path: expect.any(String),
          })
        }
      }
      const enabled = await snapshot(pluginId)
      expect(enabled).toMatchObject(entry)
      await invokeTauri(page, "plugin_set_status", { pluginId, status: "disabled" })
      const disabled = { ...enabled, status: "disabled" }
      expect(await snapshot(pluginId)).toEqual(disabled)
      await page.reload({ waitUntil: "domcontentloaded" })
      await waitForTestGlobals(page, 45_000, true)
      expect(await inventory()).toContainEqual(disabled)
      expect(await snapshot(pluginId)).toEqual(disabled)
    } finally {
      await invokeTauri(page, "plugin_unload", { pluginId })
    }
    expect(await inventory()).not.toContainEqual(expect.objectContaining({ plugin_id: pluginId }))
    await expect(snapshot(pluginId)).rejects.toThrow(`plugin not found: ${pluginId}`)
  })

  test("plugin_runtime_snapshot requires an id and rejects a missing plugin", async ({ page }) => {
    const pluginId = `e2e-missing-${randomUUID()}`
    await expect(invokeTauri(page, "plugin_runtime_snapshot", { pluginId })).rejects.toThrow(
      `plugin not found: ${pluginId}`
    )
  })
})
