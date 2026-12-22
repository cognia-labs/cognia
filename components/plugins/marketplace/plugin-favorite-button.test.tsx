/**
 * @jest-environment jsdom
 */

import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import { usePluginMarketplaceStore } from "@/stores/plugin-runtime/plugin-marketplace-store"
import { PluginFavoriteButton } from "./plugin-favorite-button"

const registry = { id: "pdf", name: "PDF", version: "1.0.0", type: "plugin" }
const builtin = { ...registry, name: "Built-in PDF", source: "builtin" as const }

beforeEach(() => usePluginMarketplaceStore.getState().reset())

it("toggles its own source's plugin from the keyboard, saying so by its pressed state", async () => {
  const user = userEvent.setup()
  render(
    <>
      <PluginFavoriteButton entry={registry} />
      <PluginFavoriteButton entry={builtin} />
    </>
  )
  const button = screen.getByRole("button", { name: "Favorite PDF", pressed: false })
  await user.tab()
  expect(button).toHaveFocus()
  await user.keyboard("{Enter}")
  expect(button).toHaveAttribute("aria-pressed", "true")
  expect(
    screen.getByRole("button", { name: "Favorite Built-in PDF", pressed: false })
  ).toBeInTheDocument()
  await user.keyboard(" ")
  expect(button).toHaveAttribute("aria-pressed", "false")
})
