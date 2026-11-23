/** @jest-environment jsdom */

jest.mock("@tauri-apps/api/core", () => ({ invoke: jest.fn() }))

import { invoke } from "@tauri-apps/api/core"
import {
  configureTauriSidecarTelemetry,
  createTauriOtlpFetch,
  readTauriNativeOtlpExportStatus,
} from "./tauri-fetch-shim"

const invokeMock = invoke as jest.MockedFunction<typeof invoke>

function exportResult(
  status: number,
  over: Partial<{ body: string; bodyTruncated: boolean; retryAfter: string | null }> = {}
) {
  return {
    status,
    accepted: status >= 200 && status < 300,
    body: "",
    bodyTruncated: false,
    retryAfter: null,
    ...over,
  }
}

describe("createTauriOtlpFetch", () => {
  beforeEach(() => invokeMock.mockReset())

  it("forwards the body and non-sensitive headers through telemetry_otlp_export", async () => {
    invokeMock.mockResolvedValue(exportResult(202))
    const fetchImpl = createTauriOtlpFetch({
      credential: { kind: "grafanaCloud", instanceId: "1234567" },
      traceparent: `00-${"a".repeat(32)}-${"b".repeat(16)}-01`,
    })

    const response = await fetchImpl("https://collector.example/v1/traces", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Tenant": "prod" },
      body: '{"resourceSpans":[]}',
    })

    expect(response.status).toBe(202)
    expect(invokeMock).toHaveBeenCalledWith("telemetry_otlp_export", {
      requestId: expect.any(String),
      endpoint: "https://collector.example/v1/traces",
      body: '{"resourceSpans":[]}',
      headers: { "content-type": "application/json", "x-tenant": "prod" },
      credential: { kind: "grafanaCloud", instanceId: "1234567" },
      traceparent: `00-${"a".repeat(32)}-${"b".repeat(16)}-01`,
    })
  })

  it("rejects secrets in renderer-supplied headers before IPC", async () => {
    const fetchImpl = createTauriOtlpFetch({ credential: { kind: "none" } })
    await expect(
      fetchImpl("https://collector.example/v1/traces", {
        method: "POST",
        headers: { Authorization: "Bearer leaked" },
        body: "{}",
      })
    ).rejects.toThrow(/sensitive header/i)
    expect(invokeMock).not.toHaveBeenCalled()
  })

  it("passes only the PostHog public project token through the typed credential seam", async () => {
    invokeMock.mockResolvedValue(exportResult(202))
    const fetchImpl = createTauriOtlpFetch({
      credential: { kind: "posthog", projectToken: "phc_project" },
    })
    await fetchImpl("https://us.i.posthog.com/i/v0/ai/otel", {
      method: "POST",
      body: '{"resourceSpans":[]}',
    })
    expect(invokeMock).toHaveBeenCalledWith(
      "telemetry_otlp_export",
      expect.objectContaining({
        credential: { kind: "posthog", projectToken: "phc_project" },
        headers: {},
      })
    )
  })

  it("maps rejected exports to an HTTP-shaped response with Retry-After", async () => {
    invokeMock.mockResolvedValue(exportResult(503, { retryAfter: "12" }))
    const response = await createTauriOtlpFetch({ credential: { kind: "none" } })(
      "http://localhost:4318/v1/traces",
      { method: "POST", body: "{}" }
    )
    expect(response.ok).toBe(false)
    expect(response.status).toBe(503)
    expect(response.headers.get("Retry-After")).toBe("12")
  })

  it("passes the receiver body through so a partial rejection is readable", async () => {
    const partial = '{"partialSuccess":{"rejectedSpans":"1","errorMessage":"bad span"}}'
    invokeMock.mockResolvedValue(exportResult(200, { body: partial }))
    const response = await createTauriOtlpFetch({ credential: { kind: "none" } })(
      "http://localhost:4318/v1/traces",
      { method: "POST", body: "{}" }
    )
    expect(response.ok).toBe(true)
    await expect(response.text()).resolves.toBe(partial)
    expect(response.headers.get("Retry-After")).toBeNull()
  })

  it("builds a null-body response for 204 instead of throwing", async () => {
    invokeMock.mockResolvedValue(exportResult(204, { body: "" }))
    const response = await createTauriOtlpFetch({ credential: { kind: "none" } })(
      "http://localhost:4318/v1/traces",
      { method: "POST", body: "{}" }
    )
    expect(response.status).toBe(204)
    await expect(response.text()).resolves.toBe("")
  })

  it("cancels the native request when its AbortSignal is withdrawn", async () => {
    let requestId = ""
    invokeMock.mockImplementation((command, args) => {
      if (command === "telemetry_otlp_cancel") return Promise.resolve(true)
      requestId = String((args as { requestId?: unknown }).requestId)
      return new Promise(() => {})
    })
    const controller = new AbortController()
    const pending = createTauriOtlpFetch({ credential: { kind: "none" } })(
      "http://localhost:4318/v1/traces",
      { method: "POST", body: "{}", signal: controller.signal }
    )

    controller.abort()

    await expect(pending).rejects.toMatchObject({ name: "AbortError" })
    expect(invokeMock).toHaveBeenNthCalledWith(2, "telemetry_otlp_cancel", { requestId })
  })

  it("accepts URL inputs and rejects unsupported request shapes", async () => {
    invokeMock.mockResolvedValue(exportResult(200))
    const fetchImpl = createTauriOtlpFetch({ credential: { kind: "none" } })
    await fetchImpl(new URL("http://localhost:4318/v1/traces"), { method: "POST", body: "{}" })
    await fetchImpl({ url: "http://localhost:4318/v1/traces" } as Request, {
      method: "POST",
      body: "{}",
    })
    await fetchImpl("http://localhost:4318/v1/traces")
    await expect(fetchImpl("http://localhost", { method: "GET" })).rejects.toThrow(/POST/)
    await expect(
      fetchImpl("http://localhost", { method: "POST", body: new Blob(["x"]) })
    ).rejects.toThrow(/string body/)
    const controller = new AbortController()
    controller.abort()
    await expect(
      fetchImpl("http://localhost", { method: "POST", signal: controller.signal })
    ).rejects.toMatchObject({ name: "AbortError" })
  })
})

it("configures sidecar telemetry without ever restarting the sidecar", async () => {
  for (const changed of [true, false]) {
    invokeMock.mockReset()
    invokeMock.mockResolvedValue(changed)
    await configureTauriSidecarTelemetry({
      enabled: changed,
      endpoint: "http://localhost:4318/v1/traces",
      headers: {},
      serviceName: "cognia-sidecar",
      environment: "development",
      credential: { kind: "none" },
    })
    expect(invokeMock).toHaveBeenCalledTimes(1)
    expect(invokeMock).toHaveBeenCalledWith("telemetry_configure_sidecar", expect.any(Object))
    expect(invokeMock).not.toHaveBeenCalledWith("claude_restart_sidecar")
  }
})

it("reads whether the Host includes the native exporter, defaulting to not built", async () => {
  invokeMock.mockReset()
  invokeMock.mockResolvedValueOnce({ built: false })
  await expect(readTauriNativeOtlpExportStatus()).resolves.toEqual({ built: false })
  expect(invokeMock).toHaveBeenCalledWith("telemetry_native_export_status")

  invokeMock.mockResolvedValueOnce({ built: true })
  await expect(readTauriNativeOtlpExportStatus()).resolves.toEqual({ built: true })

  // A malformed answer never reads as "built".
  invokeMock.mockResolvedValueOnce({ built: "yes" })
  await expect(readTauriNativeOtlpExportStatus()).resolves.toEqual({ built: false })
})
