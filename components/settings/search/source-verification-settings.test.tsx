import { render, screen, fireEvent } from "@testing-library/react"
import { TooltipProvider } from "@/components/ui/tooltip"

const setVerifMock = jest.fn()

let settings: {
  sourceVerificationSettings?: {
    enabled: boolean
    mode: "ask" | "auto" | "disabled"
    minimumCredibilityScore: number
    autoFilterLowCredibility: boolean
    showVerificationBadges: boolean
    trustedDomains: string[]
    blockedDomains: string[]
    enableCrossValidation: boolean
  }
} = {}

jest.mock("@/stores/settings", () => ({
  useSettingsStore: <T,>(
    selector: (s: {
      settings: typeof settings
      setSourceVerificationSettings: typeof setVerifMock
    }) => T
  ) =>
    selector({
      settings,
      setSourceVerificationSettings: setVerifMock,
    }),
}))

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

const mockLogInfo = jest.fn()
jest.mock("@cognia/logging", () => ({
  createLogger: () => ({
    info: (...args: unknown[]) => mockLogInfo(...args),
    error: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
    trace: jest.fn(),
    fatal: jest.fn(),
  }),
}))

jest.mock("@/components/ui/slider", () => ({
  Slider: ({
    value,
    onValueChange,
    onValueCommit,
  }: {
    value: number[]
    onValueChange: (v: number[]) => void
    onValueCommit?: (v: number[]) => void
  }) => (
    <input
      role="slider"
      type="number"
      aria-valuenow={value?.[0] ?? 0}
      value={value?.[0] ?? 0}
      onChange={(e) => onValueChange([Number(e.target.value)])}
      onPointerUp={(e) => onValueCommit?.([Number((e.target as HTMLInputElement).value)])}
    />
  ),
}))

jest.mock("@/components/ui/select", () => ({
  Select: ({
    children,
    value,
    onValueChange,
  }: {
    children: React.ReactNode
    value?: string
    onValueChange?: (v: string) => void
  }) => (
    <select
      data-testid="mode-select"
      value={value}
      onChange={(e) => onValueChange?.(e.target.value)}
    >
      {children}
    </select>
  ),
  SelectTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  SelectContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  SelectItem: ({ value, children }: { value: string; children: React.ReactNode }) => (
    <option value={value}>{children}</option>
  ),
  SelectValue: () => null,
}))

// Shared stubs: components/ui/__mocks__/{collapsible,scroll-area}.tsx
jest.mock("@/components/ui/collapsible")
jest.mock("@/components/ui/scroll-area")

import { SourceVerificationSettings } from "./source-verification-settings"

function renderUI() {
  return render(
    <TooltipProvider>
      <SourceVerificationSettings />
    </TooltipProvider>
  )
}

beforeEach(() => {
  setVerifMock.mockReset()
  mockLogInfo.mockReset()
  settings = {}
})

