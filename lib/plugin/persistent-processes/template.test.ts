import type { PluginPersistentProcessDef } from "@cognia/plugin-contract/types/plugin/index"

import { bindProcess, describeProcessCommand } from "./template"

const def = (change: Partial<PluginPersistentProcessDef> = {}): PluginPersistentProcessDef => ({
  id: "api",
  label: "API",
  scope: "workspace",
  program: { kind: "requires", name: "serve" },
  argv: [
    { literal: "run" },
    { port: "http", prefix: "--port=" },
    { param: "model", eachPrefixedBy: "--model" },
  ],
  parameters: {
    type: "object",
    properties: { model: { type: "string" }, count: { type: "number", maximum: 10 } },
    required: ["model"],
  },
  ports: [{ name: "http" }],
  ready: { kind: "listen", port: "http" },
  ...change,
})

describe("bindProcess", () => {
  it("fills one argument per parameter and leaves the ports to the Host", async () => {
    const bound = await bindProcess(def({ keyParam: "model" }), "/plugin", {
      params: { model: "a b; rm" },
      directory: "apps/web/",
    })
    expect(bound.args).toEqual([
      { text: "run" },
      { port: "http", prefix: "--port=" },
      { text: "--model" },
      { text: "a b; rm" },
    ])
    expect(bound).toMatchObject({ key: "a b; rm", directory: "apps/web", env: {} })
  })

  it("names the same start the same, and another one differently", async () => {
    const digest = async (params: Record<string, unknown>, directory?: string) =>
      (await bindProcess(def(), "/plugin", { params, directory })).optionsDigest
    const one = await digest({ model: "a" })
    expect(await digest({ model: "a" }, ".")).toBe(one)
    expect(await digest({ model: "b" })).not.toBe(one)
    expect(await digest({ model: "a" }, "sub")).not.toBe(one)
  })

  it("puts the plugin's directory into literals and variables, never into a value", async () => {
    const bound = await bindProcess(
      def({
        argv: [{ literal: "${COGNIA_PLUGIN_ROOT}/main.js" }, { param: "model" }],
        env: { CONFIG: "${COGNIA_PLUGIN_ROOT}/c.json", MODE: "dev", API: { port: "http" } },
      }),
      "/plugin",
      { params: { model: "${COGNIA_PLUGIN_ROOT}" } }
    )
    expect(bound.args).toEqual([{ text: "/plugin/main.js" }, { text: "${COGNIA_PLUGIN_ROOT}" }])
    // The Host reads the other two from the declaration.
    expect(bound.env).toEqual({ CONFIG: "/plugin/c.json" })
  })

  it.each([
    ["a missing parameter", {}, "model"],
    ["a parameter of another type", { model: 4 }, "model"],
    ["a value that the schema does not list", { model: "a", count: 11 }, "count"],
    ["an unknown parameter", { model: "a", port: 1 }, '"port" is no parameter'],
    ["a value that would be a flag", { model: "--eval=1" }, 'must not start with "-"'],
  ])("refuses %s", async (_name, params, message) => {
    await expect(bindProcess(def(), "/plugin", { params })).rejects.toThrow(message)
  })

  it("refuses a schema that it cannot check, instead of skipping the check", async () => {
    const parameters = { type: "object", properties: {}, if: {}, then: {} }
    await expect(
      bindProcess(def({ argv: [], parameters } as never), "/plugin", {})
    ).rejects.toThrow("cannot be checked")
  })

  it("lets a negative number through, which is no flag", async () => {
    const bound = await bindProcess(def({ argv: [{ param: "count" }] }), "/plugin", {
      params: { model: "a", count: -1 },
    })
    expect(bound.args).toEqual([{ text: "-1" }])
  })

  it("refuses a directory that names its own root", async () => {
    await expect(
      bindProcess(def(), "/plugin", { params: { model: "a" }, directory: "/etc" })
    ).rejects.toMatchObject({ reason: "directory_outside_workspace" })
  })
})

describe("describeProcessCommand", () => {
  it.each([
    [{ kind: "requires", name: "serve" }, "serve"],
    [{ kind: "plugin-dir", relPath: "bin/my tool" }, '"bin/my tool"'],
    [{ kind: "workspace", relPaths: ["a/x", "b/x"] }, "a/x | b/x"],
    [{ kind: "plugin-python", module: "server" }, "python -m server"],
  ] as const)("shows the program %j", (program, shown) => {
    expect(
      describeProcessCommand({ program: program as PluginPersistentProcessDef["program"] }, [
        { text: "two words" },
        { port: "http", prefix: "--port=" },
      ])
    ).toBe(`${shown} "two words" --port=<http>`)
  })
})
