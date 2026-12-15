/** @jest-environment jsdom */

import { configure, getConfig } from "@testing-library/dom"
import { within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

describe("Jest jsdom setup", () => {
  it("shares DOM configuration across React queries, matchers and user events", async () => {
    const original = getConfig()
    const eventWrapper = jest.fn(original.eventWrapper)
    const container = document.createElement("div")
    const button = document.createElement("button")
    button.hidden = true
    container.append(button)
    document.body.append(container)
    try {
      expect(container).not.toContainAnyByRole("button")
      configure({ defaultHidden: true, eventWrapper })
      expect(container).toContainOneByRole("button")
      expect(within(container).getByRole("button")).toBe(button)
      button.hidden = false
      await userEvent.setup().click(button)
      expect(eventWrapper).toHaveBeenCalled()
    } finally {
      configure(original)
      container.remove()
    }
  })

  it("installs DOM matchers for a node-project docblock override", () => {
    const element = document.createElement("div")
    document.body.append(element)

    expect(element).toBeInTheDocument()
  })

  it("installs browser-only test shims", () => {
    expect(window.matchMedia("(max-width: 640px)").matches).toBe(false)
    expect(globalThis.ResizeObserver).toBeDefined()
    expect(globalThis.IntersectionObserver).toBeDefined()
    expect(window.structuredClone).toBe(globalThis.structuredClone)
    expect(
      (globalThis as { __PLUGIN_CONSENT_AUTO?: "allow" | "deny" | "off" }).__PLUGIN_CONSENT_AUTO
    ).toBe("allow")
  })
})
