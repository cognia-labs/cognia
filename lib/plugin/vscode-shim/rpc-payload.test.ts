import {
  assertExtensionPermission,
  rpcObject,
  rpcOwnedPayload,
  rpcRequiredString,
} from "./rpc-payload"

describe("vscode-shim rpc-payload helpers", () => {
  const ctx = { pluginId: "ext.a", method: "test", requestId: 1 }

  it("validates plain object payloads", () => {
    expect(rpcObject({ ok: true })).toEqual({ ok: true })
    expect(() => rpcObject(null)).toThrow("VS Code RPC payload must be an object")
    expect(() => rpcObject([])).toThrow("VS Code RPC payload must be an object")
    expect(() => rpcObject("str")).toThrow("VS Code RPC payload must be an object")
  })

  it("enforces extensionId ownership when supplied", () => {
    expect(rpcOwnedPayload({ value: 1 }, ctx)).toEqual({ value: 1 })
    expect(rpcOwnedPayload({ extensionId: "ext.a", value: 1 }, ctx)).toEqual({
      extensionId: "ext.a",
      value: 1,
    })
    expect(() => rpcOwnedPayload({ extensionId: "ext.b" }, ctx)).toThrow(
      "VS Code RPC extension ownership mismatch: ext.b != ext.a"
    )
  })

  it("requires non-empty string fields", () => {
    expect(rpcRequiredString({ id: "abc" }, "id")).toBe("abc")
    expect(() => rpcRequiredString({ id: "" }, "id")).toThrow(
      "VS Code RPC payload requires non-empty id"
    )
    expect(() => rpcRequiredString({}, "id")).toThrow("VS Code RPC payload requires non-empty id")
  })

  it("checks granted extension permissions", async () => {
    await expect(
      assertExtensionPermission(async () => ["clipboard:read"], "ext.a", "clipboard:read")
    ).resolves.toBeUndefined()
    await expect(
      assertExtensionPermission(async () => [], "ext.a", "clipboard:write")
    ).rejects.toThrow("VS Code extension ext.a requires permission clipboard:write")
  })
})
