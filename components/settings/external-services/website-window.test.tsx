/** @jest-environment jsdom */
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"

const mockOpen = jest.fn()
const mockCheck = jest.fn()
const mockCaller = jest.fn()
jest.mock("@/lib/browser/site-session", () => {
  const { createStore } = jest.requireActual("zustand/vanilla")
  return {
    siteSessionsStore: createStore(() => ({ uses: {}, confirmed: {} })),
    openSiteWindow: (...args: unknown[]) => mockOpen(...args),
    checkBrowserSite: (...args: unknown[]) => mockCheck(...args),
    approvedSiteCaller: () => mockCaller(),
  }
})
type SurfaceProps = {
  initialUrl?: string
  onNavigated: (url: string) => void
  onInput?: () => void
}
const mockSurface = (kind: string) =>
  function Surface(props: SurfaceProps & Record<string, unknown>) {
    return (
      <div data-testid={kind} data-props={JSON.stringify(props)}>
        <button onClick={() => props.onNavigated("https://shop.test/home?t=1")}>browse</button>
        <button onClick={props.onInput}>type</button>
      </div>
    )
  }
jest.mock("./website-local-browser", () => ({
  get WebsiteLocalBrowser() {
    return LocalSurface
  },
}))
jest.mock("@/components/browser/remote-browser-preview", () => ({
  get RemoteBrowserPreview() {
    return RemoteSurface
  },
}))
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))

import en from "@/i18n/messages/en/settings/externalServices.json"
import { siteSessionsStore } from "@/lib/browser/site-session"
import { BrowserSiteError, type BrowserSite } from "@/lib/db/browser-sites"
import { HostConsentRequiredError } from "@/lib/tauri/admin-lease"
import { useProjectStore } from "@/stores/project/project-store"
import { WebsiteWindow } from "./website-window"

const LocalSurface = mockSurface("local")
const RemoteSurface = mockSurface("remote")

const site = (over: Partial<BrowserSite> = {}) =>
  ({
    id: "s1",
    accountLabel: "Shop",
    status: "needs-auth",
    ...over,
    providerRef: {
      kind: "browser",
      profileId: "prof",
      workspaceId: "external-service:s1",
      allowedDomains: ["shop.test"],
      loginStartUrl: "https://shop.test/login",
      ...over.providerRef,
    },
  }) as unknown as BrowserSite

const onClose = jest.fn()
const caller = { call: jest.fn() }
const release = jest.fn(async () => undefined)
const takeOver = jest.fn()
const propsOf = (kind: string) =>
  JSON.parse(screen.getByTestId(kind).getAttribute("data-props")!) as Record<string, unknown>

beforeEach(() => {
  jest.clearAllMocks()
  siteSessionsStore.setState({ uses: {}, confirmed: {} })
  useProjectStore.setState({ activeProjectId: "p1" })
  mockOpen.mockResolvedValue({
    backend: "local-chromium",
    sessionId: "website-prof",
    takeOver,
    release,
  })
  mockCaller.mockResolvedValue(caller)
  mockCheck.mockResolvedValue({ status: "connected" })
})

const show = (row = site()) =>
  render(
    <NextIntlClientProvider locale="en" messages={{ settings: { externalServices: en } }}>
      <WebsiteWindow site={row} onClose={onClose} />
    </NextIntlClientProvider>
  )
const confirm = () => fireEvent.click(screen.getByRole("button", { name: "I’m signed in" }))

it("lets the person sign in, lets go of the browser, then checks from where they were", async () => {
  show()
  await screen.findByTestId("local")
  expect(propsOf("local")).toMatchObject({
    sessionId: "website-prof",
    initialUrl: "https://shop.test/login",
  })
  fireEvent.click(screen.getByText("browse"))
  expect(takeOver).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText("type"))
  expect(takeOver).toHaveBeenCalled()
  mockCheck.mockImplementation(async () => {
    expect(release).toHaveBeenCalled()
    expect(screen.queryByTestId("local")).not.toBeInTheDocument()
    return { status: "connected" }
  })
  confirm()
  await waitFor(() => expect(onClose).toHaveBeenCalled())
  expect(mockCheck).toHaveBeenCalledWith("s1", {
    caller,
    workspaceId: "p1",
    signedInUrl: "https://shop.test/home?t=1",
  })
})

it("does not take the person's word: a site that still asks opens again", async () => {
  mockCheck.mockResolvedValue({ status: "needs-auth" })
  show()
  await screen.findByTestId("local")
  confirm()
  expect(await screen.findByRole("alert")).toHaveTextContent("still asks to sign in")
  await screen.findByTestId("local")
  expect(mockOpen).toHaveBeenCalledTimes(2)
  expect(onClose).not.toHaveBeenCalled()
})

it("shows the Host's consent code and can be confirmed again", async () => {
  mockCaller.mockRejectedValueOnce(new HostConsentRequiredError("x", "AB-12"))
  show()
  await screen.findByTestId("local")
  confirm()
  expect(await screen.findByRole("alert")).toHaveTextContent("AB-12")
  expect(mockCheck).not.toHaveBeenCalled()
  await screen.findByTestId("local")
  confirm()
  await waitFor(() => expect(onClose).toHaveBeenCalled())
})

it("opens the cloud browser with the site's own profile and domains", async () => {
  mockOpen.mockResolvedValue({
    backend: "remote-chromium",
    chatSessionId: "website:s1",
    workspaceId: "home",
    release,
  })
  show()
  await screen.findByTestId("remote")
  expect(propsOf("remote")).toMatchObject({
    chatSessionId: "website:s1",
    workspaceId: "home",
    grantWorkspaceId: "external-service:s1",
    profileId: "prof",
    initialUrl: "https://shop.test/login",
  })
})

it("joins a browser that is at work without moving it or checking it", async () => {
  siteSessionsStore.setState({ uses: { s1: ["workflow"] } })
  show()
  await screen.findByTestId("local")
  expect(propsOf("local").initialUrl).toBeUndefined()
  expect(screen.queryByRole("button", { name: "I’m signed in" })).not.toBeInTheDocument()
})

it("starts on the page that was confirmed, or on the site itself without a sign-in", async () => {
  const ref = site().providerRef
  const readiness = { url: "https://shop.test/home" }
  const { unmount } = show(
    site({ status: "connected", providerRef: { ...ref, readiness } as never })
  )
  await screen.findByTestId("local")
  expect(propsOf("local").initialUrl).toBe("https://shop.test/home")
  unmount()
  await waitFor(() => expect(release).toHaveBeenCalled())
  show(site({ status: "pending", providerRef: { ...ref, loginStartUrl: undefined } }))
  await screen.findByTestId("local")
  expect(propsOf("local").initialUrl).toBe("https://shop.test/")
  expect(screen.getByRole("button", { name: "It works" })).toBeInTheDocument()
})

it("says why no browser opened, and tries again when asked", async () => {
  mockOpen.mockRejectedValueOnce(new BrowserSiteError("no-browser", "x", "browser_remote_disabled"))
  show()
  expect(await screen.findByRole("alert")).toHaveTextContent("Install Cognia’s Chromium")
  fireEvent.click(screen.getByRole("button", { name: "Try again" }))
  await screen.findByTestId("local")
  expect(screen.queryByRole("alert")).not.toBeInTheDocument()
})
