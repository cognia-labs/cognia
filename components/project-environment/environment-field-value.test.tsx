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
    ["variables", { variables: {} }],
    ["setupScript", { setupScript: { default: "  " } }],
  ] as const) {
    expect(text(field, over)).toBe("Nothing set")
  }
})

it("names the Dev Container an environment uses", () => {
  const path = ".devcontainer/python/devcontainer.json"
  expect(
    text("runtime", {
      runtime: { target: { kind: "auto" }, source: { kind: "devcontainer", path }, updatedAt: 1 },
    })
  ).toContain(`Image: ${path}`)
})

it("writes a run location line by line, and its absence as what it means", () => {
  expect(text("runtime")).toBe("Place: Follow the Host")
  const runtime = {
    target: { kind: "provider", providerId: "k8s" },
    source: { kind: "catalog", catalogEntryId: "rust" },
    isolationMinimum: "gvisor",
    sizeClassId: "large",
    lifecycle: "ephemeral",
    bundlePin: { digest: "sha256:1", releaseTag: "v2" },
    egressPresetIds: [],
    updatedAt: 1,
  } as const
  expect(text("runtime", { runtime: { ...runtime, egressPresetIds: [] } })).toBe(
    [
      "Place: Remote provider k8s",
      "Required isolation: gVisor",
      "Image: rust",
      "Size: large",
      "Between runs: Use a fresh sandbox every time",
      "Agent bundle: Stay on v2",
      "Network: No preset",
    ].join("\n")
  )
  expect(text("runtime", { runtime: { ...runtime, egressPresetIds: ["npm", "pypi"] } })).toContain(
    "Network: npm, pypi"
  )
})

it("names each part as the editor does", () => {
  const { result } = renderHook(() => useEnvironmentFieldLabel())
  const labels = ENVIRONMENT_FIELDS.map(result.current)
  expect(new Set(labels).size).toBe(labels.length)
  for (const label of labels) expect(label).not.toMatch(/projectEnvironment|\./)
  expect(screen.queryByRole("alert")).not.toBeInTheDocument()
})
