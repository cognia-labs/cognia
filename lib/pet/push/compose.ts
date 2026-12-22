// The hidden prompt of each push, resolved through the Prompt Center and
// checked before it leaves: it is written from the person's tasks, watched
// topics and web results, so it passes the redaction gate or is not sent.

import { hasNoLeakingPii } from "@cognia/redact"
import { resolvePromptAsync } from "@/lib/prompts/resolve"
import type { PetGreetingSlot } from "@cognia/plugin-contract/types/pet/index"
import {
  PET_BRIEF_PROMPT,
  PET_GREETING_PROMPT,
  PET_OFFER_PROMPT,
  PET_REMINDER_PROMPT,
} from "./prompts"

export interface PetNewsItem {
  title: string
  url: string
  content: string
}

/** Longest excerpt of one page: enough to say what is new, not to retell it. */
const EXCERPT_CHARS = 600

const gated = (text: string): string | null => (hasNoLeakingPii(text) ? text : null)

export async function composeGreeting(slot: PetGreetingSlot, agenda: string): Promise<string> {
  // An agenda that would leak is left out; the greeting itself carries nothing
  // of the person's.
  const { text } = await resolvePromptAsync(PET_GREETING_PROMPT, {
    values: { partOfDay: slot, agenda: gated(agenda) ?? "" },
  })
  return text
}

export async function composeBrief(
  topic: string,
  items: readonly PetNewsItem[]
): Promise<string | null> {
  const results = items
    .map((item) => `${item.title}\n${item.url}\n${item.content.slice(0, EXCERPT_CHARS)}`)
    .join("\n\n")
  const { text } = await resolvePromptAsync(PET_BRIEF_PROMPT, { values: { topic, results } })
  return gated(text)
}

export async function composeOffer(topic: string): Promise<string | null> {
  return gated((await resolvePromptAsync(PET_OFFER_PROMPT, { values: { topic } })).text)
}

export async function composeReminder(task: string): Promise<string | null> {
  return gated((await resolvePromptAsync(PET_REMINDER_PROMPT, { values: { task } })).text)
}
