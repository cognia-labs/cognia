/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: (ns: string) => (key: string) => `${ns}.${key}`,
}))
// The pickers read Dexie through live queries; their own suite covers that.
jest.mock("./shared/entity-picker", () => ({
  KnowledgeBaseMultiPicker: ({
    id,
    value,
    onChange,
  }: {
    id: string
    value: readonly string[]
    onChange: (next: string[]) => void
  }) => (
    <button type="button" id={id} data-value={value.join(",")} onClick={() => onChange(["kb-1"])}>
      pick-kb
    </button>
  ),
  TwinPicker: ({
    id,
    value,
    onChange,
  }: {
    id: string
    value: string
    onChange: (v: string) => void
  }) => <input id={id} value={value} onChange={(e) => onChange(e.target.value)} />,
  CharacterPicker: ({
    id,
    value,
    onChange,
  }: {
    id: string
    value: string
    onChange: (v: string) => void
  }) => <input id={id} value={value} onChange={(e) => onChange(e.target.value)} />,
}))

import { RetrievalSearchConfig } from "./retrieval-forms"

function renderForm(params: Record<string, unknown>) {
  const onChange = jest.fn()
  render(<RetrievalSearchConfig params={params} onChange={onChange} />)
  return onChange
}

describe("RetrievalSearchConfig", () => {
  it("shows the domain checkboxes and only the fields the chosen domains need", () => {
    renderForm({ query: "q", domains: ["project"] })
    for (const domain of ["project", "kb", "twin", "code", "memory"])
      expect(screen.getByTestId(`rs-domain-${domain}`)).toBeInTheDocument()
    expect(screen.getByTestId("rs-domain-project")).toHaveAttribute("data-state", "checked")
    expect(document.querySelector("[data-field=knowledgeBaseIds]")).toBeNull()
    expect(document.querySelector("[data-field=twinId]")).toBeNull()
    expect(document.querySelector("[data-field=rootId]")).toBeNull()
    expect(document.querySelector("[data-field=memoryCharacterId]")).toBeNull()
    expect(document.querySelector("[data-field=memoryTypes]")).toBeNull()
  })

  it("asks for knowledge bases, a twin and a folder once their domains are on", () => {
    renderForm({ query: "q", domains: ["kb", "twin", "code"] })
    expect(document.querySelector("[data-field=knowledgeBaseIds]")).not.toBeNull()
    expect(document.querySelector("[data-field=twinId]")).not.toBeNull()
    expect(document.querySelector("[data-field=rootId]")).not.toBeNull()
  })

  it("adds a domain in the canonical order and removes one", () => {
    const onChange = renderForm({ query: "q", domains: ["code"] })
    fireEvent.click(screen.getByTestId("rs-domain-kb"))
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ domains: ["kb", "code"] }))
    fireEvent.click(screen.getByTestId("rs-domain-code"))
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ domains: [] }))
  })

  it("writes the query, knowledge bases, twin and limits", () => {
    const onChange = renderForm({ query: "", domains: ["kb", "twin"] })
    fireEvent.change(document.getElementById("rs-query")!, { target: { value: "refunds" } })
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ query: "refunds" }))
    fireEvent.click(screen.getByText("pick-kb"))
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ knowledgeBaseIds: ["kb-1"] })
    )
    fireEvent.change(document.getElementById("rs-twin")!, { target: { value: "t1" } })
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ twinId: "t1" }))
    fireEvent.change(document.getElementById("rs-topk")!, { target: { value: "12" } })
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ topK: 12 }))
    fireEvent.change(document.getElementById("rs-budget")!, { target: { value: "900" } })
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ tokenBudget: 900 }))
  })

  it("defaults the limits to the executor's", () => {
    renderForm({ query: "q", domains: ["project"] })
    expect(document.getElementById("rs-topk")).toHaveValue(8)
    expect(document.getElementById("rs-budget")).toHaveValue(4000)
  })

  it("narrows memory to a character and some types, kept in canonical order", () => {
    const onChange = renderForm({ query: "q", domains: ["memory"], memoryTypes: ["procedural"] })
    expect(document.querySelector("[data-field=memoryCharacterId]")).not.toBeNull()
    fireEvent.change(document.getElementById("rs-memory-character")!, { target: { value: "c1" } })
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ memoryCharacterId: "c1" }))
    fireEvent.click(screen.getByTestId("rs-memory-type-semantic"))
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ memoryTypes: ["semantic", "procedural"] })
    )
    // Unchecking the last type stores nothing: absent means every type.
    fireEvent.click(screen.getByTestId("rs-memory-type-procedural"))
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ memoryTypes: undefined }))
  })
})
