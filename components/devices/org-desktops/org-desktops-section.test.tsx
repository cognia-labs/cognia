import { screen, within } from "@testing-library/react"

import { overview, refuse, show } from "./test-fixtures"

describe("a Host without desktops", () => {
  it.each(["managed_desktop_member_disabled", "unknown_command"])(
    "says so for %s and offers no control",
    async (code) => {
      show({ list: refuse(code), overview: refuse(code) })
      expect(await screen.findByTestId("org-desktops-not-offered")).toHaveTextContent(
        "Rig doesn't offer desktops to members."
      )
      expect(within(screen.getByTestId("org-desktops-section")).queryAllByRole("button")).toEqual(
        []
      )
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    }
  )

  it("still lets an administrator set limits before members are offered any", async () => {
    show({
      list: refuse("managed_desktop_member_disabled"),
      overview: jest.fn(async () => overview({ desktops: [] })),
    })
    expect(await screen.findByTestId("org-desktops-admin")).toBeInTheDocument()
    expect(screen.getByTestId("org-desktops-not-offered")).toHaveTextContent("switched off")
  })
})

describe("reading a Host", () => {
  it("shows the half that was read when the other was lost", async () => {
    show({ overview: refuse("socket closed") })
    expect(await screen.findByTestId("org-desktop-card")).toBeInTheDocument()
    expect(screen.getByRole("alert")).toHaveTextContent("socket closed")
  })

  it("says that the role has no desktop, not that something broke", async () => {
    show({ list: refuse("member_desktop_not_permitted") })
    expect(await screen.findByText(/role in the organization/)).toBeInTheDocument()
  })
})
