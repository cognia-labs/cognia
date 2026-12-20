"use client"

/**
 * React hook that wraps `lib/ocr/extract()` with streaming state. Used by
 * the composer menu and the OCR settings' try-it and compare panels. It is
 * the OCR module's public hook (`lib/ocr/module.ts`): without `deps` it
 * extracts with the host's deps with the saved settings.
 */

import { useCallback, useRef, useState } from "react"
import { OcrError } from "@/lib/ocr/errors"
import { buildOcrDeps } from "@/lib/ocr/deps"
import { loadUserOcrSettings } from "@/lib/ocr/user-settings"
import { extract, type ExtractDeps } from "@/lib/ocr/index"
import {
  type OcrErrorCode,
  type OcrInput,
  type OcrResult,
} from "@cognia/plugin-contract/types/ocr/index"

export interface UseOcrState {
  status: "idle" | "running" | "success" | "error"
  result: OcrResult | null
  error: { code: OcrErrorCode; message: string } | null
  abort: () => void
  run: (input: OcrInput) => Promise<OcrResult | null>
  reset: () => void
}

const hostDeps = async (): Promise<ExtractDeps> =>
  buildOcrDeps({ settings: await loadUserOcrSettings() })

export function useOcr(
  deps: ExtractDeps | (() => ExtractDeps | null | Promise<ExtractDeps | null>) = hostDeps
): UseOcrState {
  const [status, setStatus] = useState<UseOcrState["status"]>("idle")
  const [result, setResult] = useState<OcrResult | null>(null)
  const [error, setError] = useState<UseOcrState["error"]>(null)
  const controllerRef = useRef<AbortController | null>(null)

  const abort = useCallback(() => {
    if (controllerRef.current) {
      controllerRef.current.abort()
      controllerRef.current = null
      setStatus("idle")
    }
  }, [])

  const reset = useCallback(() => {
    abort()
    setStatus("idle")
    setResult(null)
    setError(null)
  }, [abort])

  const run = useCallback(
    async (input: OcrInput): Promise<OcrResult | null> => {
      abort()
      const controller = new AbortController()
      controllerRef.current = controller
      setStatus("running")
      setError(null)
      const forwardAbort = () => controller.abort()
      if (input.signal?.aborted) forwardAbort()
      else input.signal?.addEventListener("abort", forwardAbort, { once: true })
      try {
        const resolvedDeps = typeof deps === "function" ? await deps() : deps
        if (controllerRef.current !== controller) return null
        if (!resolvedDeps) throw new Error("OCR runtime is not ready.")
        const out = await extract({ ...input, signal: controller.signal }, resolvedDeps)
        if (controllerRef.current !== controller) return null
        setResult(out)
        setStatus("success")
        return out
      } catch (err) {
        if (controllerRef.current !== controller) return null
        // Cross-module `instanceof OcrError` can fail when jest re-resolves
        // `@/types/ocr` through a different require chain. Duck-type on the
        // `code`+`providerId` shape OcrError stamps onto its instances so the
        // hook surfaces the right discriminant either way.
        const isOcrError =
          err instanceof OcrError ||
          (err !== null &&
            typeof err === "object" &&
            "code" in err &&
            "providerId" in err &&
            (err as { name?: string }).name === "OcrError")
        if (isOcrError) {
          const e = err as {
            code: import("@cognia/plugin-contract/types/ocr/index").OcrErrorCode
            message: string
          }
          setError({ code: e.code, message: e.message })
        } else {
          setError({
            code: "provider_failed",
            message: err instanceof Error ? err.message : String(err),
          })
        }
        setStatus("error")
        return null
      } finally {
        input.signal?.removeEventListener("abort", forwardAbort)
        if (controllerRef.current === controller) controllerRef.current = null
      }
    },
    [abort, deps]
  )

  return { status, result, error, abort, run, reset }
}
