/**
 * @jest-environment jsdom
 */
import { render, screen, fireEvent } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (k: string) => k,
}))

import { TokenGroup, TOKEN_GROUPS, DEFAULT_GROUP_OPEN, countGroupFailures } from "./token-group"
import type { ThemeColors } from "@cognia/plugin-contract/types/plugin/plugin"
import type { ContrastAudit } from "@/lib/appearance/contrast-audit"
import { THEME_COLOR_KEYS, defaultThemeColors } from "@/lib/appearance"

const baseAudit: ContrastAudit = { failures: [], totalPairs: 11, failureCount: 0 }

function failure(fg: keyof ThemeColors, bg: keyof ThemeColors): ContrastAudit["failures"][number] {
  return { pair: [fg, bg], ratio: 1.5 }
}

describe("TOKEN_GROUPS partition", () => {
  it("covers every colour exactly once", () => {
    const grouped = TOKEN_GROUPS.flatMap((group) => group.tokens)
    expect([...grouped].sort()).toEqual([...THEME_COLOR_KEYS].sort())
  })

  it("DEFAULT_GROUP_OPEN expands the first three groups and collapses the rest", () => {
    expect(DEFAULT_GROUP_OPEN.surfaceText).toBe(true)
    expect(DEFAULT_GROUP_OPEN.brand).toBe(true)
    expect(DEFAULT_GROUP_OPEN.status).toBe(true)
    expect(DEFAULT_GROUP_OPEN.sidebar).toBe(false)
    expect(DEFAULT_GROUP_OPEN.chart).toBe(false)
    expect(DEFAULT_GROUP_OPEN.workflowNode).toBe(false)
    expect(DEFAULT_GROUP_OPEN.workflowState).toBe(false)
    expect(DEFAULT_GROUP_OPEN.productAccent).toBe(false)
  })

  it("TOKEN_GROUPS ordering is stable and 8 groups long", () => {
    expect(TOKEN_GROUPS).toHaveLength(8)
    expect(TOKEN_GROUPS.map((g) => g.key)).toEqual([
      "surfaceText",
      "brand",
      "status",
      "sidebar",
      "chart",
      "workflowNode",
      "workflowState",
      "productAccent",
    ])
  })
})

describe("countGroupFailures", () => {
  it("returns 0 when audit has no failures", () => {
    expect(countGroupFailures(baseAudit, ["background", "card"])).toBe(0)
  })

  it("counts a failure when either side of the pair is in the group", () => {
    const audit: ContrastAudit = {
      ...baseAudit,
      failures: [failure("foreground", "background")],
      failureCount: 1,
    }
    expect(countGroupFailures(audit, ["background"])).toBe(1)
    expect(countGroupFailures(audit, ["foreground"])).toBe(1)
    expect(countGroupFailures(audit, ["primary"])).toBe(0)
  })

  it("counts a cross-group failure on both sides (intentional)", () => {
    const audit: ContrastAudit = {
      ...baseAudit,
      failures: [failure("foreground", "background")],
      failureCount: 1,
    }
    expect(countGroupFailures(audit, ["foreground"])).toBe(1)
    expect(countGroupFailures(audit, ["background"])).toBe(1)
  })
})

describe("<TokenGroup />", () => {
  const unreadable: ContrastAudit = {
    ...baseAudit,
    failures: [failure("foreground", "background")],
    failureCount: 1,
  }

  function setup(overrides: Partial<React.ComponentProps<typeof TokenGroup>> = {}) {
    const props: React.ComponentProps<typeof TokenGroup> = {
      groupKey: "surfaceText",
      label: "Surface & text",
      tokens: ["background", "card"],
      open: true,
      onOpenChange: jest.fn(),
      changed: {},
      colors: defaultThemeColors("light"),
      audit: baseAudit,
      tokenLabel: (key) => key,
      onChange: jest.fn(),
      ...overrides,
    }
    render(<TokenGroup {...props} />)
    return props
  }

  it("shows its name, how many colours it has, and a row for each", () => {
    setup()
    expect(screen.getByText("Surface & text")).toBeInTheDocument()
    expect(screen.getByText("2")).toBeInTheDocument()
    // The stylesheet writes it as `oklch()`, which a row has no room for.
    expect(screen.getByTestId("color-token-background-hex")).toHaveValue("#fcfcfb")
    expect(screen.getByTestId("color-token-card-swatch")).toBeInTheDocument()
  })

  it("leaves opening and closing to its parent", () => {
    const { onOpenChange } = setup({ open: false })
    const trigger = screen.getByTestId("token-group-surfaceText-trigger")
    expect(trigger).toHaveAttribute("aria-expanded", "false")
    fireEvent.click(trigger)
    expect(onOpenChange).toHaveBeenCalledWith(true)
  })

  it("counts unreadable pairs on the group and marks their rows", () => {
    setup({ audit: unreadable })
    expect(screen.getByTestId("token-group-surfaceText-failures")).toBeInTheDocument()
    expect(screen.getByTestId("audit-chip-background")).toBeInTheDocument()
    expect(screen.queryByTestId("audit-chip-card")).not.toBeInTheDocument()
  })

  it("reports an edit under the colour's key", () => {
    const { onChange } = setup()
    fireEvent.change(screen.getByTestId("color-token-background-hex"), {
      target: { value: "#123456" },
    })
    expect(onChange).toHaveBeenCalledWith("background", "#123456")
  })

  it("offers to put back only the colours that were set by hand", () => {
    const { onChange } = setup({ changed: { card: "hsl(0 0% 99%)" } })
    expect(screen.getByTestId("color-token-card-hex")).toHaveValue("hsl(0 0% 99%)")
    expect(screen.queryByTestId("token-reset-background")).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId("token-reset-card"))
    expect(onChange).toHaveBeenCalledWith("card", undefined)
  })
})
