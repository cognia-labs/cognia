import { act, fireEvent, render, screen } from "@testing-library/react"
import { defaultThemeColors } from "@/lib/appearance"
import {
  __INTERNALS__ as CACHE,
  analysisCacheKey,
  writeCachedAnalysis,
} from "@/lib/appearance/wallpaper-analysis-cache"
import {
  DEFAULT_AUTOMODE,
  DEFAULT_BACKGROUND_SETTINGS,
} from "@cognia/plugin-contract/types/appearance/index"
import type { AutoModeSettings, Wallpaper } from "@cognia/plugin-contract/types/appearance/index"
import { AppearanceModePicker } from "./appearance-mode-picker"

jest.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))
const mockSetTheme = jest.fn()
jest.mock("next-themes", () => ({ useTheme: () => ({ setTheme: mockSetTheme }) }))

const NIGHT: Wallpaper = {
  id: "wp_night",
  name: "night",
  kind: "color",
  source: { kind: "color", value: "#0b1020" },
  builtin: false,
  createdAt: 1,
}
const mockState = {
  settings: { theme: "light" },
  autoMode: { ...DEFAULT_AUTOMODE } as AutoModeSettings,
  background: { ...DEFAULT_BACKGROUND_SETTINGS },
  wallpapers: [NIGHT],
  save: jest.fn().mockResolvedValue(undefined),
}
jest.mock("@/stores/settings", () => ({
  useSettingsStore: (selector: (s: unknown) => unknown) => selector(mockState),
}))

const painted = { light: defaultThemeColors("light"), dark: defaultThemeColors("dark") }
const show = (autoMode: Partial<AutoModeSettings> = {}) => {
  mockState.autoMode = { ...DEFAULT_AUTOMODE, ...autoMode }
  return render(<AppearanceModePicker painted={painted} />)
}
const radio = (name: string) => screen.getByRole("radio", { name })
const savedAutoMode = (patch: object) =>
  expect(mockState.save).toHaveBeenLastCalledWith({ autoMode: expect.objectContaining(patch) })
/** Edit a field and leave it, which is when it saves. */
const edit = async (label: string, value: string) => {
  const input = screen.getByLabelText(label)
  fireEvent.change(input, { target: { value } })
  await act(async () => {
    fireEvent.blur(input)
  })
  return input as HTMLInputElement
}
const locatedAt = (getCurrentPosition: jest.Mock) =>
  Object.defineProperty(navigator, "geolocation", {
    value: { getCurrentPosition },
    configurable: true,
  })

beforeEach(() => {
  jest.clearAllMocks()
  localStorage.clear()
  CACHE.resetMemory()
  mockState.background = { ...DEFAULT_BACKGROUND_SETTINGS }
})

describe("choosing a mode", () => {
  it("marks the one that is on", () => {
    show()
    expect(radio("choices.light")).toBeChecked()
    expect(screen.queryByTestId("auto-mode-controls")).not.toBeInTheDocument()
  })

  it("applies and saves light, dark or the system's", () => {
    show()
    fireEvent.click(radio("choices.dark"))
    expect(mockSetTheme).toHaveBeenCalledWith("dark")
    expect(mockState.save).toHaveBeenCalledWith({ theme: "dark" })
  })

  it("starts a schedule when switching by itself is picked", () => {
    show()
    fireEvent.click(radio("choices.auto"))
    savedAutoMode({ enabled: true, trigger: "schedule" })
    expect(mockSetTheme).not.toHaveBeenCalled()
  })

  it("picks up the last automatic trigger again", () => {
    show({ enabled: false, trigger: "sunset" })
    fireEvent.click(radio("choices.auto"))
    savedAutoMode({ enabled: true, trigger: "sunset" })
  })

  it("turns automatic switching off when a fixed mode is picked", () => {
    show({ enabled: true, trigger: "schedule" })
    expect(radio("choices.auto")).toBeChecked()
    fireEvent.click(radio("choices.light"))
    expect(mockState.save).toHaveBeenCalledWith({
      theme: "light",
      autoMode: expect.objectContaining({ enabled: false, trigger: "schedule" }),
    })
  })

  it("shows an automatic mode that follows the system as the system's", () => {
    show({ enabled: true, trigger: "system" })
    expect(radio("choices.system")).toBeChecked()
  })
})

