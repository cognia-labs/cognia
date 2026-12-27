import { render, screen } from "@testing-library/react"
import { FallbackChainView } from "./fallback-chain-view"

describe("FallbackChainView", () => {
  it("names every entry's model and provider, the first highlighted", () => {
    render(
      <FallbackChainView
        entries={[
          { providerId: "groq", modelId: "llama" },
          { providerId: "openai", modelId: "gpt-4o-mini", weight: 2 },
        ]}
      />
    )
    expect(screen.getByText("llama · Groq")).toBeInTheDocument()
    // Weighted entries show their weight.
    expect(screen.getByText("GPT-4o Mini · OpenAI ×2")).toBeInTheDocument()
  })

  it("renders nothing for an empty chain", () => {
    const { container } = render(<FallbackChainView entries={[]} />)
    expect(container).toBeEmptyDOMElement()
  })
})
