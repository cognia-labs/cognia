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
