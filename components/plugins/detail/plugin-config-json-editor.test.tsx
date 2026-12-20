import { fireEvent, render, screen } from "@testing-library/react"
import { PluginConfigJsonEditor } from "./plugin-config-json-editor"

it("excludes credentials, rejects unsafe edits and preserves secrets in a valid draft", () => {
  const onChange = jest.fn()
  const onValidityChange = jest.fn()
  const { unmount } = render(
    <PluginConfigJsonEditor
      values={{ token: "saved-secret", retries: 1 }}
      secretKeys={["token"]}
      schemaKeys={["retries", "token"]}
      issues={[]}
      onChange={onChange}
      onValidityChange={onValidityChange}
    />
  )
  const editor = screen.getByRole("textbox", { name: "Settings as JSON" })
  expect(editor).toHaveValue(JSON.stringify({ retries: 1 }, null, 2))
  for (const value of ["{", "[]", '{"token":"new"}']) {
    fireEvent.change(editor, { target: { value } })
    expect(editor).toHaveAttribute("aria-invalid", "true")
    expect(screen.getByRole("alert")).toBeVisible()
    expect(onValidityChange).toHaveBeenLastCalledWith(false)
    expect(onChange).not.toHaveBeenCalled()
  }
  fireEvent.change(editor, { target: { value: '{"retries":3}' } })
  expect(onValidityChange).toHaveBeenLastCalledWith(true)
  expect(onChange).toHaveBeenCalledWith({ token: "saved-secret", retries: 3 })
  fireEvent.change(editor, { target: { value: "[" } })
  unmount()
  expect(onValidityChange).toHaveBeenLastCalledWith(true)
})
