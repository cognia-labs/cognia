/** @jest-environment jsdom */

import { fireEvent, render, screen } from "@testing-library/react"
import { ComposerDecorationLayer } from "./composer-decoration-layer"
import {
  BUILTIN_GLACIER_DECORATION_ID,
  DEFAULT_SEASONAL_EFFECTS,
} from "@cognia/plugin-contract/types/appearance/index"

let mockReduce = false

jest.mock("next-themes", () => ({
  useTheme: () => ({ resolvedTheme: "dark" }),
}))

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

jest.mock("@/components/chat/motion/motion-reveal", () => ({
  useFlowMotion: () => ({ reduce: mockReduce }),
}))

describe("ComposerDecorationLayer", () => {
  beforeEach(() => {
    mockReduce = false
  })

  it("renders nothing when seasonal effects are disabled", () => {
    render(<ComposerDecorationLayer radiusPx={16} />)
    expect(screen.queryByTestId("composer-corner-frost")).toBeNull()
    expect(screen.queryByTestId("composer-top-rim-cap")).toBeNull()
    expect(screen.queryByTestId("composer-local-snow-canvas")).toBeNull()
  })

  it("renders all three Antigravity layers and scales snowdrift with context usage", () => {
    const onToggle = jest.fn()
    render(
      <ComposerDecorationLayer
        radiusPx={16}
        contextFraction={0.5}
        onToggleHideSnow={onToggle}
        seasonalEffects={{
          ...DEFAULT_SEASONAL_EFFECTS,
          enabled: true,
          composerDecorationId: BUILTIN_GLACIER_DECORATION_ID,
          scaleSnowdriftWithContext: true,
        }}
      />
    )

    expect(screen.getByTestId("composer-corner-frost")).toBeInTheDocument()
    const cap = screen.getByTestId("composer-top-rim-cap")
    expect(cap).toBeInTheDocument()
    expect(cap.style.transform).toBe("scaleY(1.05)")
    expect(screen.getByTestId("composer-local-snow-canvas")).toBeInTheDocument()

    fireEvent.click(screen.getByTestId("composer-snow-toggle"))
    expect(onToggle).toHaveBeenCalledWith(true)
  })

  it("hides snowdrift & snowfall canvas when user toggled hideComposerSnow while keeping corner frost and Show snow button", () => {
    render(
      <ComposerDecorationLayer
        radiusPx={16}
        onToggleHideSnow={jest.fn()}
        seasonalEffects={{
          ...DEFAULT_SEASONAL_EFFECTS,
          enabled: true,
          composerDecorationId: BUILTIN_GLACIER_DECORATION_ID,
          hideComposerSnow: true,
        }}
      />
    )

    expect(screen.getByTestId("composer-corner-frost")).toBeInTheDocument()
    expect(screen.queryByTestId("composer-top-rim-cap")).toBeNull()
    expect(screen.queryByTestId("composer-local-snow-canvas")).toBeNull()
    expect(screen.getByTestId("composer-snow-toggle")).toHaveTextContent("showSnow")
  })

  it("pauses local snowfall under reduced motion and suppresses everything under High Contrast", () => {
    const seasonal = {
      ...DEFAULT_SEASONAL_EFFECTS,
      enabled: true,
      composerDecorationId: BUILTIN_GLACIER_DECORATION_ID,
    }
    mockReduce = true
    const { rerender } = render(
      <ComposerDecorationLayer radiusPx={16} seasonalEffects={seasonal} />
    )
    expect(screen.queryByTestId("composer-local-snow-canvas")).toBeNull()
    expect(screen.getByTestId("composer-corner-frost")).toBeInTheDocument()

    mockReduce = false
    rerender(
      <ComposerDecorationLayer radiusPx={16} seasonalEffects={seasonal} highContrast="dark" />
    )
    expect(screen.queryByTestId("composer-corner-frost")).toBeNull()
    expect(screen.queryByTestId("composer-top-rim-cap")).toBeNull()
  })
})
