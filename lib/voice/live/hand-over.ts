/**
 * What becomes of it when a voice model hands something over (ADR-0290 §11).
 *
 * GPT-Live takes no tools. It says that something is to be done elsewhere, and
 * not what. So a small model reads the conversation, says which of the call's
 * tools to use, and puts what they answered into words for the voice. The tools
 * run as they do for a voice model that calls them itself.
 *
 * Every hand-over knows what the ones before it did. The words they acted on
 * are marked, so that nothing said once is done twice.
 */

import type { Experimental_RealtimeModelV4ToolDefinition as RealtimeToolDefinition } from "@ai-sdk/provider"
import { estimateTokens } from "@cognia/primitives/token-estimate"

import type { LiveVoiceTurn } from "./reducer"

export interface HandOverCall {
  tool: string
  arguments: Record<string, unknown>
}

/** What the small model wants done next: words for the voice, or tools. No tools means nothing. */
export type HandOverDecision = { say: string } | { calls: HandOverCall[] }

export interface HandOverRequest {
  /** What was said, with notes on what became of it. */
  conversation: string
  /** What this hand-over has done so far. */
  done: { call: HandOverCall; output: string }[]
}

/** GPT-Live takes 500 tokens at once. Paths and code are more than the estimate says. */
const LIVE_TEXT_TOKENS = 300
/** How often the small model is asked for one hand-over. */
const MAX_ROUNDS = 4
/** Words come after the sound. So long they are waited for: any, new ones, and the end of them. */
const WORDS_LAG_MS = 400
const NEW_WORDS_MS = 2_000
const LAST_WORDS_MS = 3_000
const LOOK_AGAIN_MS = 100
/** The next hand-over waits so long for what this one does, and no longer for a slow lookup. */
const NEXT_WAITS_MS = 3_000
/** What the small model reads of a conversation, newest last. */
const CONVERSATION_MAX = 12_000
const NOTE_MAX = 400

const NOTHING_NEW = "Nothing new was asked for, so nothing was done. Say nothing about it."
const NOT_WORKED_OUT =
  "That did not work, and nothing was started. Please say once more what is to be done."
const PRIVATE =
  "Nothing was started, because the conversation holds personal data or a secret that may not leave this device."
const WITHHELD = "The answer holds personal data or a secret, so it is not read out here."

/** Cut a text to what GPT-Live takes at once. */
export function fitLiveText(text: string): string {
  if (estimateTokens(text) <= LIVE_TEXT_TOKENS) return text
  let end = text.length
  while (estimateTokens(text.slice(0, end)) >= LIVE_TEXT_TOKENS) end = Math.floor(end * 0.9)
  return `${text.slice(0, end)}…`
}

/** The same in pieces, for a text of which nothing may be lost. */
export function splitLiveText(text: string): string[] {
  const pieces: string[] = []
  let piece = ""
  for (const part of text.split(/(?<=[\s。！？；，])/u)) {
    if (piece && estimateTokens(piece + part) > LIVE_TEXT_TOKENS) {
      pieces.push(piece)
      piece = ""
    }
    piece += part
    // A run without a space or a stop, longer than fits.
    while (estimateTokens(piece) > LIVE_TEXT_TOKENS) {
      pieces.push(piece.slice(0, LIVE_TEXT_TOKENS))
      piece = piece.slice(LIVE_TEXT_TOKENS)
    }
  }
  return piece ? [...pieces, piece] : pieces
}

/** What the voice model is told about handing over, in the headings it was trained on. */
export function handOverPolicy(tools: readonly RealtimeToolDefinition[]): string {
  const about = tools.map(({ name, description = "" }) => {
    const [first] = description.split(/(?<=[.。:])\s/, 1)
    return `- ${name}: ${first.slice(0, 160)}`
  })
  return `Speak only when the user has spoken or the app gives you something to say. What stands before the call is history: do not answer it.

Backchannel policy: Use few backchannels, and none while you speak.

Interruption policy: Stop speaking when the user interrupts, even in the middle of a sentence, and listen until they finish. When they say stop, stop without a word. Answer what they said last.

Delegation policy:
You cannot do or look up anything yourself. The backend can.
Backend tools:
${about.join("\n")}

Delegate to the backend when:
- The user wants something done, changed, looked up or found out.
- They add to, correct or stop something handed over before.
- They ask how a task stands.

Do not delegate when:
- You can answer from the conversation.
- You need a brief clarification to understand the request.
- The user answers whether something may be done. The app asks that and takes the answer itself.

Delegate to the backend before giving an answer that depends on backend work. Do not guess the result while waiting. Say that something was started, stopped or done only after the backend said so.`
}

