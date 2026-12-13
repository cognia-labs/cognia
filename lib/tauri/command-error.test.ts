import {
  parseInvokeError,
  isCommandErrorEnvelope,
  isUnregisteredCommandError,
  CommandInvokeError,
  rethrowInvokeError,
} from "./command-error"

describe("isCommandErrorEnvelope", () => {
  it("accepts the full envelope and the retryable-less variant", () => {
    expect(isCommandErrorEnvelope({ code: "timeout", message: "slow", retryable: true })).toBe(true)
    expect(isCommandErrorEnvelope({ code: "x", message: "y" })).toBe(true)
  })

  it("rejects non-objects and near-misses", () => {
    expect(isCommandErrorEnvelope("timeout: slow")).toBe(false)
    expect(isCommandErrorEnvelope(null)).toBe(false)
    expect(isCommandErrorEnvelope({ code: 1, message: "y" })).toBe(false)
    expect(isCommandErrorEnvelope({ code: "x", message: "y", retryable: "yes" })).toBe(false)
    expect(isCommandErrorEnvelope({ message: "y" })).toBe(false)
  })
})

describe("parseInvokeError", () => {
  it("decodes a structured envelope", () => {
    expect(parseInvokeError({ code: "timeout", message: "op timed out", retryable: true })).toEqual(
      { code: "timeout", message: "op timed out", retryable: true, structured: true }
    )
  })

  it("decodes a Host problem document, taking detail as the message", () => {
    expect(
      parseInvokeError({
        type: "https://cognia.dev/problems/command_renamed",
        title: "Gone",
        status: 410,
        detail: "session_list is now session.list",
        code: "command_renamed",
        requestId: "req-1",
        retryable: false,
        details: { replacement: "session.list" },
      })
    ).toEqual({
      code: "command_renamed",
      message: "session_list is now session.list",
      retryable: false,
      structured: true,
    })
  })

  it("defaults retryable to false when the envelope omits it", () => {
    expect(parseInvokeError({ code: "install_error", message: "bad vsix" })).toMatchObject({
      retryable: false,
      structured: true,
    })
  })

  it("degrades gracefully for legacy string rejections", () => {
    expect(parseInvokeError("Task not found: t1")).toEqual({
      code: "unknown",
      message: "Task not found: t1",
      retryable: false,
      structured: false,
    })
  })

  it("degrades gracefully for Error instances and arbitrary values", () => {
    expect(parseInvokeError(new Error("boom"))).toMatchObject({
      code: "unknown",
      message: "boom",
      structured: false,
    })
    expect(parseInvokeError(42)).toMatchObject({ message: "42", structured: false })
    expect(parseInvokeError(undefined)).toMatchObject({ message: "undefined" })
  })
})

describe("CommandInvokeError / rethrowInvokeError", () => {
  it("carries code/retryable while remaining an Error", () => {
    const err = new CommandInvokeError(
      parseInvokeError({ code: "timeout", message: "slow", retryable: true })
    )
    expect(err).toBeInstanceOf(Error)
    expect(err.message).toBe("slow")
    expect(err.code).toBe("timeout")
    expect(err.retryable).toBe(true)
  })

  it("rethrowInvokeError wraps any rejection shape", () => {
    expect(() => rethrowInvokeError("legacy failure")).toThrow(CommandInvokeError)
    try {
      rethrowInvokeError({ code: "io", message: "disk gone", retryable: true })
    } catch (e) {
      expect((e as CommandInvokeError).code).toBe("io")
      expect((e as CommandInvokeError).retryable).toBe(true)
    }
  })
})

describe("isUnregisteredCommandError", () => {
  const cmd = "artifact_app_entry_remove"

  // The exact strings tauri 2.12 rejects with: `Webview::on_message` and
  // `RuntimeAuthority::resolve_access_message`.
  it("recognises the handler miss and the debug ACL refusal in any window", () => {
    for (const label of ["main", "pet"]) {
      expect(isUnregisteredCommandError(`Command ${cmd} not found`, cmd, label)).toBe(true)
      expect(isUnregisteredCommandError(`${cmd} not allowed. Command not found`, cmd, label)).toBe(
        true
      )
    }
  })

  it("recognises the release ACL refusal only in the main window", () => {
    expect(isUnregisteredCommandError(`Command ${cmd} not allowed by ACL`, cmd, "main")).toBe(true)
    // A least-privilege window gets the same text for a registered command it
    // is not granted: that is a refusal, not a missing command.
    expect(isUnregisteredCommandError(`Command ${cmd} not allowed by ACL`, cmd, "pet")).toBe(false)
  })

  it("accepts the text carried by an Error", () => {
    expect(isUnregisteredCommandError(new Error(`Command ${cmd} not found`), cmd, "main")).toBe(
      true
    )
  })

  it("leaves every other rejection to propagate", () => {
    const refusals: unknown[] = [
      "entry is locked",
      `Command other_command not found`,
      `Command ${cmd} not found: extra`,
      `${cmd} not allowed on window "pet", webview "pet", URL: local`,
      `${cmd} explicitly denied on origin local`,
      `${cmd} not allowed. Permissions associated with this command: allow-all-app-commands`,
      { code: "unknown_command", message: `Command ${cmd} not found` },
      undefined,
    ]
    for (const refusal of refusals) {
      expect(isUnregisteredCommandError(refusal, cmd, "main")).toBe(false)
    }
  })
})
