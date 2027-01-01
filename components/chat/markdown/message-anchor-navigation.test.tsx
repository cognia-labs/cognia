import { render, screen } from "@testing-library/react"

import { goToMessageAnchor } from "./message-anchor-navigation"

const scrolled: string[] = []
const original = Element.prototype.scrollIntoView
beforeEach(() => {
  scrolled.length = 0
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolled.push(this.getAttribute("data-place") ?? this.id)
  }
})
afterEach(() => {
  Element.prototype.scrollIntoView = original
})

const link = (name = "link") => screen.getByText(name)

it("goes to the element in the link's own part and moves focus there", () => {
  render(
    <div data-anchor-scope="m1-0" data-anchor-message="m1">
      <a href="#m1-0-setup">link</a>
      <h2 id="m1-0-setup">Setup</h2>
    </div>
  )
  expect(goToMessageAnchor(link(), "m1-0-setup", null)).toBe(true)
  expect(scrolled).toEqual(["m1-0-setup"])
  expect(screen.getByRole("heading")).toHaveFocus()
})

it("leaves the tab order of a target that already has focus of its own", () => {
  render(
    <div data-anchor-scope="m">
      <a href="#m-note">link</a>
      <a id="m-note" href="#m-back">
        back
      </a>
    </div>
  )
  goToMessageAnchor(link(), "m-note", null)
  expect(link("back")).toHaveFocus()
  expect(link("back")).not.toHaveAttribute("tabindex")
})

it("finds a heading whose name differs only in how the link is written", () => {
  render(
    <div data-anchor-scope="m">
      <a href="#m-Quick Start">link</a>
      <h2 id="m-quick-start">Quick Start</h2>
    </div>
  )
  expect(goToMessageAnchor(link(), "m-Quick Start", null)).toBe(true)
  expect(scrolled).toEqual(["m-quick-start"])
})

it("prefers the copy of the message the link is in", () => {
  const copy = (pane: string) => (
    <section>
      <div data-anchor-scope="m">
        <a href="#m-setup">{`link ${pane}`}</a>
      </div>
      <div data-anchor-scope="m">
        <h2 id="m-setup" data-place={pane}>
          Setup
        </h2>
      </div>
    </section>
  )
  render(
    <>
      {copy("left")}
      {copy("right")}
    </>
  )
  goToMessageAnchor(link("link right"), "m-setup", null)
  goToMessageAnchor(link("link left"), "m-setup", null)
  expect(scrolled).toEqual(["right", "left"])
})

it("looks in the message's other parts, and in no other message", () => {
  render(
    <>
      <div data-anchor-scope="m2-0" data-anchor-message="m2">
        <h2 id="m2-0-usage">Usage</h2>
      </div>
      <div data-anchor-scope="m1-0" data-anchor-message="m1">
        <h2 id="m1-0-setup">Setup</h2>
      </div>
      <div data-anchor-scope="m1-3" data-anchor-message="m1">
        <a href="#m1-3-setup">link</a>
      </div>
    </>
  )
  expect(goToMessageAnchor(link(), "m1-3-setup", null)).toBe(true)
  expect(scrolled).toEqual(["m1-0-setup"])
  expect(goToMessageAnchor(link(), "m1-3-usage", null)).toBe(false)
})

it("asks for the part that holds an anchor not drawn yet", () => {
  const { container } = render(
    <div data-anchor-scope="m">
      <a href="#m-Far">link</a>
    </div>
  )
  const reveal = jest.fn((name: string) => {
    if (name !== "far") return false
    const heading = document.createElement("h2")
    heading.id = "m-far"
    container.firstElementChild!.append(heading)
    return true
  })
  expect(goToMessageAnchor(link(), "m-Far", reveal)).toBe(true)
  expect(reveal.mock.calls).toEqual([["Far"], ["far"]])
  expect(scrolled).toEqual(["m-far"])
})