/** Where the words end that a hand-over acted on, and what it did. */
interface Mark {
  /** The last turn of the person, and how much of it there was. */
  turnId: string | undefined
  length: number
  note: string
}

export interface HandOverDeps {
  turns(): readonly LiveVoiceTurn[]
  /** What was said in the chat before the call. */
  earlier?: string
  /** What the voice is saying now. */
  draft(): string
  personSpeaks(): boolean
  /** Take the words of the person so far as complete. */
  settleWords(): void
  /** The privacy check. Null when the text may not leave the device. */
  screen(text: string): string | null
  decide(request: HandOverRequest): Promise<HandOverDecision>
  /** Run a tool of the call. Undefined when it was cut off. */
  run(callId: string, call: HandOverCall): Promise<{ output: string; acted: boolean } | undefined>
  /** Answer the hand-over. The voice says it, or only knows it. */
  reply(id: string, text: string, how: "aloud" | "silent"): void
  now?(): number
}

const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const short = (text: string) => (text.length > NOTE_MAX ? `${text.slice(0, NOTE_MAX)}…` : text)
const told = ({ tool, arguments: args }: HandOverCall) => `${tool} ${short(JSON.stringify(args))}`

export class HandOvers {
  private marks: Mark[] = []
  /** How much of a turn the app dealt with itself. */
  private readonly dealt = new Map<string, number>()
  private queue: Promise<void> = Promise.resolve()
  private connection = new AbortController()

  constructor(private readonly deps: HandOverDeps) {}

  /** The voice model handed something over. */
  begin(id: string): void {
    const { signal } = this.connection
    const before = this.queue
    let release = () => {}
    this.queue = new Promise((resolve) => (release = resolve))
    void before
      .then(() => (signal.aborted ? undefined : this.handle(id, signal, release)))
      .finally(release)
  }

  /** The app itself acts on what the person said last. */
  dealtWithByApp(): void {
    const said = this.lastSaid()
    if (said) this.dealt.set(said.id, said.text.length)
  }

  /** The connection is gone: nobody waits for an answer any more. */
  reset(): void {
    this.connection.abort()
    this.connection = new AbortController()
    this.queue = Promise.resolve()
  }

  private async handle(id: string, signal: AbortSignal, release: () => void): Promise<void> {
    const { deps } = this
    await this.waitForWords(signal)
    if (signal.aborted) return
    if (!this.hasNewWords()) return deps.reply(id, NOTHING_NEW, "silent")
    const conversation = deps.screen(this.conversation())
    const said = this.lastSaid()
    const mark: Mark = { turnId: said?.id, length: said?.text.length ?? 0, note: "not decided yet" }
    this.marks.push(mark)
    if (!conversation) {
      mark.note = "nothing was done"
      return deps.reply(id, PRIVATE, "aloud")
    }
    const say = (text: string) =>
      deps.reply(id, deps.screen(fitLiveText(text)) ?? WITHHELD, "aloud")

    const done: HandOverRequest["done"] = []
    let acted = false
    for (let round = 1; ; round += 1) {
      const decision =
        round > MAX_ROUNDS ? null : await deps.decide({ conversation, done }).catch(() => null)
      if (signal.aborted) return
      if (decision && "say" in decision) {
        if (!done.length) mark.note = `it answered: ${short(decision.say)}`
        return say(decision.say)
      }
      const calls = decision?.calls
      if (calls && !calls.length && !done.length) {
        mark.note = "there was nothing to do"
        return deps.reply(id, NOTHING_NEW, "silent")
      }
      // One hand-over acts once. What it did is told as it came back rather than done again.
      if (!calls?.length || acted) {
        if (!done.length) mark.note = "it did not work, and nothing was done"
        const outcome = done.map(({ call, output }) => `${call.tool}: ${output}`).join("\n")
        return say(outcome || NOT_WORKED_OUT)
      }

      const notes = calls.map((call) => `${told(call)} is running`)
      const note = () => (mark.note = [...done.map(noteOf), ...notes].join("; "))
      note()
      const goOn = setTimeout(release, NEXT_WAITS_MS)
      for (const [index, call] of calls.entries()) {
        const outcome = await deps.run(`${id}.${round}.${index + 1}`, call)
        if (!outcome || signal.aborted) {
          clearTimeout(goOn)
          return
        }
        acted ||= outcome.acted
        done.push({ call, output: outcome.output })
        notes.shift()
        note()
      }
      clearTimeout(goOn)
      // What the next one has to know is done. The words for it are still to be found.
      if (acted) release()
    }
  }

