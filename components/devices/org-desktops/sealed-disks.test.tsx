import { screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import type { SealedDesktopDisk } from "@/lib/remote-host/org-desktops"

import { list, MINUTE, overview, refuse, show } from "./test-fixtures"

const toastSuccess = jest.fn()
const toastError = jest.fn()
jest.mock("sonner", () => ({
  toast: {
    success: (...args: unknown[]) => toastSuccess(...args),
    error: (...args: unknown[]) => toastError(...args),
  },
}))
beforeEach(() => jest.clearAllMocks())

const sealed = (over: Partial<SealedDesktopDisk> = {}): SealedDesktopDisk => ({
  ownerId: "usr_bo",
  ownerName: "Bo",
  generation: 1,
  keptUntilMs: Date.now() - MINUTE,
  deleting: false,
  ...over,
})
const kept = sealed({
  ownerId: "usr_cy",
  ownerName: "",
  keptUntilMs: Date.now() + 9 * 24 * 60 * MINUTE,
})

function admin(
  disks: SealedDesktopDisk[] | null | undefined,
  removeDisk = jest.fn(async () => overview({ disks: [] }))
) {
  const read = jest.fn(async () => overview({ disks }))
  show({ list: list([]), overview: read, admin: { removeDisk } })
  return { read, removeDisk }
}

it("offers only the disks whose 30 days are over, and counts them", async () => {
  admin([sealed(), kept])
  const due = await screen.findByTestId("sealed-disk-usr_bo-1")
  expect(within(due).getByRole("button", { name: "Delete the disk of Bo" })).toBeEnabled()
  const early = screen.getByTestId("sealed-disk-usr_cy-1")
  expect(early).toHaveTextContent("usr_cy")
  expect(early).toHaveTextContent("can't be deleted earlier")
  expect(within(early).queryByRole("button")).not.toBeInTheDocument()
  expect(screen.getByRole("status")).toHaveTextContent(/^1 disk.*30 days/)
})

it("destroys exactly the confirmed disk, once it was said to be final", async () => {
  const { read, removeDisk } = admin([sealed()])
  const user = userEvent.setup()
  await user.click(await screen.findByRole("button", { name: "Delete the disk of Bo" }))
  const dialog = await screen.findByRole("alertdialog")
  expect(dialog).toHaveTextContent("nobody can bring them back")
  expect(dialog).toHaveTextContent("audit log")
  await user.click(within(dialog).getByRole("button", { name: "Cancel" }))
  expect(removeDisk).not.toHaveBeenCalled()

  await user.click(screen.getByRole("button", { name: "Delete the disk of Bo" }))
  read.mockResolvedValue(overview({ disks: [] }))
  await user.click(await screen.findByRole("button", { name: "Delete permanently" }))
  await waitFor(() =>
    expect(screen.queryByTestId("org-desktops-sealed-disks")).not.toBeInTheDocument()
  )
  expect(removeDisk).toHaveBeenCalledTimes(1)
  expect(removeDisk).toHaveBeenCalledWith(
    "org",
    expect.objectContaining({ ownerId: "usr_bo", generation: 1 })
  )
  expect(toastSuccess).toHaveBeenCalledWith("Deleted the disk of Bo")
})

it("tells a deletion that goes on from one that is done", async () => {
  const going = overview({ disks: [sealed({ deleting: true })] })
  const { read } = admin(
    [sealed()],
    jest.fn(async () => going)
  )
  const user = userEvent.setup()
  await user.click(await screen.findByRole("button", { name: "Delete the disk of Bo" }))
  read.mockResolvedValue(going)
  await user.click(await screen.findByRole("button", { name: "Delete permanently" }))
  await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("The disk of Bo is being deleted"))
  const row = await screen.findByText("Being deleted")
  expect(row).toBeInTheDocument()
  expect(screen.queryByRole("button", { name: /Delete the disk/ })).not.toBeInTheDocument()
  expect(screen.queryByRole("status")).not.toBeInTheDocument()
})

it("explains a refusal and leaves the disk", async () => {
  admin([sealed()], refuse("member_desktop_disk_retained") as never)
  const user = userEvent.setup()
  await user.click(await screen.findByRole("button", { name: "Delete the disk of Bo" }))
  await user.click(await screen.findByRole("button", { name: "Delete permanently" }))
  await waitFor(() => expect(toastError).toHaveBeenCalledWith(expect.stringMatching(/30 days/)))
  expect(screen.getByTestId("sealed-disk-usr_bo-1")).toBeInTheDocument()
})

it("says that it cannot tell whose disks are sealed", async () => {
  admin(null)
  expect(await screen.findByText(/can't ask your organization who left/)).toBeInTheDocument()
})

it.each([[undefined], [[]]])("shows no part for %p", async (disks) => {
  admin(disks)
  expect(await screen.findByTestId("org-desktops-admin")).toBeInTheDocument()
  expect(screen.queryByTestId("org-desktops-sealed-disks")).not.toBeInTheDocument()
})
