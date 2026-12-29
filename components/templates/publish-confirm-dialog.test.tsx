/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"

import { PublishConfirmDialog } from "./publish-confirm-dialog"

const messages = {
  templateStudio: {
    publishDialog: {
      title: "Publish this template",
      description: "Currently {current}. This release will be {next}.",
      unreleased: "unreleased",
      noReasons: "No differences that change the version.",
      cancel: "Cancel",
      confirm: "Publish {version}",
      bump: { major: "Major", minor: "Minor", patch: "Patch" },
      choice: { major: "Major", minor: "Minor", patch: "Patch" },
      reason: { "initial-release": "First release", "input-removed": "Input “{id}” was removed" },
      smallest: "smallest allowed",
      version: "Version",
    },
  },
}

function renderDialog(suggestion: Parameters<typeof PublishConfirmDialog>[0]["suggestion"]) {
  const onConfirm = jest.fn()
  const onOpenChange = jest.fn()
  render(
    <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
      <PublishConfirmDialog
        suggestion={suggestion}
        onConfirm={onConfirm}
        onOpenChange={onOpenChange}
      />
    </NextIntlClientProvider>
  )
  return { onConfirm, onOpenChange }
}

describe("PublishConfirmDialog", () => {
  it("stays shut until a suggestion is fetched", () => {
    renderDialog(null)
    expect(screen.queryByTestId("template-publish-dialog")).toBeNull()
  })

  /**
   * The Studio used to hand the service's suggestion straight back as the
   * confirmation, which passed the check without ever showing a version or a
   * reason.
   */
  it("shows the version it is about to cut and why", () => {
    renderDialog({
      bump: "major",
      reasons: [{ code: "input-removed", id: "tone" }],
      currentVersion: "1.2.0",
      choices: [{ bump: "major", version: "2.0.0" }],
    })
    // The global next-intl mock resolves against the real en.json, so this
    // matches the shipped copy rather than the inline fixture.
    expect(screen.getByText(/^Major/)).toBeInTheDocument()
    expect(screen.getByTestId("template-publish-reasons")).toHaveTextContent(
      "Input “tone” was removed"
    )
    expect(screen.getByTestId("template-publish-confirm")).toHaveTextContent("2.0.0")
    // Nothing smaller is allowed and nothing is larger, so there is no choice.
    expect(screen.queryByRole("radio")).toBeNull()
  })

  it("says so when there is no prior release", () => {
    renderDialog({
      bump: "minor",
      reasons: [{ code: "initial-release" }],
      currentVersion: null,
      choices: [
        { bump: "minor", version: "0.1.0" },
        { bump: "major", version: "1.0.0" },
      ],
    })
    expect(screen.getByText(/unreleased/)).toBeInTheDocument()
  })

  const patch = {
    bump: "patch" as const,
    reasons: [],
    currentVersion: "1.0.0",
    choices: [
      { bump: "patch" as const, version: "1.0.1" },
      { bump: "minor" as const, version: "1.1.0" },
      { bump: "major" as const, version: "2.0.0" },
    ],
  }

  it("starts from the smallest version the service will accept", () => {
    const { onConfirm } = renderDialog(patch)
    expect(screen.getByRole("radio", { name: /Patch.*smallest allowed.*1\.0\.1/ })).toBeChecked()
    fireEvent.click(screen.getByTestId("template-publish-confirm"))
    expect(onConfirm).toHaveBeenCalledWith("patch")
  })

  it("lets the author pick a larger one, and says which version that is", () => {
    const { onConfirm } = renderDialog(patch)
    fireEvent.click(screen.getByRole("radio", { name: /Major.*2\.0\.0/ }))
    expect(screen.getByText(/This release will be 2\.0\.0/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Publish 2.0.0" }))
    expect(onConfirm).toHaveBeenCalledWith("major")
  })

  it("forgets the pick when another template is published", () => {
    const dialog = (suggestion: typeof patch) => (
      <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
        <PublishConfirmDialog
          suggestion={suggestion}
          onConfirm={jest.fn()}
          onOpenChange={jest.fn()}
        />
      </NextIntlClientProvider>
    )
    const { rerender } = render(dialog(patch))
    fireEvent.click(screen.getByTestId("template-publish-major"))
    rerender(dialog({ ...patch }))
    expect(screen.getByTestId("template-publish-patch")).toBeChecked()
  })
})
