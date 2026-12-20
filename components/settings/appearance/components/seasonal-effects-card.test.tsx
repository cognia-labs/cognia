/** @jest-environment jsdom */

import { fireEvent, render, screen } from "@testing-library/react"
import { SeasonalEffectsCard } from "./seasonal-effects-card"
import {
  BUILTIN_GLACIER_AMBIENT_ID,
  BUILTIN_GLACIER_DECORATION_ID,
  DEFAULT_SEASONAL_EFFECTS,
} from "@cognia/plugin-contract/types/appearance/index"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

describe("SeasonalEffectsCard", () => {
  it("seeds Glacier Frost & Glacier Snowfall defaults when toggled on from empty state", () => {
    const onChange = jest.fn()
    render(<SeasonalEffectsCard value={DEFAULT_SEASONAL_EFFECTS} onChange={onChange} />)

    fireEvent.click(screen.getByRole("switch", { name: "title" }))
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        enabled: true,
        hideComposerSnow: false,
        composerDecorationId: BUILTIN_GLACIER_DECORATION_ID,
        ambientEffectId: BUILTIN_GLACIER_AMBIENT_ID,
      })
    )
  })

  it("renders fine-grained controls when enabled and toggles context scaling and snow visibility", () => {
    const onChange = jest.fn()
    render(
      <SeasonalEffectsCard
        value={{
          ...DEFAULT_SEASONAL_EFFECTS,
          enabled: true,
          composerDecorationId: BUILTIN_GLACIER_DECORATION_ID,
          ambientEffectId: BUILTIN_GLACIER_AMBIENT_ID,
        }}
        onChange={onChange}
      />
    )

    fireEvent.click(screen.getByRole("switch", { name: "scaleWithContextLabel" }))
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ scaleSnowdriftWithContext: false })
    )

    fireEvent.click(screen.getByRole("switch", { name: "showComposerSnowLabel" }))
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ hideComposerSnow: true }))
  })
})
