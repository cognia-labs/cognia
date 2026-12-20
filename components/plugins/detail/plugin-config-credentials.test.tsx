import { fireEvent, render, screen } from "@testing-library/react"
import { PLUGIN_CONFIG_KEYCHAIN_REFERENCE } from "@/lib/plugin/core/config-references"
import {
  PluginConfigCredentials,
  type PluginConfigCredentialsProps,
} from "./plugin-config-credentials"

jest.mock("@/hooks/plugins/use-plugin-config-value-description", () => ({
  usePluginConfigValueDescription: () => ({ resolved: true }),
}))

function credentials(): PluginConfigCredentialsProps {
  return {
    pluginId: "example",
    idPrefix: "test",
    fields: [{ key: "token", field: { type: "string", raw: { title: "Token", secret: true } } }],
    saved: { token: PLUGIN_CONFIG_KEYCHAIN_REFERENCE },
    values: { token: PLUGIN_CONFIG_KEYCHAIN_REFERENCE },
    errors: {},
    dirtyKeys: [],
    onChange: jest.fn(),
    onReset: jest.fn(),
    secretStorage: "keychain",
    environmentReferences: true,
    testDeclared: false,
    resettingKey: null,
  }
}

it("replaces saved credentials with a reference and can restore the saved placeholder", () => {
  const props = credentials()
  render(<PluginConfigCredentials {...props} />)
  expect(screen.getByText("Saved in the system keychain.")).toBeVisible()
  expect(screen.queryByDisplayValue(PLUGIN_CONFIG_KEYCHAIN_REFERENCE)).toBeNull()
  const env = screen.getByRole("button", { name: "Read Token from an environment variable" })
  expect(env).toHaveTextContent("Use environment variable")
  fireEvent.click(env)
  expect(props.onChange).toHaveBeenCalledWith("token", "$ENV:")
  fireEvent.change(screen.getByRole("textbox", { name: "Environment variable for Token" }), {
    target: { value: " TOKEN " },
  })
  expect(props.onChange).toHaveBeenLastCalledWith("token", "$ENV:TOKEN")
  fireEvent.click(screen.getByRole("button", { name: "Enter a value" }))
  expect(props.onChange).toHaveBeenLastCalledWith("token", PLUGIN_CONFIG_KEYCHAIN_REFERENCE)
  fireEvent.click(screen.getByRole("button", { name: "Remove the saved Token" }))
  expect(props.onReset).toHaveBeenCalledWith("token")
})

it("does not offer credential writes in a read-only scope", () => {
  render(<PluginConfigCredentials {...credentials()} readOnly />)
  expect(screen.getByText("Saved in the system keychain.")).toBeVisible()
  expect(screen.queryByRole("button")).toBeNull()
})
