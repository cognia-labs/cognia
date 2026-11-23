"use client"

import { useEffect, useState } from "react"

import { readTauriNativeOtlpExportStatus } from "@/lib/logging/transports/tauri-fetch-shim"
import { isTauri } from "@/lib/platform/detect"

/**
 * Whether the desktop Host can export its own (native Rust) traces and
 * metrics over OTLP.
 *
 * - `unavailable`: not the desktop app; there is no native exporter at all.
 * - `checking`: the Host has not answered yet.
 * - `built` / `not-built`: what `telemetry_native_export_status` reported.
 *   Desktop release builds are `not-built` (no `otel-export`), which is the
 *   inert state the settings card labels.
 * - `unknown`: the Host could not be asked.
 */
export type NativeOtlpExportState = "unavailable" | "checking" | "built" | "not-built" | "unknown"

export function useNativeOtlpExportStatus(): NativeOtlpExportState {
  const [state, setState] = useState<NativeOtlpExportState>(() =>
    isTauri() ? "checking" : "unavailable"
  )
  useEffect(() => {
    if (!isTauri()) return
    let cancelled = false
    readTauriNativeOtlpExportStatus().then(
      (status) => {
        if (!cancelled) setState(status.built ? "built" : "not-built")
      },
      () => {
        if (!cancelled) setState("unknown")
      }
    )
    return () => {
      cancelled = true
    }
  }, [])
  return state
}
