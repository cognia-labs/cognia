/**
 * @jest-environment jsdom
 */

import { act, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) => {
    if (vars && typeof vars.name === "string") return `${key}:${vars.name}`
    return key
  },
}))

const isMirrored = jest.fn(() => false)
jest.mock("@/lib/plugin/core/mirrored-client", () => ({
  isMirroredPluginClient: () => isMirrored(),
}))

import { PluginDeleteDialog } from "./plugin-delete-dialog"
import en from "@/i18n/messages/en/plugins/delete.json"
import zh from "@/i18n/messages/zh-CN/plugins/delete.json"

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

describe("PluginDeleteDialog", () => {
  it.each([
    [false, "body:Alpha"],
    [true, "bodyOnHost:Alpha"],
  ])("says where the plugin is removed from (paired device: %s)", (mirrored, text) => {
    isMirrored.mockReturnValueOnce(mirrored)
    render(
      <PluginDeleteDialog open pluginName="Alpha" onCancel={() => {}} onConfirm={() => {}} />
    )
    expect(screen.getByRole("alertdialog")).toHaveTextContent(text)
  })

  it.each([true, false])(
    "renders provider-specific access copy for providesAuth=%s in both locales",
    (providesAuth) => {
      render(
        <PluginDeleteDialog
          open
          pluginName="Alpha"
          providesAuth={providesAuth}
          onCancel={() => {}}
          onConfirm={() => {}}
        />
      )
      expect(screen.getByRole("alertdialog")).toHaveTextContent(
        providesAuth ? "providerAccess" : "consumerAccess"
      )
      expect(screen.getByRole("alertdialog")).not.toHaveTextContent(
        providesAuth ? "consumerAccess" : "providerAccess"
      )
      for (const messages of [en, zh]) {
        expect(messages.providerAccess).toBeTruthy()
        expect(messages.consumerAccess).toBeTruthy()
        expect(messages.cascadeHint).toBeTruthy()
      }
    }
  )
  it("renders title and body when open", () => {
    render(<PluginDeleteDialog open pluginName="Alpha" onCancel={() => {}} onConfirm={() => {}} />)
    expect(screen.getByText("title")).toBeInTheDocument()
    expect(screen.getByRole("alertdialog")).toHaveTextContent("body:Alpha")
  })

  it("renders the confirm action with the destructive variant", () => {
    render(<PluginDeleteDialog open pluginName="Alpha" onCancel={() => {}} onConfirm={() => {}} />)
    expect(screen.getByRole("button", { name: "confirm" })).toHaveAttribute(
      "data-variant",
      "destructive"
    )
  })

  it("confirm calls onConfirm once and never onCancel", async () => {
    const user = userEvent.setup()
    const onConfirm = jest.fn()
    const onCancel = jest.fn()
    render(<PluginDeleteDialog open pluginName="Alpha" onCancel={onCancel} onConfirm={onConfirm} />)
    await user.click(screen.getByRole("button", { name: "confirm" }))
    expect(onConfirm).toHaveBeenCalledTimes(1)
    expect(onConfirm).toHaveBeenCalledWith({ cascade: false })
    expect(onCancel).not.toHaveBeenCalled()
  })

  it("toggling cascade and confirming passes cascade=true", async () => {
    const user = userEvent.setup()
    const onConfirm = jest.fn()
    render(<PluginDeleteDialog open pluginName="Alpha" onCancel={() => {}} onConfirm={onConfirm} />)
    await user.click(screen.getByLabelText(/cascadeLabel/))
    await user.click(screen.getByRole("button", { name: "confirm" }))
    expect(onConfirm).toHaveBeenCalledWith({ cascade: true })
  })

  it("cancel calls onCancel exactly once", async () => {
    const user = userEvent.setup()
    const onCancel = jest.fn()
    render(<PluginDeleteDialog open pluginName="Alpha" onCancel={onCancel} onConfirm={() => {}} />)
    await user.click(screen.getByRole("button", { name: "cancel" }))
    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it("Escape calls onCancel exactly once", async () => {
    const user = userEvent.setup()
    const onCancel = jest.fn()
    render(<PluginDeleteDialog open pluginName="Alpha" onCancel={onCancel} onConfirm={() => {}} />)
    await user.keyboard("{Escape}")
    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it("locks the dialog while the uninstall is in flight", async () => {
    const user = userEvent.setup()
    const gate = deferred()
    const onCancel = jest.fn()
    render(
      <PluginDeleteDialog
        open
        pluginName="Alpha"
        onCancel={onCancel}
        onConfirm={() => gate.promise}
      />
    )
    await user.click(screen.getByRole("button", { name: "confirm" }))
    expect(screen.getByRole("button", { name: "confirming" })).toBeDisabled()
    expect(screen.getByRole("button", { name: "cancel" })).toBeDisabled()
    await user.keyboard("{Escape}")
    expect(onCancel).not.toHaveBeenCalled()
    await act(async () => {
      gate.resolve()
      await gate.promise
    })
    expect(screen.getByRole("button", { name: "confirm" })).not.toBeDisabled()
  })
})

describe("PluginDeleteDialog dependency/service/library impact warning (G09)", () => {
  it("renders pre-confirm warning for required dependents, service consumers, and library exports", () => {
    render(
      <PluginDeleteDialog
        open
        pluginName="Shared Library"
        requiredDependents={["consumer-a"]}
        serviceConsumers={["calendar-b"]}
        libraryExportCount={2}
        onCancel={jest.fn()}
        onConfirm={jest.fn()}
      />
    )
    const warning = screen.getByTestId("plugin-delete-impact-warning")
    expect(warning).toBeInTheDocument()
    expect(warning.textContent).toContain("requiredDependentsWarning")
    expect(warning.textContent).toContain("serviceConsumersWarning")
    expect(warning.textContent).toContain("libraryExportsWarning")
  })
})
