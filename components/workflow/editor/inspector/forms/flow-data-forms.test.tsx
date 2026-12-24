import { fireEvent, render, screen } from "@testing-library/react"
import {
  BranchConfig,
  SetVariableConfig,
  WaitConfig,
  HttpRequestConfig,
  CodeConfig,
  TemplateConfig,
  TransformConfig,
  AggregateConfig,
  NoteConfig,
  GenericJsonConfig,
  SwitchConfig,
  SplitConfig,
  JoinConfig,
  LoopConfig,
  BreakConfig,
  ContinueConfig,
  SubworkflowConfig,
  WebhookRespondConfig,
  OutputConfig,
  GroupAnnotationConfig,
  CatchConfig,
} from "./flow-data-forms"

describe("flow-data-forms export surface", () => {
  it("exports its workflow inspector forms", () => {
    expect(
      [
        BranchConfig,
        SetVariableConfig,
        WaitConfig,
        HttpRequestConfig,
        CodeConfig,
        TemplateConfig,
        TransformConfig,
        AggregateConfig,
        NoteConfig,
        GenericJsonConfig,
        SwitchConfig,
        SplitConfig,
        JoinConfig,
        LoopConfig,
        BreakConfig,
        ContinueConfig,
        SubworkflowConfig,
        WebhookRespondConfig,
        OutputConfig,
        GroupAnnotationConfig,
        CatchConfig,
      ].every((form) => typeof form === "function")
    ).toBe(true)
  })
})

it("keeps JSON form controls in sync with the current draft validity", () => {
  render(
    <GenericJsonConfig
      params={{}}
      onChange={jest.fn()}
      renderHeader={(invalid) => <button disabled={invalid} />}
    />
  )
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "[]" } })
  expect(screen.getByRole("button")).toBeDisabled()
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "{}" } })
  expect(screen.getByRole("button")).toBeEnabled()
})

it("offers a join timeout only when the join waits for every branch", () => {
  const { rerender } = render(<JoinConfig params={{ joinPolicy: "all" }} onChange={jest.fn()} />)
  expect(screen.getByRole("spinbutton")).toBeInTheDocument()
  rerender(<JoinConfig params={{ joinPolicy: "any" }} onChange={jest.fn()} />)
  expect(screen.queryByRole("spinbutton")).not.toBeInTheDocument()
  rerender(<JoinConfig params={{ joinPolicy: "race" }} onChange={jest.fn()} />)
  expect(screen.queryByRole("spinbutton")).not.toBeInTheDocument()
})
