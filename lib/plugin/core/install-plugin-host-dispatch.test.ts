import {
  getPluginHostDispatch,
  installPluginHostDispatch,
  isPluginHostDispatchInstalled,
} from "@cognia/plugin-contract/lib/plugin/core/plugin-host-dispatch"
import { hostPluginDispatch, installHostPluginDispatch } from "./install-plugin-host-dispatch"

const dispatchSlashCommand = jest.fn()
const bindPluginShortcut = jest.fn()
const execute = jest.fn()

jest.mock("@/lib/slash-commands/registry", () => ({
  dispatchSlashCommand: (...args: unknown[]) => dispatchSlashCommand(...args),
}))
jest.mock("@/lib/plugin/shortcuts/plugin-shortcut-bridge", () => ({
  bindPluginShortcut: (...args: unknown[]) => bindPluginShortcut(...args),
}))
jest.mock("@/stores/plugin-runtime", () => ({
  usePluginStore: {
    getState: () => ({
      plugins: { acme: { commands: [{ id: "acme.open", execute }] } },
    }),
  },
}))

const invokePluginCommand = jest.fn()
jest.mock("@/lib/plugin/messaging/hooks-system", () => ({
  getPluginLifecycleHooks: () => ({
    invokePluginCommand: (...args: unknown[]) => invokePluginCommand(...args),
  }),
}))

afterEach(() => installPluginHostDispatch(null))

it("installs the host dispatcher into the contract seam", () => {
  installHostPluginDispatch()
  expect(isPluginHostDispatchInstalled()).toBe(true)
  expect(getPluginHostDispatch()).toBe(hostPluginDispatch)
})

it("forwards slash lines to the host slash registry", async () => {
  dispatchSlashCommand.mockResolvedValueOnce({ message: "done" })
  await expect(
    hostPluginDispatch.dispatchSlashCommand("/x a", { signal: undefined })
  ).resolves.toEqual({
    message: "done",
  })
  expect(dispatchSlashCommand).toHaveBeenCalledWith("/x a", { signal: undefined })
})

it("forwards selection dispatch ownership and verification", async () => {
  const selection = { pluginId: "acme", verify: async () => () => {} }
  await hostPluginDispatch.dispatchSlashCommand("/x a", {}, selection)
  expect(dispatchSlashCommand).toHaveBeenCalledWith("/x a", {}, selection)
})

it("finds a plugin's own manifest command in the plugin store", async () => {
  await expect(hostPluginDispatch.findManifestCommand("acme", "acme.open")).resolves.toMatchObject({
    id: "acme.open",
  })
  await expect(hostPluginDispatch.findManifestCommand("acme", "other")).resolves.toBeUndefined()
  await expect(
    hostPluginDispatch.findManifestCommand("ghost", "acme.open")
  ).resolves.toBeUndefined()
})

it("hands a selection to the owning plugin's command and returns its answer", async () => {
  const command = await hostPluginDispatch.findManifestCommand("acme", "acme.open")
  const invocation = { surface: "selection", selection: { candidateId: "c", text: "hi" } } as never
  invokePluginCommand.mockResolvedValueOnce({ handled: true, message: "summary" })
  await expect(command!.execute(invocation)).resolves.toMatchObject({ message: "summary" })
  expect(invokePluginCommand).toHaveBeenCalledWith("acme", "open", [], { quickAction: invocation })
  expect(execute).not.toHaveBeenCalled()

  invokePluginCommand.mockResolvedValueOnce(null)
  await expect(command!.execute(invocation)).rejects.toThrow("acme.open did not handle")
})

it("runs a manifest command started elsewhere the way the palette does", async () => {
  const command = await hostPluginDispatch.findManifestCommand("acme", "acme.open")
  await command!.execute()
  expect(execute).toHaveBeenCalledTimes(1)
})

it("binds accelerators through the plugin shortcut bridge", async () => {
  const dispose = jest.fn()
  bindPluginShortcut.mockResolvedValueOnce(dispose)
  const request = { pluginId: "acme", chord: "Ctrl+K", existingCommandId: "qa:acme:x" }
  await expect(hostPluginDispatch.bindPluginShortcut(request)).resolves.toBe(dispose)
  expect(bindPluginShortcut).toHaveBeenCalledWith(request)
})
