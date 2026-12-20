/** @jest-environment jsdom */

import { render, screen } from "@testing-library/react"
import { AmbientEffectLayer } from "./ambient-effect-layer"
import {
  BUILTIN_GLACIER_AMBIENT_ID,
  DEFAULT_SEASONAL_EFFECTS,
  type SeasonalEffectsSettings,
} from "@cognia/plugin-contract/types/appearance/index"

let mockSeasonal: SeasonalEffectsSettings | undefined = undefined
let mockHighContrast: "off" | "light" | "dark" = "off"
let mockReduce = false

jest.mock("next-themes", () => ({
  useTheme: () => ({ resolvedTheme: "dark" }),
}))

jest.mock("@/components/chat/motion/motion-reveal", () => ({
  useFlowMotion: () => ({ reduce: mockReduce }),
}))

jest.mock("@/stores/settings", () => ({
  useSettingsStore: (selector: (s: unknown) => unknown) =>
    selector({
      settings: {
        seasonalEffects: mockSeasonal,
        a11y: { highContrast: mockHighContrast },
      },
    }),
}))

describe("AmbientEffectLayer", () => {
  beforeEach(() => {
    mockSeasonal = undefined
    mockHighContrast = "off"
    mockReduce = false
  })

  it("renders nothing when seasonal effects are disabled by default", () => {
    render(<AmbientEffectLayer />)
    expect(screen.queryByTestId("ambient-effect-layer")).toBeNull()
  })

  it("mounts the full-viewport snowfall canvas when enabled with glacier-snowfall", () => {
    mockSeasonal = {
      ...DEFAULT_SEASONAL_EFFECTS,
      enabled: true,
      ambientEffectId: BUILTIN_GLACIER_AMBIENT_ID,
    }
    render(<AmbientEffectLayer />)
    const canvas = screen.getByTestId("ambient-effect-layer")
    expect(canvas).toBeInTheDocument()
    expect(canvas).toHaveAttribute("data-ambient-effect", BUILTIN_GLACIER_AMBIENT_ID)
    expect(canvas).toHaveAttribute("aria-hidden", "true")
  })

  it("stands down under reduced motion and High Contrast, while staying independent of hideComposerSnow", () => {
    mockSeasonal = {
      ...DEFAULT_SEASONAL_EFFECTS,
      enabled: true,
      ambientEffectId: BUILTIN_GLACIER_AMBIENT_ID,
    }
    mockReduce = true
    const { rerender } = render(<AmbientEffectLayer />)
    expect(screen.queryByTestId("ambient-effect-layer")).toBeNull()

    mockReduce = false
    mockHighContrast = "dark"
    rerender(<AmbientEffectLayer />)
    expect(screen.queryByTestId("ambient-effect-layer")).toBeNull()

    mockHighContrast = "off"
    mockSeasonal = { ...mockSeasonal, hideComposerSnow: true }
    rerender(<AmbientEffectLayer />)
    expect(screen.getByTestId("ambient-effect-layer")).toBeInTheDocument()
  })
})
