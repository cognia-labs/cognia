/**
 * @jest-environment jsdom
 */

import { fireEvent, render, screen } from "@testing-library/react"

jest.mock("@/lib/native/utils", () => ({
  ...jest.requireActual("@/lib/native/utils"),
  canUseTauriInvoke: () => true,
}))
jest.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))

import { PluginDiscoveryCard } from "./plugin-discovery-card"

const props = {
  entry: { id: "p1", name: "Plugin 1", version: "1.0.0", type: "plugin", description: "Does it" },
  installed: false,
  installing: false,
  installLabel: "Install",
  installingLabel: "Installing",
  onInstall: jest.fn(),
}

it("shows the entry with its favorite toggle, reason and extra actions", () => {
  render(<PluginDiscoveryCard {...props} reason="Because" actions={<button>hide</button>} />)
  for (const text of ["Plugin 1", "p1", "v1.0.0", "Does it", "Because", "hide"]) {
    expect(screen.getByText(text)).toBeInTheDocument()
  }
  expect(screen.getByRole("button", { name: "toggle" })).toHaveAttribute("aria-pressed", "false")
  fireEvent.click(screen.getByText("Install"))
  expect(props.onInstall).toHaveBeenCalledTimes(1)
})

it("makes the name a control only when it opens something", () => {
  const onView = jest.fn()
  const { rerender } = render(<PluginDiscoveryCard {...props} />)
  expect(screen.queryByRole("button", { name: "Plugin 1" })).toBeNull()
  rerender(<PluginDiscoveryCard {...props} onView={onView} />)
  fireEvent.click(screen.getByRole("button", { name: "Plugin 1" }))
  expect(onView).toHaveBeenCalledTimes(1)
})
