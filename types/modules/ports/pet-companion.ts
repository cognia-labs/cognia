// The `pet-companion` capability port (ADR-0250 §14, ADR-0273 §9): what a row
// of the pet conversation can do about the pet's own messages. The transcript
// draws those rows and the pet module (`lib/pet/module.ts`) answers them; the
// pet card's window, which has no store, hands the renderer the same contract
// over its bridge.

import type { PetTopicStanding } from "@/types/pet/push"

export interface PetCompanionPort {
  /** Open Settings → Pet on the pane that governs these messages. */
  openSettings(pane: "pushes"): void
  topicStanding(topic: string): Promise<PetTopicStanding>
  /** Answer the pet's offer to watch a topic. */
  answerTopic(topic: string, watch: boolean): Promise<PetTopicStanding>
}

declare module "@/lib/modules/ports" {
  interface PortMap {
    "pet-companion": PetCompanionPort
  }
}