describe("SourceVerificationSettings", () => {
  it("renders title", () => {
    renderUI()
    expect(screen.getByText("title")).toBeInTheDocument()
  })

  it("toggles enabled via switch", () => {
    settings = {
      sourceVerificationSettings: {
        enabled: false,
        mode: "ask",
        minimumCredibilityScore: 0.3,
        autoFilterLowCredibility: false,
        showVerificationBadges: true,
        trustedDomains: [],
        blockedDomains: [],
        enableCrossValidation: true,
      },
    }
    renderUI()
    fireEvent.click(screen.getAllByRole("switch")[0])
    expect(setVerifMock).toHaveBeenCalledWith(expect.objectContaining({ enabled: true }))
  })

  it("adjusts minimum score via slider on release", () => {
    settings = {
      sourceVerificationSettings: {
        enabled: true,
        mode: "ask",
        minimumCredibilityScore: 0.3,
        autoFilterLowCredibility: false,
        showVerificationBadges: true,
        trustedDomains: [],
        blockedDomains: [],
        enableCrossValidation: true,
      },
    }
    renderUI()
    const slider = screen.getByRole("slider")
    fireEvent.change(slider, { target: { value: 70 } })
    expect(setVerifMock).not.toHaveBeenCalled()
    fireEvent.pointerUp(slider)
    expect(setVerifMock).toHaveBeenCalledWith(
      expect.objectContaining({ minimumCredibilityScore: 0.7 })
    )
  })

  it("rejects malformed domains via normalizeSearchDomain", () => {
    settings = {
      sourceVerificationSettings: {
        enabled: true,
        mode: "ask",
        minimumCredibilityScore: 0.3,
        autoFilterLowCredibility: false,
        showVerificationBadges: true,
        trustedDomains: [],
        blockedDomains: [],
        enableCrossValidation: true,
      },
    }
    renderUI()
    const input = screen.getByPlaceholderText("trustedDomainPlaceholder")
    fireEvent.change(input, { target: { value: "not a domain" } })
    fireEvent.keyDown(input, { key: "Enter" })
    expect(setVerifMock).not.toHaveBeenCalled()
    expect(screen.getByRole("alert")).toHaveTextContent("invalidDomain")
  })

  it("adds a trusted domain", () => {
    settings = {
      sourceVerificationSettings: {
        enabled: true,
        mode: "ask",
        minimumCredibilityScore: 0.3,
        autoFilterLowCredibility: false,
        showVerificationBadges: true,
        trustedDomains: [],
        blockedDomains: [],
        enableCrossValidation: true,
      },
    }
    renderUI()
    const input = screen.getByPlaceholderText("trustedDomainPlaceholder")
    fireEvent.change(input, { target: { value: "https://www.example.com" } })
    fireEvent.keyDown(input, { key: "Enter" })
    expect(setVerifMock).toHaveBeenCalledWith(
      expect.objectContaining({ trustedDomains: ["example.com"] })
    )
  })

  it("ignores duplicate trusted domain", () => {
    settings = {
      sourceVerificationSettings: {
        enabled: true,
        mode: "ask",
        minimumCredibilityScore: 0.3,
        autoFilterLowCredibility: false,
        showVerificationBadges: true,
        trustedDomains: ["example.com"],
        blockedDomains: [],
        enableCrossValidation: true,
      },
    }
    renderUI()
    const input = screen.getByPlaceholderText("trustedDomainPlaceholder")
    fireEvent.change(input, { target: { value: "example.com" } })
    fireEvent.keyDown(input, { key: "Enter" })
    expect(setVerifMock).not.toHaveBeenCalledWith(
      expect.objectContaining({
        trustedDomains: ["example.com", "example.com"],
      })
    )
  })

  it("adds a blocked domain", () => {
    settings = {
      sourceVerificationSettings: {
        enabled: true,
        mode: "ask",
        minimumCredibilityScore: 0.3,
        autoFilterLowCredibility: false,
        showVerificationBadges: true,
        trustedDomains: [],
        blockedDomains: [],
        enableCrossValidation: true,
      },
    }
    renderUI()
    const input = screen.getByPlaceholderText("blockedDomainPlaceholder")
    fireEvent.change(input, { target: { value: "bad.com" } })
    fireEvent.keyDown(input, { key: "Enter" })
    expect(setVerifMock).toHaveBeenCalledWith(
      expect.objectContaining({ blockedDomains: ["bad.com"] })
    )
  })

  it("logs trusted_domain_added with sanitized domain", () => {
    settings = {
      sourceVerificationSettings: {
        enabled: true,
        mode: "ask",
        minimumCredibilityScore: 0.3,
        autoFilterLowCredibility: false,
        showVerificationBadges: true,
        trustedDomains: [],
        blockedDomains: [],
        enableCrossValidation: true,
      },
    }
    renderUI()
    const input = screen.getByPlaceholderText("trustedDomainPlaceholder")
    fireEvent.change(input, { target: { value: "https://www.example.com" } })
    fireEvent.keyDown(input, { key: "Enter" })
    expect(mockLogInfo).toHaveBeenCalledWith("trusted_domain_added", { domain: "example.com" })
  })

  it("shows the auto-filter warning in auto mode with filtering on", () => {
    settings = {
      sourceVerificationSettings: {
        enabled: true,
        mode: "auto",
        minimumCredibilityScore: 0.5,
        autoFilterLowCredibility: true,
        showVerificationBadges: true,
        trustedDomains: [],
        blockedDomains: [],
        enableCrossValidation: true,
      },
    }
    renderUI()
    expect(screen.getByText("autoFilterWarning")).toBeInTheDocument()
  })

  it("toggles auto-filter and show-badges switches", () => {
    settings = {
      sourceVerificationSettings: {
        enabled: true,
        mode: "ask",
        minimumCredibilityScore: 0.3,
        autoFilterLowCredibility: false,
        showVerificationBadges: false,
        trustedDomains: [],
        blockedDomains: [],
        enableCrossValidation: false,
      },
    }
    renderUI()
    const switches = screen.getAllByRole("switch")
    // [0] = master enabled, [1] = auto-filter, [2] = badges
    fireEvent.click(switches[1])
    expect(setVerifMock).toHaveBeenCalledWith(
      expect.objectContaining({ autoFilterLowCredibility: true })
    )
    fireEvent.click(switches[2])
    expect(setVerifMock).toHaveBeenCalledWith(
      expect.objectContaining({ showVerificationBadges: true })
    )
  })

  it("removes trusted and blocked domains", () => {
    settings = {
      sourceVerificationSettings: {
        enabled: true,
        mode: "ask",
        minimumCredibilityScore: 0.3,
        autoFilterLowCredibility: false,
        showVerificationBadges: true,
        trustedDomains: ["t.com"],
        blockedDomains: ["b.com"],
        enableCrossValidation: true,
      },
    }
    renderUI()
    const removeButtons = screen.getAllByLabelText("removeDomain")
    fireEvent.click(removeButtons[0])
    expect(setVerifMock).toHaveBeenCalledWith(expect.objectContaining({ trustedDomains: [] }))
    fireEvent.click(removeButtons[1])
    expect(setVerifMock).toHaveBeenCalledWith(expect.objectContaining({ blockedDomains: [] }))
  })

  it("logs verification_enabled_changed when toggled", () => {
    settings = {
      sourceVerificationSettings: {
        enabled: false,
        mode: "ask",
        minimumCredibilityScore: 0.3,
        autoFilterLowCredibility: false,
        showVerificationBadges: true,
        trustedDomains: [],
        blockedDomains: [],
        enableCrossValidation: true,
      },
    }
    renderUI()
    fireEvent.click(screen.getAllByRole("switch")[0])
    expect(mockLogInfo).toHaveBeenCalledWith("verification_enabled_changed", { enabled: true })
  })
})
