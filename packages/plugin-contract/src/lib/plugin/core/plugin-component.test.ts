import { Component, createElement, forwardRef, lazy, memo } from "react"

import { assertPluginComponent, isPluginComponent } from "./plugin-component"

const Card = () => null
class ClassCard extends Component {
  render() {
    return null
  }
}

describe("isPluginComponent", () => {
  it.each([
    ["function", Card],
    ["class", ClassCard],
    ["memo", memo(Card)],
    ["memo of a class", memo(ClassCard)],
    ["forwardRef", forwardRef(Card)],
    ["lazy", lazy(async () => ({ default: Card }))],
  ])("accepts a %s component", (_kind, value) => {
    expect(isPluginComponent(value)).toBe(true)
    expect(() => assertPluginComponent(value, "it")).not.toThrow()
  })

  it.each([
    ["undefined", undefined, "undefined"],
    ["null", null, "null"],
    ["a DOM tag", "div", "a string"],
    ["an element", createElement(Card), "a React element"],
    ["a plain object", { render: Card }, "an object"],
  ])("refuses %s and says so", (_kind, value, got) => {
    expect(isPluginComponent(value)).toBe(false)
    expect(() => assertPluginComponent(value, 'entry "card.js" export "Card"')).toThrow(
      `entry "card.js" export "Card" is not a React component: expected a function, class, memo, forwardRef or lazy component, got ${got}`
    )
  })
})
