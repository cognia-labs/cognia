import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import { ChatPayloadEditor } from "./chat-payload-editor"
import { EMPTY_CHAT_LIKE_DRAFT } from "./types"
jest.mock("@/hooks/agent/use-preset-catalog", () => ({
  useStoredModeChoices: () => [{ id: "plugin:work", name: "Work", source: "plugin" }],
}))

jest.mock("@/components/shared/model-field", () => ({
  ModelField: (props: {
    label: string
    model?: string
    emptyLabel: string
    onChange: (choice: { providerId: string; modelId: string } | null) => void
  }) => (
    <>
      <button onClick={() => props.onChange({ providerId: "openai", modelId: "gpt-5" })}>
        {props.model ?? props.emptyLabel}
      </button>
      <button onClick={() => props.onChange(null)}>clear model</button>
    </>
  ),
}))

describe("ChatPayloadEditor", () => {
  it("stores the model with its provider, and clears both", async () => {
    const user = userEvent.setup()
    const onDraftChange = jest.fn()
    render(
      <ChatPayloadEditor
        taskType="chat"
        draft={{ ...EMPTY_CHAT_LIKE_DRAFT }}
        onDraftChange={onDraftChange}
        charactersForTesting={[]}
        skillsForTesting={[]}
        teamsForTesting={[]}
      />
    )
    await user.click(screen.getByRole("button", { name: "Same as the agent" }))
    expect(onDraftChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ model: "gpt-5", provider: "openai" })
    )
    await user.click(screen.getByRole("button", { name: "clear model" }))
    expect(onDraftChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ model: undefined, provider: undefined })
    )
  })

  it("saves the enabled host's plugin mode id", async () => {
    const user = userEvent.setup()
    const onDraftChange = jest.fn()
    render(
      <ChatPayloadEditor
        taskType="chat"
        draft={{ ...EMPTY_CHAT_LIKE_DRAFT }}
        onDraftChange={onDraftChange}
        charactersForTesting={[]}
        skillsForTesting={[]}
        teamsForTesting={[]}
      />
    )
    await user.click(screen.getByTestId("chat-payload-editor-mode-select"))
    await user.click(await screen.findByRole("option", { name: /Work/ }))
    expect(onDraftChange).toHaveBeenCalledWith(
      expect.objectContaining({ agentModeId: "plugin:work" })
    )
  })
  it("renders the default chat editor without an unstable store snapshot loop", () => {
    render(
      <ChatPayloadEditor
        taskType="chat"
        draft={{ ...EMPTY_CHAT_LIKE_DRAFT }}
        onDraftChange={jest.fn()}
        charactersForTesting={[]}
        skillsForTesting={[]}
        teamsForTesting={[]}
      />
    )

    expect(screen.getByTestId("chat-payload-editor")).toBeInTheDocument()
    expect(screen.getByTestId("chat-payload-editor-prompt-input")).toBeInTheDocument()
    expect(screen.getByTestId("chat-payload-editor-session-title-input")).toHaveAttribute(
      "placeholder",
      'Defaults to "Task Name (scheduled)"'
    )
  })

  it("says the permission mode and denied tools can only narrow the agent", () => {
    render(
      <ChatPayloadEditor
        taskType="agent"
        draft={{ ...EMPTY_CHAT_LIKE_DRAFT, disallowedTools: ["Bash"] }}
        onDraftChange={jest.fn()}
        charactersForTesting={[]}
        skillsForTesting={[]}
        teamsForTesting={[]}
      />
    )

    expect(
      screen.getByText(
        "A cap for this run: it can lower the agent's permission mode, never raise it."
      )
    ).toBeInTheDocument()
    expect(
      screen.getByText(
        "Added to the agent's own disallowed tools. It never re-allows a tool the agent, a tool filter or Restricted Mode already blocks."
      )
    ).toBeInTheDocument()
  })

  it("offers the unattended permission profile, open when the task already narrows it", () => {
    render(
      <ChatPayloadEditor
        taskType="chat"
        draft={{ ...EMPTY_CHAT_LIKE_DRAFT, permissionProfile: { secrets: "deny" } }}
        onDraftChange={jest.fn()}
        charactersForTesting={[]}
        skillsForTesting={[]}
        teamsForTesting={[]}
      />
    )
    expect(screen.getByTestId("chat-payload-editor-permission-profile-toggle")).toHaveTextContent(
      "When nobody is watching"
    )
    expect(screen.getByTestId("chat-payload-editor-permission-profile-secrets")).toHaveTextContent(
      "Never"
    )
  })
})
