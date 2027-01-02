import { render } from "@testing-library/react"
import { COMPONENT_STYLE_REGISTRY } from "@/lib/appearance/component-style-registry"
import { ComponentSample } from "./component-samples"

jest.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))

/** Pieces only the real component has: its picture is one element, or has no avatar. */
const REAL_ONLY = ["input.inner", "card.inner", "sidebar.rowInner", "aiMessage.inset"]
const keys = COMPONENT_STYLE_REGISTRY.map(({ key }) => key)

it.each(keys)("draws %s with the element its rules go to", (key) => {
  const entry = COMPONENT_STYLE_REGISTRY.find((each) => each.key === key)!
  const { container } = render(<ComponentSample id={key} detail />)
  const reached = (selector: string) => {
    try {
      return container.querySelector(selector)
    } catch {
      return null
    }
  }
  expect([`[data-component-sample="${key}"]`, ...entry.selectors].some(reached)).toBe(true)
  // So do its parts, or an option would show nothing in the preview.
  for (const [part, selectors] of Object.entries(entry.parts ?? {})) {
    if (REAL_ONLY.includes(`${key}.${part}`)) continue
    const found = [`[data-sample-part="${key}.${part}"]`, ...selectors].some(reached)
    expect([part, found]).toEqual([part, true])
  }
})

it("draws less in a tile than in the large preview", () => {
  for (const key of ["button", "card", "dropdownMenu", "aiTool"] as const) {
    const tile = render(<ComponentSample id={key} />)
    const large = render(<ComponentSample id={key} detail />)
    expect(tile.container.textContent!.length).toBeLessThan(large.container.textContent!.length)
  }
})

it("opens when asked to, and only what opens", () => {
  const opening = (id: (typeof keys)[number], animate: boolean) =>
    render(<ComponentSample id={id} detail animate={animate} />).container.querySelector(
      ".animate-in"
    )
  expect(opening("dialog", true)).toBeInTheDocument()
  expect(opening("dialog", false)).not.toBeInTheDocument()
  expect(opening("card", true)).not.toBeInTheDocument()
})

it("puts the notification where notifications go", () => {
  const { container } = render(<ComponentSample id="toast" detail toastPosition="top-center" />)
  expect(container.querySelector("[data-component-sample=toast]")!.parentElement).toHaveClass(
    "items-start",
    "justify-center"
  )
})

it("has nothing in it that tests and styles look for on the real thing", () => {
  const { container } = render(<ComponentSample id="dialog" detail />)
  expect(container.querySelector("[data-slot=dialog-content]")).not.toBeInTheDocument()
})
