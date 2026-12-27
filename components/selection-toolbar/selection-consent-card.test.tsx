/**
 * @jest-environment jsdom
 */
import { createRef } from "react"
import { fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"

import en from "@/i18n/messages/en/selectionToolbar.json"
import { SelectionConsentCard, type SelectionConsentCardProps } from "./selection-consent-card"

function card(overrides: Partial<SelectionConsentCardProps> = {}) {
  const onAnswer = jest.fn()
  render(
    <NextIntlClientProvider locale="en" messages={{ selectionToolbar: en }}>
      <SelectionConsentCard
        geometry={{
          shellRef: createRef<HTMLDivElement>(),
          capsuleRef: createRef<HTMLDivElement>(),
          panelRef: createRef<HTMLElement>(),
          ghostRef: createRef<HTMLDivElement>(),
          placement: "above",
          shown: true,
          remeasure: jest.fn(),
        }}
        consent={{
          candidateId: "c",
          actionRequestId: "r",
          promptId: "p",
          pluginId: "acme.tools",
          pluginName: "Acme Tools",
          actionTitle: "Summarize",
          output: "copy",
        }}
        candidate={{ sourceApp: "Safari", origin: "accessibility", truncated: false }}
        chars={1234}
        onAnswer={onAnswer}
        {...overrides}
      />
    </NextIntlClientProvider>
  )
  return onAnswer
}

it("says who gets what, and what comes of it, by name and never by id (ST71)", () => {
  card({ candidate: { sourceApp: "Safari", origin: "ocr", truncated: true } })
  const dialog = screen.getByRole("alertdialog", {
    name: "Let Acme Tools read this text to run “Summarize”?",
  })
  expect(dialog).toHaveTextContent("1,234 characters recognized on screen")
  expect(dialog).toHaveTextContent("Safari")
  expect(dialog).toHaveTextContent("Only its first 20,000 characters")
  expect(dialog).toHaveTextContent(en.destinations.pluginClipboard)
  expect(dialog).toHaveTextContent(en.consent.scope)
  expect(dialog).not.toHaveTextContent("acme.tools")
})

it("starts on refusing and passes each answer on", () => {
  const onAnswer = card()
  expect(screen.getByRole("button", { name: en.consent.reject })).toHaveFocus()
  for (const name of [en.consent.reject, en.consent.allowOnce, en.consent.allowSession]) {
    fireEvent.click(screen.getByRole("button", { name }))
  }
  expect(onAnswer.mock.calls).toEqual([
    [false, false],
    [true, false],
    [true, true],
  ])
})
