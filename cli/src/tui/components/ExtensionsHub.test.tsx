import React from "react"
import { act, render } from "@testing-library/react"
import { __fireInput, __resetInk } from "ink"
import { ExtensionsHub } from "./ExtensionsHub"
import { ThemeProvider } from "../theme/context"
import { BUILTIN_THEMES } from "../theme/builtins"
it("opens one existing child command after focus moves", () => {
  __resetInk()
  const onSelect = jest.fn()
  const onMove = jest.fn()
  function Hub() {
    const [index, setIndex] = React.useState(0)
    return (
      <ExtensionsHub
        index={index}
        onMove={(i) => {
          setIndex(i)
          onMove(i)
        }}
        onSelect={onSelect}
        onCancel={jest.fn()}
      />
    )
  }
  render(
    <ThemeProvider palette={BUILTIN_THEMES.ansi}>
      <Hub />
    </ThemeProvider>
  )
  act(() => __fireInput("", { tab: true }))
  expect(onMove).toHaveBeenCalledWith(1)
  act(() => __fireInput("", { return: true }))
  expect(onSelect).toHaveBeenCalledWith("/extensions skills")
})
