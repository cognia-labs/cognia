import { fireEvent, render, screen } from "@testing-library/react"
import {
  PluginConfigScopeBar,
  PluginConfigScopeNotice,
  type PluginConfigScopeBarProps,
} from "./plugin-config-scope-bar"

it("locks unsaved scopes and invalid JSON views until the draft can be left", () => {
  const props: PluginConfigScopeBarProps = {
    scope: "global",
    view: "json",
    workspace: { projectId: "project", unbound: true },
    onScopeChange: jest.fn(),
    onViewChange: jest.fn(),
    scopeLocked: true,
    formLocked: true,
  }
  const { rerender } = render(<PluginConfigScopeBar {...props} />)
  const workspace = screen.getByRole("radio", { name: "Workspace" })
  const form = screen.getByRole("radio", { name: "Form" })
  expect(workspace).toBeDisabled()
  expect(form).toBeDisabled()
  rerender(<PluginConfigScopeBar {...props} scopeLocked={false} formLocked={false} />)
  fireEvent.click(workspace)
  fireEvent.click(form)
  expect(props.onScopeChange).toHaveBeenCalledWith("workspace")
  expect(props.onViewChange).toHaveBeenCalledWith("form")
  rerender(<PluginConfigScopeNotice scope="workspace" workspace={props.workspace} />)
  expect(screen.getByText(/isn't bound to a cogset/)).toBeVisible()
})
