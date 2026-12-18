/**
 * @jest-environment jsdom
 */

import { render, screen } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${JSON.stringify(vars)}` : key,
}))

import { countSensitivePermissions, PluginPermissionCount } from "./plugin-permission-count"

describe("countSensitivePermissions", () => {
  it("counts the guard's canonical sensitive permissions only", () => {
    expect(countSensitivePermissions(["shell:execute", "clipboard:read", "network:fetch"])).toBe(2)
    expect(countSensitivePermissions(["clipboard:read"])).toBe(0)
    expect(countSensitivePermissions([])).toBe(0)
  })
})

describe("PluginPermissionCount", () => {
  it("renders nothing for a plugin that declares no permissions", () => {
    const { container } = render(<PluginPermissionCount permissions={[]} />)
    expect(container).toBeEmptyDOMElement()
  })

  it("draws a key with the bare count in compact mode", () => {
    render(<PluginPermissionCount permissions={["clipboard:read", "storage:read"]} />)
    const count = screen.getByTestId("plugin-permission-count")
    expect(count).toHaveTextContent("2")
    expect(count.querySelector("svg.lucide-key-round")).not.toBeNull()
    expect(count.querySelector("svg.lucide-shield-check")).toBeNull()
    expect(count).toHaveAttribute("data-sensitive", "false")
    expect(count).toHaveAttribute("aria-label", 'aria:{"count":2}')
    expect(count.className).toContain("text-muted-foreground")
  })

  it("turns amber and names the sensitive share when any permission needs consent", () => {
    render(
      <PluginPermissionCount permissions={["shell:execute", "clipboard:read"]} variant="label" />
    )
    const count = screen.getByTestId("plugin-permission-count")
    expect(count).toHaveAttribute("data-sensitive", "true")
    expect(count.className).toContain("text-warning-ink")
    expect(count).toHaveAttribute("aria-label", 'ariaSensitive:{"count":2,"sensitive":1}')
    expect(count).toHaveTextContent('label:{"count":2}')
  })
})
