/** @jest-environment jsdom */
import React from "react"
import { render } from "@testing-library/react"
import { Text } from "ink"

import { BUILTIN_THEMES } from "../theme/builtins"
import { defaultStyleColors, TerminalSpans } from "./TerminalSpans"

describe("TerminalSpans", () => {
  const colors = defaultStyleColors(BUILTIN_THEMES.cognia)

  it("emits OSC-8 hyperlinks for safe URLs and trusted local URIs, blocking unsafe schemes", () => {
    const { container } = render(
      <Text>
        <TerminalSpans
          colors={colors}
          hyperlinks
          spans={[
            { text: "Docs", style: "accent", href: "https://example.com" },
            { text: " ", style: "plain" },
            { text: "File", style: "accent", href: "file:///tmp/a.png", trustedHref: true },
            { text: " ", style: "plain" },
            { text: "Bad", style: "accent", href: "javascript:alert(1)" },
          ]}
        />
      </Text>
    )
    const text = container.textContent ?? ""
    expect(text).toContain("\x1b]8;;https://example.com\x07Docs\x1b]8;;\x07")
    expect(text).toContain("\x1b]8;;file:///tmp/a.png\x07File\x1b]8;;\x07")
    expect(text).not.toContain("javascript:")
    expect(text).toContain("Bad")
  })

  it("drops colors and OSC-8 escapes when screenReader is enabled or hyperlinks is false", () => {
    const { container } = render(
      <Text>
        <TerminalSpans
          colors={colors}
          hyperlinks={false}
          screenReader
          spans={[{ text: "Docs", style: "accent", color: "#ff0000", href: "https://example.com" }]}
        />
      </Text>
    )
    expect(container.textContent).toBe("Docs")
    const span = container.querySelector('[data-ink="text"] [data-ink="text"]')
    expect(span?.getAttribute("data-color")).toBeNull()
  })
})
