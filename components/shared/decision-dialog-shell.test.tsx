/**
 * @jest-environment jsdom
 */
import { render, screen } from "@testing-library/react"
import { ShieldAlertIcon } from "lucide-react"

import {
  DECISION_DIALOG_CONTENT_CLASS,
  DecisionCallout,
  DecisionDialogBody,
  DecisionDialogFooter,
  DecisionDialogHeader,
  DecisionIconBadge,
  DecisionKeyValueList,
  DecisionKeyValueRow,
  DecisionPill,
  DecisionSurfaceBox,
} from "./decision-dialog-shell"

describe("decision-dialog-shell primitives", () => {
  it("exports a bounded 3-zone modal content class", () => {
    expect(DECISION_DIALOG_CONTENT_CLASS).toContain("max-h-[calc(100dvh-2rem)]")
    expect(DECISION_DIALOG_CONTENT_CLASS).toContain("flex-col")
    expect(DECISION_DIALOG_CONTENT_CLASS).toContain("overflow-hidden")
    expect(DECISION_DIALOG_CONTENT_CLASS).toContain("p-0")
  })

  it("renders DecisionDialogHeader with semantic icon badge, right badge, and meta pills", () => {
    render(
      <DecisionDialogHeader
        tone="warning"
        icon={<ShieldAlertIcon />}
        badge={<DecisionPill tone="danger">Destructive</DecisionPill>}
        meta={
          <>
            <DecisionPill>MCP</DecisionPill>
            <DecisionPill mono>desktop_window_read</DecisionPill>
          </>
        }
      >
        <h2>Read Desktop Window</h2>
        <p>Find text locally without screenshots</p>
      </DecisionDialogHeader>
    )

    expect(screen.getByText("Read Desktop Window")).toBeInTheDocument()
    expect(screen.getByText("Find text locally without screenshots")).toBeInTheDocument()
    expect(screen.getByText("Destructive")).toHaveAttribute("data-tone", "danger")
    expect(screen.getByText("desktop_window_read")).toHaveClass("font-mono")
    const iconBadge = document.querySelector('[data-slot="decision-icon-badge"]')
    expect(iconBadge).toHaveAttribute("data-tone", "warning")
    expect(iconBadge).toHaveAttribute("aria-hidden", "true")
  })

  it("renders DecisionIconBadge in compact size when requested", () => {
    render(
      <DecisionIconBadge tone="info" size="sm">
        <ShieldAlertIcon />
      </DecisionIconBadge>
    )
    const badge = document.querySelector('[data-slot="decision-icon-badge"]')
    expect(badge).toHaveClass("size-8")
    expect(badge).toHaveAttribute("data-tone", "info")
  })

  it("renders DecisionDialogBody, DecisionSurfaceBox, key-value rows, callout, and footer", () => {
    render(
      <div>
        <DecisionDialogBody>
          <DecisionSurfaceBox label="Parameters" action={<button type="button">JSON</button>}>
            <DecisionKeyValueList>
              <DecisionKeyValueRow label="slot" value="2" valueTestId="kv-slot" />
              <DecisionKeyValueRow
                label="fingerprint"
                value="SHA256:abc"
                tone="danger"
                valueTestId="kv-fp"
              />
              <DecisionKeyValueRow label="note" value="Plain prose" mono={false} />
            </DecisionKeyValueList>
          </DecisionSurfaceBox>
          <DecisionCallout tone="danger" role="alert" data-testid="callout">
            Key mismatch detected
          </DecisionCallout>
        </DecisionDialogBody>
        <DecisionDialogFooter leading={<button type="button">Later</button>}>
          <button type="button">Cancel</button>
          <button type="button">Confirm</button>
        </DecisionDialogFooter>
      </div>
    )

    expect(screen.getByText("Parameters")).toBeInTheDocument()
    expect(screen.getByTestId("kv-slot")).toHaveTextContent("2")
    expect(screen.getByTestId("kv-fp")).toHaveClass("text-destructive")
    expect(screen.getByText("Plain prose")).toHaveClass("font-sans")
    expect(screen.getByTestId("callout")).toHaveAttribute("role", "alert")
    expect(screen.getByRole("button", { name: "Later" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Confirm" })).toBeInTheDocument()
  })
})
