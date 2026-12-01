/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (k: string) => k,
}))

const toastSuccess = jest.fn()
const toastError = jest.fn()
jest.mock("sonner", () => ({
  toast: {
    success: (...a: unknown[]) => toastSuccess(...a),
    error: (...a: unknown[]) => toastError(...a),
  },
}))

const save = jest.fn().mockResolvedValue(undefined)
const storeState: { settings: Record<string, unknown> } = { settings: {} }
jest.mock("@/stores/settings", () => ({
  useSettingsStore: jest.fn((selector: (s: unknown) => unknown) =>
    selector({ settings: storeState.settings, save })
  ),
}))

const platformRef: { current: string } = { current: "web" }
jest.mock("@/hooks/use-platform", () => ({ usePlatform: () => platformRef.current }))

jest.mock("@/lib/files/download", () => {
  const actual = jest.requireActual("@/lib/files/download")
  return {
    ...actual,
    downloadFile: jest.fn((...args: Parameters<typeof actual.downloadFile>) =>
      actual.downloadFile(...args)
    ),
  }
})

import { downloadFile } from "@/lib/files/download"
import { AppearanceConfigToolbar } from "./appearance-config-toolbar"

const downloadFileMock = downloadFile as jest.Mock

beforeEach(() => {
  platformRef.current = "web"
  save.mockClear()
  toastSuccess.mockClear()
  toastError.mockClear()
  storeState.settings = { theme: "dark", colorTheme: "ocean" }
  ;(URL as unknown as { createObjectURL: unknown }).createObjectURL = jest.fn(() => "blob:x")
  ;(URL as unknown as { revokeObjectURL: unknown }).revokeObjectURL = jest.fn()
  // The download path calls anchor.click(); jsdom would attempt a real
  // navigation (a noisy "not implemented" log). Stub it to a no-op.
  jest.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})
})

afterEach(() => {
  jest.restoreAllMocks()
})

/** A File whose `.text()` deterministically resolves to `content`. */
function jsonFile(content: string): File {
  const file = new File([content], "look.json", { type: "application/json" })
  Object.defineProperty(file, "text", { value: () => Promise.resolve(content) })
  return file
}

describe("AppearanceConfigToolbar", () => {
  it("opens export scopes popover and downloads selected scopes excluding location by default", async () => {
    storeState.settings = {
      theme: "dark",
      colorTheme: "ocean",
      accentColor: "#e54185",
      autoMode: {
        enabled: true,
        trigger: "sunset",
        location: { latitude: 31.2, longitude: 121.4, source: "manual" },
        lastManualAt: 123456,
      },
    }
    render(<AppearanceConfigToolbar />)
    fireEvent.click(screen.getByTestId("appearance-export-trigger"))
    const downloadBtn = await screen.findByTestId("appearance-export-download")
    fireEvent.click(downloadBtn)
    await waitFor(() => expect(downloadFileMock).toHaveBeenCalled())
    const exportedJson = JSON.parse(downloadFileMock.mock.calls[0][1] as string)
    expect(exportedJson.settings.accentColor).toBe("#e54185")
    expect(exportedJson.settings.autoMode.location).toBeUndefined()
    expect(exportedJson.settings.autoMode.lastManualAt).toBeUndefined()
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("exportSuccess"))
  })

  it("reports a failed export instead of claiming success", async () => {
    downloadFileMock.mockResolvedValueOnce({ kind: "error", message: "no share sheet" })
    render(<AppearanceConfigToolbar />)
    fireEvent.click(screen.getByTestId("appearance-export-trigger"))
    fireEvent.click(await screen.findByTestId("appearance-export-download"))
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("exportFailed"))
    expect(toastSuccess).not.toHaveBeenCalled()
  })

  it("stays quiet when the share sheet is dismissed", async () => {
    downloadFileMock.mockResolvedValueOnce({ kind: "cancelled" })
    render(<AppearanceConfigToolbar />)
    fireEvent.click(screen.getByTestId("appearance-export-trigger"))
    fireEvent.click(await screen.findByTestId("appearance-export-download"))
    await waitFor(() => expect(downloadFileMock).toHaveBeenCalled())
    await Promise.resolve()
    expect(toastSuccess).not.toHaveBeenCalled()
    expect(toastError).not.toHaveBeenCalled()
  })

  it("puts the import file input under the tap and drops the MIME filter on the phone", () => {
    const { unmount } = render(<AppearanceConfigToolbar />)
    const trigger = screen.getByTestId("appearance-import-trigger")
    const input = screen.getByTestId("appearance-import-input")
    expect(trigger.tagName).toBe("LABEL")
    expect(trigger).toContainElement(input)
    expect(input).toHaveAttribute("accept", "application/json,.json")
    unmount()

    platformRef.current = "mobile"
    render(<AppearanceConfigToolbar />)
    expect(screen.getByTestId("appearance-import-input")).not.toHaveAttribute("accept")
  })

  it("opens a confirm dialog with diff preview, applies, and supports Undo (A01)", async () => {
    render(<AppearanceConfigToolbar />)
    const file = jsonFile(
      JSON.stringify({
        formatVersion: "v1",
        settings: {
          theme: "light",
          radius: { base: 1 },
          customCss: "body {}",
          customCssEnabled: true,
        },
      })
    )
    fireEvent.change(screen.getByTestId("appearance-import-input"), { target: { files: [file] } })
    expect(await screen.findByTestId("appearance-import-diff")).toBeInTheDocument()
    expect(screen.getByTestId("appearance-import-css-warning")).toBeInTheDocument()
    const confirmBtn = await screen.findByRole("button", { name: "confirm.confirm" })
    fireEvent.click(confirmBtn)
    await waitFor(() =>
      expect(save).toHaveBeenCalledWith({
        theme: "light",
        radius: { base: 1 },
        customCss: "body {}",
        customCssEnabled: true,
      })
    )
    expect(toastSuccess).toHaveBeenCalledWith(
      "importSuccess",
      expect.objectContaining({
        action: expect.objectContaining({ label: "undo", onClick: expect.any(Function) }),
      })
    )
    // Triggering Undo restores previous snapshot of affected keys.
    const toastOptions = toastSuccess.mock.calls[0][1] as { action: { onClick: () => void } }
    toastOptions.action.onClick()
    await waitFor(() =>
      expect(save).toHaveBeenLastCalledWith({
        theme: "dark",
        radius: undefined,
        customCss: undefined,
        customCssEnabled: undefined,
      })
    )
  })

  it("shows an error toast for malformed types and opens no dialog (A01)", async () => {
    render(<AppearanceConfigToolbar />)
    fireEvent.change(screen.getByTestId("appearance-import-input"), {
      target: {
        files: [
          jsonFile(JSON.stringify({ formatVersion: "v1", settings: { density: "compact" } })),
        ],
      },
    })
    await waitFor(() => expect(toastError).toHaveBeenCalled())
    expect(screen.queryByText("confirm.title")).not.toBeInTheDocument()
    expect(save).not.toHaveBeenCalled()
  })

  it("shows an error toast for an invalid JSON import and opens no dialog", async () => {
    render(<AppearanceConfigToolbar />)
    fireEvent.change(screen.getByTestId("appearance-import-input"), {
      target: { files: [jsonFile("{ not json")] },
    })
    await waitFor(() => expect(toastError).toHaveBeenCalled())
    expect(screen.queryByText("confirm.title")).not.toBeInTheDocument()
    expect(save).not.toHaveBeenCalled()
  })
})
