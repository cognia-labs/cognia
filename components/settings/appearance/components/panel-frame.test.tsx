import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { PanelFrame, PanelFrameProvider } from "./panel-frame"

let mockDensity = "full"
jest.mock("@/components/settings/common/settings-master-detail", () => ({
  useSettingsPaneDensity: () => mockDensity,
}))

beforeEach(() => {
  mockDensity = "full"
})

it("names the panel next to its actions and scrolls under them", () => {
  render(
    <PanelFrame title="Style" actions={<button>Act</button>}>
      body
    </PanelFrame>
  )
  expect(screen.getByTestId("appearance-panel-title")).toHaveTextContent("Style")
  expect(screen.getByRole("button", { name: "Act" })).toBeInTheDocument()
  expect(screen.getByTestId("appearance-panel-body")).toHaveClass("overflow-y-auto")
})

it("leaves the scrolling to columns that do it themselves", () => {
  render(
    <PanelFrame title="Components" columns>
      body
    </PanelFrame>
  )
  expect(screen.getByTestId("appearance-panel-body")).toHaveClass("min-h-0", "flex-1")
  expect(screen.getByTestId("appearance-panel-body")).not.toHaveClass("overflow-y-auto")
})

it("has a way back when it is a sub-page", async () => {
  const onSelect = jest.fn()
  render(
    <PanelFrame title="New" back={{ label: "Back", onSelect }}>
      body
    </PanelFrame>
  )
  await userEvent.click(screen.getByRole("button", { name: "Back" }))
  expect(onSelect).toHaveBeenCalled()
})

describe("in a narrow pane", () => {
  const slot = document.createElement("div")
  const frame = (back?: { label: string; onSelect: () => void }) => (
    <PanelFrameProvider value={{ flow: true, narrowActions: slot }}>
      <PanelFrame title="Style" actions={<button>Act</button>} back={back}>
        body
      </PanelFrame>
    </PanelFrameProvider>
  )
  beforeEach(() => {
    mockDensity = "sheet"
  })

  it("puts the actions in the drawer row, which already names the panel", () => {
    render(frame())
    expect(slot).toHaveTextContent("Act")
    expect(screen.queryByTestId("appearance-panel-title")).not.toBeInTheDocument()
    expect(screen.getByRole("heading", { name: "Style" })).toHaveClass("sr-only")
  })

  it("keeps its own header on a sub-page", () => {
    render(frame({ label: "Back", onSelect: () => {} }))
    expect(screen.getByTestId("appearance-panel-title")).toHaveTextContent("Style")
    expect(slot).not.toHaveTextContent("Act")
  })

  it("does not scroll inside a page that scrolls as a whole", () => {
    render(frame())
    expect(screen.getByTestId("appearance-panel-body")).not.toHaveClass("overflow-y-auto")
  })
})
