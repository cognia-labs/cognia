/**
 * Scheduler re-export of the shared pausable execution clock (ADR-0224).
 *
 * Kept at this path so scheduler callers and tests retain their existing import
 * surface while Bot runs and unattended parks share the exact same clock in
 * `lib/execution/execution-clock.ts`.
 */
export {
  holdExecutionClock,
  holdExecutionClockFor,
  startExecutionClock,
  startManagedExecutionClock,
  type ExecutionClock,
  type ExecutionClockHold,
  type ManagedExecutionClock,
  type StartManagedExecutionClockInput,
} from "@/lib/execution/execution-clock"
