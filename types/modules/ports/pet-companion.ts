// The `pet-companion` capability port (ADR-0250 §14, ADR-0273 §9): what a row
// of the pet conversation can do about the pet's own messages. The transcript
// draws those rows and the pet module (`lib/pet/module.ts`) answers them; the
// pet card's window, which has no store, hands the renderer the same contract
// over its bridge.

import type { PetDeliverySource } from "@cognia/plugin-contract/types/pet/index"
import type { PetTopicStanding } from "@/types/pet/push"

export interface PetCompanionPort {
  /** Open Settings → Pet on the pane that governs these messages. */
  openSettings(pane: "pushes" | "deliveries"): void
  topicStanding(topic: string): Promise<PetTopicStanding>
  /** Answer the pet's offer to watch a topic. */
  answerTopic(topic: string, watch: boolean): Promise<PetTopicStanding>
  /** Go to what delivered a message. */
  openSource(source: PetDeliverySource): Promise<void>
  /** Take no more deliveries from it; Settings → Pet → Deliveries lets it back. */
  stopSource(source: PetDeliverySource): Promise<void>
}

declare module "@/lib/modules/ports" {
  interface PortMap {
    "pet-companion": PetCompanionPort
  }
}
