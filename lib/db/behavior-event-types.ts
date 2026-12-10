export interface BehaviorEventRow {
  id: string
  eventName: string
  at: number
  /** Per-row expiry timestamp stamped from the retention window active on write (audit F03). */
  expiresAt?: number
  sessionId?: string
  attributes: Record<string, string | number | boolean>
}
