/** @jest-environment jsdom */
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"

const engine = {
  back: jest.fn(async () => undefined),
  activatePage: jest.fn(async () => undefined),
  handleDialog: jest.fn(async () => undefined),
}
const session = {
  state: "ready" as string,
  error: null as string | null,
  sessionId: "website-1",
  engine: engine as unknown,
  pages: [{ id: "p1", url: "https://shop.test/login", title: "Shop", active: true }],
  activePageId: "p1",
  dialog: null as null | { type: string; message: string },
  dismissDialog: jest.fn(),
  refreshPages: jest.fn(async () => undefined),
  restart: jest.fn(),
}
const mockSession = jest.fn((_options: unknown) => session)
jest.mock("@/hooks/browser/use-local-browser-session", () => ({
  useLocalBrowserSession: (options: unknown) => mockSession(options),
}))
const mockChooser = jest.fn()
jest.mock("@/hooks/browser/use-local-file-chooser", () => ({
  useLocalFileChooser: (id: string) => mockChooser(id),
}))
const mockViewport = jest.fn()
jest.mock("@/hooks/browser/use-local-viewport", () => ({
  useLocalViewport: (options: unknown) => mockViewport(options),
}))
jest.mock("@/lib/browser/local-client", () => ({
  localBrowser: { rpc: jest.fn(async () => undefined) },
}))

import { TooltipProvider } from "@/components/ui/tooltip"
import en from "@/i18n/messages/en/settings/externalServices.json"
import { WebsiteLocalBrowser } from "./website-local-browser"

const onNavigated = jest.fn()
const show = () =>
  render(
    <NextIntlClientProvider
      locale="en"
      messages={{ settings: { externalServices: en } }}
      onError={() => undefined}
    >
      <TooltipProvider>
        <WebsiteLocalBrowser
          sessionId="website-1"
          initialUrl="https://shop.test/login"
          onNavigated={onNavigated}
          onInput={onInput}
        />
      </TooltipProvider>
    </NextIntlClientProvider>
  )

const onInput = jest.fn()
beforeEach(() => {
  jest.clearAllMocks()
  Object.assign(session, { state: "ready", error: null, dialog: null })
  session.pages = [{ id: "p1", url: "https://shop.test/login", title: "Shop", active: true }]
})

it("shows the session it is given to the person, who picks any file themselves", () => {
  show()
  expect(mockSession).toHaveBeenCalledWith(
    expect.objectContaining({ attach: "website-1", initialUrl: "https://shop.test/login" })
  )
  expect(mockChooser).toHaveBeenCalledWith("website-1")
  expect(onNavigated).toHaveBeenCalledWith("https://shop.test/login")
  expect(screen.getByText("shop.test")).toBeInTheDocument()
  expect(screen.getByRole("application", { name: "Website page" })).toBeInTheDocument()
})

it("says when the person starts to click or type, and not before", () => {
  show()
  expect(onInput).not.toHaveBeenCalled()
  const page = screen.getByRole("application", { name: "Website page" })
  fireEvent.pointerDown(page)
  fireEvent.keyDown(page, { key: "a" })
  expect(onInput).toHaveBeenCalledTimes(2)
})

it("reaches the page a sign-in opened, and goes back", async () => {
  session.pages = [
    ...session.pages,
    { id: "p2", url: "https://sso.test/", title: "Choose an account", active: false },
  ]
  show()
  fireEvent.click(screen.getByRole("tab", { name: "Choose an account" }))
  expect(engine.activatePage).toHaveBeenCalledWith("p2")
  fireEvent.click(screen.getAllByRole("button")[0])
  await waitFor(() => expect(session.refreshPages).toHaveBeenCalledTimes(2))
  expect(engine.back).toHaveBeenCalled()
})

it("does not resize a page that waits for an answer", () => {
  session.dialog = { type: "confirm", message: "Leave?" }
  show()
  expect(mockViewport).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: false }))
})

it("offers another try after a failure, and says when the browser is gone", () => {
  Object.assign(session, { state: "failed", error: "net::ERR_NAME_NOT_RESOLVED" })
  const { unmount } = show()
  expect(screen.getByRole("alert")).toHaveTextContent("net::ERR_NAME_NOT_RESOLVED")
  fireEvent.click(screen.getByRole("button", { name: "Try again" }))
  expect(session.restart).toHaveBeenCalled()
  unmount()
  session.state = "closed"
  show()
  expect(screen.getByRole("alert")).toHaveTextContent("open the website again")
  expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument()
})
