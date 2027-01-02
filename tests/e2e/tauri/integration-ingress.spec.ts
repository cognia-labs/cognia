import { randomUUID } from "node:crypto"
import { expect, test } from "./fixtures"
import { gotoTauri, invokeTauri } from "../helpers/tauri-page"
import { resetCogniaDb } from "../helpers/db-reset"

test.describe("tauri: generic Integration ingress IPC", () => {
  test("@critical registers a route, rejects path collisions and removes only the original route", async ({
    page,
  }) => {
    const routeId = `e2e-ingress-${randomUUID()}`
    const collision = `${routeId}-other`
    const register = (id: string) =>
      invokeTauri<string | null>(page, "integration_ingress_register", {
        input: {
          routeId: id,
          pluginId: "e2e-delivery",
          integrationId: "e2e",
          accountId: "e2e-account",
          subscriptionId: "e2e-subscription",
          path: routeId,
          verification: {
            type: "static-token",
            tokenHeader: "x-e2e-token",
            secretHandle: "e2e-secret-handle",
          },
          deliveryIdHeader: "x-e2e-delivery",
          eventTypeHeader: "x-e2e-event",
          enabled: true,
        },
      })
    const resolve = (id: string) =>
      invokeTauri<string | null>(page, "integration_ingress_get_url", { routeId: id })
    try {
      const registered = await register(routeId)
      await expect.poll(() => resolve(routeId)).toMatch(new RegExp(`/integration/${routeId}$`))
      const resolved = await resolve(routeId)
      if (registered !== null) expect(registered).toBe(resolved)
      await expect(register(collision)).rejects.toThrow("already registered")
      expect(await resolve(collision)).toBeNull()
      expect(await resolve(routeId)).toBe(resolved)
    } finally {
      await Promise.all(
        [routeId, collision].map((id) =>
          invokeTauri(page, "integration_ingress_unregister", { routeId: id })
        )
      )
    }
    expect(await resolve(routeId)).toBeNull()
  })

  test("renders Marketplace integration management without a platform built-in", async ({
    page,
  }) => {
    await resetCogniaDb(page)
    await gotoTauri(page, "/integrations")
    await expect(page.getByRole("heading", { name: "Integrations", exact: true })).toBeVisible()
    await expect(page.getByText("Integration management requires the desktop app.")).toHaveCount(0)
    await expect(page.getByRole("heading", { name: "No service is connected yet" })).toBeVisible()
    for (const name of ["Accounts", "Subscriptions", "Approvals and jobs", "Log"]) {
      await expect(page.getByRole("tab", { name })).toBeVisible()
    }
  })
})
