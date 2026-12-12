/**
 * Who caused a start (ADR-0248): a person's own act, or work derived from one
 * (a schedule, a bot, a workflow, a team, a coordinator thread, a retry).
 *
 * The door that admits the work sets it, never the agent. It orders the steer
 * queue (`lib/execution/steer-queue.ts`) and the sandbox capacity queue
 * (ADR-0269 §4): a person's start goes ahead of derived work and may use the
 * share each ledger keeps for one. `ExecutionOrigin` in
 * `crates/cognia-external-agent/src/spawn_authority.rs` is its wire twin.
 */
export type ExecutionOrigin = "person" | "derived"
