/** @jest-environment jsdom */

import { render, screen } from "@testing-library/react"

import type { ConsentAction, ConsentRequestEvent } from "@/lib/automation/client"

import { ConsentDetails, ConsentGrantLabel } from "./consent-details"

const request = (over: Partial<ConsentRequestEvent> = {}): ConsentRequestEvent => ({
  id: "r1",
  command: "perform_action",
  surface: "computerUse",
  pluginId: null,
  processName: null,
  windowTitle: null,
  timeoutMs: 30_000,
  ...over,
})

function show(
  over: Partial<ConsentRequestEvent> = {},
  place: Parameters<typeof ConsentDetails>[0]["place"] = "here"
) {
  return render(<ConsentDetails place={place} request={request(over)} />)
}

const action = (over: Partial<ConsentAction>): ConsentAction => ({
  verb: "click",
  app: "Mail",
  ...over,
})

describe("ConsentDetails", () => {
  it("says what is done to which control", () => {
    show({
      action: action({
        windowTitle: "Inbox",
        target: {
          role: "AXButton",
          name: "Delete",
          within: "Message from Ana",
          position: { index: 2, total: 5 },
        },
      }),
    })
    expect(screen.getByTestId("consent-action")).toHaveTextContent("Click")
    expect(screen.getByTestId("consent-target")).toHaveTextContent("Delete (button)")
    expect(screen.getByTestId("consent-target")).toHaveTextContent("2 of 5 with this name")
    for (const text of ["Message from Ana", "Mail", "Inbox"]) {
      expect(screen.getByText(text)).toBeInTheDocument()
    }
  })

  it("gives the length of a text and never its place in a field's name", () => {
    show({
      action: action({ verb: "typeText", textLength: 12, target: { role: "AXTextField" } }),
    })
    expect(screen.getByTestId("consent-action")).toHaveTextContent("Type 12 characters")
    expect(screen.getByTestId("consent-target")).toHaveTextContent(
      "text field (its content is not shown here)"
    )
  })

  it.each<[Partial<ConsentAction>, string]>([
    [{ verb: "pressKey", keys: "cmd+shift+delete" }, "Press cmd+shift+delete"],
    [{ verb: "pressKey", textLength: 1 }, "Type 1 character "],
    [{ verb: "secondaryAction", controlAction: "expand" }, 'Run the control\'s action "expand"'],
    [{ verb: "setValue", textLength: 3 }, "Replace the content with 3 characters"],
  ])("words %o", (over, text) => {
    show({ action: action(over) })
    expect(screen.getByTestId("consent-action")).toHaveTextContent(text.trim())
  })

  it.each([
    ["push button", "button"],
    ["CheckBox", "checkbox"],
    ["AXPopUpButton", "selection box"],
    ["AXQuantumDial", "AXQuantumDial"],
  ])("names the role %s in the user's words, or as the platform does", (role, label) => {
    show({ action: action({ target: { role, name: "X" } }) })
    expect(screen.getByTestId("consent-target")).toHaveTextContent(`X (${label})`)
  })

  it("falls back to the call itself without a description", () => {
    show({ command: "record_start", processName: "Finder", windowTitle: "Downloads" })
    expect(screen.getByTestId("consent-action")).toHaveTextContent(
      "Record what you do on the desktop"
    )
    expect(screen.getByText("Finder")).toBeInTheDocument()
    expect(screen.getByText("Downloads")).toBeInTheDocument()
  })

  it("names the application once, and its process only when that is another name", () => {
    const { unmount } = show({ action: action({}), processName: "Mail" })
    expect(screen.getAllByText("Mail")).toHaveLength(1)
    unmount()
    show({ action: action({}), processName: "mail-helper" })
    expect(screen.getByText("Mail")).toBeInTheDocument()
    expect(screen.getByText("mail-helper")).toBeInTheDocument()
  })

  it("says which application a remembered approval is for", () => {
    const { rerender } = render(<ConsentGrantLabel request={request({ action: action({}) })} />)
    expect(screen.getByText("Stop asking about Mail for:")).toBeInTheDocument()
    rerender(<ConsentGrantLabel request={request({ processName: "Finder" })} />)
    expect(screen.getByText("Stop asking about Finder for:")).toBeInTheDocument()
    rerender(<ConsentGrantLabel request={request()} />)
    expect(screen.getByText("Stop asking for:")).toBeInTheDocument()
  })

  it("says where it runs, and shows no picture of the user's own screen", () => {
    const { unmount } = show()
    expect(screen.getByTestId("consent-place")).toHaveTextContent("This computer")
    expect(screen.queryByTestId("consent-preview-missing")).not.toBeInTheDocument()
    unmount()

    const remote = show({ remote: true, thumbnail: null })
    expect(screen.getByTestId("consent-place")).toHaveTextContent("A sandbox desktop")
    expect(screen.getByTestId("consent-preview-missing")).toBeInTheDocument()
    remote.unmount()

    show({ thumbnail: { bytes: "AA==", width: 4, height: 3, redacted: true } }, "host")
    expect(screen.getByTestId("consent-place")).toHaveTextContent("The connected computer")
    expect(screen.getByTestId("consent-preview")).toHaveTextContent(/Screen hidden/)
  })
})
