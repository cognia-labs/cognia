import { readFileSync } from "node:fs"
import { join } from "node:path"
import { HOOK_EVENTS } from "./event-catalog"
import { HOOK_RUNTIME_CAPABILITIES, hookRuntimeCapability } from "./capabilities"

const SIDECAR = JSON.parse(
  readFileSync(join(__dirname, "..", "..", "..", "..", "..", "sidecar", "package.json"), "utf8")
) as { dependencies: Record<string, string> }

describe("HOOK_RUNTIME_CAPABILITIES", () => {
  it("pins every runtime to the shared 33-event identity", () => {
    for (const descriptor of Object.values(HOOK_RUNTIME_CAPABILITIES)) {
      expect(descriptor.events).toEqual(HOOK_EVENTS)
      expect(descriptor.events).toHaveLength(33)
    }
  })

  it("declares execution and outbound security instead of silently inferring it", () => {
    expect(hookRuntimeCapability("claude-agent-sdk")).toMatchObject({
      // The SDK this build pins, never a copy that goes stale (F08).
      version: SIDECAR.dependencies["@anthropic-ai/claude-agent-sdk"],
      ownership: "sdk-native",
      piiGate: "required",
      handlers: { command: "supported", http: "supported" },
    })
    expect(hookRuntimeCapability("cli")).toMatchObject({
      piiGate: "required",
      handlers: { command: "supported", http: "supported" },
    })
  })

  it("reports the model-backed handlers as supported only on the sidecar rail", () => {
    // `sidecar/dispatch/hook-native-executor.mjs` runs prompt/agent/mcp_tool as
    // nested `query()` calls; the Rust host deserializes them to `Unsupported`
    // and the CLI's own runner reports them as unable to run. This table is the ONLY
    // source the settings panel reads to decide which handler types a user may
    // pick, so an over-conservative entry hides working functionality and an
    // over-generous one offers a handler that will never run.
    for (const type of ["prompt", "agent", "mcp_tool"] as const) {
      expect(hookRuntimeCapability("claude-agent-sdk").handlers[type]).toBe("supported")
      expect(hookRuntimeCapability("rust-host").handlers[type]).toBe("unsupported")
      expect(hookRuntimeCapability("cli").handlers[type]).toBe("unsupported")
    }
  })

  it("describes the CLI fallback runner as the shared kernel it is", () => {
    // The CLI injects its config so a real turn runs on the sidecar rail; its
    // own runner is the same kernel, with command and HTTP handlers, the same
    // timeouts and the same outbound gate.
    const cli = hookRuntimeCapability("cli")
    const sidecar = hookRuntimeCapability("claude-agent-sdk")
    expect(cli.handlers.command).toBe("supported")
    expect(cli.handlers.http).toBe("supported")
    expect(cli.handlers.webhook).toBe("supported")
    expect(cli.handlers.plugin).toBe("unsupported")
    expect(cli.timeoutSeconds).toEqual(sidecar.timeoutSeconds)
  })
})
