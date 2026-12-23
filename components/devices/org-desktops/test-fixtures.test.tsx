import { screen } from "@testing-library/react"

import { mine, refuse, show } from "./test-fixtures"

it("answers like a Host does for a member who manages nothing", async () => {
  const deps = show()
  expect(await screen.findByTestId("org-desktop-card")).toHaveTextContent("Running")
  expect(deps.list).toHaveBeenCalledWith("org")
  expect(screen.queryByTestId("org-desktops-admin")).not.toBeInTheDocument()
  expect(mine().usage).not.toBeNull()
  await expect(refuse("managed_desktop_forbidden")()).rejects.toThrow("managed_desktop_forbidden")
})
