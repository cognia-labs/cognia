// The one telemetry session a sidecar process runs: set by
// `configureTelemetry`, cleared by `shutdownTelemetry`, and read by the span
// processors, the per-call AI SDK options and the Claude Code child env.

import type { ContentConsent, OtlpDestination } from "./config.ts"

export type { ContentConsent } from "./config.ts"

export interface TelemetrySession {
  /** At least one destination is live. False means telemetry is silent. */
  active: boolean
  installationId: string
  consent: ContentConsent
  /** The generic OTLP destination, which the Claude Code child exports to as well. */
  otlp: OtlpDestination | null
  environment: string
}

export const telemetrySession: TelemetrySession = {
  active: false,
  installationId: "",
  consent: { model: false, tool: false },
  otlp: null,
  environment: "",
}
