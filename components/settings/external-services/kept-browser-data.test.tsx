/** @jest-environment jsdom */
import { fireEvent, screen, waitFor } from "@testing-library/react"

const mockErase = jest.fn()
jest.mock("@/lib/browser/site-session", () => {
  const { createStore } = jest.requireActual("zustand/vanilla")
  return {
    siteSessionsStore: createStore(() => ({ uses: {}, confirmed: {} })),
    eraseSiteProfileData: (...args: unknown[]) => mockErase(...args),
  }
})
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))

import { toast } from "sonner"
import type { ServiceEntry } from "@/hooks/external-services/use-service-entries"
import {
  BrowserSiteError,
  createBrowserSite,
  listKeptBrowserProfiles,
  removeBrowserSiteRows,
} from "@/lib/db/browser-sites"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { KeptBrowserData } from "./kept-browser-data"
import { renderPage } from "./openapi/test-support"

const restore = setupDbTestFixture({ seeded: false })
beforeEach(async () => {
  jest.clearAllMocks()
  await restore()
})

it("deletes kept browser data, and keeps it when it cannot be reached", async () => {
  const site = await createBrowserSite({
    name: "Old shop",
    domains: ["shop.test"],
    runtimeTargetId: "local",
    allowUploads: false,
  })
  await removeBrowserSiteRows(site.id, true)
  renderPage(
    <KeptBrowserData
      entry={
        {
          id: "kept",
          kind: "kept",
          group: "websites",
          name: "Kept browser data",
          detail: "1 website",
          tone: "idle",
          status: "",
          kept: await listKeptBrowserProfiles(),
        } as Extract<ServiceEntry, { kind: "kept" }>
      }
    />
  )
  expect(screen.getByRole("status")).toHaveTextContent("Left by websites that were removed")
  const button = screen.getByRole("button", { name: "Delete the browser data of Old shop" })
  mockErase.mockRejectedValueOnce(new BrowserSiteError("data-in-use", "x"))
  fireEvent.click(button)
  await waitFor(() =>
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("still in use"))
  )
  expect(await listKeptBrowserProfiles()).toHaveLength(1)
  await waitFor(() => expect(button).toBeEnabled())
  fireEvent.click(button)
  await waitFor(async () => expect(await listKeptBrowserProfiles()).toEqual([]))
  expect(toast.success).toHaveBeenCalledWith("Browser data of Old shop deleted")
})
