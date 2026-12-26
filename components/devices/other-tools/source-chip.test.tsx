import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import type { SourceStatus } from "@/lib/devices/discovery-view"
import type { DiscoverySource } from "@/lib/plugin/discovery/protocol"

import { mcpSource, programSource } from "./fixtures"
import { SourceChip } from "./source-chip"

const steps = {
  onRefresh: jest.fn(),
  onChooseAgain: jest.fn(),
  onSignIn: jest.fn(),
  onModelSettings: jest.fn(),
  onStart: jest.fn(),
  onRemove: jest.fn(),
}
const show = (status: SourceStatus, source: DiscoverySource = programSource) =>
  render(
    <ul>
      <SourceChip source={source} status={status} hostName="Studio" {...steps} />
    </ul>
  )
const openMenu = () => userEvent.click(screen.getByRole("button", { name: /Actions$/ }))
const choose = (name: string | RegExp) => userEvent.click(screen.getByRole("menuitem", { name }))

beforeEach(() => jest.clearAllMocks())

it.each([
  [{ code: "not-running", remedy: "retry" }, "not running", "Try again", "onRefresh"],
  [
    { code: "program-missing", remedy: "choose-again" },
    "not found",
    "Choose again",
    "onChooseAgain",
  ],
  [
    { code: "confirmation-required", remedy: "confirm" },
    "confirm again",
    "Confirm",
    "onChooseAgain",
  ],
  [{ code: "sign-in-required", remedy: "sign-in" }, "sign-in needed", "Sign in", "onSignIn"],
  [
    { code: "access-denied", remedy: "model-settings" },
    "access refused",
    "Open model settings",
    "onModelSettings",
  ],
] as [SourceStatus, string, string, keyof typeof steps][])(
  "says what is wrong and offers one step: %j",
  async (status, text, step, called) => {
    show(status)
    expect(screen.getByText(text)).toBeInTheDocument()
    await userEvent.click(screen.getByRole("button", { name: step }))
    expect(steps[called]).toHaveBeenCalled()
  }
)

it("names the version that is needed and the Host or plugin at fault", () => {
  const { unmount } = show({ code: "unsupported-version", remedy: "retry", minimumVersion: "1.4" })
  expect(screen.getByText("needs 1.4 or newer")).toBeInTheDocument()
  unmount()
  const next = show({ code: "plugin-error", remedy: "retry" })
  expect(screen.getByText("error in Orca")).toBeInTheDocument()
  next.unmount()
  show({ code: "host-failed", remedy: "retry" })
  expect(screen.getByText("Studio did not answer")).toBeInTheDocument()
})

it("keeps everything else behind the chip", async () => {
  show({ code: "read", readAt: 0, toolVersion: "1.4.321" })
  expect(screen.getAllByRole("button")).toHaveLength(1)
  await openMenu()
  expect(screen.getByText("/usr/local/bin/orca")).toBeInTheDocument()
  expect(screen.getByText("Version 1.4.321")).toBeInTheDocument()
  expect(screen.queryByRole("menuitem", { name: /Sign in/ })).not.toBeInTheDocument()
  await choose("Check saved servers (contacts other machines)")
  expect(steps.onStart).toHaveBeenCalledWith(programSource.reads[1])
  await openMenu()
  await choose("Read again")
  expect(steps.onRefresh).toHaveBeenCalled()
  await openMenu()
  await choose("Remove…")
  expect(steps.onRemove).toHaveBeenCalled()
})

it("never says that a read is still to come", () => {
  const relativeTime = jest.fn((_at: number, _now: number) => "now")
  const formatter = jest
    .spyOn(jest.requireMock("next-intl"), "useFormatter")
    .mockReturnValue({ relativeTime })
  const ahead = Date.now() + 90_000
  show({ code: "read", readAt: ahead })
  expect(relativeTime).toHaveBeenCalledWith(ahead, ahead)
  formatter.mockRestore()
})

it("does not offer to read a source that cannot be read", async () => {
  show(
    { code: "sign-in-required", remedy: "sign-in" },
    { ...mcpSource, isThisHost: false, signInExpiresAtMs: 1 }
  )
  await openMenu()
  expect(screen.getByText("Not on Studio")).toBeInTheDocument()
  expect(screen.getByText(/^Signed in until/)).toBeInTheDocument()
  expect(screen.queryByRole("menuitem", { name: "Read again" })).not.toBeInTheDocument()
  await choose("Sign in again…")
  expect(steps.onSignIn).toHaveBeenCalled()
})
