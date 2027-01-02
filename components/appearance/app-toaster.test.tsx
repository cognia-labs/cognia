import { act, render } from "@testing-library/react"
import { useSettingsStore } from "@/stores/settings"
import { previewComponentStyles } from "@/lib/appearance/component-style-applier"
import { AppToaster } from "./app-toaster"

const toaster = jest.fn((_props: Record<string, unknown>) => null)
jest.mock("@/components/ui/sonner", () => ({
  Toaster: (props: Record<string, unknown>) => toaster(props),
}))

const place = (position: string | undefined) =>
  useSettingsStore.setState({
    settings: { componentStyles: { toast: { choices: position ? { position } : {} } } } as never,
  })

const shown = () => toaster.mock.calls.at(-1)?.[0]

afterEach(() => {
  act(() => previewComponentStyles(null))
  useSettingsStore.setState({ settings: null })
})

describe("AppToaster", () => {
  it("leaves toasts where they are until a corner is chosen", () => {
    render(<AppToaster />)
    expect(shown()?.position).toBeUndefined()
    expect(shown()).not.toHaveProperty("offset")
  })

  it("moves them to the chosen corner, clear of the title bar and the notch", () => {
    place("top-center")
    render(<AppToaster />)
    expect(shown()?.position).toBe("top-center")
    expect(shown()?.offset).toEqual({ top: expect.stringContaining("--chrome-h") })
    expect(shown()?.mobileOffset).toEqual({ top: expect.stringContaining("safe-area-inset-top") })
    act(() => place("bottom-center"))
    expect(shown()?.position).toBe("bottom-center")
    expect(shown()).not.toHaveProperty("offset")
  })

  it("ignores a corner it does not know, and the setting while comparing", () => {
    place("middle")
    render(<AppToaster />)
    expect(shown()?.position).toBeUndefined()
    act(() => place("top-right"))
    act(() => previewComponentStyles({}))
    expect(shown()?.position).toBeUndefined()
  })
})
