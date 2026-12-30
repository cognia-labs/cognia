// The `turn-memory` capability port (ADR-0283, ADR-0250 §14): a turn of a
// conversation has ended, so there may be something to learn from it. The
// memory module (`lib/memory/module.ts`) provides it. The run kernel calls it
// for every engine, with the conversation open or not; with no provider
// nothing is learned.

export interface TurnMemoryPort {
  /** Queue what the turn may have taught and start on it. Never rejects. */
  turnEnded(
    sessionId: string,
    turn: { outcome: "completed" | "failed" | "cancelled"; endedAt: number }
  ): Promise<void>
}

declare module "@/lib/modules/ports" {
  interface PortMap {
    "turn-memory": TurnMemoryPort
  }
}
