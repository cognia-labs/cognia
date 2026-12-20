import React from "react"
import { act, render, waitFor } from "@testing-library/react"
import { __fireInput, __resetInk } from "ink"
import { MarketplacePreset } from "./MarketplacePreset"
import { DEFAULT_RESOLVED_CONFIG } from "../../config/schema"
jest.mock("../runtime/companion-tools", () => ({
  ...jest.requireActual("../runtime/companion-tools"),
  inspectCompanions: jest.fn(async () => []),
}))
import { ThemeProvider } from "../theme/context"
import { BUILTIN_THEMES } from "../theme/builtins"
import type { PluginDeps } from "../runtime/plugin-controller"
import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"

const key = (k: string) => act(() => __fireInput("", { [k]: true }))
function mount() {
  __resetInk()
  const install = jest.fn(async (ref: string) => ({ id: ref.split("/")[1] }))
  const preview = jest.fn(async (ref: string) => ({
    manifest: {
      id: ref,
      name: ref,
      permissions: [],
      requires: { binaries: [{ name: "gh" }] },
      capabilities: [],
      description: ref,
      type: "frontend",
      version: "1.0.0",
    } as PluginManifest,
    pinnedRef: ref + "@" + "a".repeat(40),
  }))
  const deps: PluginDeps = {
    home: "/tmp/test",
    roots: [],
    probeBinary: async (name) => ({
      name,
      available: false,
      satisfiesMin: false,
      version: null,
      path: null,
    }),
    install,
    preview,
    dispatch: jest.fn(),
    isTrusted: () => false,
    isInstalled: () => false,
    recordOrigin: jest.fn(),
  }
  const onCancel = jest.fn()
  const result = render(
    <ThemeProvider palette={BUILTIN_THEMES.ansi}>
      <MarketplacePreset
        preset={{
          id: "a:pair",
          name: "Pair",
          members: ["a/one", "a/two", "a/three"],
          missingPlugins: ["gone"],
        }}
        entries={[
          { installRef: "a/one", name: "one", installed: true },
          { installRef: "a/two", name: "two" },
          { installRef: "a/three", name: "three" },
        ]}
        deps={deps}
        companionProps={{
          config: { ...DEFAULT_RESOLVED_CONFIG, cwd: "/work" },
          home: deps.home,
          onSkillsChanged: jest.fn(),
        }}
        onCancel={onCancel}
        onChanged={jest.fn()}
      />
    </ThemeProvider>
  )
  return { ...result, install, preview, onCancel }
}
it("keeps the reviewed commit and progress during a dependency check", async () => {
  const { container, install, preview } = mount()
  key("return")
  await waitFor(() => expect(container.textContent).toContain("Review two"))
  await act(async () => __fireInput("t", {}))
  expect(container.textContent).not.toContain("Review two")
  key("escape")
  expect(container.textContent).toContain("Review two")
  expect(preview).toHaveBeenCalledTimes(1)
  expect(install).not.toHaveBeenCalled()
  key("return")
  await waitFor(() => expect(container.textContent).toContain("Review three"))
  expect(install).toHaveBeenCalledWith("a/two@" + "a".repeat(40), expect.anything())
})
it("waits for a cancelled disk swap before allowing a retry", async () => {
  const { container, install, preview } = mount()
  let finish!: (value: { id: string }) => void
  install.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve
      })
  )
  key("return")
  await waitFor(() => expect(container.textContent).toContain("Review two"))
  key("return")
  await waitFor(() => expect(install).toHaveBeenCalledTimes(1))
  key("escape")
  key("return")
  expect(preview).toHaveBeenCalledTimes(1)
  await act(async () => finish({ id: "two" }))
  await waitFor(() => expect(container.textContent).toContain("Stopped"))
  key("return")
  await waitFor(() => expect(container.textContent).toContain("Review three"))
  expect(preview.mock.calls.map(([ref]) => ref)).toEqual(["a/two", "a/three"])
  expect(install).toHaveBeenCalledTimes(1)
})

it("stops at the first failure and obtains a fresh review on retry", async () => {
  const { container, install, preview } = mount()
  install.mockRejectedValueOnce(new Error("disk full"))
  key("return")
  await waitFor(() => expect(container.textContent).toContain("Review two"))
  key("return")
  await waitFor(() => expect(container.textContent).toContain("disk full"))
  expect(preview).toHaveBeenCalledTimes(1)
  key("return")
  await waitFor(() => expect(container.textContent).toContain("Review two"))
  expect(preview.mock.calls.map(([ref]) => ref)).toEqual(["a/two", "a/two"])
})
it("skips installed members, confirms pins separately and resumes only unfinished members", async () => {
  const { container, install, preview } = mount()
  expect(container.textContent).toContain("gone")
  expect(preview).not.toHaveBeenCalled()
  key("return")
  await waitFor(() => expect(container.textContent).toContain("Review two"))
  expect(install).not.toHaveBeenCalled()
  key("return")
  await waitFor(() => expect(container.textContent).toContain("Review three"))
  expect(install).toHaveBeenCalledWith("a/two@" + "a".repeat(40), expect.anything())
  key("escape")
  expect(container.textContent).toContain("Stopped")
  expect(install).toHaveBeenCalledTimes(1)
  key("return")
  await waitFor(() => expect(container.textContent).toContain("Review three"))
  expect(preview).toHaveBeenCalledTimes(3)
  key("return")
  await waitFor(() => expect(install).toHaveBeenCalledTimes(2))
  await waitFor(() => expect(container.textContent).toContain("Preset results"))
  expect(install).toHaveBeenCalledTimes(2)
  expect(preview.mock.calls.map(([ref]) => ref)).toEqual(["a/two", "a/three", "a/three"])
})
