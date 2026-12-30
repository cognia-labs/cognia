import { act, fireEvent, render, screen } from "@testing-library/react"
import { toast } from "sonner"
import {
  clearStrandedGithubCredentials,
  StrandedCredentialsUncertain,
} from "@/lib/integrations/github-stranded-credentials"
import { StrandedCredentialsDialog } from "./stranded-credentials-dialog"

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))
jest.mock("@/lib/integrations/github-stranded-credentials", () => ({
  ...jest.requireActual("@/lib/integrations/github-stranded-credentials"),
  clearStrandedGithubCredentials: jest.fn(),
}))
const clear = jest.mocked(clearStrandedGithubCredentials)
const onClose = jest.fn()
const onChanged = jest.fn()
const credentials = [
  { id: "pat:abcdef123456", kind: "token" as const, label: "work" },
  { id: "app:9876", kind: "app" as const, hostUrl: "https://ghe.acme.io" },
]
const show = (unopenedProfiles: string[] = []) =>
  render(
    <StrandedCredentialsDialog
      stranded={{ credentials, unopenedProfiles }}
      onClose={onClose}
      onChanged={onChanged}
    />
  )
const button = () => screen.getByRole("button", { name: "Delete 2 from this device" })
const press = () => act(async () => fireEvent.click(button()))
beforeEach(() => jest.resetAllMocks())

it("tells them apart without showing a credential, and deletes only when asked", async () => {
  // One of them came into use after the list was read.
  clear.mockResolvedValueOnce(1)
  show()
  expect(screen.getAllByRole("listitem").map((row) => row.textContent)).toEqual([
    "Personal token · workabcdef12",
    "GitHub App private keyhttps://ghe.acme.io · 9876",
  ])
  expect(screen.getByRole("button", { name: "Not now" })).toHaveFocus()
  expect(clear).not.toHaveBeenCalled()
  await press()
  expect(clear).toHaveBeenCalledWith(["pat:abcdef123456", "app:9876"])
  expect(toast.success).toHaveBeenCalledWith(expect.stringMatching(/\b1\b/))
  expect(onChanged).toHaveBeenCalled()
  expect(onClose).toHaveBeenCalled()
})

it("names the profiles that have to be opened first, and deletes nothing before", () => {
  show(["Home", "Work"])
  expect(screen.getByRole("alert")).toHaveTextContent(/Home, Work may use some of them/)
  expect(button()).toBeDisabled()
})

it("stays open when another profile turned up meanwhile", async () => {
  clear.mockRejectedValueOnce(new StrandedCredentialsUncertain(["Home"]))
  show()
  await press()
  expect(screen.getByRole("alert")).toHaveTextContent("Home")
  expect(button()).toBeDisabled()
  expect(onClose).not.toHaveBeenCalled()
})

it("says so when some could not be deleted, and reads the list again", async () => {
  clear.mockRejectedValueOnce(new Error("locked"))
  show()
  await press()
  expect(toast.error).toHaveBeenCalled()
  expect(onChanged).toHaveBeenCalled()
  expect(button()).toBeEnabled()
})
