/**
 * @jest-environment jsdom
 */
import React from "react"
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { LiveVoiceMixedInput } from "./live-voice-mixed-input"

const t = (key: string) => key

function baseProps() {
  return {
    callSessionId: "chat-1",
    supportsTextInput: true,
    mixedText: "",
    attachedImage: null,
    quotedMessage: null,
    quotePickerOpen: false,
    quotableMessages: [
      { id: "m1", role: "user" as const, preview: "Deploy checklist", text: "Deploy checklist" },
    ],
    canSendMixedText: false,
    canDelegate: false,
    onMixedTextChange: jest.fn(),
    onAttachImage: jest.fn(),
    onRemoveImage: jest.fn(),
    onRemoveQuote: jest.fn(),
    onQuotePickerOpenChange: jest.fn(),
    onSelectQuote: jest.fn(),
    onSendMixedInput: jest.fn(),
    onDelegate: jest.fn(),
    t,
  }
}

describe("LiveVoiceMixedInput", () => {
  it("types text, triggers Enter-to-send, and delegates tasks", async () => {
    const props = {
      ...baseProps(),
      mixedText: "Check logs",
      canSendMixedText: true,
      canDelegate: true,
    }
    const user = userEvent.setup()
    render(<LiveVoiceMixedInput {...props} />)

    const input = screen.getByPlaceholderText("mixedInput.placeholder")
    await user.type(input, "{Enter}")
    expect(props.onSendMixedInput).toHaveBeenCalledTimes(1)

    await user.click(screen.getByLabelText("delegation.delegateAria"))
    expect(props.onDelegate).toHaveBeenCalledTimes(1)
  })

  it("renders OCR image and quote badges with removal controls", async () => {
    const props = {
      ...baseProps(),
      quotedMessage: {
        id: "m1",
        role: "assistant" as const,
        preview: "Prev summary",
        text: "Prev summary",
      },
      attachedImage: {
        file: new File(["x"], "diagram.png", { type: "image/png" }),
        filename: "diagram.png",
        mimeType: "image/png",
        extractedText: "API Gateway -> Worker",
      },
    }
    const user = userEvent.setup()
    render(<LiveVoiceMixedInput {...props} />)

    expect(screen.getByText("Prev summary")).toBeInTheDocument()
    expect(screen.getByText(/diagram\.png.*mixedInput\.imageOcrReady/)).toBeInTheDocument()

    await user.click(screen.getByLabelText("mixedInput.removeQuote"))
    expect(props.onRemoveQuote).toHaveBeenCalledTimes(1)

    await user.click(screen.getByLabelText("mixedInput.removeImage"))
    expect(props.onRemoveImage).toHaveBeenCalledTimes(1)
  })

  it("opens quote picker and selects a message", async () => {
    const props = { ...baseProps(), quotePickerOpen: true }
    const user = userEvent.setup()
    render(<LiveVoiceMixedInput {...props} />)

    await user.click(screen.getByText("Deploy checklist"))
    expect(props.onSelectQuote).toHaveBeenCalledWith(props.quotableMessages[0])
    expect(props.onQuotePickerOpenChange).toHaveBeenCalledWith(false)
  })

  it("shows voice-only hint and hides text send button when provider lacks text input", () => {
    render(<LiveVoiceMixedInput {...baseProps()} supportsTextInput={false} />)
    expect(screen.getByText("mixedInput.voiceOnlyHint")).toBeInTheDocument()
    expect(screen.queryByLabelText("mixedInput.send")).not.toBeInTheDocument()
  })
})
