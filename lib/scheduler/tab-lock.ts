/**
 * Tab Leader Election
 * Ensures only one browser tab executes scheduled tasks at a time.
 * Uses BroadcastChannel for communication and Web Locks API for leader election.
 * Falls back to periodic heartbeat via localStorage for browsers without Web Locks.
 */

import { loggers } from "@cognia/logging"
import { hasBrowserWindow, hostLockManager } from "@/lib/locks/ownership-claims"

const log = loggers.scheduler

const CHANNEL_NAME = "cognia-scheduler-leader"
const LOCK_NAME = "cognia-scheduler-leader-lock"
const HEARTBEAT_KEY = "cognia-scheduler-leader-heartbeat"
export function executionChannelName(scope: string): string {
  return `cognia-scheduler-executions:${scope}`
}

const HEARTBEAT_INTERVAL = 2000 // 2 seconds
const HEARTBEAT_TIMEOUT = 5000 // 5 seconds — leader considered dead if no heartbeat

type LeaderChangeCallback = (isLeader: boolean) => void

interface TabLeaderState {
  isLeader: boolean
  tabId: string
  listeners: Set<LeaderChangeCallback>
  heartbeatKey: string
  heartbeatTimer: ReturnType<typeof setInterval> | null
  channel: BroadcastChannel | null
  lockAbortController: AbortController | null
  storageHandler: ((event: StorageEvent) => void) | null
}

const tabId = `tab-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`

const state: TabLeaderState = {
  isLeader: false,
  tabId,
  listeners: new Set(),
  heartbeatKey: HEARTBEAT_KEY,
  heartbeatTimer: null,
  channel: null,
  lockAbortController: null,
  storageHandler: null,
}

function setLeader(value: boolean): void {
  if (state.isLeader === value) return
  state.isLeader = value
  log.info(`[TabLock] Tab ${tabId} is now ${value ? "LEADER" : "FOLLOWER"}`)
  state.listeners.forEach((cb) => {
    try {
      cb(value)
    } catch {
      /* ignore listener errors */
    }
  })
}

/**
 * Start leader election using Web Locks API (preferred) or heartbeat fallback.
 */
export async function startLeaderElection(scope = ""): Promise<void> {
  const suffix = scope ? `:${scope}` : ""
  state.heartbeatKey = HEARTBEAT_KEY + suffix
  if (!hasBrowserWindow()) {
    // SSR / Node (the headless Node backend installs a bare `globalThis` window shim
    // without the DOM event surface) — a single process, always leader.
    setLeader(true)
    return
  }

  // Set up BroadcastChannel for cross-tab communication
  try {
    const channel = new BroadcastChannel(CHANNEL_NAME + suffix)
    state.channel = channel
    channel.onmessage = (event) => {
      if (state.channel !== channel) return
      if (event.data?.type === "leader-claimed" && event.data?.tabId !== tabId) {
        setLeader(false)
      }
    }
    // Node's BroadcastChannel keeps the event loop alive on its own, so this
    // cross-tab election channel alone was enough to stop `cognia-agent run
    // --plugin-tools` from ever exiting once a plugin registered a scheduled
    // task. `unref` drops only the loop reference — delivery is unaffected for
    // as long as the process is running, which is the whole window in which
    // another context could contest leadership. Browsers have no `unref`.
    ;(state.channel as { unref?: () => void }).unref?.()
  } catch {
    log.warn("[TabLock] BroadcastChannel not available")
  }

  if (hostLockManager()) {
    startWebLocksElection(LOCK_NAME + suffix)
  } else {
    startHeartbeatElection()
  }
}

/**
 * Web Locks API — acquires an exclusive lock. Only one tab holds it at a time.
 * When the tab closes or crashes, the lock is automatically released.
 */
