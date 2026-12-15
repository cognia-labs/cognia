import React from "react"
import { render } from "@testing-library/react"
import { Text, type DOMElement } from "ink"

import { BUILTIN_THEMES } from "../theme/builtins"
import { ThemeProvider } from "../theme/context"
import type { ToolCell } from "../state/types"
import { ContextGroupView, FocusedCellFrame } from "./ContextGroupView"

const wrap = (el: React.ReactElement) =>
  render(<ThemeProvider palette={BUILTIN_THEMES.ansi}>{el}</ThemeProvider>)

const readTool = (id: string, path: string): ToolCell => ({
  id,
  kind: "tool",
  callKey: id,
  toolName: "read",
  input: { path },
  status: "done",
  result: "contents",
  collapsed: true,
})

describe("ContextGroupView", () => {
  it("renders the folded summary header and bounded target lines", () => {
    const { container } = wrap(
      <ContextGroupView tools={[readTool("1", "a.ts"), readTool("2", "b.ts")]} columns={60} />
    )
    const text = container.textContent ?? ""
    expect(text).toContain("⚙ 2 reads")
    expect(text).toContain("Read: a.ts")
    expect(text).toContain("Read: b.ts")
  })
})

describe("FocusedCellFrame", () => {
  it("renders children unwrapped without a focus box when unfocused", () => {
    const { container } = wrap(
      <FocusedCellFrame focused={false} testId="focused-block">
        <Text>plain cell</Text>
      </FocusedCellFrame>
    )
    expect(container.textContent).toBe("plain cell")
    expect(container.querySelector('[data-testid="focused-block"]')).toBeNull()
  })

  it("wraps children in the left-accent frame box and forwards testId + boxRef when focused", () => {
    const ref = React.createRef<DOMElement>()
    const { container } = wrap(
      <FocusedCellFrame focused testId="focused-block" boxRef={ref} flexShrink={0}>
        <Text>focused cell</Text>
      </FocusedCellFrame>
    )
    const frame = container.querySelector('[data-testid="focused-block"]')
    expect(frame).not.toBeNull()
    expect(frame?.textContent).toBe("focused cell")
    expect(ref.current).not.toBeNull()
  })
})
