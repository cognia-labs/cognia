import { act, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import type { OrgDesktop } from "@/lib/remote-host/org-desktops"

import { mine, MINUTE, offer, refuse, show, usage } from "./test-fixtures"

const viewer = jest.fn()
jest.mock("@/components/devices/remote-desktop/native-desktop-viewer", () => ({
  NativeDesktopViewer: (props: unknown) => {
    viewer(props)
    return <div data-testid="viewer" />
  },
}))
beforeEach(() => jest.clearAllMocks())

describe("asking for a desktop", () => {
  it("starts nothing until the shown terms are accepted", async () => {
    const accept = jest.fn(async () => undefined)
    const ask = jest.fn(async () => offer())
    const list = jest.fn(async (): Promise<OrgDesktop[]> => [])
    show({ list, mine: { offer: ask, accept } })
    const user = userEvent.setup()

    await user.click(await screen.findByRole("button", { name: "See the terms" }))
    expect(ask).toHaveBeenCalledWith("org", 3600)
    const terms = await screen.findByTestId("org-desktop-offer")
    expect(terms).toHaveTextContent("at most 60 minutes")
    expect(terms).toHaveTextContent("pauses after 10 minutes without input")
    expect(terms).toHaveTextContent("encrypted disk of your own")
    expect(terms).toHaveTextContent("There is no charge")
    expect(terms).toHaveTextContent("can't see your screen")

    const create = screen.getByRole("button", { name: "Start the desktop" })
    expect(create).toBeDisabled()
    await user.click(screen.getByRole("checkbox"))
    list.mockResolvedValue([mine({ state: "provisioning", usage: null })])
    await user.click(create)
    expect(accept).toHaveBeenCalledWith("org", expect.objectContaining({ id: "q1" }))
    expect(await screen.findByText("Starting")).toBeInTheDocument()
  })

  // The test formatter prints the amount without its currency.
  it("names the price of a provider that has one, and what is not kept", async () => {
    show({
      list: jest.fn(async () => []),
      mine: {
        offer: jest.fn(async () =>
          offer({ maximumCostCents: 125, persistenceMode: "ephemeral_ack_by_owner" })
        ),
      },
    })
    await userEvent.click(await screen.findByRole("button", { name: "See the terms" }))
    const terms = await screen.findByTestId("org-desktop-offer")
    expect(terms).toHaveTextContent("at most 1.25")
    expect(terms).toHaveTextContent("every file on it is deleted")
  })

  it("cannot accept terms that expired", async () => {
    show({
      list: jest.fn(async () => []),
      mine: { offer: jest.fn(async () => offer({ expiresAt: Date.now() - 1 })) },
    })
    await userEvent.click(await screen.findByRole("button", { name: "See the terms" }))
    expect(await screen.findByText("This offer has expired.")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Start the desktop" })).not.toBeInTheDocument()
    expect(screen.getByRole("checkbox")).toBeDisabled()
  })

  it("explains a refusal and looks whether the desktop is there after all", async () => {
    const list = jest.fn(async () => [])
    show({ list, mine: { offer: refuse("member_desktop_host_full") } })
    await userEvent.click(await screen.findByRole("button", { name: "See the terms" }))
    expect(await screen.findByText(/no room for another desktop/)).toBeInTheDocument()
    expect(list).toHaveBeenCalledTimes(2)
  })
})

describe("a member's desktop", () => {
  it("shows how long it was used and no part for administrators", async () => {
    show()
    expect(await screen.findByTestId("org-desktop-usage")).toHaveTextContent(
      "In use for 7 min · 2 CPU · 4 GiB memory"
    )
    expect(screen.queryByTestId("org-desktops-admin")).not.toBeInTheDocument()
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
  })

  it.each([
    ["pauses", mine({ usage: usage({ pausesAtMs: Date.now() + MINUTE }) }), /it pauses at/],
    ["ends", mine({ deadlineMs: Date.now() + MINUTE }), /Its time is up at .*programs close/],
    [
      "shuts down",
      mine({
        state: "paused",
        usage: usage({ pausesAtMs: null, pausedAtMs: Date.now() }),
      }),
      /or it shuts down and they close/,
    ],
  ])("warns before it %s", async (_what, desktop, words) => {
    show({ list: jest.fn(async () => [desktop]) })
    expect(await screen.findByRole("status")).toHaveTextContent(words)
  })

  it("resumes on request, and closes the screen when it pauses again", async () => {
    let refused: ((cause: unknown, mode: "view" | "control") => void) | undefined
    const opener = jest.fn((_desktop, onRefused) => {
      refused = onRefused
      return jest.fn()
    })
    show({
      list: jest.fn(async () => [mine({ state: "paused" })]),
      mine: { opener: opener as never },
    })
    await userEvent.click(await screen.findByRole("button", { name: "Resume" }))
    expect(viewer).toHaveBeenLastCalledWith(
      expect.objectContaining({
        host: { kind: "remote", hostRef: "org" },
        targetId: "managed-desktop:alloc_1",
      })
    )

    // A dropped connection is the viewer's to recover, a busy control is not fatal.
    act(() => refused!(new Error("socket closed"), "view"))
    act(() => refused!(new Error("remote_desktop_control_busy"), "control"))
    expect(screen.getByTestId("viewer")).toBeInTheDocument()
    expect(screen.getByText(/controlled from another window/)).toBeInTheDocument()

    act(() => refused!(new Error("member_desktop_not_running"), "control"))
    expect(screen.queryByTestId("viewer")).not.toBeInTheDocument()
    expect(await screen.findByText(/wasn't being used/)).toBeInTheDocument()
  })

  it("shuts down only after saying what is lost", async () => {
    const end = jest.fn(async () => undefined)
    show({ mine: { end } })
    const user = userEvent.setup()
    await user.click(await screen.findByRole("button", { name: "Shut down" }))
    const dialog = await screen.findByRole("alertdialog")
    expect(dialog).toHaveTextContent("unsaved work is lost")
    expect(end).not.toHaveBeenCalled()
    await user.click(within(dialog).getByRole("button", { name: "Shut down" }))
    await waitFor(() =>
      expect(end).toHaveBeenCalledWith("org", expect.objectContaining({ id: "alloc_1" }))
    )
  })
})
