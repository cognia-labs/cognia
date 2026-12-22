// The `pet-companion` port (`types/modules/ports/pet-companion.ts`): what a row
// of the pet's own messages does in a window that has the account database.

import { stopDeliverySource } from "@/lib/pet/delivery/live"
import { openDeliverySource } from "@/lib/pet/delivery/open-source"
import { answerTopicOffer, topicStanding } from "@/lib/pet/push/watch-list"
import { requestPetSettings } from "@/lib/pet/settings-panes"
import type { PetCompanionPort } from "@/types/modules/ports/pet-companion"

export const port: PetCompanionPort = {
  openSettings: (pane) => void requestPetSettings({ pane }),
  topicStanding,
  answerTopic: answerTopicOffer,
  openSource: openDeliverySource,
  stopSource: stopDeliverySource,
}
