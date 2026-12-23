import { screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import type { OrgDesktopsSectionDeps } from "./org-desktops-section"
import { overview, refuse, show } from "./test-fixtures"

const toastSuccess = jest.fn()
const toastError = jest.fn()
jest.mock("sonner", () => ({
  toast: {
    success: (...args: unknown[]) => toastSuccess(...args),
    error: (...args: unknown[]) => toastError(...args),
  },
}))

beforeEach(() => jest.clearAllMocks())

describe("an administrator's part", () => {
  const admin = (over: OrgDesktopsSectionDeps = {}) =>
    show({
      list: jest.fn(async () => []),
      overview: jest.fn(async () => overview()),
      usage: jest.fn(async () => ({
        month: "",
        defaultMonthlyTokens: null,
        members: [
          {
            userId: "usr_ada",
            displayName: "Ada",
            spentTokens: 0,
            reservedTokens: 0,
            monthlyTokens: null,
            capSource: "default" as const,
          },
        ],
      })),
      ...over,
    })

  it("shows room, names and use, and no way to a screen", async () => {
    admin()
    const panel = await screen.findByTestId("org-desktops-admin")
    expect(panel).toHaveTextContent("1 not paused, at most 2 at once")
    expect(panel).toHaveTextContent("2 of 8 in use")
    expect(panel).toHaveTextContent("4 GiB in use, no limit set")
    const entry = screen.getByTestId("org-desktop-alloc_9")
    await waitFor(() => expect(entry).toHaveTextContent("Ada"))
    expect(
      within(entry)
        .getAllByRole("button")
        .map((button) => button.textContent)
    ).toEqual(["Pause", "Shut down"])
  })

  it("pauses and ends the exact desktop, ending only once confirmed", async () => {
    const pause = jest.fn(async () => overview())
    const end = jest.fn(async () => undefined)
    admin({ admin: { pause, end } })
    const user = userEvent.setup()
    const entry = await screen.findByTestId("org-desktop-alloc_9")
    await user.click(within(entry).getByRole("button", { name: /^Pause/ }))
    await waitFor(() => expect(toastSuccess).toHaveBeenCalled())
    expect(pause).toHaveBeenCalledWith(
      "org",
      expect.objectContaining({ id: "alloc_9", generation: 2 })
    )
    await user.click(within(entry).getByRole("button", { name: /^Shut down/ }))
    expect(end).not.toHaveBeenCalled()
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Shut down" })
    )
    await waitFor(() => expect(end).toHaveBeenCalledTimes(1))
  })

  it("saves sites against the list it read, beside the warning", async () => {
    const change = jest.fn(async () => overview())
    admin({ admin: { change } })
    const user = userEvent.setup()
    const field = await screen.findByLabelText("Sites desktops may reach")
    expect(screen.getByText(/way for your organization's data to leave/)).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Save sites" })).toBeDisabled()
    await user.type(field, "\n*.docs.example.com")
    await user.click(screen.getByRole("button", { name: "Save sites" }))
    expect(change).toHaveBeenCalledWith("org", {
      allowedDomains: { revision: 3, domains: ["example.com", "*.docs.example.com"] },
    })
  })

  it("does not write over a list another administrator changed", async () => {
    const change = refuse("desktop_domains_changed")
    const read = jest
      .fn(async () => overview({ allowedDomains: { revision: 4, domains: ["other.example"] } }))
      .mockResolvedValueOnce(overview())
    admin({ overview: read, admin: { change } })
    const user = userEvent.setup()
    await user.type(await screen.findByLabelText("Sites desktops may reach"), "\nnew.example")
    await user.click(screen.getByRole("button", { name: "Save sites" }))
    expect(await screen.findByText(/Another admin changed this list/)).toBeInTheDocument()
    expect(toastError).toHaveBeenCalledWith(expect.stringContaining("Nothing was saved"))
    expect(screen.getByRole("button", { name: "Save sites" })).toBeDisabled()
    await user.click(screen.getByRole("button", { name: "Discard changes" }))
    expect(screen.getByLabelText("Sites desktops may reach")).toHaveValue("other.example")
  })

  it("says that nobody can start one under an isolation the Host lacks", async () => {
    admin({ overview: jest.fn(async () => overview({ requiredIsolation: "microvm" })) })
    expect(await screen.findByText(/can't run desktops in virtual machines/)).toBeInTheDocument()
  })

  it("says what it cannot tell instead of showing zero", async () => {
    admin({
      overview: jest.fn(async () => overview({ capacity: null, allowedDomains: null })),
    })
    expect(await screen.findAllByText("The host can't say right now")).toHaveLength(2)
    expect(screen.getByText(/enforces this list doesn't answer/)).toBeInTheDocument()
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument()
  })
})
