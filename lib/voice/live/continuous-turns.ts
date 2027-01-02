/**
 * Finds the turns in a conversation that has none.
 *
 * GPT-Live hears and speaks at once. It sends sound without an end, silence
 * included, and the words of both sides bit by bit with their place on the
 * clock of the session. The rest of a call knows replies that begin and end and
 * utterances that are complete, so this makes them out of the pauses and hands
 * them on as the events every other provider sends.
 *
 * Two clocks matter. When something arrives says whether the voice is still to
 * be heard. Where it stands on the clock of the session says what was said over
 * what, because words come later than the sound.
 */

import type { Experimental_RealtimeModelV4ServerEvent as RealtimeServerEvent } from "@ai-sdk/provider"

import { decodeDownlinkAudio } from "./pcm-codec"
import { isBackchannelUtterance } from "./turn-control"

/** Quieter than this is silence: about -48 dB. */
const AUDIBLE_PEAK = 0.004
/** A reply is over when the voice was quiet for so long. */
const REPLY_ENDED_MS = 1_200
/** Quiet for so long, the voice has let the person speak. */
const VOICE_PAUSED_MS = 300
/** Silence between two sentences is played, as far as it is no end. */
const SILENCE_PLAYED_MS = 400
/** An utterance is complete when no word of it came for so long, on either clock. */
const WORDS_SETTLED_MS = 800
/** Words this close behind the end of a reply belong to it. */
const LATE_WORDS_MS = 1_000
/** What begins this soon after the voice may still be its echo. */
const ECHO_MS = 500

type AudioChunk = Extract<RealtimeServerEvent, { type: "audio-chunk" }>
type TranscriptFragment = Extract<RealtimeServerEvent, { type: "transcript-fragment" }>

interface Reply {
  responseId: string
  itemId: string
  text: string
  open: boolean
  openedAt: number
  soundAt: number
  /** Silence since the last sound, in milliseconds of audio. */
  silenceMs: number
  /** Where its words stand on the clock of the session. None came yet without it. */
  span: { startMs: number; endMs: number } | null
  /** The app cut it, so what still comes of it ends sooner. */
  cut: boolean
}

interface Utterance {
  itemId: string
  text: string
  open: boolean
  openedAt: number
  endMs: number
}

export interface ContinuousTurnsOptions {
  /** Downlink rate, in Hz. */
  sampleRate: number
  emit(event: RealtimeServerEvent): void
  /** The person begins to speak. `overVoice`: the voice was still to be heard. */
  onSpeech(overVoice: boolean): void
  now?(): number
}

export class ContinuousTurns {
  private count = 0
  private reply: Reply | null = null
  private utterance: Utterance | null = null
  private replyTimer: ReturnType<typeof setTimeout> | null = null
  private utteranceTimer: ReturnType<typeof setTimeout> | null = null

  constructor(private readonly options: ContinuousTurnsOptions) {}

  /** The person is speaking, or words of theirs may still come. */
  get personSpeaks(): boolean {
    return this.utterance?.open === true
  }

  hearVoice({ delta, raw }: AudioChunk): void {
    const samples = decodeDownlinkAudio(delta)
    let reply = this.reply
    if (samples.some((sample) => Math.abs(sample) >= AUDIBLE_PEAK)) {
      reply = this.speak(raw)
      reply.soundAt = this.now()
      reply.silenceMs = 0
    } else {
      if (!reply?.open) return
      reply.silenceMs += (samples.length / this.options.sampleRate) * 1000
      // The rest would only keep the reply from being heard to its end.
      if (reply.silenceMs > SILENCE_PLAYED_MS) return
    }
    const { responseId, itemId } = reply
    this.options.emit({ type: "audio-delta", responseId, itemId, delta, raw })
  }

  readWords(fragment: TranscriptFragment): void {
    if (fragment.speaker === "user") this.readPerson(fragment)
    else this.readVoice(fragment)
  }

  /** The app cut the voice. What still comes of this reply is no new one. */
  cut(): void {
    if (!this.reply?.open) return
    this.reply.cut = true
    this.watchReply(this.reply)
  }

  /** Somebody needs the words now: take what the person said so far as complete. */
  settleWords(): void {
    this.endUtterance()
  }

  /** Take the reply as complete, unless the voice is in the middle of it. */
  settleReply(): void {
    if (this.reply && this.isPaused(this.reply)) this.endReply()
  }

  /** The connection is gone, and with it what was not complete. */
  reset(): void {
    if (this.replyTimer) clearTimeout(this.replyTimer)
    if (this.utteranceTimer) clearTimeout(this.utteranceTimer)
    this.replyTimer = null
    this.utteranceTimer = null
    this.reply = null
    this.utterance = null
  }

  private now(): number {
    return (this.options.now ?? Date.now)()
  }

