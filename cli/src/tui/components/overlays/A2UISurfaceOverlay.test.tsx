import React from "react"
import { act, render } from "@testing-library/react"
import { __fireInput, __firePaste, __resetInk } from "ink"

import { A2UISurfaceOverlay } from "./A2UISurfaceOverlay"
import type { TuiA2UISurface } from "../../a2ui/surface"

const fire = (input: string, key: Record<string, boolean> = {}) =>
  act(() => __fireInput(input, key))

function surface(component: Record<string, unknown>): TuiA2UISurface {
  return {
    surfaceId: "surface-1",
    rootId: "root",
    dataModel: {},
    components: { root: { id: "root", component: "Button", ...component } },
  }
}

describe("A2UISurfaceOverlay", () => {
  beforeEach(() => __resetInk())

  it("keeps field edits local until a submit action", () => {
    const onSubmit = jest.fn()
    const value = surface({ component: "Column", children: ["field", "submit"] })
    value.components.field = {
      id: "field",
      component: "TextField",
      label: "Name",
      value: "",
    }
    value.components.submit = {
      id: "submit",
      component: "Button",
      text: "Submit",
      action: "submit-form",
    }
    const { container } = render(
      <A2UISurfaceOverlay surface={value} onSubmit={onSubmit} onRaw={() => {}} onClose={() => {}} />
    )
    // Focus starts directly on the first focusable control (skipping Column layout, P34).
    fire("A")
    fire("d")
    fire("a")
    expect(container.textContent).toContain("Name: Ada")
    expect(onSubmit).not.toHaveBeenCalled()
    fire("", { downArrow: true })
    fire("", { return: true })
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "submit-form",
        data: expect.objectContaining({ values: { field: "Ada" } }),
      })
    )
  })

  it("recomputes a declared total while a bound field is edited (ADR-0240)", () => {
    const value: TuiA2UISurface = {
      surfaceId: "cart",
      rootId: "root",
      dataModel: { qty: 2, price: 5, total: 10 },
      computed: { "/total": { op: "multiply", args: [{ path: "/qty" }, { path: "/price" }] } },
      components: {
        root: { id: "root", component: "Column", children: ["qty", "total"] },
        qty: { id: "qty", component: "TextField", label: "Qty", value: { path: "/qty" } },
        total: { id: "total", component: "Text", text: "Total", value: { path: "/total" } },
      },
    }
    const { container } = render(
      <A2UISurfaceOverlay surface={value} onSubmit={() => {}} onRaw={() => {}} onClose={() => {}} />
    )
    expect(container.textContent).toContain("Total · 10")
    fire("0")
    expect(container.textContent).toContain("Qty: 20")
    expect(container.textContent).toContain("Total · 100")
  })

  it("requires a second confirmation for destructive actions", () => {
    const onSubmit = jest.fn()
    const { container } = render(
      <A2UISurfaceOverlay
        surface={surface({ text: "Delete", action: "delete-project", variant: "destructive" })}
        onSubmit={onSubmit}
        onRaw={() => {}}
        onClose={() => {}}
      />
    )
    fire("", { return: true })
    expect(onSubmit).not.toHaveBeenCalled()
    expect(container.textContent).toContain("Confirm destructive action")
    fire("", { return: true })
    expect(onSubmit).toHaveBeenCalledTimes(1)
  })

  it("offers raw data for unsupported fallbacks", () => {
    const onRaw = jest.fn()
    const { container } = render(
      <A2UISurfaceOverlay
        surface={surface({ component: "RichOutput", fallbackContent: "Readable fallback" })}
        onSubmit={() => {}}
        onRaw={onRaw}
        onClose={() => {}}
      />
    )
    expect(container.textContent).toContain("Readable fallback")
    fire("r")
    expect(onRaw).toHaveBeenCalled()
  })

  it("keeps the selected row visible in a bounded window", () => {
    const value = surface({
      component: "Column",
      children: Array.from({ length: 8 }, (_, index) => `button-${index}`),
    })
    for (let index = 0; index < 8; index += 1) {
      value.components[`button-${index}`] = {
        id: `button-${index}`,
        component: "Button",
        text: `Action ${index}`,
      }
    }
    const { container } = render(
      <A2UISurfaceOverlay
        surface={value}
        maxRows={8}
        onSubmit={() => {}}
        onRaw={() => {}}
        onClose={() => {}}
      />
    )

    for (let index = 0; index < 7; index += 1) fire("", { downArrow: true })

    expect(container.textContent).toContain("Action 6")
    expect(container.textContent).not.toContain("Action 0")
    expect(container.textContent).toContain("more")
  })

  it("pastes into the focused field only and never presses a button (A01)", () => {
    const onClose = jest.fn()
    const onSubmit = jest.fn()
    const value = surface({ component: "Column", children: ["field", "safe"] })
    value.components.field = { id: "field", component: "TextField", label: "Query", value: "" }
    value.components.safe = { id: "safe", component: "Button", text: "Keep", action: "keep" }
    const { container } = render(
      <A2UISurfaceOverlay surface={value} onSubmit={onSubmit} onRaw={() => {}} onClose={onClose} />
    )
    act(() => __firePaste("one\ntwo\u001b"))
    expect(container.textContent).toContain("Query: one two")
    fire("", { downArrow: true })
    act(() => __firePaste("\r"))
    act(() => __firePaste("q"))
    expect(onSubmit).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it("allows typing q/r in editable fields, filters mouse sequences, and clamps fractional sliders", () => {
    const onClose = jest.fn()
    const onRaw = jest.fn()
    const value = surface({ component: "Column", children: ["field", "slider", "danger", "safe"] })
    value.components.field = { id: "field", component: "TextField", label: "Query", value: "" }
    value.components.slider = {
      id: "slider",
      component: "Slider",
      label: "Temp",
      min: 0,
      max: 0.3,
      step: 0.1,
      value: 0.2,
    }
    value.components.danger = {
      id: "danger",
      component: "Button",
      text: "Drop",
      action: "drop",
      variant: "destructive",
    }
    value.components.safe = { id: "safe", component: "Button", text: "Keep", action: "keep" }

    const { container } = render(
      <A2UISurfaceOverlay surface={value} onSubmit={() => {}} onRaw={onRaw} onClose={onClose} />
    )
    // Focus starts directly on `field`.
    fire("q")
    fire("r")
    fire("[<64;10;5M") // SGR mouse sequence must not be typed into field
    expect(onClose).not.toHaveBeenCalled()
    expect(onRaw).not.toHaveBeenCalled()
    expect(container.textContent).toContain("Query: qr")
    expect(container.textContent).not.toContain("[<64")

    fire("", { downArrow: true }) // focus slider at 0.2
    fire("", { rightArrow: true }) // 0.2 + 0.1 = 0.3 (not wrapped to 0 by FP drift)
    expect(container.textContent).toContain("Temp: 0.3")
    fire("", { rightArrow: true }) // clamped at max 0.3
    expect(container.textContent).toContain("Temp: 0.3")
    fire("", { leftArrow: true })
    expect(container.textContent).toContain("Temp: 0.2")

    fire("", { downArrow: true }) // focus danger
    fire("", { return: true }) // arm confirming
    expect(container.textContent).toContain("Confirm destructive action")
    fire("", { downArrow: true }) // moving focus clears confirming
    expect(container.textContent).not.toContain("Confirm destructive action")
  })

  it("renders Tabs/Accordion children, submits defaults+computed, enforces required & radio mutual exclusion (P34)", () => {
    const onSubmit = jest.fn()
    const value: TuiA2UISurface = {
      surfaceId: "rich",
      rootId: "root",
      dataModel: { qty: 3, price: 4, total: 12, email: "a@b.com" },
      computed: { "/total": { op: "multiply", args: [{ path: "/qty" }, { path: "/price" }] } },
      components: {
        root: { id: "root", component: "Column", children: ["tabs", "r1", "r2", "req", "go"] },
        tabs: {
          id: "tabs",
          component: "Tabs",
          label: "Section",
          tabs: [
            { id: "t1", title: "General", children: ["inner"] },
            { id: "t2", title: "Advanced", children: ["adv"] },
          ],
        },
        inner: { id: "inner", component: "TextField", label: "Email", value: { path: "/email" } },
        adv: { id: "adv", component: "Text", text: "Advanced pane" },
        r1: { id: "r1", component: "Radio", name: "plan", label: "Pro", checked: true },
        r2: { id: "r2", component: "Radio", name: "plan", label: "Team", checked: false },
        req: { id: "req", component: "TextField", label: "Token", value: "", required: true },
        go: { id: "go", component: "Button", text: "Send", action: "send" },
      },
    }
    const { container } = render(
      <A2UISurfaceOverlay surface={value} onSubmit={onSubmit} onRaw={() => {}} onClose={() => {}} />
    )
    // Active tab child is rendered!
    expect(container.textContent).toContain("Email: a@b.com")
    // Move to r2 (skipping tabs -> inner -> r1 -> r2) and select Team -> unchecks r1
    fire("", { downArrow: true }) // inner
    fire("", { downArrow: true }) // r1
    fire("", { downArrow: true }) // r2
    fire("", { return: true }) // select r2
    // Jump to submit while req is empty -> blocked by required validation
    fire("", { downArrow: true }) // req
    fire("", { downArrow: true }) // go
    fire("", { return: true })
    expect(onSubmit).not.toHaveBeenCalled()
    expect(container.textContent).toContain("Required field missing: req")
    // Fill req and submit -> payload includes untouched default email, computed total, and radio group state
    fire("", { upArrow: true }) // req
    fire("k")
    fire("", { downArrow: true }) // go
    fire("", { return: true })
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "send",
        data: expect.objectContaining({
          values: expect.objectContaining({
            inner: "a@b.com",
            r1: false,
            r2: true,
            req: "k",
          }),
          model: expect.objectContaining({ total: 12 }),
        }),
      })
    )
  })
})
