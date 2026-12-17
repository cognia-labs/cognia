"use client"

// State machine for the standalone (BYOK) web-search surface. Owns the query
// text, explicit vertical/recency filters, the in-flight `AbortController`,
// and the result/error. The actual work lives in `runStandaloneSearchAnswer`.

import { useCallback, useEffect, useRef, useState } from "react"
import type { SearchRecency, SearchType } from "@cognia/web-search/types"

import {
  runStandaloneSearchAnswer,
  StandaloneSearchError,
  type StandaloneSearchAnswer,
  type StandaloneSearchErrorCode,
} from "@/lib/search/standalone-answer"

export type StandaloneSearchStatus = "idle" | "loading" | "done" | "error"
export type StandaloneSearchVertical = Extract<SearchType, "general" | "news" | "academic">

export interface UseStandaloneSearch {
  query: string
  setQuery: (q: string) => void
  searchType: StandaloneSearchVertical
  setSearchType: (type: StandaloneSearchVertical) => void
  recency: SearchRecency
  setRecency: (recency: SearchRecency) => void
  status: StandaloneSearchStatus
  result?: StandaloneSearchAnswer
  errorCode?: StandaloneSearchErrorCode
  errorMessage?: string
  run: () => Promise<void>
  cancel: () => void
}

export interface UseStandaloneSearchOptions {
  /** Test seam — inject a fake runner. */
  runImpl?: typeof runStandaloneSearchAnswer
}

export function useStandaloneSearch(options: UseStandaloneSearchOptions = {}): UseStandaloneSearch {
  const runImpl = options.runImpl ?? runStandaloneSearchAnswer
  const [query, setQuery] = useState("")
  const [searchType, setSearchType] = useState<StandaloneSearchVertical>("general")
  const [recency, setRecency] = useState<SearchRecency>("any")
  const [status, setStatus] = useState<StandaloneSearchStatus>("idle")
  const [result, setResult] = useState<StandaloneSearchAnswer | undefined>(undefined)
  const [errorCode, setErrorCode] = useState<StandaloneSearchErrorCode | undefined>(undefined)
  const [errorMessage, setErrorMessage] = useState<string | undefined>(undefined)
  const controllerRef = useRef<AbortController | null>(null)

  useEffect(() => {
    return () => {
      controllerRef.current?.abort()
      controllerRef.current = null
    }
  }, [])

  const cancel = useCallback(() => {
    controllerRef.current?.abort()
    controllerRef.current = null
    setStatus((s) => (s === "loading" ? "idle" : s))
  }, [])

  const run = useCallback(async () => {
    // Cancel any in-flight request before starting a new one.
    controllerRef.current?.abort()
    const controller = new AbortController()
    controllerRef.current = controller

    setStatus("loading")
    setResult(undefined)
    setErrorCode(undefined)
    setErrorMessage(undefined)

    try {
      // Pass explicit vertical & recency so the UI's visible selection always
      // governs the search instead of being silently overridden by stored defaults.
      const answer = await runImpl({
        query,
        signal: controller.signal,
        searchType,
        recency,
      })
      if (controller.signal.aborted || controllerRef.current !== controller) return
      setResult(answer)
      setStatus("done")
    } catch (err) {
      if (controller.signal.aborted) {
        // Only reset to idle if a newer run has not already superseded this one.
        if (controllerRef.current === controller) setStatus("idle")
        return
      }
      if (controllerRef.current !== controller) return
      if (err instanceof StandaloneSearchError) {
        setErrorCode(err.code)
        setErrorMessage(err.message)
      } else {
        setErrorCode("search-failed")
        setErrorMessage(err instanceof Error ? err.message : String(err))
      }
      setStatus("error")
    } finally {
      if (controllerRef.current === controller) controllerRef.current = null
    }
  }, [query, searchType, recency, runImpl])

  return {
    query,
    setQuery,
    searchType,
    setSearchType,
    recency,
    setRecency,
    status,
    result,
    errorCode,
    errorMessage,
    run,
    cancel,
  }
}
