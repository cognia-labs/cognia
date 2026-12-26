/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import enMessages from "@/i18n/messages/en.json"

import {
  EMPTY_VERSION_LABEL,
  PublishVersionFields,
  versionLabelOptions,
} from "./publish-version-fields"

it("edits one field and keeps the other", () => {
  const onChange = jest.fn()
  render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <PublishVersionFields value={{ versionName: "v", releaseNotes: "n" }} onChange={onChange} />
    </NextIntlClientProvider>
  )
  fireEvent.change(screen.getByLabelText("Version name"), { target: { value: "v2" } })
  fireEvent.change(screen.getByLabelText("Release notes"), { target: { value: "n2" } })
  expect(onChange.mock.calls).toEqual([
    [{ versionName: "v2", releaseNotes: "n" }],
    [{ versionName: "v", releaseNotes: "n2" }],
  ])
})

it("leaves out what was not entered", () => {
  expect(versionLabelOptions(EMPTY_VERSION_LABEL)).toEqual({})
  expect(versionLabelOptions({ versionName: " a ", releaseNotes: "  " })).toEqual({
    versionName: "a",
  })
})
