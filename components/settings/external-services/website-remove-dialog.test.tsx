/** @jest-environment jsdom */
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"

const mockRemove = jest.fn()
jest.mock("@/lib/external-services/providers/browser", () => ({
  removeBrowserSite: (...args: unknown[]) => mockRemove(...args),
}))
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))

import en from "@/i18n/messages/en/settings/externalServices.json"
import { BrowserSiteError, type BrowserSite } from "@/lib/db/browser-sites"
import { WebsiteRemoveDialog } from "./website-remove-dialog"

const site = {
  id: "s1",
  accountLabel: "Shop",
  providerRef: { kind: "browser", allowedDomains: ["shop.test"] },
} as unknown as BrowserSite
const onClose = jest.fn()
beforeEach(() => jest.clearAllMocks())

const show = () =>
  render(
    <NextIntlClientProvider locale="en" messages={{ settings: { externalServices: en } }}>
      <WebsiteRemoveDialog site={site} onClose={onClose} />
    </NextIntlClientProvider>
  )
const remove = () => fireEvent.click(screen.getByRole("button", { name: "Remove" }))

it("stays with the reason when the data cannot be deleted, and lets the person keep it", async () => {
  mockRemove.mockRejectedValueOnce(new BrowserSiteError("data-unreachable", "x", "remote-chromium"))
  show()
  expect(screen.getByRole("radio", { name: "Delete its browser data" })).toBeChecked()
  remove()
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "the cloud browser holds this website’s data"
  )
  expect(mockRemove).toHaveBeenCalledWith("s1", { keepData: false })
  expect(onClose).not.toHaveBeenCalled()

  fireEvent.click(screen.getByRole("radio", { name: "Keep its browser data" }))
  remove()
  await waitFor(() => expect(onClose).toHaveBeenCalled())
  expect(mockRemove).toHaveBeenLastCalledWith("s1", { keepData: true })
})
