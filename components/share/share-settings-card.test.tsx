import { render, screen, fireEvent, waitFor } from "@testing-library/react"
import { ShareSettingsCard } from "./share-settings-card"

const mockVerifyDeployment = jest.fn()
jest.mock("@/lib/share/capabilities", () => ({
  ...jest.requireActual("@/lib/share/capabilities"),
  verifyShareDeployment: (...args: unknown[]) => mockVerifyDeployment(...args),
}))
jest.mock("./organization-shares-panel", () => ({ OrganizationSharesPanel: () => null }))
const getSettings = jest.fn()
const saveSettings = jest.fn()
const setShareUploadSecret = jest.fn()
const hasShareUploadSecret = jest.fn()

jest.mock("@/lib/db/settings", () => ({
  getSettings: (...a: unknown[]) => getSettings(...a),
  saveSettings: (...a: unknown[]) => saveSettings(...a),
}))
jest.mock("@/lib/share/config", () => ({
  shareBaseUrlFor: (url: string) => url?.trim() || "https://default.test",
  setShareUploadSecret: (...a: unknown[]) => setShareUploadSecret(...a),
  hasShareUploadSecret: (...a: unknown[]) => hasShareUploadSecret(...a),
}))
// MySharesPanel (rendered inside the card) — stub its data deps.
jest.mock("@/lib/db/shared-links", () => ({
  listSharedLinkSummaries: jest.fn().mockResolvedValue([]),
}))
const toastError = jest.fn()
const toastSuccess = jest.fn()
jest.mock("sonner", () => ({
  toast: {
    success: (...a: unknown[]) => toastSuccess(...a),
    error: (...a: unknown[]) => toastError(...a),
  },
}))
jest.mock("@/lib/share/client", () => ({ revokeShareLink: jest.fn() }))

beforeEach(() => {
  jest.clearAllMocks()
  mockVerifyDeployment.mockResolvedValue({
    files: false,
    organizations: false,
    maxTtlSeconds: 3600,
    maxBodyBytes: 1024,
  })
  getSettings.mockResolvedValue({ shareUrl: "https://existing.test" })
  hasShareUploadSecret.mockResolvedValue(false)
  saveSettings.mockResolvedValue({})
  setShareUploadSecret.mockResolvedValue(undefined)
})

describe("ShareSettingsCard", () => {
  it("loads the existing url", async () => {
    render(<ShareSettingsCard />)
    await waitFor(() =>
      expect(screen.getByLabelText("Share service URL")).toHaveValue("https://existing.test")
    )
  })

  it("saves the url and a newly-typed secret", async () => {
    render(<ShareSettingsCard />)
    await waitFor(() => expect(getSettings).toHaveBeenCalled())

    fireEvent.change(screen.getByLabelText("Share service URL"), {
      target: { value: "https://new.test" },
    })
    fireEvent.change(screen.getByLabelText("Upload secret"), { target: { value: "topsecret" } })
    fireEvent.click(screen.getByRole("button", { name: "Save" }))

    await waitFor(() => expect(saveSettings).toHaveBeenCalledWith({ shareUrl: "https://new.test" }))
    expect(setShareUploadSecret).toHaveBeenCalledWith("https://new.test", "topsecret")
    expect(mockVerifyDeployment).toHaveBeenCalledWith("https://new.test")
    expect(await screen.findByText(/File sharing is disabled/)).toBeInTheDocument()
    expect(screen.getByText(/Lifetime up to 1 hour/)).toBeInTheDocument()
  })

  it("does not store credentials or change the endpoint when the viewer points elsewhere", async () => {
    const { ShareDeploymentError } = await import("@/lib/share/capabilities")
    mockVerifyDeployment.mockRejectedValueOnce(new ShareDeploymentError("viewer"))
    render(<ShareSettingsCard />)
    await screen.findByDisplayValue("https://existing.test")
    fireEvent.change(screen.getByLabelText("Upload secret"), { target: { value: "fixture" } })
    fireEvent.click(screen.getByRole("button", { name: "Save" }))
    expect(await screen.findByRole("alert")).toHaveTextContent(/reader/i)
    expect(setShareUploadSecret).not.toHaveBeenCalled()
    expect(saveSettings).not.toHaveBeenCalled()
  })

  it("does not write the secret when the field is left empty", async () => {
    render(<ShareSettingsCard />)
    await waitFor(() => expect(getSettings).toHaveBeenCalled())
    fireEvent.click(screen.getByRole("button", { name: "Save" }))
    await waitFor(() => expect(saveSettings).toHaveBeenCalled())
    expect(setShareUploadSecret).not.toHaveBeenCalled()
  })

  it("offers to clear an existing secret", async () => {
    hasShareUploadSecret.mockResolvedValue(true)
    render(<ShareSettingsCard />)
    const clearBtn = await screen.findByRole("button", { name: "Clear" })
    fireEvent.click(clearBtn)
    await waitFor(() =>
      expect(setShareUploadSecret).toHaveBeenCalledWith("https://existing.test", "")
    )
    await waitFor(() => expect(screen.queryByRole("button", { name: "Clear" })).toBeNull())
  })

  it("does not claim another service's secret for a newly typed address (S02)", async () => {
    hasShareUploadSecret.mockImplementation(async (url: string) => url === "https://existing.test")
    render(<ShareSettingsCard />)
    expect(await screen.findByPlaceholderText("A secret is saved")).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText("Share service URL"), {
      target: { value: "https://new.test" },
    })
    expect(screen.queryByPlaceholderText("A secret is saved")).toBeNull()
    expect(screen.queryByRole("button", { name: "Clear" })).toBeNull()
  })

  it("keeps the previous service when the secret cannot be saved (S02)", async () => {
    setShareUploadSecret.mockRejectedValue(new Error("keyring locked"))
    render(<ShareSettingsCard />)
    await waitFor(() =>
      expect(screen.getByLabelText("Share service URL")).toHaveValue("https://existing.test")
    )
    fireEvent.change(screen.getByLabelText("Share service URL"), {
      target: { value: "https://new.test" },
    })
    fireEvent.change(screen.getByLabelText("Upload secret"), { target: { value: "topsecret" } })
    fireEvent.click(screen.getByRole("button", { name: "Save" }))
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith(
        "Couldn’t save. The previous share service is still in use."
      )
    )
    expect(saveSettings).not.toHaveBeenCalled()
    expect(toastSuccess).not.toHaveBeenCalled()
    // What was typed is still there to try again.
    expect(screen.getByLabelText("Upload secret")).toHaveValue("topsecret")
  })

  it("says when the saved secret could not be removed", async () => {
    hasShareUploadSecret.mockResolvedValue(true)
    setShareUploadSecret.mockRejectedValue(new Error("keyring locked"))
    render(<ShareSettingsCard />)
    fireEvent.click(await screen.findByRole("button", { name: "Clear" }))
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith("Couldn’t remove the saved secret. Try again.")
    )
    expect(screen.getByRole("button", { name: "Clear" })).toBeInTheDocument()
  })
})
