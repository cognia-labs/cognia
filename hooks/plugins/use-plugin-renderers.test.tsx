/** @jest-environment jsdom */
import { act, render, renderHook, screen } from "@testing-library/react"
import { memo } from "react"

import {
  clearAllMessagePartRenderers,
  clearMessagePartRenderersForPlugin,
  registerMessagePartRenderer,
} from "@/lib/plugin/api/message-part-renderers"
import {
  clearAllToolResultRenderers,
  clearToolResultRenderersForPlugin,
  registerToolResultRenderer,
} from "@/lib/plugin/api/tool-result-renderers"
import { useMessagePartRenderer, useToolResultRenderer } from "./use-plugin-renderers"

afterEach(() => {
  clearAllMessagePartRenderers()
  clearAllToolResultRenderers()
})

describe.each([
  {
    name: "useMessagePartRenderer",
    useRenderer: useMessagePartRenderer,
    register: registerMessagePartRenderer,
    clear: clearMessagePartRenderersForPlugin,
  },
  {
    name: "useToolResultRenderer",
    useRenderer: useToolResultRenderer,
    register: registerToolResultRenderer,
    clear: clearToolResultRenderersForPlugin,
  },
])("$name", ({ useRenderer, register, clear }) => {
  it("follows its key in a memoised row that is already mounted, and renders no other row", () => {
    const renders: Record<string, number> = {}
    const Row = memo(function Row({ name }: { name: string }) {
      renders[name] = (renders[name] ?? 0) + 1
      return (
        <output data-testid={name}>{useRenderer(name)?.pluginId ?? "host"}</output>
      )
    })
    render(
      <>
        <Row name="weather" />
        <Row name="news" />
      </>
    )
    const weather = () => screen.getByTestId("weather").textContent
    act(() => void register("a", "weather", () => null))
    expect(weather()).toBe("a")
    act(() => void register("b", "weather", () => null))
    expect(weather()).toBe("b")
    act(() => clear("b"))
    expect(weather()).toBe("a")
    act(() => clear("a"))
    expect(weather()).toBe("host")
    expect(renders).toEqual({ weather: 5, news: 1 })
  })

  it("keeps the entry while a registration under it comes and goes", () => {
    register("a", "weather", () => null)
    const offB = register("b", "weather", () => null)
    const { result } = renderHook(() => useRenderer("weather"))
    const entry = result.current
    act(() => clear("a"))
    expect(result.current).toBe(entry)
    act(() => offB())
    expect(result.current).toBeUndefined()
  })

  it("follows a changed key and watches nothing without one", () => {
    register("a", "weather", () => null)
    const { result, rerender } = renderHook(({ name }) => useRenderer(name), {
      initialProps: { name: null as string | null },
    })
    expect(result.current).toBeUndefined()
    rerender({ name: "weather" })
    expect(result.current?.pluginId).toBe("a")
    act(() => void register("b", "weather", () => null))
    expect(result.current?.pluginId).toBe("b")
  })
})

it("hears a tool under every name a provider gives it", () => {
  const { result } = renderHook(() => useToolResultRenderer("mcp__cognia-plugin-tools__lookup"))
  act(() => void registerToolResultRenderer("a", "lookup", () => null, { opensRow: true }))
  expect(result.current).toMatchObject({ toolName: "lookup", opensRow: true })
})
