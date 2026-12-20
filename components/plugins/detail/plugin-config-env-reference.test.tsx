import { fireEvent, render, screen } from "@testing-library/react"
import {
  ConfigEnvReferenceContext,
  PluginConfigEnvReferenceStatus,
} from "./plugin-config-env-reference"

jest.mock("@/hooks/plugins/use-plugin-config-value-description", () => ({
  usePluginConfigValueDescription: () => ({ resolved: false, reason: "not-approved" }),
}))

it("offers approval only for the exact saved reference on a writable scope", () => {
  const approve = jest.fn(async () => undefined)
  const context = {
    pluginId: "example",
    saved: { auth: { token: "$ENV:TOKEN" } },
    approvingPath: null,
    approve,
  }
  const line = (value: string, canApprove = true) => (
    <ConfigEnvReferenceContext.Provider value={{ ...context, canApprove }}>
      <PluginConfigEnvReferenceStatus path={["auth", "token"]} value={value} />
    </ConfigEnvReferenceContext.Provider>
  )
  const { rerender } = render(line("literal"))
  expect(screen.queryByRole("status")).toBeNull()
  rerender(line("$ENV:OTHER"))
  expect(screen.getByRole("status")).toHaveTextContent("once you save")
  expect(screen.queryByRole("button")).toBeNull()
  rerender(line("$ENV:TOKEN", false))
  expect(screen.queryByRole("button")).toBeNull()
  rerender(line("$ENV:TOKEN"))
  fireEvent.click(screen.getByRole("button", { name: "Read $TOKEN" }))
  expect(approve).toHaveBeenCalledWith(["auth", "token"])
})
