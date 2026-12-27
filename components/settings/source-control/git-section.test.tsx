import { act, fireEvent, render, screen } from "@testing-library/react"
import { GitSection } from "./git-section"
import { useSettingsStore } from "@/stores/settings"

jest.mock("@/components/shared/model-field", () => ({
  ModelField: (props: {
    testId?: string
    provider?: string
    model?: string
    emptyLabel: string
    onChange: (choice: { providerId: string; modelId: string } | null) => void
  }) => (
    <div data-testid={props.testId}>
      {props.model ? `${props.provider}/${props.model}` : props.emptyLabel}
      <button onClick={() => props.onChange({ providerId: "deepseek", modelId: "deepseek-chat" })}>
        pick a model
      </button>
      <button onClick={() => props.onChange(null)}>clear the model</button>
    </div>
  ),
}))

function setSettings(commitMessageAI: unknown) {
  act(() => {
    useSettingsStore.setState({ settings: { gitSettings: { commitMessageAI } } as never })
  })
}

function setPanel(panel: Record<string, unknown>) {
  act(() => {
    useSettingsStore.setState({
      settings: {
        gitSettings: { commitMessageAI: { enabled: false, conventionalCommits: true }, panel },
      } as never,
    })
  })
}

const save = jest.fn().mockResolvedValue(undefined)

beforeEach(() => {
  jest.clearAllMocks()
  act(() => {
    useSettingsStore.setState({ save } as never)
  })
  setSettings({ enabled: false, conventionalCommits: true })
})