  private async waitForWords(signal: AbortSignal): Promise<void> {
    const now = this.deps.now ?? Date.now
    const began = now()
    for (;;) {
      const enough = this.deps.personSpeaks()
        ? LAST_WORDS_MS
        : this.hasNewWords()
          ? WORDS_LAG_MS
          : NEW_WORDS_MS
      if (signal.aborted || now() - began >= enough) break
      await later(LOOK_AGAIN_MS)
    }
    if (!signal.aborted) this.deps.settleWords()
  }

  private lastSaid(): LiveVoiceTurn | undefined {
    return this.deps.turns().findLast(({ role }) => role === "user")
  }

  /** The person said something that neither a hand-over nor the app acted on. */
  private hasNewWords(): boolean {
    const mark = this.marks.at(-1)
    const turns = this.deps.turns()
    const from = mark?.turnId ? turns.findIndex(({ id }) => id === mark.turnId) : -1
    return turns.some(({ id, role, text }, index) => {
      if (role !== "user" || index < from) return false
      if (index === from && text.length <= mark!.length) return false
      return text.length > (this.dealt.get(id) ?? 0)
    })
  }

  private conversation(): string {
    const lines: string[] = []
    const noteAt = (turnId: string | undefined, length?: number) => {
      for (const mark of this.marks) {
        if (mark.turnId !== turnId || (length !== undefined && mark.length !== length)) continue
        lines.push(`[Backend: ${mark.note}]`)
      }
    }
    noteAt(undefined)
    for (const { id, role, text } of this.deps.turns()) {
      if (role === "assistant") {
        lines.push(`Assistant: ${text}`)
        continue
      }
      // Words that came after a hand-over had begun stand behind its note.
      const ends = this.marks.filter(({ turnId }) => turnId === id).map(({ length }) => length)
      let from = 0
      for (const end of [...new Set(ends)].sort((a, b) => a - b)) {
        lines.push(`User: ${text.slice(from, end).trim()}`)
        noteAt(id, end)
        from = end
      }
      const rest = text.slice(from).trim()
      if (rest) lines.push(`User: ${rest}`)
      if (this.dealt.get(id) === text.length) lines.push("[The app dealt with that line itself.]")
    }
    const draft = this.deps.draft().trim()
    if (draft) lines.push(`Assistant (is still speaking): ${draft}`)

    while (lines.length > 1 && lines.join("\n").length > CONVERSATION_MAX) lines.shift()
    const call = lines.join("\n").slice(-CONVERSATION_MAX)
    const room = CONVERSATION_MAX - call.length
    const earlier = room > 0 ? this.deps.earlier?.slice(-room) : undefined
    return [earlier && `Before the call:\n${earlier}`, `In the call:\n${call}`]
      .filter(Boolean)
      .join("\n\n")
  }
}

function noteOf({ call, output }: HandOverRequest["done"][number]): string {
  return `${told(call)} gave ${short(output)}`
}
