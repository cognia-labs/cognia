import {
  validatePersistentProcesses,
  validateProcessAccessRules,
  validateProcessPanel,
} from "./persistent-process-validation"

const base = {
  id: "api",
  label: "API server",
  scope: "workspace",
  program: { kind: "workspace", relPaths: ["bin/serve"] },
  argv: [{ param: "mode" }, { port: "http" }],
  parameters: { type: "object", properties: { mode: { type: "string" } } },
  ports: [{ name: "http" }],
  ready: { kind: "http", port: "http", path: "/health" },
}

type Change = Record<string, unknown>

function codes(change: Change, manifest: Change = {}): string[] {
  const found: string[] = []
  validatePersistentProcesses(
    {
      permissions: ["process:persistent"],
      persistentProcesses: [{ ...base, ...change }],
      ...manifest,
    },
    (_field, code) => found.push(code.replace("manifest.persistentProcesses.", ""))
  )
  return found
}

describe("validatePersistentProcesses", () => {
  it("needs the permission and unique ids", () => {
    expect(codes({}, { permissions: [] })).toEqual(["permission.missing"])
    expect(codes({}, { persistentProcesses: [base, base] })).toEqual(["id.duplicate"])
    expect(codes({}, { persistentProcesses: {} })).toEqual(["invalid"])
    expect(codes({}, { persistentProcesses: Array(17).fill(null) })).toContain("tooMany")
  })

  it("names the token, parameter or port that is wrong", () => {
    expect(codes({ argv: undefined })).toEqual(["argv.missing"])
    expect(codes({ argv: [{ literal: "a", param: "mode" }] })).toEqual(["argv.token.invalid"])
    expect(codes({ argv: [{ param: "toString" }] })).toEqual(["argv.param.undeclared"])
    expect(codes({ argv: [{ port: "debug" }] })).toEqual(["argv.port.undeclared"])
    expect(codes({ keyParam: "device" })).toEqual(["keyParam.undeclared"])
    expect(codes({ parameters: { type: "string" }, argv: [] })).toEqual(["parameters.invalid"])
    expect(codes({ preview: { port: "debug" } })).toEqual(["preview.invalid"])
    expect(codes({ label: " " })).toEqual(["label.missing"])
    expect(codes({ startTimeoutMs: 300_001 })).toEqual(["startTimeoutMs.invalid"])
  })

  it("accepts a program only from a place that was declared", () => {
    const program = (value: Change) => codes({ program: value })
    expect(program({ kind: "requires", name: "serve" })).toEqual(["program.name.undeclared"])
    expect(
      codes(
        { program: { kind: "requires", name: "serve" } },
        { requires: { binaries: [{ name: "serve" }] } }
      )
    ).toEqual([])
    for (const relPath of ["../tool", "/bin/sh", "C:\\tool", "a/../../b", ""]) {
      expect(program({ kind: "plugin-dir", relPath })).toEqual(["program.relPath.invalid"])
      expect(program({ kind: "workspace", relPaths: ["bin/ok", relPath] })).toEqual([
        "program.relPaths.invalid",
      ])
    }
    expect(program({ kind: "plugin-python", module: "a; import os" })).toEqual([
      "program.module.invalid",
    ])
  })
})

describe("validateProcessAccessRules", () => {
  const check = (rules: unknown) => {
    const found: string[] = []
    validateProcessAccessRules(rules, [base], (_field, code) =>
      found.push(code.replace("manifest.networkAccess.processes.", ""))
    )
    return found
  }
  const rule = { process: "api", port: "http", methods: ["GET"], paths: ["/status*"] }

  it("ties a rule to a declared process and port", () => {
    expect(check([rule])).toEqual([])
    expect(check([{ ...rule, process: "other" }])).toEqual(["target.undeclared"])
    expect(check([{ ...rule, port: "debug" }])).toEqual(["target.undeclared"])
    expect(check([{ ...rule, methods: ["get"], paths: ["status"] }])).toEqual([
      "methods.invalid",
      "paths.invalid",
    ])
    expect(check({})).toEqual(["invalid"])
  })
})

describe("validateProcessPanel", () => {
  const check = (panel: Change, change: Change = {}) => {
    const found: string[] = []
    validateProcessPanel(
      { kind: "process", process: "api", resourceKinds: ["session"], ...panel },
      [{ ...base, ...change }],
      (_severity, code) => found.push(code)
    )
    return found
  }
  const required = {
    parameters: {
      type: "object",
      properties: { mode: { type: "string" } },
      required: ["mode"],
    },
  }

  it("names a declared process", () => {
    expect(check({})).toEqual([])
    expect(check({ process: "other" })).toEqual(["process.unknown"])
    expect(check({ process: undefined })).toEqual(["process.unknown"])
  })

  it("needs a tool that supplies required parameters", () => {
    expect(check({}, required)).toEqual(["startTool.missing"])
    expect(check({ startTool: "start_api" }, required)).toEqual([])
    expect(check({ startTool: "" })).toEqual(["startTool.invalid"])
  })

  it("shows a workspace's process only next to something of a conversation", () => {
    const kinds = { resourceKinds: ["session", "artifact", "canvas-document"] }
    expect(check(kinds)).toEqual([])
    expect(check({ resourceKinds: ["session", "workflow"] })).toEqual(["process.resourceKinds"])
    expect(check({ resourceKinds: ["workflow"] }, { scope: "app" })).toEqual([])
  })
})
