import { render, screen } from "@testing-library/react"

import { GRANTED_WORKSPACES_ROUTE } from "@/lib/runtime/surface-contract"

import { GrantedWorkspacesNotice } from "./granted-workspaces-notice"

describe("GrantedWorkspacesNotice", () => {
  it("says how many workspaces the device may open and links to them", () => {
    render(<GrantedWorkspacesNotice count={2} />)
    expect(screen.getByTestId("granted-workspaces-notice")).toHaveTextContent(
      "This device may open 2 workspaces on the Host."
    )
    expect(screen.getByTestId("granted-workspaces-notice-open")).toHaveAttribute(
      "href",
      GRANTED_WORKSPACES_ROUTE
    )
  })

  it("still points the way when no grant exists yet", () => {
    render(<GrantedWorkspacesNotice count={0} />)
    expect(screen.getByTestId("granted-workspaces-notice")).toHaveTextContent(
      "This device holds no workspace grant yet."
    )
  })
})
