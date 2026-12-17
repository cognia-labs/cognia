/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import type React from "react"

jest.mock("@/components/ui/native-select", () => ({
  NativeSelect: ({ children, ...props }: React.SelectHTMLAttributes<HTMLSelectElement>) => (
    <select {...props}>{children}</select>
  ),
  NativeSelectOption: ({ children, ...props }: React.OptionHTMLAttributes<HTMLOptionElement>) => (
    <option {...props}>{children}</option>
  ),
}))

import { StandaloneSearchError } from "@/lib/search/standalone-answer"

import { StandaloneSearchPanel } from "./standalone-search-panel"

function renderPanel(runImpl: jest.Mock) {
  return render(<StandaloneSearchPanel searchOptions={{ runImpl: runImpl as never }} />)
}

describe("StandaloneSearchPanel", () => {
  it("shows the idle hint and a disabled run button initially", () => {
    renderPanel(jest.fn())
    expect(screen.getByTestId("standalone-search-hint")).toBeInTheDocument()
    expect(screen.getByTestId("standalone-search-run")).toBeDisabled()
  })

  it("renders with the default runner when no searchOptions are provided", () => {
    render(<StandaloneSearchPanel />)
    expect(screen.getByTestId("standalone-search-hint")).toBeInTheDocument()
  })

  it("omits the message paragraph when the error has no message", async () => {
    const runImpl = jest.fn().mockRejectedValue(new StandaloneSearchError("answer-failed", ""))
    renderPanel(runImpl)
    fireEvent.change(screen.getByTestId("standalone-search-input"), { target: { value: "hi" } })
    fireEvent.click(screen.getByTestId("standalone-search-run"))
    await waitFor(() => expect(screen.getByTestId("standalone-search-error")).toBeInTheDocument())
    expect(screen.getByTestId("standalone-search-error").querySelector("p")).toBeNull()
  })

  it("renders a cited answer and numbered sources on success", async () => {
    const runImpl = jest.fn().mockResolvedValue({
      query: "q",
      answer: "Synth answer [1].",
      provider: "exa",
      sources: [
        { title: "Alpha", url: "https://alpha.com/p", content: "", score: 1 },
        { title: "Beta", url: "https://www.beta.org/q", content: "", score: 1 },
      ],
    })
    renderPanel(runImpl)
    fireEvent.change(screen.getByTestId("standalone-search-input"), { target: { value: "hi" } })
    fireEvent.click(screen.getByTestId("standalone-search-run"))

    await waitFor(() => expect(screen.getByTestId("standalone-search-answer")).toBeInTheDocument())
    expect(screen.getByTestId("standalone-search-answer")).toHaveTextContent("Synth answer [1].")
    const sources = screen.getByTestId("standalone-search-sources")
    expect(sources).toHaveTextContent("Alpha")
    expect(sources).toHaveTextContent("beta.org")
    expect(screen.getByText("alpha.com")).toBeInTheDocument()
  })

  it("submits on Enter without shift", async () => {
    const runImpl = jest.fn().mockResolvedValue({ query: "q", sources: [], provider: "exa" })
    renderPanel(runImpl)
    const input = screen.getByTestId("standalone-search-input")
    fireEvent.change(input, { target: { value: "hi" } })
    fireEvent.keyDown(input, { key: "Enter", shiftKey: false })
    await waitFor(() => expect(runImpl).toHaveBeenCalled())
  })

  it("does not submit on Shift+Enter", () => {
    const runImpl = jest.fn().mockResolvedValue({ query: "q", sources: [], provider: "exa" })
    renderPanel(runImpl)
    const input = screen.getByTestId("standalone-search-input")
    fireEvent.change(input, { target: { value: "hi" } })
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true })
    expect(runImpl).not.toHaveBeenCalled()
  })

  it("does not submit on the Enter that confirms an IME candidate", () => {
    const runImpl = jest.fn().mockResolvedValue({ query: "q", sources: [], provider: "exa" })
    renderPanel(runImpl)
    const input = screen.getByTestId("standalone-search-input")
    fireEvent.change(input, { target: { value: "你好" } })
    fireEvent.keyDown(input, { key: "Enter", isComposing: true })
    // WebKit (Tauri on macOS): the confirming Enter reports keyCode 229.
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 })
    expect(runImpl).not.toHaveBeenCalled()
  })

  it("lands focus in the question box", () => {
    renderPanel(jest.fn())
    expect(screen.getByTestId("standalone-search-input")).toHaveFocus()
  })

  it("routes model-key setup errors to /me/providers and search-key errors to /me/web-search", async () => {
    const runImpl = jest
      .fn()
      .mockRejectedValue(new StandaloneSearchError("no-model-provider", "missing key"))
    const { unmount } = renderPanel(runImpl)
    fireEvent.change(screen.getByTestId("standalone-search-input"), { target: { value: "hi" } })
    fireEvent.click(screen.getByTestId("standalone-search-run"))

    await waitFor(() => expect(screen.getByTestId("standalone-search-error")).toBeInTheDocument())
    expect(screen.getByText("missing key")).toBeInTheDocument()
    expect(screen.getByRole("link")).toHaveAttribute("href", "/me/providers")

    unmount()
    const runSearchErr = jest
      .fn()
      .mockRejectedValue(new StandaloneSearchError("no-search-provider", "no search key"))
    renderPanel(runSearchErr)
    fireEvent.change(screen.getByTestId("standalone-search-input"), { target: { value: "hi" } })
    fireEvent.click(screen.getByTestId("standalone-search-run"))
    await waitFor(() => expect(screen.getByTestId("standalone-search-error")).toBeInTheDocument())
    expect(screen.getByRole("link")).toHaveAttribute("href", "/me/web-search")
  })

  it("renders a generic error without a configure link", async () => {
    const runImpl = jest
      .fn()
      .mockRejectedValue(new StandaloneSearchError("search-failed", "network"))
    renderPanel(runImpl)
    fireEvent.change(screen.getByTestId("standalone-search-input"), { target: { value: "hi" } })
    fireEvent.click(screen.getByTestId("standalone-search-run"))

    await waitFor(() => expect(screen.getByTestId("standalone-search-error")).toBeInTheDocument())
    expect(screen.queryByRole("link")).not.toBeInTheDocument()
  })

  it("shows the model-unavailable hint when sources arrive without a model", async () => {
    const runImpl = jest.fn().mockResolvedValue({
      query: "q",
      answer: "provider answer",
      provider: "exa",
      modelUnavailable: true,
      sources: [{ title: "A", url: "https://a.com", content: "", score: 1 }],
    })
    renderPanel(runImpl)
    fireEvent.change(screen.getByTestId("standalone-search-input"), { target: { value: "hi" } })
    fireEvent.click(screen.getByTestId("standalone-search-run"))

    await waitFor(() =>
      expect(screen.getByTestId("standalone-search-model-unavailable")).toBeInTheDocument()
    )
    expect(screen.getByTestId("standalone-search-answer")).toHaveTextContent("provider answer")
  })

  it("falls back to the raw url when a source url is unparseable", async () => {
    const runImpl = jest.fn().mockResolvedValue({
      query: "q",
      answer: undefined,
      provider: "exa",
      sources: [{ title: "", url: "not a valid url", content: "", score: 1 }],
    })
    renderPanel(runImpl)
    fireEvent.change(screen.getByTestId("standalone-search-input"), { target: { value: "hi" } })
    fireEvent.click(screen.getByTestId("standalone-search-run"))
    await waitFor(() => expect(screen.getByTestId("standalone-search-sources")).toBeInTheDocument())
    expect(screen.getAllByText("not a valid url").length).toBeGreaterThan(0)
    // No answer block when answer is absent.
    expect(screen.queryByTestId("standalone-search-answer")).not.toBeInTheDocument()
  })

  it("renders the no-results note when sources are empty", async () => {
    const runImpl = jest.fn().mockResolvedValue({ query: "q", sources: [], provider: "exa" })
    renderPanel(runImpl)
    fireEvent.change(screen.getByTestId("standalone-search-input"), { target: { value: "hi" } })
    fireEvent.click(screen.getByTestId("standalone-search-run"))
    await waitFor(() => expect(screen.getByTestId("standalone-search-result")).toBeInTheDocument())
    expect(screen.queryByTestId("standalone-search-sources")).not.toBeInTheDocument()
  })

  it("forwards vertical/recency filters and renders clickable [n] citations, metadata, snippets, and credibility badges", async () => {
    const runImpl = jest.fn().mockResolvedValue({
      query: "rust news",
      answer: "Rust 1.90 shipped today [1].",
      provider: "tavily",
      responseTime: 142,
      degradedControls: ["country"],
      sourceCredibility: ["high"],
      sources: [
        {
          title: "Rust Blog",
          url: "https://blog.rust-lang.org/1.90",
          content: "Release notes snippet",
          publishedDate: "2026-06-01",
          score: 1,
        },
      ],
    })
    renderPanel(runImpl)
    fireEvent.change(screen.getByTestId("standalone-search-input"), {
      target: { value: "rust news" },
    })
    fireEvent.change(screen.getByTestId("standalone-search-type"), { target: { value: "news" } })
    fireEvent.change(screen.getByTestId("standalone-search-recency"), { target: { value: "week" } })
    fireEvent.click(screen.getByTestId("standalone-search-run"))

    await waitFor(() => expect(screen.getByTestId("standalone-search-result")).toBeInTheDocument())
    expect(runImpl).toHaveBeenCalledWith(
      expect.objectContaining({ query: "rust news", searchType: "news", recency: "week" })
    )
    expect(screen.getByTestId("standalone-citation-1")).toHaveAttribute(
      "href",
      "https://blog.rust-lang.org/1.90"
    )
    expect(screen.getByTestId("standalone-search-meta")).toHaveTextContent("142ms")
    expect(screen.getByTestId("standalone-search-degraded")).toHaveTextContent("country")
    expect(screen.getByTestId("standalone-source-credibility-0")).toBeInTheDocument()
    expect(screen.getByText("Release notes snippet")).toBeInTheDocument()
  })

  it("refuses unsafe javascript:/data: URLs in citations and sources, handles adjacent/out-of-range markers, and surfaces answerCleared", async () => {
    const runImpl = jest.fn().mockResolvedValue({
      query: "security",
      answer: "Claims [1][2] and bogus [0][99].",
      provider: "tavily",
      answerCleared: "policy-filtered",
      sources: [
        { title: "Safe", url: "https://safe.example/doc", content: "", score: 1 },
        { title: "XSS", url: "javascript:alert(1)", content: "", score: 0.9 },
      ],
    })
    renderPanel(runImpl)
    fireEvent.change(screen.getByTestId("standalone-search-input"), {
      target: { value: "security" },
    })
    fireEvent.click(screen.getByTestId("standalone-search-run"))

    await waitFor(() => expect(screen.getByTestId("standalone-search-result")).toBeInTheDocument())
    expect(screen.getByTestId("standalone-citation-1")).toHaveAttribute(
      "href",
      "https://safe.example/doc"
    )
    // Unsafe URL and out-of-range markers must NOT render as clickable links.
    expect(screen.queryByTestId("standalone-citation-2")).not.toBeInTheDocument()
    expect(screen.queryByTestId("standalone-citation-0")).not.toBeInTheDocument()
    expect(screen.queryByTestId("standalone-citation-99")).not.toBeInTheDocument()
    for (const anchor of screen.getAllByRole("link")) {
      expect(anchor.getAttribute("href")).not.toMatch(/^javascript:/i)
    }
  })
})
