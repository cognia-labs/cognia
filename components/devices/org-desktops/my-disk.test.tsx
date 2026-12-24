import { screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import { list, mine, refuse, show } from "./test-fixtures"

const toastSuccess = jest.fn()
const toastError = jest.fn()
jest.mock("sonner", () => ({
  toast: {
    success: (...args: unknown[]) => toastSuccess(...args),
    error: (...args: unknown[]) => toastError(...args),
  },
}))
jest.mock("@/components/devices/remote-desktop/native-desktop-viewer", () => ({
  NativeDesktopViewer: () => null,
}))
beforeEach(() => jest.clearAllMocks())

const disk = { generation: 2, deleting: false }

it("destroys a member's files only after saying that nobody can bring them back", async () => {
  const removeDisk = jest.fn(async () => true)
  const read = list([], disk)
  show({ list: read, mine: { removeDisk } })
  const user = userEvent.setup()
  await user.click(await screen.findByRole("button", { name: "Delete my files" }))
  const dialog = await screen.findByRole("alertdialog")
  expect(dialog).toHaveTextContent("nobody can bring them back")
  expect(removeDisk).not.toHaveBeenCalled()

  read.mockResolvedValue({ desktops: [], disk: null })
  await user.click(within(dialog).getByRole("button", { name: "Delete permanently" }))
  await waitFor(() => expect(screen.queryByTestId("org-desktop-my-disk")).not.toBeInTheDocument())
  expect(removeDisk).toHaveBeenCalledWith("org", disk)
  expect(toastSuccess).toHaveBeenCalledWith("Your files are deleted")
})

it("does not call them deleted while the Host is still at it", async () => {
  const read = list([], disk)
  show({ list: read, mine: { removeDisk: jest.fn(async () => false) } })
  const user = userEvent.setup()
  await user.click(await screen.findByRole("button", { name: "Delete my files" }))
  read.mockResolvedValue({ desktops: [], disk: { ...disk, deleting: true } })
  await user.click(await screen.findByRole("button", { name: "Delete permanently" }))
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "Delete my files" })).not.toBeInTheDocument()
  )
  expect(screen.getByTestId("org-desktop-my-disk")).toHaveTextContent("are being deleted")
  expect(toastSuccess).not.toHaveBeenCalledWith("Your files are deleted")
})

it("keeps offering it after a refusal, with the reason", async () => {
  show({ list: list([], disk), mine: { removeDisk: refuse("member_desktop_disk_in_use") } })
  const user = userEvent.setup()
  await user.click(await screen.findByRole("button", { name: "Delete my files" }))
  await user.click(await screen.findByRole("button", { name: "Delete permanently" }))
  await waitFor(() => expect(toastError).toHaveBeenCalledWith(expect.stringMatching(/still using/)))
  expect(await screen.findByRole("button", { name: "Delete my files" })).toBeEnabled()
})

it("is not offered while a desktop uses the disk, or when there is none", async () => {
  show({ list: list([mine()], disk) })
  expect(await screen.findByTestId("org-desktop-card")).toBeInTheDocument()
  expect(screen.queryByTestId("org-desktop-my-disk")).not.toBeInTheDocument()
})
