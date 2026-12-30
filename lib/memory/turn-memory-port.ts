// The memory module's implementation of the `turn-memory` port
// (`types/modules/ports/turn-memory.ts`, ADR-0283).

import type { TurnMemoryPort } from "@/types/modules/ports/turn-memory"
import { runTurnMemory } from "./run-turn-memory"

export const port: TurnMemoryPort = {
  turnEnded: (sessionId, turn) => runTurnMemory(sessionId, turn),
}
