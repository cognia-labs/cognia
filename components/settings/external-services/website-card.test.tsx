/** @jest-environment jsdom */
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"

const mockCheck = jest.fn()
jest.mock("@/lib/browser/site-session", () => {
  const { createStore } = jest.requireActual("zustand/vanilla")
  return {
    siteSessionsStore: createStore(() => ({ uses: {}, confirmed: {} })),
    closeSiteSession: jest.fn(async () => undefined),
    approvedSiteCaller: async () => "approved",
    checkBrowserSite: (...args: unknown[]) => mockCheck(...args),
  }
})
jest.mock("./website-window", () => ({
  WebsiteWindow: ({ onClose }: { onClose: () => void }) => (
    <button onClick={onClose}>website window</button>
  ),
}))
jest.mock("@/components/ui/dropdown-menu")

import en from "@/i18n/messages/en/settings/externalServices.json"
import { closeSiteSession } from "@/lib/browser/site-session"
import { grantBrowserDomain } from "@/lib/db/browser-profiles"
import {
  BrowserSiteError,
  createBrowserSite,
  getBrowserSite,
  recordBrowserSiteCheck,
  type BrowserSite,
} from "@/lib/db/browser-sites"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { selectOption } from "@/lib/testing/select-option"
import type { Website } from "@/hooks/external-services/use-websites"
import { useProjectStore } from "@/stores/project/project-store"
import { WebsiteCard } from "./website-card"

const restore = setupDbTestFixture({ seeded: false })
beforeEach(async () => {
  jest.clearAllMocks()
  await restore()
  useProjectStore.setState({
    projects: [
      { id: "p1", name: "Shop work" },
      { id: "p2", name: "Notes" },
    ] as never,
    activeProjectId: "p1",
  })
})

const connect = (name = "Shop", projectId?: string) =>
  createBrowserSite({
    name,
    domains: ["shop.test"],
    runtimeTargetId: "local",
    loginStartUrl: "https://shop.test/login",
    allowUploads: false,
    projectId,
  })

const show = (site: BrowserSite, state: Website["state"], uses: Website["uses"] = []) =>
  render(
    <NextIntlClientProvider
      locale="en"
      timeZone="UTC"
      messages={{ settings: { externalServices: en } }}
    >
      <WebsiteCard website={{ site, state, uses }} />
    </NextIntlClientProvider>
  )
const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }))

it("leads a new website to signing in, and to a workspace", async () => {
  const site = await connect()
  show(site, "needs-auth")
  expect(screen.getByText("Sign-in needed")).toBeInTheDocument()
  expect(screen.getByText(/Choose a workspace so that/)).toBeInTheDocument()
  press("Sign in")
  fireEvent.click(screen.getByText("website window"))
  expect(screen.queryByText("website window")).not.toBeInTheDocument()
  await selectOption(screen.getByLabelText("Workspace"), "p1")
  await waitFor(async () =>
    expect((await getBrowserSite(site.id))!.providerRef.projectId).toBe("p1")
  )
})

it("says who already covers the domain instead of changing the workspace", async () => {
  await connect("Team shop", "p1")
  const site = await connect("My shop")
  show(site, "needs-auth")
  await selectOption(screen.getByLabelText("Workspace"), "p1")
  expect(await screen.findByRole("alert")).toHaveTextContent("“Team shop” already covers")
  expect((await getBrowserSite(site.id))!.providerRef.projectId).toBeUndefined()
})

it("does not call a stored sign-in ready, and checks it on request", async () => {
  const site = await recordBrowserSiteCheck((await connect("Shop", "p1")).id, {
    state: "ready",
    readiness: {
      backend: "remote-chromium",
      url: "https://shop.test/",
      proof: "page",
      checkedAt: "2027-01-02T08:30:00.000Z",
    },
  })
  show(site, "unchecked", ["workflow"])
  expect(screen.queryByText("Ready")).not.toBeInTheDocument()
  expect(screen.getByText("Signed in earlier")).toBeInTheDocument()
  expect(screen.getByText(/Last confirmed .*2027.* in the cloud browser/)).toBeInTheDocument()
  expect(screen.getByRole("status")).toHaveTextContent("A workflow is using it.")
  mockCheck.mockRejectedValueOnce(new BrowserSiteError("unreachable", "x", "timed out"))
  press("Check")
  expect(await screen.findByRole("alert")).toHaveTextContent("could not be opened: timed out")
  expect(mockCheck).toHaveBeenCalledWith(site.id, { caller: "approved", workspaceId: "p1" })
})

it("pauses a website and names the workspaces that can still open its domain", async () => {
  const site = await connect("Shop", "p1")
  await grantBrowserDomain("p2", "www.shop.test")
  const { unmount } = show(site, "ready")
  expect(screen.getByText("Ready")).toBeInTheDocument()
  press("Pause")
  await waitFor(async () => expect((await getBrowserSite(site.id))!.status).toBe("suspended"))
  expect(closeSiteSession).toHaveBeenCalledWith(site.id)
  unmount()

  show((await getBrowserSite(site.id))!, "suspended")
  expect(await screen.findByText(/allowed for them separately: Notes\./)).toBeInTheDocument()
  expect(screen.queryByRole("button", { name: "Open" })).not.toBeInTheDocument()
  expect(screen.queryByRole("button", { name: "Check" })).not.toBeInTheDocument()
  press("Resume")
  await waitFor(async () => expect((await getBrowserSite(site.id))!.status).toBe("needs-auth"))
})

it("opens the edit form and the removal choice", async () => {
  show(await connect(), "needs-auth")
  fireEvent.click(screen.getByText("Edit"))
  expect(await screen.findByText("Edit Shop")).toBeInTheDocument()
  press("Cancel")
  fireEvent.click(screen.getByText("Remove"))
  expect(await screen.findByText("Remove Shop?")).toBeInTheDocument()
})
