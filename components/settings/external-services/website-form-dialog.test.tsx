/** @jest-environment jsdom */
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"

jest.mock("@/lib/browser/site-session", () => {
  const { createStore } = jest.requireActual("zustand/vanilla")
  return {
    siteSessionsStore: createStore(() => ({ uses: {}, confirmed: {} })),
    closeSiteSession: jest.fn(async () => undefined),
  }
})
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))

import { toast } from "sonner"
import en from "@/i18n/messages/en/settings/externalServices.json"
import { createBrowserSite, listBrowserSites, removeBrowserSiteRows } from "@/lib/db/browser-sites"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { selectOption } from "@/lib/testing/select-option"
import { useProjectStore } from "@/stores/project/project-store"
import { WebsiteFormDialog } from "./website-form-dialog"

const restore = setupDbTestFixture({ seeded: false })
beforeEach(async () => {
  jest.clearAllMocks()
  await restore()
  useProjectStore.setState({
    projects: [
      { id: "p1", name: "Shop work" },
      { id: "p2", name: "Notes" },
    ] as never,
    activeProjectId: "p2",
  })
})

const show = (ui: React.ReactElement) =>
  render(
    <NextIntlClientProvider locale="en" messages={{ settings: { externalServices: en } }}>
      {ui}
    </NextIntlClientProvider>
  )
const type = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } })
const submit = (name: string) => fireEvent.click(screen.getByRole("button", { name }))

it("connects a website for the workspace in use, and keeps it open on a mistake", async () => {
  const onClose = jest.fn()
  const onConnected = jest.fn()
  show(<WebsiteFormDialog onClose={onClose} onConnected={onConnected} />)
  expect(screen.getByRole("button", { name: "Create connection" })).toBeDisabled()
  type("Name", "Shop")
  type("Allowed domains", "shop.test, localhost")
  type("Sign-in address", "https://shop.test/login")
  submit("Create connection")
  expect(await screen.findByRole("alert")).toHaveTextContent("“localhost” is not a public domain.")
  expect(await listBrowserSites()).toEqual([])
  expect(onConnected).not.toHaveBeenCalled()

  type("Allowed domains", "shop.test, sso.test")
  submit("Create connection")
  await waitFor(() => expect(onClose).toHaveBeenCalled())
  const [site] = await listBrowserSites()
  expect(onConnected).toHaveBeenCalledWith(site.id)
  expect(site).toMatchObject({
    accountLabel: "Shop",
    status: "needs-auth",
    providerRef: { allowedDomains: ["shop.test", "sso.test"], projectId: "p2" },
  })
  expect(toast.success).toHaveBeenCalledWith("Website added. Sign in to it to finish.")
})

it("goes on with browser data that a removed website left", async () => {
  const details = { domains: ["shop.test"], runtimeTargetId: "local", allowUploads: false }
  const old = await createBrowserSite({ name: "Old shop", ...details })
  await removeBrowserSiteRows(old.id, true)
  show(<WebsiteFormDialog onClose={jest.fn()} />)
  type("Name", "Shop")
  type("Allowed domains", "shop.test")
  const select = await screen.findByLabelText("Browser data")
  await selectOption(select, old.providerRef.profileId)
  submit("Create connection")
  await waitFor(async () =>
    expect((await listBrowserSites())[0]?.providerRef.profileId).toBe(old.providerRef.profileId)
  )
})

it("edits what was entered, without touching the workspace", async () => {
  const site = await createBrowserSite({
    name: "Shop",
    domains: ["shop.test"],
    runtimeTargetId: "local",
    allowUploads: false,
    projectId: "p1",
  })
  const onClose = jest.fn()
  show(<WebsiteFormDialog site={site} onClose={onClose} />)
  expect(screen.getByLabelText("Allowed domains")).toHaveValue("shop.test")
  expect(screen.queryByLabelText("Workspace")).not.toBeInTheDocument()
  type("Allowed domains", "shop.test, pay.test")
  fireEvent.click(screen.getByRole("switch", { name: "Allow uploads" }))
  submit("Save")
  await waitFor(() => expect(onClose).toHaveBeenCalled())
  expect((await listBrowserSites())[0].providerRef).toMatchObject({
    allowedDomains: ["shop.test", "pay.test"],
    allowUploads: true,
    projectId: "p1",
  })
})
