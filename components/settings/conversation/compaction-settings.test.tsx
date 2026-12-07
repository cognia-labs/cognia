import { act, render, screen, fireEvent, cleanup } from "@testing-library/react"
import "@testing-library/jest-dom"
import { CompactionSettings } from "./compaction-settings"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

let mockSettings: Record<string, unknown> | null
const mockSave = jest.fn()
jest.mock("@/stores/settings", () => ({
  useSettingsStore: (selector: (s: unknown) => unknown) =>
    selector({ settings: mockSettings, save: mockSave }),
}))

// Mock the Radix Select as a native <select> so onValueChange is testable. The
// aria-label rides on SelectTrigger; options come from SelectItem descendants.
jest.mock("@/components/ui/select", () => {
  const React = jest.requireActual("react")
  const collect = (nodes: unknown, items: unknown[], label: { current?: string }) => {
    React.Children.forEach(
      nodes,
      (child: { type?: { __isItem?: boolean }; props?: Record<string, unknown> }) => {
        if (!child || typeof child !== "object" || !child.props) return
        if (child.props["aria-label"]) label.current = child.props["aria-label"] as string
        if (child.type?.__isItem) items.push(child)
        else if (child.props.children) collect(child.props.children, items, label)
      }
    )
  }
  const Select = ({ value, onValueChange, disabled, children }: Record<string, unknown>) => {
    const items: { props: { value: string; children: unknown } }[] = []
    const label: { current?: string } = {}
    collect(children, items as unknown[], label)
    return React.createElement(
      "select",
      {
        "aria-label": label.current,
        value,
        disabled,
        onChange: (e: { target: { value: string } }) =>
          (onValueChange as (v: string) => void)(e.target.value),
      },
      items.map((it) =>
        React.createElement(
          "option",
          { key: it.props.value, value: it.props.value },
          it.props.children
        )
      )
    )
  }
  const SelectTrigger = () => null
  const SelectValue = () => null
  const SelectContent = ({ children }: { children: unknown }) => children
  const SelectItem = (props: unknown) => props
  ;(SelectItem as { __isItem?: boolean }).__isItem = true
  return { Select, SelectTrigger, SelectValue, SelectContent, SelectItem }
})

beforeEach(() => {
  mockSave.mockClear()
  mockSettings = { defaultProvider: "openai" }
})

afterEach(() => cleanup())

