/** @jest-environment node */
import { loadPluginStyles } from "./plugin-stylesheet"

test.each(["__COGNIA_HEADLESS__", "__COGNIA_CLI__"])(
  "a host without a page does not read a plugin's stylesheet (%s)",
  async (marker) => {
    const globals = globalThis as Record<string, unknown>
    const readFile = jest.fn(async () => ".badge { color: red }")
    globals[marker] = true
    try {
      await expect(
        loadPluginStyles({
          pluginId: "demo",
          pluginRoot: "/plugins/demo",
          stylesEntry: "dist/plugin.css",
          readFile,
        })
      ).resolves.toBe(false)
      expect(readFile).not.toHaveBeenCalled()
    } finally {
      delete globals[marker]
    }
  }
)