describe("on a schedule", () => {
  beforeEach(() => void show({ enabled: true, trigger: "schedule" }))

  it("changes what the switch follows", () => {
    fireEvent.click(radio("triggers.sunset"))
    savedAutoMode({ trigger: "sunset", enabled: true })
  })

  it("saves a time once, when the field is left", async () => {
    const lightAt = screen.getByLabelText("from.light")
    expect(lightAt).toHaveValue("07:00")
    fireEvent.change(lightAt, { target: { value: "08:00" } })
    expect(mockState.save).not.toHaveBeenCalled()
    await edit("from.light", "08:30")
    expect(mockState.save).toHaveBeenCalledTimes(1)
    savedAutoMode({ schedule: { lightAt: "08:30", darkAt: "19:00" } })
  })

  it("saves on Enter too", async () => {
    const darkAt = screen.getByLabelText("from.dark")
    fireEvent.change(darkAt, { target: { value: "20:15" } })
    await act(async () => {
      fireEvent.keyDown(darkAt, { key: "Enter" })
    })
    savedAutoMode({ schedule: { lightAt: "07:00", darkAt: "20:15" } })
  })

  it("puts a cleared time back", async () => {
    expect(await edit("from.dark", "")).toHaveValue("19:00")
    expect(mockState.save).not.toHaveBeenCalled()
  })
})

describe("by sunset", () => {
  it("offers no location button where the browser has none", () => {
    Object.defineProperty(navigator, "geolocation", { value: undefined, configurable: true })
    show({ enabled: true, trigger: "sunset" })
    expect(screen.queryByRole("button", { name: "useLocation" })).not.toBeInTheDocument()
  })

  it("rounds and saves the place the browser reports", () => {
    locatedAt(
      jest.fn((ok: (p: unknown) => void) =>
        ok({ coords: { latitude: 40.123456, longitude: -74.987654 } })
      )
    )
    show({ enabled: true, trigger: "sunset" })
    fireEvent.click(screen.getByRole("button", { name: "useLocation" }))
    savedAutoMode({ location: { latitude: 40.1235, longitude: -74.9877, source: "os" } })
  })

  it("leaves the place alone when the browser refuses", () => {
    locatedAt(jest.fn((_ok: unknown, refused: () => void) => refused()))
    show({ enabled: true, trigger: "sunset" })
    fireEvent.click(screen.getByRole("button", { name: "useLocation" }))
    expect(mockState.save).not.toHaveBeenCalled()
  })

  it("takes typed coordinates and says when there are none", async () => {
    show({ enabled: true, trigger: "sunset" })
    expect(screen.getByText("locationMissing")).toBeInTheDocument()
    await edit("latitude", "51.5")
    savedAutoMode({ location: { latitude: 51.5, longitude: 0, source: "manual" } })
  })

  it("changes one coordinate, and refuses one that is not on the globe", async () => {
    show({
      enabled: true,
      trigger: "sunset",
      location: { latitude: 51.5, longitude: -0.12, source: "manual" },
    })
    expect(screen.getByText("locationPrivate")).toBeInTheDocument()
    expect(await edit("latitude", "120")).toHaveValue(51.5)
    expect(mockState.save).not.toHaveBeenCalled()
    await edit("longitude", "2.35")
    savedAutoMode({ location: { latitude: 51.5, longitude: 2.35, source: "manual" } })
  })
})

describe("by wallpaper", () => {
  const status = () => screen.getByTestId("auto-wallpaper-status")

  it("says there is no wallpaper", () => {
    show({ enabled: true, trigger: "wallpaper" })
    expect(status()).toHaveTextContent("none")
  })

  it("says it is measuring, then which mode the wallpaper suits", () => {
    mockState.background = { ...DEFAULT_BACKGROUND_SETTINGS, enabled: true, activeId: NIGHT.id }
    show({ enabled: true, trigger: "wallpaper" })
    expect(status()).toHaveTextContent("measuring")
    act(() =>
      writeCachedAnalysis(analysisCacheKey(NIGHT), {
        accent: "#0b1020",
        secondary: "#0b1020",
        dominant: "#0b1020",
        averageLuminance: 0.05,
        luminanceSpread: 0,
        darkExtreme: "#0b1020",
        brightExtreme: "#0b1020",
        baseVariant: "dark",
      })
    )
    expect(status()).toHaveTextContent("suits.dark")
  })
})
