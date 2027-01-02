/** @jest-environment jsdom */
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"

const mockErase = jest.fn()
jest.mock("@/lib/browser/site-session", () => {
  const { createStore } = jest.requireActual("zustand/vanilla")
  return {
    siteSessionsStore: createStore(() => ({ uses: {}, confirmed: {} })),
    eraseSiteProfileData: (...args: unknown[]) => mockErase(...args),
  }
})
jest.mock("./website-card", () => ({
  WebsiteCard: ({ website }: { website: { site: { accountLabel?: string } } }) => (
    <article>{website.site.accountLabel}</article>
  ),
}))
let mockLocal: unknown
jest.mock("@/hooks/browser/use-local-browser", () => ({ useLocalBrowser: () => mockLocal }))
jest.mock("@/components/browser/local-chromium-install", () => ({
  LocalChromiumInstall: () => <button>install chromium</button>,
}))
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))

import { toast } from "sonner"
import en from "@/i18n/messages/en/settings/externalServices.json"
import {
  BrowserSiteError,
  createBrowserSite,
  listKeptBrowserProfiles,
  removeBrowserSiteRows,
} from "@/lib/db/browser-sites"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { WebsitesPanel } from "./websites-panel"

const restore = setupDbTestFixture({ seeded: false })
beforeEach(async () => {
  jest.clearAllMocks()
  await restore()
  mockLocal = { supported: false, status: null }
})
const connect = (name: string) =>
  createBrowserSite({
    name,
    domains: ["shop.test"],
    runtimeTargetId: "local",
    allowUploads: false,
  })
const show = () =>
  render(
    <NextIntlClientProvider locale="en" messages={{ settings: { externalServices: en } }}>
      <WebsitesPanel />
    </NextIntlClientProvider>
  )

it("takes no room until a website is connected", () => {
  const { container } = show()
  expect(container).toBeEmptyDOMElement()
})

it("lists two websites of one name apart, and offers Chromium where chats need it", async () => {
  await connect("Shop")
  await connect("Shop")
  mockLocal = { supported: true, status: { installed: false } }
  show()
  await waitFor(() => expect(screen.getAllByRole("article")).toHaveLength(2))
  expect(screen.getByText("install chromium")).toBeInTheDocument()
})

it("deletes kept browser data, and keeps it listed when it cannot be reached", async () => {
  await removeBrowserSiteRows((await connect("Old shop")).id, true)
  show()
  const button = await screen.findByRole("button", {
    name: "Delete the browser data of Old shop",
  })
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
