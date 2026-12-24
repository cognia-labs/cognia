// Whether what a search found is news (ADR-0273 §9): the pet speaks up about a
// watched topic only when it has something new to say, so this is settled
// before the conversation hears of it. The pages and the topic pass the
// redaction gate; a page that does not is left out.

import type { AppSettings, ChatSession } from "@cognia/agent-config-types"
import { hasNoLeakingPii } from "@cognia/redact"
import { resolvePromptAsync } from "@/lib/prompts/resolve"
import type { PetWatchTopic } from "@cognia/plugin-contract/types/pet/index"
import type { PetNewsItem } from "./compose"
import { PET_NEWS_PROMPT } from "./prompts"

/** Enough of a page to tell an event from a standing page. */
const EXCERPT_CHARS = 300
const TOLD_LIMIT = 20

export interface PickNewsDeps {
  complete(input: {
    session: ChatSession
    settings: AppSettings | null
    system: string
    user: string
  }): Promise<string | null>
}

/** The numbers in the answer, or null when it is not one. */
export function parseNewPages(raw: string, count: number): number[] | null {
  const start = raw.indexOf("{")
  const end = raw.lastIndexOf("}")
  if (start < 0 || end <= start) return null
  try {
    const answer = (JSON.parse(raw.slice(start, end + 1)) as { new?: unknown }).new
    if (!Array.isArray(answer)) return null
    return [...new Set(answer)].filter(
      (page): page is number => Number.isInteger(page) && page >= 1 && page <= count
    )
  } catch {
    return null
  }
}

/**
 * The pages worth telling. Without a model, or an answer that can be read, that
 * is all of them: they are unseen, and staying silent would lose them.
 */
export async function pickNewPages(
  input: {
    session: ChatSession
    settings: AppSettings | null
    topic: PetWatchTopic
    pages: readonly PetNewsItem[]
  },
  deps: PickNewsDeps
): Promise<PetNewsItem[]> {
  const pages = input.pages.filter((page) =>
    hasNoLeakingPii(`${page.title}\n${page.url}\n${page.content}`)
  )
  if (pages.length === 0) return []
  const { text: system } = await resolvePromptAsync(PET_NEWS_PROMPT)
  const user = JSON.stringify({
    topic: input.topic.topic,
    pages: pages.map((page, index) => ({
      number: index + 1,
      title: page.title,
      url: page.url,
      text: page.content.slice(0, EXCERPT_CHARS),
    })),
    told: (input.topic.seenTitles ?? []).slice(-TOLD_LIMIT),
  })
  if (!hasNoLeakingPii(user)) return pages
  const answer = await deps
    .complete({ session: input.session, settings: input.settings, system, user })
    .catch(() => null)
  const picked = answer === null ? null : parseNewPages(answer, pages.length)
  return picked === null ? pages : picked.map((page) => pages[page - 1]!)
}
