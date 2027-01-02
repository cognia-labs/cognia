/** @jest-environment jsdom */
import { render, screen, within } from "@testing-library/react"

import type { ServiceEntry } from "@/hooks/external-services/use-service-entries"
import {
  ServiceDetailFrame,
  ServiceEntryIcon,
  ServiceError,
  ServiceNote,
  ServiceSection,
} from "./service-detail-frame"

const entry = (overrides: object = {}) =>
  ({
    id: "kept",
    kind: "kept",
    group: "websites",
    name: "Kept data",
    detail: "2 websites",
    tone: "idle",
    status: "",
    kept: [],
    ...overrides,
  }) as ServiceEntry

it("heads an entry with its name, its state and its actions", () => {
  render(
    <ServiceDetailFrame
      testId="frame"
      entry={entry({ tone: "attention", status: "Sign-in needed" })}
      actions={<button>Sign in</button>}
    >
      <ServiceSection id="facts" title="Details">
        body
      </ServiceSection>
    </ServiceDetailFrame>
  )
  const frame = within(screen.getByTestId("frame"))
  expect(frame.getByRole("heading", { name: "Kept data" })).toBeInTheDocument()
  expect(frame.getByText("Sign-in needed")).toHaveAttribute("data-tone", "attention")
  expect(frame.getByText("2 websites")).toHaveAttribute("title", "2 websites")
  expect(frame.getByRole("button", { name: "Sign in" })).toBeInTheDocument()
  expect(frame.getByRole("heading", { name: "Details" })).toBeInTheDocument()
})

it("leaves the state out where there is none", () => {
  const { container } = render(<ServiceDetailFrame entry={entry()}>body</ServiceDetailFrame>)
  expect(container.querySelector("[data-tone]")).toBeNull()
})

it("draws a plugin's own icon, and a glyph where there is none", () => {
  const service = (icon?: string) => entry({ kind: "service", service: { icon } })
  const { container, rerender } = render(<ServiceEntryIcon entry={service("🎨")} />)
  expect(container).toHaveTextContent("🎨")
  rerender(<ServiceEntryIcon entry={service()} large />)
  expect(container.querySelector("svg")).toBeInTheDocument()
})

it("announces a note politely and an error at once", () => {
  render(
    <>
      <ServiceNote>waiting</ServiceNote>
      <ServiceError>broken</ServiceError>
    </>
  )
  expect(screen.getByRole("status")).toHaveTextContent("waiting")
  expect(screen.getByRole("alert")).toHaveTextContent("broken")
})
