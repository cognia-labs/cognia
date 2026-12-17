import { render as rtlRender, screen } from "@testing-library/react"
import type { ReactElement } from "react"
import userEvent from "@testing-library/user-event"
import { FollowUpSuggestions } from "./follow-up-suggestions"
import { useUIStore } from "@/stores/ui/ui-store"
import { TooltipProvider } from "@/components/ui/tooltip"

jest.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))

function render(ui: ReactElement) {
  return rtlRender(ui, { wrapper: TooltipProvider })
}

describe("FollowUpSuggestions", () => {
  beforeEach(() => {
    useUIStore.setState({
      predictionSetupHintHidden: false,
      followUpPresentation: "list",
    })
  })

  it("hides the setup hint in every pane without hiding errors or predictions", async () => {
    const props = { suggestions: [], onAccept: jest.fn(), onDismiss: jest.fn() }
    const view = render(
      <>
        <FollowUpSuggestions {...props} status="unavailable" />
        <FollowUpSuggestions {...props} status="unavailable" />
      </>
    )
    await userEvent.setup().click(screen.getAllByRole("button", { name: "dontShowAgain" })[0])
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
    expect(props.onDismiss).not.toHaveBeenCalled()

    view.rerender(<FollowUpSuggestions {...props} status="error" onRetry={jest.fn()} />)
    expect(screen.getByRole("status")).toHaveTextContent("error")
    expect(screen.getByRole("button", { name: "retry" })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "dontShowAgain" })).not.toBeInTheDocument()

    view.rerender(<FollowUpSuggestions {...props} suggestions={["Continue"]} status="ready" />)
    expect(screen.getByText("Continue")).toBeVisible()
  })

  it("renders nothing without predictions", () => {
    const { container } = render(
      <FollowUpSuggestions suggestions={[]} onAccept={jest.fn()} onDismiss={jest.fn()} />
    )
    expect(container).toBeEmptyDOMElement()
  })

  it("accepts a selected prediction without invoking dismiss itself", async () => {
    const user = userEvent.setup()
    const onAccept = jest.fn()
    const onDismiss = jest.fn()
    render(
      <FollowUpSuggestions
        suggestions={["Tell me more", "Show an example"]}
        onAccept={onAccept}
        onDismiss={onDismiss}
      />
    )
    await user.click(screen.getByText("Show an example"))
    expect(onAccept).toHaveBeenCalledWith("Show an example")
    expect(onDismiss).not.toHaveBeenCalled()
    expect(screen.getByText("acceptHint")).toBeInTheDocument()
  })

  it("explains explicitly selected direct sending", () => {
    render(
      <FollowUpSuggestions
        suggestions={["Continue"]}
        onAccept={jest.fn()}
        onDismiss={jest.fn()}
        directSend
      />
    )
    expect(screen.getByText("sendHint")).toBeInTheDocument()
  })

  it("explains unavailable predictions and offers configuration plus retry", async () => {
    const onConfigure = jest.fn()
    const onRetry = jest.fn()
    render(
      <FollowUpSuggestions
        suggestions={[]}
        onAccept={jest.fn()}
        onDismiss={jest.fn()}
        status="unavailable"
        onConfigure={onConfigure}
        onRetry={onRetry}
      />
    )
    expect(screen.getByRole("status")).toHaveTextContent("unavailable")
    expect(screen.getByRole("status")).toHaveClass("grid-cols-[minmax(0,1fr)_auto]", "items-center")
    expect(screen.getByText("unavailable")).toHaveClass("truncate")
    expect(screen.getByText("unavailable")).toHaveAttribute("title", "unavailable")
    for (const name of ["configure", "retry", "dontShowAgain"]) {
      expect(screen.getByRole("button", { name })).toHaveTextContent(/^$/)
    }
    const user = userEvent.setup()
    await user.click(screen.getByRole("button", { name: "configure" }))
    await user.click(screen.getByRole("button", { name: "retry" }))
    expect(onConfigure).toHaveBeenCalledTimes(1)
    expect(onRetry).toHaveBeenCalledTimes(1)
  })

  it("keeps errors recoverable without offering configuration as their cause", () => {
    render(
      <FollowUpSuggestions
        suggestions={[]}
        onAccept={jest.fn()}
        onDismiss={jest.fn()}
        status="error"
        onConfigure={jest.fn()}
        onRetry={jest.fn()}
      />
    )
    expect(screen.getByRole("status")).toHaveTextContent("error")
    expect(screen.queryByRole("button", { name: "configure" })).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "retry" })).toBeInTheDocument()
  })

  it("dismisses using the labelled close button", async () => {
    const user = userEvent.setup()
    const onDismiss = jest.fn()
    render(
      <FollowUpSuggestions suggestions={["Continue"]} onAccept={jest.fn()} onDismiss={onDismiss} />
    )
    await user.click(screen.getByRole("button", { name: "dismiss" }))
    expect(onDismiss).toHaveBeenCalledTimes(1)
  })

  it("renders mobile M1 single foldable row and expands remaining suggestions on demand", async () => {
    const user = userEvent.setup()
    const onAccept = jest.fn()
    render(
      <FollowUpSuggestions
        compact
        suggestions={["First step", "Second step", "Third step"]}
        onAccept={onAccept}
        onDismiss={jest.fn()}
      />
    )
    expect(screen.getByTestId("follow-up-suggestions")).toHaveAttribute(
      "data-presentation",
      "mobile-m1"
    )
    expect(screen.getByText("First step")).toBeVisible()
    expect(screen.queryByText("Second step")).not.toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "expandMore" }))
    expect(screen.getByText("Second step")).toBeVisible()
    expect(screen.getByText("Third step")).toBeVisible()

    await user.click(screen.getByText("Third step"))
    expect(onAccept).toHaveBeenCalledWith("Third step")
  })

  it("supports ghost switcher and cards presentations", async () => {
    const user = userEvent.setup()
    const onSelectIndex = jest.fn()
    const onAccept = jest.fn()
    const view = render(
      <FollowUpSuggestions
        presentation="ghost"
        suggestions={["One", "Two"]}
        selectedIndex={1}
        onSelectIndex={onSelectIndex}
        onAccept={onAccept}
        onDismiss={jest.fn()}
      />
    )
    expect(screen.getByTestId("follow-up-suggestions")).toHaveAttribute(
      "data-presentation",
      "ghost"
    )
    await user.click(screen.getByRole("button", { name: "accept" }))
    expect(onAccept).toHaveBeenCalledWith("Two")

    await user.click(screen.getAllByRole("button", { name: "selectCandidate" })[0])
    expect(onSelectIndex).toHaveBeenCalledWith(0)

    view.rerender(
      <FollowUpSuggestions
        presentation="cards"
        suggestions={["One", "Two"]}
        onAccept={onAccept}
        onDismiss={jest.fn()}
      />
    )
    expect(screen.getByTestId("follow-up-suggestions")).toHaveAttribute(
      "data-presentation",
      "cards"
    )
    expect(screen.getByText("One")).toBeVisible()
    expect(screen.getByText("Two")).toBeVisible()
  })

  it("renders on-demand trigger when predictions are deferred during recovery", async () => {
    const user = userEvent.setup()
    const onRequestLoad = jest.fn()
    render(
      <FollowUpSuggestions
        suggestions={[]}
        deferred
        onRequestLoad={onRequestLoad}
        onAccept={jest.fn()}
        onDismiss={jest.fn()}
      />
    )
    await user.click(screen.getByRole("button", { name: "generateOnDemand" }))
    expect(onRequestLoad).toHaveBeenCalledTimes(1)
  })
})
