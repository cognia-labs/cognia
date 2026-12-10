import plugin, { formatText } from "./index"
// eslint-disable-next-line @typescript-eslint/no-require-imports
const utilsModule = require("./utils.cjs") as {
  default: (ctx: unknown) => { exports: { formatText: typeof formatText }; dispose: () => void }
}

describe("cognia-plugin-template-library", () => {
  it("formats text via the RPC helper", () => {
    expect(formatText("  hello  ")).toBe("hello")
    expect(formatText("  hello  ", { uppercase: true })).toBe("HELLO")
  })

  it("exposes formatText over ctx.events.ipc during activate", () => {
    const expose = jest.fn()
    plugin.activate({ events: { ipc: { expose } } } as never)
    expect(expose).toHaveBeenCalledWith(
      expect.objectContaining({ formatText: expect.any(Function) })
    )
  })

  it("returns exports and dispose from the direct CJS module factory", () => {
    const instance = utilsModule.default({})
    expect(instance.exports.formatText("  world  ", { uppercase: true })).toBe("WORLD")
    expect(typeof instance.dispose).toBe("function")
  })
})