describe("GitSection", () => {
  it("renders the AI commit toggle off with sub-options hidden", () => {
    render(<GitSection />)
    expect(screen.getByLabelText(/AI commit messages/i)).toBeInTheDocument()
    // Conventional + custom instructions hidden while disabled.
    expect(screen.queryByLabelText(/Conventional Commits/i)).not.toBeInTheDocument()
    expect(screen.queryByLabelText(/Custom instructions/i)).not.toBeInTheDocument()
  })

  it("enables AI commit messages on toggle", () => {
    render(<GitSection />)
    fireEvent.click(screen.getByLabelText(/AI commit messages/i))
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        gitSettings: expect.objectContaining({
          commitMessageAI: expect.objectContaining({ enabled: true }),
        }),
      })
    )
  })

  it("reveals conventional + custom instructions when enabled", () => {
    setSettings({ enabled: true, conventionalCommits: true })
    render(<GitSection />)
    expect(screen.getByLabelText(/Conventional Commits/i)).toBeInTheDocument()
    expect(screen.getByLabelText(/Custom instructions/i)).toBeInTheDocument()
  })

  it("saves custom instructions", () => {
    setSettings({ enabled: true, conventionalCommits: true })
    render(<GitSection />)
    fireEvent.change(screen.getByLabelText(/Custom instructions/i), {
      target: { value: "use past tense" },
    })
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        gitSettings: expect.objectContaining({
          commitMessageAI: expect.objectContaining({ customInstructions: "use past tense" }),
        }),
      })
    )
  })

  it("defaults the generator to the selected agent and explains what that means", () => {
    setSettings({ enabled: true, conventionalCommits: true })
    render(<GitSection />)
    expect(screen.getByTestId("git-ai-source")).toHaveTextContent("Selected agent")
    expect(screen.getByText(/read the repository in read-only plan mode/i)).toBeInTheDocument()
  })

  it("describes the utility-model source when it is chosen", () => {
    setSettings({ enabled: true, conventionalCommits: true, source: "model" })
    render(<GitSection />)
    expect(screen.getByTestId("git-ai-source")).toHaveTextContent("Utility model")
    expect(screen.getByText(/whichever agent is selected/i)).toBeInTheDocument()
  })

  it("renders the review + explain AI toggles", () => {
    render(<GitSection />)
    expect(screen.getByLabelText(/AI code review/i)).toBeInTheDocument()
    expect(screen.getByLabelText(/AI change explanation/i)).toBeInTheDocument()
  })

  it("enables AI code review on toggle", () => {
    render(<GitSection />)
    fireEvent.click(screen.getByLabelText(/AI code review/i))
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        gitSettings: expect.objectContaining({
          reviewAI: expect.objectContaining({ enabled: true }),
        }),
      })
    )
  })

  it("enables AI change explanation on toggle", () => {
    render(<GitSection />)
    fireEvent.click(screen.getByLabelText(/AI change explanation/i))
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        gitSettings: expect.objectContaining({
          explainAI: expect.objectContaining({ enabled: true }),
        }),
      })
    )
  })

  it("saves a feature's model together with its provider, and clears both", () => {
    act(() => {
      useSettingsStore.setState({
        settings: {
          gitSettings: {
            commitMessageAI: {
              enabled: true,
              conventionalCommits: true,
              providerOverride: "openai",
              model: "gpt-5",
            },
            reviewAI: { enabled: true },
          },
        } as never,
      })
    })
    render(<GitSection />)
    expect(screen.getByTestId("git-ai-model")).toHaveTextContent("openai/gpt-5")
    const pair = { providerOverride: "deepseek", model: "deepseek-chat" }
    const [pickForCommit, pickForReview] = screen.getAllByRole("button", { name: "pick a model" })
    fireEvent.click(pickForCommit)
    expect(save).toHaveBeenLastCalledWith({
      gitSettings: expect.objectContaining({ commitMessageAI: expect.objectContaining(pair) }),
    })
    fireEvent.click(pickForReview)
    expect(save).toHaveBeenLastCalledWith({
      gitSettings: expect.objectContaining({ reviewAI: { enabled: true, ...pair } }),
    })
    fireEvent.click(screen.getAllByRole("button", { name: "clear the model" })[0])
    expect(save).toHaveBeenLastCalledWith({
      gitSettings: expect.objectContaining({
        commitMessageAI: expect.objectContaining({ providerOverride: undefined, model: undefined }),
      }),
    })
  })

  it("reveals the review model when enabled", () => {
    act(() => {
      useSettingsStore.setState({
        settings: {
          gitSettings: {
            commitMessageAI: { enabled: false, conventionalCommits: true },
            reviewAI: { enabled: true },
          },
        } as never,
      })
    })
    render(<GitSection />)
    expect(screen.getByTestId("git-ai-review-model")).toHaveTextContent("Use conversation default")
  })

  it("renders the Panel & workflow card with its guardrail toggles", () => {
    render(<GitSection />)
    expect(screen.getByLabelText(/Confirm before discarding/i)).toBeInTheDocument()
    expect(screen.getByLabelText(/Confirm before force push/i)).toBeInTheDocument()
  })

  it("saves a guardrail toggle to the panel prefs", () => {
    render(<GitSection />)
    // Default is on → toggling turns it off, persisted under gitSettings.panel.
    fireEvent.click(screen.getByLabelText(/Confirm before discarding/i))
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        gitSettings: expect.objectContaining({
          panel: expect.objectContaining({ confirmDiscard: false }),
        }),
      })
    )
  })

  it("saves the diff folding and wrapping prefs", () => {
    render(<GitSection />)
    fireEvent.click(screen.getByLabelText(/^Collapse unchanged regions/i))
    expect(save).toHaveBeenLastCalledWith(
      expect.objectContaining({
        gitSettings: expect.objectContaining({
          panel: expect.objectContaining({ collapseUnchanged: false }),
        }),
      })
    )
    fireEvent.click(screen.getByLabelText(/^Wrap long lines in diffs/i))
    expect(save).toHaveBeenLastCalledWith(
      expect.objectContaining({
        gitSettings: expect.objectContaining({
          panel: expect.objectContaining({ diffWordWrap: true }),
        }),
      })
    )
  })

  it("shows the interval input only when auto-fetch is enabled", () => {
    const { rerender } = render(<GitSection />)
    expect(screen.queryByTestId("git-auto-fetch-interval")).not.toBeInTheDocument()
    setPanel({ autoFetch: true })
    rerender(<GitSection />)
    expect(screen.getByTestId("git-auto-fetch-interval")).toBeInTheDocument()
  })
})
