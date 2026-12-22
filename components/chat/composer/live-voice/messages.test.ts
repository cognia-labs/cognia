import en from "@/i18n/messages/en.json"
import zh from "@/i18n/messages/zh-CN.json"
import { LIVE_VOICE_CALL_FAILURES } from "@/lib/runtime/live-voice-call"
import { LIVE_VOICE_CALL_MESSAGE_KEYS } from "./messages"

const read = (messages: object, path: string) =>
  path.split(".").reduce<unknown>((node, key) => (node as Record<string, unknown>)[key], messages)

it.each(LIVE_VOICE_CALL_FAILURES)("has words for %s in both languages", (code) => {
  const path = `chat.composer.voice.live.${LIVE_VOICE_CALL_MESSAGE_KEYS[code]}`
  for (const messages of [en, zh]) expect(read(messages, path)).toEqual(expect.any(String))
})
