import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { render, screen, fireEvent, waitFor } from "@testing-library/react"
import { OrganizationSharesPanel } from "./organization-shares-panel"

const mockResolve = jest.fn()
const mockList = jest.fn()
const mockRevoke = jest.fn()
jest.mock("@/lib/share/organization", () => ({
  resolveOrganizationShareEndpoint: () => mockResolve(),
  listOrganizationShares: (...args: unknown[]) => mockList(...args),
  revokeOrganizationShare: (...args: unknown[]) => mockRevoke(...args),
}))

const restore = setupDbTestFixture()
beforeEach(async () => {
  await restore()
  jest.clearAllMocks()
})

it.each(["acme", "orchard"])(
  "shows only the selected organization, paginates and confirms revocation for %s",
  async (orgId) => {
    const endpoint = { baseUrl: "https://team.example", organization: { orgId } }
    mockResolve.mockResolvedValue(endpoint)
    mockList
      .mockResolvedValueOnce({
        shares: [{ code: "one", creatorUserId: "ada", viewCount: 1 }],
        partial: true,
        nextCursor: "c1",
      })
      .mockResolvedValueOnce({ shares: [{ code: "two", creatorUserId: "ben", viewCount: 0 }] })
    mockRevoke.mockResolvedValueOnce(undefined)
    render(<OrganizationSharesPanel />)
    fireEvent.click(await screen.findByRole("button", { name: "View organization links" }))
    expect(await screen.findByText("Created by ada")).toBeInTheDocument()
    expect(screen.getByText(/Some records/)).toBeInTheDocument()
    expect(screen.getByText(new RegExp(orgId))).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Next page" }))
    expect(await screen.findByText("Created by ben")).toBeInTheDocument()
    expect(mockList).toHaveBeenLastCalledWith(endpoint, "c1")
    fireEvent.click(screen.getByRole("button", { name: "Revoke two" }))
    expect(mockRevoke).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button", { name: "Confirm revocation" }))
    await waitFor(() => expect(mockRevoke).toHaveBeenCalledWith(endpoint, "two"))
    await waitFor(() => expect(screen.queryByText("Created by ben")).toBeNull())
  }
)

it("keeps a failed withdrawal visible and offers a retryable refresh", async () => {
  mockResolve.mockResolvedValue({
    baseUrl: "https://team.example",
    organization: { orgId: "acme" },
  })
  mockList.mockResolvedValueOnce({ shares: [{ code: "one", creatorUserId: "ada", viewCount: 1 }] })
  mockRevoke.mockRejectedValueOnce(new Error("network"))
  render(<OrganizationSharesPanel />)
  fireEvent.click(await screen.findByRole("button", { name: "View organization links" }))
  fireEvent.click(await screen.findByRole("button", { name: "Revoke one" }))
  fireEvent.click(screen.getByRole("button", { name: "Confirm revocation" }))
  expect(await screen.findByRole("alert")).toHaveTextContent(/could not be confirmed/)
  expect(screen.getByText("Created by ada")).toBeInTheDocument()
  expect(screen.getByRole("button", { name: "Refresh organization links" })).toBeEnabled()
})

it("keeps the organization visible after the last link on page two is withdrawn", async () => {
  mockResolve.mockResolvedValue({
    baseUrl: "https://team.example",
    organization: { orgId: "acme" },
  })
  mockList
    .mockResolvedValueOnce({
      shares: [{ code: "one", creatorUserId: "ada", viewCount: 1 }],
      nextCursor: "c1",
    })
    .mockResolvedValueOnce({ shares: [{ code: "two", creatorUserId: "ben", viewCount: 0 }] })
    .mockResolvedValueOnce({ shares: [{ code: "one", creatorUserId: "ada", viewCount: 1 }] })
  mockRevoke.mockResolvedValueOnce(undefined)
  render(<OrganizationSharesPanel />)
  fireEvent.click(await screen.findByRole("button", { name: "View organization links" }))
  fireEvent.click(await screen.findByRole("button", { name: "Next page" }))
  fireEvent.click(await screen.findByRole("button", { name: "Revoke two" }))
  fireEvent.click(screen.getByRole("button", { name: "Confirm revocation" }))
  expect(
    await screen.findByText("No links left on this page. Refresh to return to the first page.")
  ).toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "Refresh organization links" }))
  expect(await screen.findByText("Created by ada")).toBeInTheDocument()
})
