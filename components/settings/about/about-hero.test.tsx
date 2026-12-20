/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react"

const isTauriMock = jest.fn<boolean, []>(() => false)
const isCapacitorMock = jest.fn<boolean, []>(() => false)
jest.mock("@/lib/tauri", () => ({
  isTauri: () => isTauriMock(),
  isCapacitor: () => isCapacitorMock(),
}))

const writeClipboardTextMock = jest.fn(async (_t: string) => {})
jest.mock("@/lib/tauri/clipboard", () => ({
  writeClipboardText: (t: string) => writeClipboardTextMock(t),
}))

const openUpdateCenterMock = jest.fn()
jest.mock("@/lib/updates/open-update-center", () => ({
  openUpdateCenter: () => openUpdateCenterMock(),
}))

jest.mock("sonner", () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}))

const getAppNameMock = jest.fn(async () => "Cognia")
const getReleaseChannelMock = jest.fn(() => "stable")
const getNativeBuildNumberMock = jest.fn(async () => null as string | null)
const getBuildInfoMock = jest.fn(() => ({ commit: "efcc2e1d", buildTime: "" }))
jest.mock("@/lib/app-metadata", () => ({
  APP_NAME: "Cognia",
  APP_VERSION: "9.9.9",
  getAppName: () => getAppNameMock(),
  getReleaseChannel: () => getReleaseChannelMock(),
  getNativeBuildNumber: () => getNativeBuildNumberMock(),
  getBuildInfo: () => getBuildInfoMock(),
}))

import { AboutHero } from "./about-hero"

beforeEach(() => {
  jest.clearAllMocks()
  isTauriMock.mockReturnValue(false)
  isCapacitorMock.mockReturnValue(false)
  getReleaseChannelMock.mockReturnValue("stable")
  getAppNameMock.mockResolvedValue("Cognia")
  getNativeBuildNumberMock.mockResolvedValue(null)
  getBuildInfoMock.mockReturnValue({ commit: "efcc2e1d", buildTime: "" })
})

describe("<AboutHero />", () => {
  it("renders the icon, version and resolved name", async () => {
    render(<AboutHero />)
    const hero = screen.getByTestId("about-hero")
    expect(hero).toHaveTextContent("9.9.9")
    expect(screen.getByRole("img")).toHaveAttribute("src", "/icons/icon-512.png")
    await waitFor(() => expect(hero).toHaveTextContent("Cognia"))
  })

  it("marks its blurred orbs as ambient glows that step aside over a wallpaper", () => {
    // globals.css hides `[data-ambient-glow]` inside an active wallpaper scope,
    // where a primary-tinted bloom would shift the backdrop behind the text.
    render(<AboutHero />)
    const glows = screen.getByTestId("about-hero").querySelectorAll("[data-ambient-glow]")
    expect(glows).toHaveLength(2)
    for (const glow of glows) expect(glow).toHaveAttribute("aria-hidden", "true")
  })

  it("shows the web-preview badge in the browser shell", () => {
    render(<AboutHero />)
    expect(screen.getByTestId("about-web-badge")).toBeInTheDocument()
  })

  it("hides the web-preview badge on desktop", () => {
    isTauriMock.mockReturnValue(true)
    render(<AboutHero />)
    expect(screen.queryByTestId("about-web-badge")).not.toBeInTheDocument()
  })

  it("renders the dev channel label", () => {
    getReleaseChannelMock.mockReturnValue("dev")
    render(<AboutHero />)
    expect(screen.getByTestId("about-hero")).toHaveTextContent("Dev")
  })

  it("copies version, native build, and commit on click and exposes Update Center action", async () => {
    getNativeBuildNumberMock.mockResolvedValue("1042")
    render(<AboutHero />)
    await waitFor(() =>
      expect(screen.getByTestId("hero-copy-version")).toHaveTextContent("v9.9.9 (1042) · efcc2e1d")
    )
    fireEvent.click(screen.getByTestId("hero-copy-version"))
    await waitFor(() =>
      expect(writeClipboardTextMock).toHaveBeenCalledWith(
        "Cognia v9.9.9 (1042) · efcc2e1d (stable)"
      )
    )
    fireEvent.click(screen.getByTestId("hero-open-update-center"))
    expect(openUpdateCenterMock).toHaveBeenCalledTimes(1)
  })
})
