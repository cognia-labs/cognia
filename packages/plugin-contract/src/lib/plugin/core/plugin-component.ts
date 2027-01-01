/**
 * What a plugin may hand over wherever the contract says `React.ComponentType`:
 * a function or class component, or one wrapped in `memo`, `forwardRef` or
 * `lazy`. Every bridge and every `ctx.*` entry point that takes a component
 * asks here, so they accept the same things and refuse the rest in the same
 * words.
 */

import type { ComponentType } from "react"

const WRAPPED_COMPONENT_TYPES: readonly unknown[] = [
  Symbol.for("react.memo"),
  Symbol.for("react.forward_ref"),
  Symbol.for("react.lazy"),
]

export function isPluginComponent(value: unknown): value is ComponentType<never> {
  if (typeof value === "function") return true
  return (
    typeof value === "object" &&
    value !== null &&
    "$$typeof" in value &&
    WRAPPED_COMPONENT_TYPES.includes(value.$$typeof)
  )
}

function received(value: unknown): string {
  if (value === null || value === undefined) return String(value)
  if (typeof value !== "object") return `a ${typeof value}`
  // `<Card />` instead of `Card` is the usual slip, so it is named.
  return "$$typeof" in value ? "a React element" : "an object"
}

/**
 * Refuse anything that is not a component. `source` opens the message and says
 * where the value came from, such as `entry "card.js" export "Card"`.
 */
export function assertPluginComponent(
  value: unknown,
  source: string
): asserts value is ComponentType<never> {
  if (isPluginComponent(value)) return
  throw new TypeError(
    `${source} is not a React component: expected a function, class, memo, forwardRef or lazy component, got ${received(value)}`
  )
}
