/**
 * @jest-environment jsdom
 */
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import type { Artifact } from "@cognia/plugin-contract/types/artifact/artifact"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}))
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))
jest.mock("@/lib/artifact-app/operations", () => ({
  ...jest.requireActual("@/lib/artifact-app/operations"),
  installArtifactApp: jest.fn(),
}))
jest.mock("@/lib/artifact-app/native", () => ({
  hostArtifactAppNative: () => ({ kind: "native" }),
}))
import { toast } from "sonner"
import { ArtifactAppError, installArtifactApp } from "@/lib/artifact-app/operations"
import { renderIconPng } from "@/lib/artifact-app/icon"
import { InstallDialog } from "./install-dialog"

const artifact = {
  id: "a1",
  sessionId: "s1",
  type: "html",
  title: "Todo board",
  content: "<p>x</p>",
  version: 3,
} as Artifact

beforeEach(() => {
  ;(installArtifactApp as jest.Mock).mockReset()
  ;(toast.success as jest.Mock).mockClear()
  ;(toast.error as jest.Mock).mockClear()
})

describe("<InstallDialog />", () => {
  it("installs the version on screen under the chosen name", async () => {
    const user = userEvent.setup()
    const onOpenChange = jest.fn()
    ;(installArtifactApp as jest.Mock).mockResolvedValue({ displayName: "Todos" })
    render(<InstallDialog artifact={artifact} open onOpenChange={onOpenChange} />)
    const name = screen.getByLabelText("install.nameLabel")
    expect(name).toHaveValue("Todo board")
    await user.clear(name)
    await user.type(name, "Todos")
    await user.click(screen.getByRole("button", { name: "install.confirm" }))
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
    expect(installArtifactApp).toHaveBeenCalledWith(
      {
        artifactId: "a1",
        expectedSourceVersion: 3,
        displayName: "Todos",
        icon: expect.objectContaining({ kind: "tile", glyph: "T" }),
      },
      { native: { kind: "native" }, renderIcon: renderIconPng }
    )
    expect(toast.success).toHaveBeenCalledWith('install.success:{"name":"Todos"}')
  })

  it("stays open and says why when the install is refused", async () => {
    const user = userEvent.setup()
    const onOpenChange = jest.fn()
    ;(installArtifactApp as jest.Mock).mockRejectedValue(new ArtifactAppError("entry_failed"))
    render(<InstallDialog artifact={artifact} open onOpenChange={onOpenChange} />)
    await user.click(screen.getByRole("button", { name: "install.confirm" }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("errors.entry_failed"))
    expect(onOpenChange).not.toHaveBeenCalled()
  })

  it("cannot install without a name", async () => {
    const user = userEvent.setup()
    render(<InstallDialog artifact={artifact} open onOpenChange={jest.fn()} />)
    await user.clear(screen.getByLabelText("install.nameLabel"))
    expect(screen.getByRole("button", { name: "install.confirm" })).toBeDisabled()
  })
})
