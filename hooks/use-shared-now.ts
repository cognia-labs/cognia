"use client"

/**
 * useSharedNow — visibility-aware, ref-counted shared wall-clock ticker.
 *
 * Components that display relative timestamps or live elapsed counters
 * (Inbox SLA / last-inbound / quiet-hours chips, running subagent timers, run
 * panels) share ONE `setInterval` per cadence bucket instead of mounting an
 * independent timer per row.
 *
 * Properties:
 * - Passing `enabled = false` registers zero listeners and starts zero timers.
 * - While `document.visibilityState === "hidden"`, the bucket pauses its
 *   interval so background tabs/windows do not wake the main thread.
 * - Returning to visible immediately refreshes the timestamp and resumes the
 *   interval.
 */

import { useCallback, useState, useSyncExternalStore } from "react"

interface ClockBucket {
  now: number
  listeners: Set<() => void>
  timer: ReturnType<typeof setInterval> | undefined
  onVisibilityChange: (() => void) | undefined
}

const buckets = new Map<number, ClockBucket>()

function isDocumentHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden"
}

function notifyBucket(bucket: ClockBucket): void {
  bucket.now = Date.now()
  for (const listener of bucket.listeners) listener()
}

function startBucketTimer(bucket: ClockBucket, intervalMs: number): void {
  if (bucket.timer !== undefined || isDocumentHidden()) return
  bucket.timer = setInterval(() => notifyBucket(bucket), intervalMs)
}

function stopBucketTimer(bucket: ClockBucket): void {
  if (bucket.timer === undefined) return
  clearInterval(bucket.timer)
  bucket.timer = undefined
}

function getOrCreateBucket(intervalMs: number): ClockBucket {
  let bucket = buckets.get(intervalMs)
  if (!bucket) {
    bucket = {
      now: Date.now(),
      listeners: new Set(),
      timer: undefined,
      onVisibilityChange: undefined,
    }
    buckets.set(intervalMs, bucket)
  }
  return bucket
}

function subscribeBucket(intervalMs: number, onChange: () => void): () => void {
  const bucket = getOrCreateBucket(intervalMs)
  const cold = bucket.listeners.size === 0
  bucket.listeners.add(onChange)

  if (cold) {
    bucket.now = Date.now()
    startBucketTimer(bucket, intervalMs)
    if (typeof document !== "undefined") {
      const onVisibilityChange = () => {
        if (isDocumentHidden()) {
          stopBucketTimer(bucket)
        } else {
          notifyBucket(bucket)
          startBucketTimer(bucket, intervalMs)
        }
      }
      bucket.onVisibilityChange = onVisibilityChange
      document.addEventListener("visibilitychange", onVisibilityChange)
    }
  }

  let active = true
  return () => {
    if (!active) return
    active = false
    bucket.listeners.delete(onChange)
    if (bucket.listeners.size === 0) {
      stopBucketTimer(bucket)
      if (bucket.onVisibilityChange && typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", bucket.onVisibilityChange)
        bucket.onVisibilityChange = undefined
      }
      buckets.delete(intervalMs)
    }
  }
}

const subscribeDisabled = () => () => undefined

/** Test helper to clear all shared clock buckets between test cases. */
export function resetSharedNowForTests(): void {
  for (const bucket of buckets.values()) {
    stopBucketTimer(bucket)
    if (bucket.onVisibilityChange && typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", bucket.onVisibilityChange)
    }
    bucket.listeners.clear()
  }
  buckets.clear()
}

/**
 * Current wall-clock timestamp (ms), refreshed at `intervalMs` while `enabled`
 * and the document is visible.
 */
export function useSharedNow(intervalMs: number, enabled = true): number {
  const [fallbackNow] = useState<number>(() => Date.now())
  const subscribe = useCallback(
    (onChange: () => void) =>
      enabled ? subscribeBucket(intervalMs, onChange) : subscribeDisabled(),
    [enabled, intervalMs]
  )
  const getSnapshot = useCallback(() => {
    if (!enabled) return fallbackNow
    return buckets.get(intervalMs)?.now ?? fallbackNow
  }, [enabled, fallbackNow, intervalMs])

  return useSyncExternalStore(subscribe, getSnapshot, () => 0)
}
