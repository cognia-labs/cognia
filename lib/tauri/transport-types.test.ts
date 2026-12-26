import { WebStubTransport } from "./transport-web"
import {
  traceparentHeaderValue,
  HOST_ENVIRONMENT_SETUP_OPTION,
  transportCommandTimeoutMs,
  type Transport,
} from "./transport-types"

it("carries only a W3C-shaped traceparent, which is also a safe header value", () => {
  const valid = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"
  expect(traceparentHeaderValue(` ${valid} `)).toBe(valid)
  expect(traceparentHeaderValue(undefined)).toBeUndefined()
  expect(traceparentHeaderValue("")).toBeUndefined()
  // A CR/LF would make `fetch` throw on the header and fail the whole call.
  expect(traceparentHeaderValue(`${valid}\r\nx-injected: 1`)).toBeUndefined()
  expect(
    traceparentHeaderValue("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7")
  ).toBeUndefined()
})

it("extends code-server startup without changing other command deadlines", () => {
  expect(transportCommandTimeoutMs("codeserver_ensure")).toBe(300_000)
  expect(transportCommandTimeoutMs("codeserver_status")).toBe(30_000)
  expect(transportCommandTimeoutMs("codeserver_stop")).toBe(30_000)
  expect(transportCommandTimeoutMs("agent_send")).toBe(30_000)
})

it.each([
  ["video_get_info", 90_000],
  ["plugin_media_get_video_frame", 180_000],
  ["video_analyze", 660_000],
  ["video_trim", 1_260_000],
  ["plugin_media_concatenate_videos", 3_300_000],
  ["plugin_media_export_video", 3_300_000],
  ["plugin_media_add_transition", 90_000],
  ["plugin_media_read_chunk", 30_000],
  ["plugin_media_close_transfer", 30_000],
  ["video_cleanup_analysis", 30_000],
  ["plugin_cogpack_transfer_install", 330_000],
  ["plugin_cogpack_install_staged", 330_000],
  ["plugin_cogpack_upload_write", 30_000],
])("allows %s to complete within its native processing budget", (command, deadline) => {
  expect(transportCommandTimeoutMs(command)).toBe(deadline)
})

it("keeps concrete transports on the asynchronous, idempotent public contract", async () => {
  const transport: Transport = new WebStubTransport()
  const call = transport.call(
    "contract_probe",
    {},
    {
      idempotencyKey: "probe-1",
      signal: new AbortController().signal,
    }
  )

  expect(call).toBeInstanceOf(Promise)
  await expect(call).rejects.toThrow("contract_probe")

  const unsubscribe = transport.subscribe("contract:event", () => {})
  expect(() => {
    unsubscribe()
    unsubscribe()
  }).not.toThrow()
})

it("keeps remote bootstrap deadline beyond the native initialization and cleanup cap", () => {
  expect(transportCommandTimeoutMs("project_environment_execute")).toBe(3_620_000)
  expect(transportCommandTimeoutMs("project_environment_execute")).toBeGreaterThan(3_605_000)
  expect(transportCommandTimeoutMs("shell_exec")).toBe(30_000)
  // A send waits as long only when the Host runs a setup before the turn.
  const send = (options: unknown) => transportCommandTimeoutMs("agent_send", { options })
  expect(send({ [HOST_ENVIRONMENT_SETUP_OPTION]: true })).toBeGreaterThan(3_660_000)
  expect(send({ [HOST_ENVIRONMENT_SETUP_OPTION]: "yes" })).toBe(30_000)
  expect(send(undefined)).toBe(30_000)
})

it("waits for a task shell command's whole hour plus its runtime preparation", () => {
  // The Host's cap is one hour once the command starts (ADR-0224 A8).
  expect(transportCommandTimeoutMs("environment_task_shell_exec")).toBeGreaterThan(3_600_000)
  expect(transportCommandTimeoutMs("environment_task_shell_release")).toBe(30_000)
})

describe("W3C traceparent validation and minting (F06)", () => {
  it("mints valid lowercase version-00 traceparents and rejects malformed/all-zero/uppercase values", async () => {
    const { mintW3cTraceparent, traceparentHeaderValue } = await import("./transport-types")
    const minted = mintW3cTraceparent()
    expect(traceparentHeaderValue(minted)).toBe(minted)
    // Reject non-00 version, uppercase hex, all-zero trace-id, and all-zero parent-id.
    expect(
      traceparentHeaderValue("01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01")
    ).toBeUndefined()
    expect(
      traceparentHeaderValue("00-4BF92F3577B34DA6A3CE929D0E0E4736-00f067aa0ba902b7-01")
    ).toBeUndefined()
    expect(traceparentHeaderValue(`00-${"0".repeat(32)}-00f067aa0ba902b7-01`)).toBeUndefined()
    expect(
      traceparentHeaderValue(`00-4bf92f3577b34da6a3ce929d0e0e4736-${"0".repeat(16)}-01`)
    ).toBeUndefined()
  })
})

it("allows blocking managed process operations to finish without extending other plugin calls", () => {
  for (const api of ["shell:read", "shell:wait", "shell:write"]) {
    expect(transportCommandTimeoutMs("plugin_api_invoke", { request: { api } })).toBe(690_000)
  }
  for (const api of ["shell:spawn", "shell:kill", "shell:release", "db:query"]) {
    expect(transportCommandTimeoutMs("plugin_api_invoke", { request: { api } })).toBe(30_000)
  }
})

it("waits for a program or a server that a plugin endpoint may use for two minutes", () => {
  for (const api of ["endpoint:run", "endpoint:fetch"]) {
    expect(transportCommandTimeoutMs("plugin_api_invoke", { request: { api } })).toBe(150_000)
  }
  expect(
    transportCommandTimeoutMs("plugin_api_invoke", { request: { api: "endpoint:list" } })
  ).toBe(30_000)
  for (const [command, slow, quick] of [
    ["discovery_read", ["records", "worktree_sources"], ["overview", "cancel", "sign_in_status"]],
    ["discovery_mutate", ["action_run", "remove"], ["add_prepare", "add_confirm"]],
    ["mcp_sign_in", ["start", "complete"], ["cancel"]],
  ] as const) {
    for (const op of slow) expect(transportCommandTimeoutMs(command, { op })).toBe(150_000)
    // A person waits in a dialog for these, also when the connection is lost.
    for (const op of quick) expect(transportCommandTimeoutMs(command, { op })).toBe(30_000)
  }
})
