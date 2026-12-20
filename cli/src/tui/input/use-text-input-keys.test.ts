import {
  handleSingleLineTextKey,
  multiLinePasteText,
  pasteSingleLineText,
  singleLinePasteText,
} from "./use-text-input-keys"

describe("handleSingleLineTextKey", () => {
  it("appends printable text via onChange and prefers onChar when provided", () => {
    const onChange = jest.fn()
    expect(handleSingleLineTextKey("a", {}, "sk-", { onChange })).toBe(true)
    expect(onChange).toHaveBeenCalledWith("sk-a")

    const onChar = jest.fn()
    const onChange2 = jest.fn()
    expect(handleSingleLineTextKey("x", {}, "sk-", { onChar, onChange: onChange2 })).toBe(true)
    expect(onChar).toHaveBeenCalledWith("x")
    expect(onChange2).not.toHaveBeenCalled()
  })

  it("clears on Ctrl+U / Ctrl+Shift+U via onClear or onChange('')", () => {
    const onChange = jest.fn()
    expect(handleSingleLineTextKey("u", { ctrl: true }, "secret", { onChange })).toBe(true)
    expect(onChange).toHaveBeenCalledWith("")

    onChange.mockClear()
    expect(handleSingleLineTextKey("U", { ctrl: true }, "secret", { onChange })).toBe(true)
    expect(onChange).toHaveBeenCalledWith("")

    const onClear = jest.fn()
    onChange.mockClear()
    expect(handleSingleLineTextKey("u", { ctrl: true }, "secret", { onClear, onChange })).toBe(true)
    expect(onClear).toHaveBeenCalledTimes(1)
    expect(onChange).not.toHaveBeenCalled()

    expect(handleSingleLineTextKey("u", { ctrl: true }, "secret", {})).toBe(false)
  })

  it("handles grapheme-safe Backspace/Delete via onChange and prefers onBackspace", () => {
    const onChange = jest.fn()
    expect(handleSingleLineTextKey("", { backspace: true }, "sk-", { onChange })).toBe(true)
    expect(onChange).toHaveBeenCalledWith("sk")

    // Multi-codepoint ZWJ emoji cluster should delete as one grapheme, not corrupt surrogates.
    onChange.mockClear()
    expect(handleSingleLineTextKey("", { delete: true }, "hi👨‍👩‍👧‍👦", { onChange })).toBe(true)
    expect(onChange).toHaveBeenCalledWith("hi")

    // Empty value stays empty.
    onChange.mockClear()
    expect(handleSingleLineTextKey("", { backspace: true }, "", { onChange })).toBe(true)
    expect(onChange).toHaveBeenCalledWith("")

    const onBackspace = jest.fn()
    onChange.mockClear()
    expect(handleSingleLineTextKey("", { backspace: true }, "abc", { onBackspace, onChange })).toBe(
      true
    )
    expect(onBackspace).toHaveBeenCalledTimes(1)
    expect(onChange).not.toHaveBeenCalled()

    expect(handleSingleLineTextKey("", { backspace: true }, "abc", {})).toBe(false)
  })

  it("ignores mouse escape sequences, CR/LF, navigation keys, control/meta chords, and tab by default", () => {
    const onChange = jest.fn()
    const onChar = jest.fn()

    expect(handleSingleLineTextKey("[<0;10;5M", {}, "sk-", { onChange })).toBe(false)
    expect(handleSingleLineTextKey("\x1b[<64;1;1M", {}, "sk-", { onChar })).toBe(false)
    expect(handleSingleLineTextKey("r", { ctrl: true }, "sk-", { onChange })).toBe(false)
    expect(handleSingleLineTextKey("x", { meta: true }, "sk-", { onChange })).toBe(false)
    expect(handleSingleLineTextKey("\r", { return: true }, "sk-", { onChange })).toBe(false)
    expect(handleSingleLineTextKey("\r", {}, "sk-", { onChange })).toBe(false)
    expect(handleSingleLineTextKey("\n", {}, "sk-", { onChange })).toBe(false)
    expect(handleSingleLineTextKey("a\nb", {}, "sk-", { onChange })).toBe(false)
    expect(handleSingleLineTextKey("a\rb", {}, "sk-", { onChange })).toBe(false)
    expect(handleSingleLineTextKey("\x1b", { escape: true }, "sk-", { onChange })).toBe(false)
    expect(handleSingleLineTextKey("\x1b[A", { upArrow: true }, "sk-", { onChange })).toBe(false)
    expect(handleSingleLineTextKey("\x1b[B", { downArrow: true }, "sk-", { onChange })).toBe(false)
    expect(handleSingleLineTextKey("\x1b[D", { leftArrow: true }, "sk-", { onChange })).toBe(false)
    expect(handleSingleLineTextKey("\x1b[C", { rightArrow: true }, "sk-", { onChange })).toBe(false)
    expect(handleSingleLineTextKey("\x1b[5~", { pageUp: true }, "sk-", { onChange })).toBe(false)
    expect(handleSingleLineTextKey("\x1b[6~", { pageDown: true }, "sk-", { onChange })).toBe(false)
    expect(handleSingleLineTextKey("\t", { tab: true }, "sk-", { onChange })).toBe(false)
    expect(handleSingleLineTextKey("", {}, "sk-", { onChange })).toBe(false)
    expect(handleSingleLineTextKey("z", {}, "sk-", {})).toBe(false)

    expect(onChange).not.toHaveBeenCalled()
    expect(onChar).not.toHaveBeenCalled()
  })

  it("allows tab input when allowTab is true", () => {
    const onChange = jest.fn()
    expect(handleSingleLineTextKey("\t", { tab: true }, "a", { onChange, allowTab: true })).toBe(
      true
    )
    expect(onChange).toHaveBeenCalledWith("a\t")
  })
})

describe("pasteSingleLineText", () => {
  it("drops the trailing line break of a copied key and appends the rest", () => {
    const onChange = jest.fn()
    expect(pasteSingleLineText("sk-abc123\r\n", "", { onChange })).toBe(true)
    expect(onChange).toHaveBeenCalledWith("sk-abc123")
  })

  it("joins interior lines with one space and strips control and escape bytes", () => {
    expect(singleLinePasteText("one\r\ntwo\n\nthree")).toBe("one two three")
    expect(singleLinePasteText("a\u001b[31mb\u0007c")).toBe("a[31mbc")
    expect(singleLinePasteText("a\tb")).toBe("a b")
    expect(singleLinePasteText("a\tb", true)).toBe("a\tb")
    expect(multiLinePasteText("one\r\ntwo\rthree\t\u001b")).toBe("one\ntwo\nthree\t")
  })

  it("prefers onChar, keeps text with shortcut letters intact, and ignores empty pastes", () => {
    const onChar = jest.fn()
    const onChange = jest.fn()
    expect(pasteSingleLineText("a", "x", { onChar, onChange })).toBe(true)
    expect(onChar).toHaveBeenCalledWith("a")
    expect(onChange).not.toHaveBeenCalled()
    expect(pasteSingleLineText("\r\n\u0007", "x", { onChange })).toBe(false)
    expect(onChange).not.toHaveBeenCalled()
  })
})