function startWebLocksElection(lockName: string): void {
  const controller = new AbortController()
  state.lockAbortController = controller
  const { signal } = controller
  navigator.locks
    .request(lockName, { signal }, () => {
      if (signal.aborted) return
      const hold = new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true })
      )
      setLeader(true)
      broadcastLeaderClaimed()
      return hold
    })
    .catch((err) => {
      if (signal.aborted || (err instanceof DOMException && err.name === "AbortError")) return
      log.warn("[TabLock] Web Locks election error, falling back to heartbeat", {
        error: String(err),
      })
      startHeartbeatElection()
    })
}

/**
 * Heartbeat-based fallback using localStorage.
 * Each leader writes a timestamp periodically. If the timestamp is stale, another tab can claim leadership.
 */
function startHeartbeatElection(): void {
  const tryClaimLeadership = () => {
    try {
      const raw = localStorage.getItem(state.heartbeatKey)
      if (raw) {
        const data = JSON.parse(raw) as { tabId: string; timestamp: number }
        const age = Date.now() - data.timestamp

        if (data.tabId === tabId) {
          setLeader(true)
          writeHeartbeat()
          return
        }

        if (age < HEARTBEAT_TIMEOUT) {
          // Another tab is alive — stay follower
          setLeader(false)
          return
        }
      }

      // No leader or leader is dead — claim it
      writeHeartbeat()
      setLeader(true)
      broadcastLeaderClaimed()
    } catch {
      // localStorage access error — assume leader for this tab
      setLeader(true)
    }
  }

  // Check immediately
  tryClaimLeadership()

  // Then periodically
  state.heartbeatTimer = setInterval(tryClaimLeadership, HEARTBEAT_INTERVAL)
  // Same reason as the channel above: a leadership heartbeat must not be the
  // thing that keeps a one-shot Node run alive.
  ;(state.heartbeatTimer as unknown as { unref?: () => void }).unref?.()

  // Listen for storage events from other tabs
  state.storageHandler = (event: StorageEvent) => {
    if (event.key === state.heartbeatKey && event.newValue) {
      try {
        const data = JSON.parse(event.newValue) as { tabId: string; timestamp: number }
        if (data.tabId !== tabId) {
          setLeader(false)
        }
      } catch {
        /* ignore parse errors */
      }
    }
  }
  if (typeof window.addEventListener === "function") {
    window.addEventListener("storage", state.storageHandler)
  }
}

function writeHeartbeat(): void {
  try {
    localStorage.setItem(state.heartbeatKey, JSON.stringify({ tabId, timestamp: Date.now() }))
  } catch {
    /* quota exceeded — ignore */
  }
}

function broadcastLeaderClaimed(): void {
  try {
    state.channel?.postMessage({ type: "leader-claimed", tabId })
  } catch {
    /* channel closed — ignore */
  }
}

/**
 * Stop leader election and release leadership.
 */
export function stopLeaderElection(): void {
  setLeader(false)

  // Abort Web Locks
  state.lockAbortController?.abort()
  state.lockAbortController = null

  // Stop heartbeat
  if (state.heartbeatTimer) {
    clearInterval(state.heartbeatTimer)
    state.heartbeatTimer = null
  }

  // Clean up localStorage
  try {
    const raw = localStorage.getItem(state.heartbeatKey)
    if (raw) {
      const data = JSON.parse(raw) as { tabId: string }
      if (data.tabId === tabId) {
        localStorage.removeItem(state.heartbeatKey)
      }
    }
  } catch {
    /* ignore */
  }

  // Remove storage event listener
  if (state.storageHandler) {
    if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
      window.removeEventListener("storage", state.storageHandler)
    }
    state.storageHandler = null
  }

  // Close channel
  try {
    state.channel?.close()
  } catch {
    /* ignore */
  }
  state.channel = null
}

/**
 * Register a callback for leader changes.
 */
export function onLeaderChange(callback: LeaderChangeCallback): () => void {
  state.listeners.add(callback)
  // Immediately notify current state
  callback(state.isLeader)
  return () => state.listeners.delete(callback)
}

/**
 * Check if this tab is currently the leader.
 */
export function isLeaderTab(): boolean {
  return state.isLeader
}

/**
 * Get the current tab ID.
 */
export function getTabId(): string {
  return tabId
}
