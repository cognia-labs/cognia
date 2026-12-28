import { render, renderHook, screen } from "@testing-library/react"

import {
  ENVIRONMENT_FIELDS,
  type EnvironmentContent,
  type EnvironmentField,
} from "@/lib/project-environment/environment-differences"

import { EnvironmentFieldValue, useEnvironmentFieldLabel } from "./environment-field-value"

const environment: EnvironmentContent = {
  name: "Tools",
  isEnabled: false,
  setupScript: { default: "pnpm install", byOs: { windows: "pnpm.cmd install", linux: " " } },
  actions: [{ id: "t", name: "Test", script: { default: "pnpm test" } }],
  variables: { A: "1", B: "two words" },
  keyringReferences: [{ variable: "TOKEN", keyringRef: "credential" }],
  setupReuse: { enabled: true, inputs: ["pnpm-lock.yaml"], outputs: [] },
}
const text = (field: EnvironmentField, over: Partial<EnvironmentContent> = {}) =>
  render(<EnvironmentFieldValue environment={{ ...environment, ...over }} field={field} />)
    .container.textContent

it.each([
  ["name", "Tools"],
  ["isEnabled", "Disabled"],
  ["setupScript", "pnpm install\n\n[windows]\npnpm.cmd install"],
  ["variables", "A=1\nB=two words"],
  ["keyringReferences", "TOKEN ← credential"],
  ["actions", "# Test\npnpm test"],
] as const)("shows %s as a person would write it", (field, expected) => {
  expect(text(field)).toBe(expected)
})

it("shows a structured part as data, and an absent one as nothing set", () => {
  expect(JSON.parse(text("setupReuse")!)).toEqual(environment.setupReuse)
  for (const [field, over] of [
    ["runtime", {}],
    ["variables", { variables: {} }],
    ["setupScript", { setupScript: { default: "  " } }],
  ] as const) {
    expect(text(field, over)).toBe("Nothing set")
  }
})

it("names each part as the editor does", () => {
  const { result } = renderHook(() => useEnvironmentFieldLabel())
  const labels = ENVIRONMENT_FIELDS.map(result.current)
  expect(new Set(labels).size).toBe(labels.length)
  for (const label of labels) expect(label).not.toMatch(/projectEnvironment|\./)
  expect(screen.queryByRole("alert")).not.toBeInTheDocument()
})
