/**
 * @jest-environment jsdom
 */

import { useEffect } from "react"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"

const detectCli = jest.fn()
jest.mock("@/lib/cli-bridge/detect-cli", () => ({
  ...jest.requireActual("@/lib/cli-bridge/detect-cli"),
  detectCli: (name: string) => detectCli(name),
}))
const listPlugins = jest.fn()
const getPlugin = jest.fn()
jest.mock("@/lib/db/plugins", () => ({
  ...jest.requireActual("@/lib/db/plugins"),
  listPlugins: () => listPlugins(),
  getPlugin: (id: string) => getPlugin(id),
}))

import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"
import { useBundleInstall, type UseBundleInstall } from "./use-bundle-install"

const base = {
  id: "demo.bundle",
  name: "Demo",
  version: "1.0.0",
  description: "x",
  capabilities: [],
  permissions: ["notification"],
  author: { name: "Alice" },
}
const frontend = { ...base, type: "frontend", main: "index.js" } as unknown as PluginManifest
const wasm = {
  ...base,
  type: "wasm",
  wasmMain: "main.wasm",
  wasm: { apiVersion: "0.1.0" },
} as unknown as PluginManifest

let bundle: UseBundleInstall
function Harness({ onRender }: { onRender: (value: UseBundleInstall) => void }) {
  const value = useBundleInstall()
  useEffect(() => onRender(value), [onRender, value])
  return <>{value.dialogs}</>
}

beforeEach(() => {
  jest.clearAllMocks()
  detectCli.mockResolvedValue({ available: false, version: null })
  listPlugins.mockResolvedValue([])
  getPlugin.mockResolvedValue(null)
  const keep = (value: UseBundleInstall) => {
    bundle = value
  }
  render(<Harness onRender={keep} />)
})

describe("useBundleInstall", () => {
  it("does not install a package whose program is missing without asking", async () => {
    const commit = jest.fn().mockResolvedValue(undefined)
    const manifest = { ...frontend, requires: { binaries: [{ name: "adb" }] } }
    let result!: ReturnType<UseBundleInstall["install"]>
    act(() => {
      result = bundle.install({ manifest, commit })
    })
    fireEvent.click(await screen.findByTestId("pre-install-permission-continue"))
    expect(await screen.findByTestId("pre-install-binaries-required")).toHaveTextContent("adb")
    expect(commit).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId("pre-install-binaries-cancel"))
    await expect(result).resolves.toEqual({ status: "cancelled", stage: "binary-requirements" })
    expect(commit).not.toHaveBeenCalled()
  })

  it.each(["/bin/sh", "../adb", "\\\\host\\share\\x.exe"])(
    "looks for nothing on behalf of a package that names %s as a program",
    async (name) => {
      const commit = jest.fn()
      const manifest = { ...frontend, permissions: [], requires: { binaries: [{ name }] } }
      await expect(bundle.install({ manifest, commit })).resolves.toMatchObject({
        status: "failed",
        message: "Its manifest is invalid.",
      })
      expect(detectCli).not.toHaveBeenCalled()
      expect(commit).not.toHaveBeenCalled()
    }
  )

  it("updates a plugin with the settings it has, saved together with the package", async () => {
    getPlugin.mockResolvedValue({
      id: base.id,
      config: { server: "https://mine", token: "$secret", retired: 1 },
    })
    const commit = jest.fn().mockResolvedValue(undefined)
    const configSchema = {
      type: "object",
      properties: {
        server: { type: "string", default: "https://default" },
        token: { type: "string" },
        level: { type: "number", default: 3 },
      },
    }
    const manifest = { ...frontend, permissions: [], configSchema } as PluginManifest
    let result!: ReturnType<UseBundleInstall["install"]>
    act(() => {
      result = bundle.install({ manifest, commit })
    })
    expect(await screen.findByDisplayValue("https://mine")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("pre-install-config-confirm"))
    await expect(result).resolves.toMatchObject({ status: "installed" })
    expect(commit).toHaveBeenCalledWith(undefined, {
      server: "https://mine",
      token: "$secret",
      level: 3,
      retired: 1,
    })
  })

  it("reviews a package over an installed copy of the same plugin", async () => {
    listPlugins.mockResolvedValue([{ id: base.id, version: "0.9.0", manifest: frontend }])
    act(() => void bundle.install({ manifest: frontend, commit: jest.fn() }))
    expect(await screen.findByTestId("pre-install-conflict-list")).toBeInTheDocument()
  })

  it("asks for the capabilities of a WASM plugin once, and hands them to the install", async () => {
    const commit = jest.fn().mockResolvedValue(undefined)
    let result!: ReturnType<UseBundleInstall["install"]>
    act(() => {
      result = bundle.install({ manifest: wasm, commit })
    })
    fireEvent.click(await screen.findByTestId("wasm-grant-confirm"))
    await act(async () => {
      await expect(result).resolves.toEqual({ status: "installed", pluginId: base.id })
    })
    expect(screen.queryByTestId("pre-install-permission-continue")).not.toBeInTheDocument()
    expect(commit).toHaveBeenCalledWith(expect.objectContaining({ pluginId: base.id }), undefined)
  })

  it("installs nothing when the capabilities are refused or the review is cancelled", async () => {
    const commit = jest.fn()
    const cancelled = { status: "cancelled", stage: "permission" }
    let result!: ReturnType<UseBundleInstall["install"]>
    act(() => {
      result = bundle.install({ manifest: wasm, commit })
    })
    fireEvent.click(await screen.findByTestId("wasm-grant-cancel"))
    await act(async () => {
      await expect(result).resolves.toEqual(cancelled)
    })
    act(() => {
      result = bundle.install({ manifest: wasm, commit })
    })
    await screen.findByTestId("wasm-grant-confirm")
    await act(async () => {
      bundle.cancel()
      await expect(result).resolves.toEqual(cancelled)
    })
    await waitFor(() =>
      expect(screen.queryByTestId("wasm-capability-grant-sheet")).not.toBeInTheDocument()
    )
    expect(commit).not.toHaveBeenCalled()
  })

  it("answers why an install failed", async () => {
    const commit = jest.fn().mockRejectedValue(new Error("boom"))
    const manifest = { ...frontend, permissions: [] }
    await act(async () => {
      await expect(bundle.install({ manifest, commit })).resolves.toMatchObject({
        status: "failed",
        stage: "install",
        message: "boom",
      })
    })
  })
})
