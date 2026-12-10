import { fireEvent, render, screen } from "@testing-library/react"
import { DEFAULT_PUBLIC_CHAT_SHARE_SCOPE } from "@/lib/share/chat-export"
import { PublicChatScopeFields } from "./public-chat-scope-fields"

describe("PublicChatScopeFields", () => {
  it("renders all public scope toggles unchecked by default and emits granular updates", () => {
    const onChange = jest.fn()
    render(<PublicChatScopeFields value={DEFAULT_PUBLIC_CHAT_SHARE_SCOPE} onChange={onChange} />)

    const switches = screen.getAllByRole("switch")
    expect(switches).toHaveLength(4)
    for (const sw of switches) {
      expect(sw).toHaveAttribute("aria-checked", "false")
    }

    fireEvent.click(screen.getByRole("switch", { name: "Reasoning and thinking blocks" }))
    expect(onChange).toHaveBeenCalledWith({
      ...DEFAULT_PUBLIC_CHAT_SHARE_SCOPE,
      includeReasoning: true,
    })

    fireEvent.click(screen.getByRole("switch", { name: "System prompt and working directory" }))
    expect(onChange).toHaveBeenCalledWith({
      ...DEFAULT_PUBLIC_CHAT_SHARE_SCOPE,
      includeSessionConfig: true,
    })
  })

  it("hides metadata switches when showMetadataOptions is false", () => {
    render(
      <PublicChatScopeFields
        value={DEFAULT_PUBLIC_CHAT_SHARE_SCOPE}
        onChange={jest.fn()}
        showMetadataOptions={false}
      />
    )
    expect(screen.getAllByRole("switch")).toHaveLength(2)
    expect(screen.queryByRole("switch", { name: /System prompt/i })).not.toBeInTheDocument()
  })
})
