/** @jest-environment jsdom */

import { fireEvent, render, screen } from "@testing-library/react"

import type { LocalBrowserState } from "@/hooks/browser/use-local-browser"

import { LocalChromiumInstall } from "./local-chromium-install"

const STATUS = {
  installed: false,
  installing: false,
  chromiumVersion: null,
  chromiumSource: null,
  chromiumPath: null,
  running: false,
  runtimeStaged: true,
  error: null,
}

const local = (overrides: Partial<LocalBrowserState> = {}): LocalBrowserState => ({
  supported: true,
  status: STATUS,
  progress: null,
  userChrome: [],
  busy: false,
  error: null,
  refresh: jest.fn(),
  install: jest.fn().mockResolvedValue(true),
  uninstall: jest.fn(),
  discoverUserChrome: jest.fn(),
  ...overrides,
})

it("offers the download, and a second look for one installed meanwhile", () => {
  const state = local()
  render(<LocalChromiumInstall local={state} />)
  fireEvent.click(screen.getByRole("button", { name: "Install Chromium" }))
  expect(state.install).toHaveBeenCalled()
  fireEvent.click(screen.getByRole("button", { name: "Check again" }))
  expect(state.refresh).toHaveBeenCalled()
})

it("names the tool whose build is in use, and offers an own copy", () => {
  const state = local({
    status: { ...STATUS, installed: true, chromiumSource: "agent-browser", chromiumPath: "/x" },
  })
  render(<LocalChromiumInstall local={state} />)
  expect(screen.getByText(/the Chromium that agent-browser downloaded/)).toBeInTheDocument()
  expect(screen.queryByRole("button", { name: "Install Chromium" })).toBeNull()
  expect(screen.queryByRole("button", { name: "Check again" })).toBeNull()
  fireEvent.click(screen.getByRole("button", { name: "Download Cognia's own copy" }))
  expect(state.install).toHaveBeenCalled()
})

it("follows the download with a known size, an unknown one, then the unpacking", () => {
  const view = render(
    <LocalChromiumInstall
      local={local({
        busy: true,
        progress: { phase: "downloading", receivedBytes: 1024, totalBytes: 2048 },
      })}
    />
  )
  expect(screen.getByText("Downloading Chromium… 1.0 KB of 2.0 KB")).toBeInTheDocument()
  expect(screen.getByRole("progressbar")).toBeInTheDocument()
  expect(screen.queryByRole("button")).toBeNull()

  view.rerender(
    <LocalChromiumInstall
      local={local({ busy: true, progress: { phase: "downloading", receivedBytes: 10 } })}
    />
  )
  expect(screen.getByText("Downloading Chromium… 10 B")).toBeInTheDocument()
  expect(screen.queryByRole("progressbar")).toBeNull()

  view.rerender(<LocalChromiumInstall local={local({ progress: { phase: "extracting" } })} />)
  expect(screen.getByText("Unpacking Chromium…")).toBeInTheDocument()
})

it("reports a failed install and lets it be tried again", () => {
  render(
    <LocalChromiumInstall local={local({ progress: { phase: "failed", message: "offline" } })} />
  )
  expect(screen.getByRole("alert")).toHaveTextContent("Chromium could not be installed: offline")
  expect(screen.getByRole("button", { name: "Install Chromium" })).toBeInTheDocument()
})

it("says so when the build has no runtime to drive a browser with", () => {
  render(<LocalChromiumInstall local={local({ status: { ...STATUS, runtimeStaged: false } })} />)
  expect(
    screen.getByText("This build does not include the local browser runtime.")
  ).toBeInTheDocument()
  expect(screen.queryByRole("button")).toBeNull()
})