describe("CompactionSettings", () => {
  it("defaults to enabled and shows the core controls", () => {
    render(<CompactionSettings />)
    expect(screen.getByLabelText("enabled.label")).toBeChecked()
    expect(screen.getByLabelText("threshold.label")).toBeInTheDocument()
    expect(screen.getByLabelText("keepRecent.label")).toBeInTheDocument()
    expect(screen.getByLabelText("focus.label")).toBeInTheDocument()
    expect(screen.getByLabelText("algorithm.label")).toBeInTheDocument()
    expect(screen.getByLabelText("notify.label")).toBeInTheDocument()
  })

  it("toggling auto-compaction off persists enabled:false and hides the controls", () => {
    render(<CompactionSettings />)
    fireEvent.click(screen.getByLabelText("enabled.label"))
    expect(mockSave).toHaveBeenCalledWith({ compaction: { enabled: false } })
  })

  it("hides the threshold/focus controls when compaction is disabled", () => {
    mockSettings = { compaction: { enabled: false } }
    render(<CompactionSettings />)
    expect(screen.queryByLabelText("threshold.label")).not.toBeInTheDocument()
    expect(screen.queryByLabelText("focus.label")).not.toBeInTheDocument()
  })

  it("persists a changed trigger threshold once, on blur, not per keystroke", () => {
    render(<CompactionSettings />)
    const field = screen.getByLabelText("threshold.label")
    // "7" is in range too — typing "70" used to save 7 and then 70, each a
    // queued host update on a paired phone.
    fireEvent.change(field, { target: { value: "7" } })
    fireEvent.change(field, { target: { value: "70" } })
    expect(mockSave).not.toHaveBeenCalled()
    fireEvent.blur(field)
    expect(mockSave).toHaveBeenCalledTimes(1)
    expect(mockSave).toHaveBeenCalledWith({ compaction: { tokenThreshold: 70 } })
  })

  it("clamps an out-of-range threshold on commit", () => {
    render(<CompactionSettings />)
    const field = screen.getByLabelText("threshold.label")
    fireEvent.change(field, { target: { value: "5" } })
    expect(mockSave).not.toHaveBeenCalled()
    fireEvent.keyDown(field, { key: "Enter" })
    expect(mockSave).toHaveBeenCalledWith({ compaction: { tokenThreshold: 10 } })
  })

  it("persists a changed keep-recent count", () => {
    render(<CompactionSettings />)
    const field = screen.getByLabelText("keepRecent.label")
    fireEvent.change(field, { target: { value: "12" } })
    fireEvent.blur(field)
    expect(mockSave).toHaveBeenCalledWith({ compaction: { preserveRecentMessages: 12 } })
  })

  it("persists the compact-instructions focus once, on blur, not per keystroke", async () => {
    render(<CompactionSettings />)
    const field = screen.getByLabelText("focus.label")
    fireEvent.change(field, { target: { value: "the API" } })
    fireEvent.change(field, { target: { value: "the API changes" } })
    expect(mockSave).not.toHaveBeenCalled()
    await act(async () => {
      fireEvent.blur(field)
    })
    expect(mockSave).toHaveBeenCalledTimes(1)
    expect(mockSave).toHaveBeenCalledWith({ compaction: { focus: "the API changes" } })
  })

  it("persists the enableUndo and notification toggles", () => {
    render(<CompactionSettings />)
    fireEvent.click(screen.getByLabelText("enableUndo.label"))
    expect(mockSave).toHaveBeenCalledWith(
      expect.objectContaining({ compaction: expect.objectContaining({ enableUndo: false }) })
    )
    fireEvent.click(screen.getByLabelText("notify.label"))
    expect(mockSave).toHaveBeenCalledWith(
      expect.objectContaining({
        compaction: expect.objectContaining({ showCompressionNotification: false }),
      })
    )
  })

  it("shows the message-count input only under the message-count trigger", () => {
    render(<CompactionSettings />)
    expect(screen.queryByLabelText("messageCount.label")).not.toBeInTheDocument()
    cleanup()
    mockSettings = { defaultProvider: "openai", compaction: { trigger: "message-count" } }
    render(<CompactionSettings />)
    expect(screen.getByLabelText("messageCount.label")).toBeInTheDocument()
    // Claude Code still reads the threshold whatever the loop's trigger.
    expect(screen.getByLabelText("threshold.label")).toBeInTheDocument()
  })

  it("persists the retained, tool-result cap and message-count number rows", () => {
    mockSettings = { defaultProvider: "openai", compaction: { trigger: "message-count" } }
    render(<CompactionSettings />)
    fireEvent.change(screen.getByLabelText("retained.label"), { target: { value: "30" } })
    fireEvent.blur(screen.getByLabelText("retained.label"))
    expect(mockSave).toHaveBeenCalledWith(
      expect.objectContaining({ compaction: expect.objectContaining({ retainedThreshold: 30 }) })
    )
    fireEvent.change(screen.getByLabelText("toolResultCap.label"), { target: { value: "800" } })
    fireEvent.blur(screen.getByLabelText("toolResultCap.label"))
    expect(mockSave).toHaveBeenCalledWith(
      expect.objectContaining({ compaction: expect.objectContaining({ maxToolResultTokens: 800 }) })
    )
    fireEvent.change(screen.getByLabelText("messageCount.label"), { target: { value: "40" } })
    fireEvent.blur(screen.getByLabelText("messageCount.label"))
    expect(mockSave).toHaveBeenCalledWith(
      expect.objectContaining({
        compaction: expect.objectContaining({ messageCountThreshold: 40 }),
      })
    )
  })

  it("keeps tool-result clipping disabled when zero is entered", () => {
    mockSettings = { defaultProvider: "openai", compaction: { maxToolResultTokens: 800 } }
    render(<CompactionSettings />)
    const input = screen.getByLabelText("toolResultCap.label")
    expect(input).toHaveAttribute("min", "0")
    fireEvent.change(input, { target: { value: "0" } })
    fireEvent.blur(input)
    expect(mockSave).toHaveBeenCalledWith(
      expect.objectContaining({ compaction: expect.objectContaining({ maxToolResultTokens: 0 }) })
    )
  })

  it("persists the preserve-tool / preserve-system / AI-summarisation toggles", () => {
    render(<CompactionSettings />)
    fireEvent.click(screen.getByLabelText("preserveToolMeta.label"))
    expect(mockSave).toHaveBeenCalledWith(
      expect.objectContaining({
        compaction: expect.objectContaining({ preserveToolCallMetadata: false }),
      })
    )
    fireEvent.click(screen.getByLabelText("preserveSystem.label"))
    expect(mockSave).toHaveBeenCalledWith(
      expect.objectContaining({
        compaction: expect.objectContaining({ preserveSystemMessages: false }),
      })
    )
    fireEvent.click(screen.getByLabelText("useAISummarization.label"))
    expect(mockSave).toHaveBeenCalledWith(
      expect.objectContaining({
        compaction: expect.objectContaining({ useAISummarization: false }),
      })
    )
  })

  it("offers the loop's two methods and persists method and trigger selections", () => {
    render(<CompactionSettings />)
    const method = screen.getByLabelText("algorithm.label")
    expect(Array.from(method.querySelectorAll("option")).map((o) => o.value)).toEqual([
      "hybrid",
      "sliding-window",
    ])
    fireEvent.change(method, { target: { value: "sliding-window" } })
    expect(mockSave).toHaveBeenCalledWith(
      expect.objectContaining({
        compaction: expect.objectContaining({ strategy: "sliding-window" }),
      })
    )
    fireEvent.change(screen.getByLabelText("trigger.label"), { target: { value: "message-count" } })
    expect(mockSave).toHaveBeenCalledWith(
      expect.objectContaining({ compaction: expect.objectContaining({ trigger: "message-count" }) })
    )
  })

  describe("who reads what (ADR-0268 P3)", () => {
    it("says which engines read the card, whatever the default provider", () => {
      mockSettings = { defaultProvider: "anthropic" }
      render(<CompactionSettings />)
      expect(screen.getByTestId("compaction-engines-note")).toHaveTextContent("engines.description")
      // Nothing is disabled by the provider any more: each row says who reads it.
      expect(screen.getByLabelText("threshold.label")).not.toBeDisabled()
      expect(screen.getByLabelText("algorithm.label")).not.toBeDisabled()
    })

    it("keeps the rows Claude Code reads above the loop-only group", () => {
      render(<CompactionSettings />)
      const loop = screen.getByTestId("compaction-loop-section")
      for (const shared of [
        "threshold.label",
        "toolResultCap.label",
        "notify.label",
        "focus.label",
      ]) {
        expect(loop).not.toContainElement(screen.getByLabelText(shared))
      }
      for (const loopOnly of [
        "algorithm.label",
        "trigger.label",
        "keepRecent.label",
        "retained.label",
        "preserveToolMeta.label",
        "preserveSystem.label",
        "useAISummarization.label",
        "enableUndo.label",
      ]) {
        expect(loop).toContainElement(screen.getByLabelText(loopOnly))
      }
    })
  })
})
