/**
 * Log Sampling
 * Rate limiting and sampling for high-frequency log sources
 */

import type { LogLevel } from "./types"

/**
 * Sampling configuration for a module
 */
interface SamplingConfig {
  /** Sampling rate (0-1, 1 = 100%) */
  rate: number
  /** Minimum interval between same messages (ms) */
  minInterval?: number
  /** Maximum burst count before throttling */
  burstLimit?: number
}

/**
 * Default sampling configurations by module pattern
 */
const DEFAULT_SAMPLING: Record<string, SamplingConfig> = {
  // High-frequency events - aggressive sampling
  mouse: { rate: 0.01, minInterval: 100 },
  keyboard: { rate: 0.1, minInterval: 50 },
  scroll: { rate: 0.05, minInterval: 100 },
  resize: { rate: 0.1, minInterval: 200 },
  animation: { rate: 0.01, minInterval: 16 },

  // Medium-frequency events
  network: { rate: 0.5 },
  state: { rate: 0.5 },
  render: { rate: 0.2 },

  // Always log
  error: { rate: 1.0 },
  auth: { rate: 1.0 },
  security: { rate: 1.0 },

  // Default
  default: { rate: 1.0 },
}

/**
 * Message deduplication cache
 */
interface DedupeEntry {
  count: number
  firstSeen: number
  lastSeen: number
}

const dedupeCache = new Map<string, DedupeEntry>()
const DEDUPE_WINDOW = 5000 // 5 seconds
const DEDUPE_MAX_ENTRIES = 1000
const BURST_WINDOW_MS = 1000
let lastDedupeSweepAt = 0

/**
 * Log sampler class
 */
class LogSampler {
  private config: Record<string, SamplingConfig>
  private lastLogTime: Map<string, number> = new Map()
  private burstWindows: Map<string, { count: number; resetAt: number }> = new Map()

  constructor(config?: Record<string, SamplingConfig>) {
    this.config = { ...DEFAULT_SAMPLING, ...config }
  }

  /**
   * Update sampling configuration (merges onto existing rules).
   */
  updateConfig(config: Record<string, SamplingConfig>): void {
    this.config = { ...this.config, ...config }
  }

  /**
   * Replace custom sampling overrides wholesale over `DEFAULT_SAMPLING` so
   * clearing or removing rules propagates across windows cleanly.
   */
  replaceConfig(config: Record<string, SamplingConfig>): void {
    this.config = { ...DEFAULT_SAMPLING, ...config }
  }

  /**
   * Get sampling config for a module
   */
  private getConfig(module: string): SamplingConfig {
    // Check exact match
    if (this.config[module]) {
      return this.config[module]
    }

    // Check prefix match on hierarchy boundaries (`:`, `.`, `-`) so sibling
    // module names like `renderer` / `stateless` do not false-match `render` / `state`.
    let bestLen = 0
    let bestConfig: SamplingConfig | undefined
    for (const [key, cfg] of Object.entries(this.config)) {
      if (key === "default" || key.length <= bestLen) continue
      if (
        module.startsWith(`${key}:`) ||
        module.startsWith(`${key}.`) ||
        module.startsWith(`${key}-`)
      ) {
        bestLen = key.length
        bestConfig = cfg
      }
    }
    if (bestConfig) {
      return bestConfig
    }

    return this.config["default"] || { rate: 1.0 }
  }

  /**
   * Check if a log should be sampled (included)
   */
  shouldLog(module: string, level: LogLevel, _message?: string): boolean {
    // Always log warnings, errors, and fatals (ADR-0102 protected severities):
    // sampling only thins low-severity trace/debug/info chatter.
    if (level === "warn" || level === "error" || level === "fatal") {
      return true
    }

    const config = this.getConfig(module)
    const key = `${module}:${level}`

    // Check minimum interval
    if (config.minInterval) {
      const lastTime = this.lastLogTime.get(key) || 0
      const now = Date.now()
      if (now - lastTime < config.minInterval) {
        return false
      }
      this.lastLogTime.set(key, now)
    }

    // Check burst limit using a timerless 1-second fixed window so throttling
    // never spawns per-call timers and counts below `burstLimit` expire too.
    if (config.burstLimit) {
      const now = Date.now()
      const window = this.burstWindows.get(key)
      if (!window || now >= window.resetAt) {
        this.burstWindows.set(key, { count: 1, resetAt: now + BURST_WINDOW_MS })
      } else if (window.count >= config.burstLimit) {
        return false
      } else {
        window.count += 1
      }
    }

    // Random sampling
    return Math.random() < config.rate
  }

  /**
   * Check for duplicate messages and aggregate
   */
  checkDedupe(
    module: string,
    level: LogLevel,
    message: string
  ): {
    shouldLog: boolean
    count?: number
  } {
    const key = `${module}:${level}:${message}`
    const now = Date.now()

    const existing = dedupeCache.get(key)
    if (existing && now - existing.lastSeen < DEDUPE_WINDOW) {
      existing.count++
      existing.lastSeen = now

      // Log aggregated message every 10 duplicates or every 5 seconds
      if (existing.count % 10 === 0 || now - existing.firstSeen >= 5000) {
        const count = existing.count
        dedupeCache.delete(key)
        return { shouldLog: true, count }
      }

      return { shouldLog: false }
    }

    // Sweep expired entries at most once per window, then evict oldest entries
    // in O(1) so a storm of >1,000 unique messages never turns O(N²) or leaks.
    if (dedupeCache.size >= DEDUPE_MAX_ENTRIES) {
      if (now - lastDedupeSweepAt >= DEDUPE_WINDOW) {
        lastDedupeSweepAt = now
        const cutoff = now - DEDUPE_WINDOW
        for (const [k, v] of dedupeCache.entries()) {
          if (v.lastSeen < cutoff) {
            dedupeCache.delete(k)
          }
        }
      }
      while (dedupeCache.size >= DEDUPE_MAX_ENTRIES) {
        const oldestKey = dedupeCache.keys().next().value
        if (oldestKey === undefined) break
        dedupeCache.delete(oldestKey)
      }
    }

    dedupeCache.set(key, {
      count: 1,
      firstSeen: now,
      lastSeen: now,
    })

    return { shouldLog: true }
  }

  /**
   * Reset all sampling state
   */
  reset(): void {
    this.lastLogTime.clear()
    this.burstWindows.clear()
    dedupeCache.clear()
    lastDedupeSweepAt = 0
  }
}

/**
 * Singleton sampler instance
 */
export const logSampler = new LogSampler()

/**
 * Configure sampling for specific modules (merges onto existing rules).
 */
export function configureSampling(config: Record<string, SamplingConfig>): void {
  logSampler.updateConfig(config)
}

/**
 * Replace all custom sampling overrides over defaults.
 */
export function replaceSampling(config: Record<string, SamplingConfig>): void {
  logSampler.replaceConfig(config)
}

/**
 * Convert sampling rate to percentage config
 */
export function samplingRate(rate: number): SamplingConfig {
  return { rate: Math.max(0, Math.min(1, rate)) }
}