  /** The reply that is being spoken, begun now if there was none. */
  private speak(raw: unknown): Reply {
    let { reply } = this
    if (!reply?.open) {
      const name = `live-${++this.count}`
      reply = {
        responseId: name,
        itemId: `${name}-voice`,
        text: "",
        open: true,
        openedAt: this.now(),
        soundAt: this.now(),
        silenceMs: 0,
        span: null,
        cut: false,
      }
      this.reply = reply
      this.options.emit({ type: "response-created", responseId: name, raw })
    }
    this.watchReply(reply)
    return reply
  }

  private watchReply({ cut }: Reply): void {
    if (this.replyTimer) clearTimeout(this.replyTimer)
    this.replyTimer = setTimeout(() => this.endReply(), cut ? VOICE_PAUSED_MS : REPLY_ENDED_MS)
    ;(this.replyTimer as unknown as { unref?: () => void }).unref?.()
  }

  private isPaused({ open, soundAt }: Reply): boolean {
    return open && this.now() - soundAt > VOICE_PAUSED_MS
  }

  private endReply(): void {
    const { reply } = this
    if (!reply?.open) return
    reply.open = false
    if (this.replyTimer) clearTimeout(this.replyTimer)
    this.replyTimer = null
    const { responseId, itemId, text } = reply
    // "Mm-hmm" while the person speaks shows that it listens. It is not a turn.
    const listens = this.personSpeaks && isBackchannelUtterance(text)
    // In this order the reply is in the history before the next thing is said.
    const transcript = listens ? "" : text.trim()
    this.options.emit({
      type: "audio-transcript-done",
      responseId,
      itemId,
      transcript,
      raw: undefined,
    })
    this.options.emit({ type: "audio-done", responseId, itemId, raw: undefined })
    this.options.emit({ type: "response-done", responseId, status: "completed", raw: undefined })
  }

  private readVoice({ delta, startMs, endMs, raw }: TranscriptFragment): void {
    const last = this.reply
    if (last && !last.open && last.span && startMs - last.span.endMs < LATE_WORDS_MS) {
      last.text += delta
      last.span.endMs = Math.max(last.span.endMs, endMs)
      this.options.emit({
        type: "audio-transcript-done",
        responseId: last.responseId,
        itemId: last.itemId,
        transcript: last.text.trim(),
        raw,
      })
      return
    }
    const reply = this.speak(raw)
    reply.text += delta
    reply.span = {
      startMs: Math.min(reply.span?.startMs ?? startMs, startMs),
      endMs: Math.max(reply.span?.endMs ?? endMs, endMs),
    }
    const { responseId, itemId } = reply
    this.options.emit({ type: "audio-transcript-delta", responseId, itemId, delta, raw })
  }

  private readPerson({ delta, startMs, endMs }: TranscriptFragment): void {
    let { utterance } = this
    if (!utterance || startMs - utterance.endMs >= WORDS_SETTLED_MS) {
      this.endUtterance()
      utterance = {
        itemId: `live-${++this.count}-person`,
        text: "",
        open: false,
        openedAt: this.now(),
        endMs,
      }
      this.utterance = utterance
    }
    this.yieldTo(utterance)
    if (!utterance.open) {
      utterance.open = true
      this.options.onSpeech(this.isOverVoice(startMs))
    }
    utterance.text += delta
    utterance.endMs = Math.max(utterance.endMs, endMs)
    this.emitUtterance(utterance)
    if (this.utteranceTimer) clearTimeout(this.utteranceTimer)
    this.utteranceTimer = setTimeout(() => this.endUtterance(), WORDS_SETTLED_MS)
    ;(this.utteranceTimer as unknown as { unref?: () => void }).unref?.()
  }

  /** The voice gave way to what the person says, so its reply comes before that. */
  private yieldTo({ openedAt }: Utterance): void {
    const { reply } = this
    if (reply && reply.openedAt <= openedAt && this.isPaused(reply)) this.endReply()
  }

  private isOverVoice(startMs: number): boolean {
    const { reply } = this
    if (!reply) return false
    const { span } = reply
    // Without its words it is not known when the voice spoke.
    if (!span) return reply.open
    if (startMs < span.startMs) return false
    return (reply.open && !this.isPaused(reply)) || startMs < span.endMs + ECHO_MS
  }

  private endUtterance(): void {
    const { utterance } = this
    if (!utterance?.open) return
    if (this.utteranceTimer) clearTimeout(this.utteranceTimer)
    this.utteranceTimer = null
    this.yieldTo(utterance)
    utterance.open = false
    this.emitUtterance(utterance)
  }

  private emitUtterance({ itemId, text, open }: Utterance): void {
    this.options.emit({
      type: "input-transcription-completed",
      itemId,
      transcript: text,
      raw: { inputTranscription: { finished: !open } },
    })
  }
}
