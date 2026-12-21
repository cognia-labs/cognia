/** @jest-environment jsdom */

import { fireEvent, render, screen } from "@testing-library/react"
import {
  ComposerCornerFrost,
  ComposerDecorationLayer,
  useComposerDecorationGlow,
} from "./composer-decoration-layer"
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

function GlowProbe({
  enabled,
  highContrast = "off",
}: {
  enabled: boolean
  highContrast?: "off" | "light" | "dark"
}) {
  const glow = useComposerDecorationGlow(
    {
      ...DEFAULT_SEASONAL_EFFECTS,
      enabled,
      composerDecorationId: BUILTIN_GLACIER_DECORATION_ID,
    },
    highContrast
  )
  return <div data-testid="glow-probe">{glow ?? "none"}</div>
}

describe("ComposerDecorationLayer & ComposerCornerFrost", () => {
  beforeEach(() => {
    mockReduce = false
  })

  it("renders nothing when seasonal effects are disabled", () => {
    render(
      <>
        <ComposerCornerFrost radiusPx={16} />
        <ComposerDecorationLayer radiusPx={16} />
      </>
    )
    expect(screen.queryByTestId("composer-corner-frost")).toBeNull()
    expect(screen.queryByTestId("composer-top-rim-cap")).toBeNull()
    expect(screen.queryByTestId("composer-local-snow-canvas")).toBeNull()
  })

  it("renders all three Antigravity layers and scales snowdrift with context usage", () => {
    const onToggle = jest.fn()
    const seasonal = {
      ...DEFAULT_SEASONAL_EFFECTS,
      enabled: true,
      composerDecorationId: BUILTIN_GLACIER_DECORATION_ID,
      scaleSnowdriftWithContext: true,
    }
    render(
      <>
        <ComposerCornerFrost radiusPx={16} seasonalEffects={seasonal} />
        <ComposerDecorationLayer
          radiusPx={16}
          contextFraction={0.5}
          onToggleHideSnow={onToggle}
          seasonalEffects={seasonal}
        />
      </>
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
    const seasonal = {
      ...DEFAULT_SEASONAL_EFFECTS,
      enabled: true,
      composerDecorationId: BUILTIN_GLACIER_DECORATION_ID,
      hideComposerSnow: true,
    }
    render(
      <>
        <ComposerCornerFrost radiusPx={16} seasonalEffects={seasonal} />
        <ComposerDecorationLayer
          radiusPx={16}
          onToggleHideSnow={jest.fn()}
          seasonalEffects={seasonal}
        />
      </>
    )

    expect(screen.getByTestId("composer-corner-frost")).toBeInTheDocument()
    expect(screen.queryByTestId("composer-top-rim-cap")).toBeNull()
    expect(screen.queryByTestId("composer-local-snow-canvas")).toBeNull()
    expect(screen.getByTestId("composer-snow-toggle")).toHaveTextContent("showSnow")
  })

  it("suppresses top cap, local snow, and pill when suppressTopCap is true (blocking deck)", () => {
    const seasonal = {
      ...DEFAULT_SEASONAL_EFFECTS,
      enabled: true,
      composerDecorationId: BUILTIN_GLACIER_DECORATION_ID,
    }
    render(
      <ComposerDecorationLayer
        radiusPx={16}
        suppressTopCap={true}
        onToggleHideSnow={jest.fn()}
        seasonalEffects={seasonal}
      />
    )
    expect(screen.queryByTestId("composer-top-rim-cap")).toBeNull()
    expect(screen.queryByTestId("composer-local-snow-canvas")).toBeNull()
    expect(screen.queryByTestId("composer-snow-toggle")).toBeNull()
  })

  it("pauses local snowfall under reduced motion and suppresses everything under High Contrast", () => {
    const seasonal = {
      ...DEFAULT_SEASONAL_EFFECTS,
      enabled: true,
      composerDecorationId: BUILTIN_GLACIER_DECORATION_ID,
    }
    mockReduce = true
    const { rerender } = render(
      <>
        <ComposerCornerFrost radiusPx={16} seasonalEffects={seasonal} />
        <ComposerDecorationLayer radiusPx={16} seasonalEffects={seasonal} />
      </>
    )
    expect(screen.queryByTestId("composer-local-snow-canvas")).toBeNull()
    expect(screen.getByTestId("composer-corner-frost")).toBeInTheDocument()

    mockReduce = false
    rerender(
      <>
        <ComposerCornerFrost radiusPx={16} seasonalEffects={seasonal} highContrast="dark" />
        <ComposerDecorationLayer radiusPx={16} seasonalEffects={seasonal} highContrast="dark" />
      </>
    )
    expect(screen.queryByTestId("composer-corner-frost")).toBeNull()
    expect(screen.queryByTestId("composer-top-rim-cap")).toBeNull()
  })

  it("resolves focusGlowColor when active and clears under disabled or High Contrast", () => {
    const { rerender } = render(<GlowProbe enabled={true} />)
    expect(screen.getByTestId("glow-probe").textContent).toContain("rgba(")

    rerender(<GlowProbe enabled={false} />)
    expect(screen.getByTestId("glow-probe")).toHaveTextContent("none")

    rerender(<GlowProbe enabled={true} highContrast="dark" />)
    expect(screen.getByTestId("glow-probe")).toHaveTextContent("none")
  })
})
