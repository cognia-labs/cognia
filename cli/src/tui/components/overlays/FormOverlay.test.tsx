import React from "react"
import { act, render } from "@testing-library/react"
import { __fireInput, __firePaste, __resetInk } from "ink"

import { FormOverlay } from "./FormOverlay"
import type { FormOverlayState } from "../../state/form"

const fire = (input: string, key: Record<string, boolean> = {}) =>
  act(() => __fireInput(input, key))

function form(activeField = 0): FormOverlayState {
  return {
    title: "Configure",
    commandName: "demo",
    activeField,
    fields: Array.from({ length: 7 }, (_, index) => ({
      spec: { name: `field-${index}`, label: `Field ${index}`, type: "string" as const },
      value: `value-${index}`,
    })),
  }
}

describe("FormOverlay", () => {
  beforeEach(() => __resetInk())

  it("windows long forms around the active field", () => {
    const { container } = render(
      <FormOverlay
        form={form(5)}
        maxRows={8}
        onUpdate={() => {}}
        onSubmit={() => {}}
        onCancel={() => {}}
      />
    )

    expect(container.textContent).toContain("Field 5")
    expect(container.textContent).not.toContain("Field 0")
    expect(container.textContent).toContain("more")
  })

  it("routes navigation, editing, submit, and cancel once", () => {
    const onUpdate = jest.fn()
    const onSubmit = jest.fn()
    const onCancel = jest.fn()
    render(
      <FormOverlay form={form()} onUpdate={onUpdate} onSubmit={onSubmit} onCancel={onCancel} />
    )

    fire("x")
    fire("", { downArrow: true })
    fire("", { return: true })
    fire("", { escape: true })

    expect(onUpdate).toHaveBeenCalledTimes(2)
    expect(onSubmit).toHaveBeenCalledTimes(1)
    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it("pastes one line into a text field and never into a choice field (A01)", () => {
    const updates: FormOverlayState[] = []
    const choices: FormOverlayState = {
      title: "Edit",
      commandName: "demo",
      activeField: 0,
      fields: [
        {
          spec: { name: "on", label: "On", type: "boolean" },
          value: "false",
        },
      ],
    }
    const onSubmit = jest.fn()
    const view = render(
      <FormOverlay
        form={choices}
        onUpdate={(next) => updates.push(next)}
        onSubmit={onSubmit}
        onCancel={() => {}}
      />
    )
    act(() => __firePaste(" \r"))
    expect(updates).toEqual([])
    expect(onSubmit).not.toHaveBeenCalled()
    view.unmount()

    __resetInk()
    render(
      <FormOverlay
        form={form()}
        onUpdate={(next) => updates.push(next)}
        onSubmit={onSubmit}
        onCancel={() => {}}
      />
    )
    act(() => __firePaste("owner/repo\n"))
    expect(updates.at(-1)?.fields[0]?.value).toBe("value-0owner/repo")
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it("supports cursor movement, mid-string insertion, and Ctrl+U clear", () => {
    let state: FormOverlayState = {
      title: "Edit",
      commandName: "settings",
      activeField: 0,
      fields: [
        { spec: { name: "value", label: "Prompt", type: "string" }, value: "abcd", cursor: 4 },
      ],
    }
    const onUpdate = (next: FormOverlayState) => {
      state = next
    }
    const { rerender } = render(
      <FormOverlay form={state} onUpdate={onUpdate} onSubmit={() => {}} onCancel={() => {}} />
    )
    fire("", { leftArrow: true })
    rerender(
      <FormOverlay form={state} onUpdate={onUpdate} onSubmit={() => {}} onCancel={() => {}} />
    )
    fire("X")
    expect(state.fields[0].value).toBe("abcXd")
    rerender(
      <FormOverlay form={state} onUpdate={onUpdate} onSubmit={() => {}} onCancel={() => {}} />
    )
    fire("u", { ctrl: true })
    expect(state.fields[0].value).toBe("d")
  })
})
