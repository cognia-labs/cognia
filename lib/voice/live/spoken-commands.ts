/**
 * The few words the app itself acts on in a call (ADR-0290 §5, §6): a lone
 * "stop", and the yes or no to an approval it has just read out. The voice
 * model hears them too, but it is not what carries them out.
 *
 * Only an utterance made of nothing else counts. "Stop the second one" and
 * "don't stop" are for the model.
 */

export type SpokenCommand =
  /** End the voice and the work on the desktop. */
  | "stop"
  /** End the voice only. */
  | "quiet"
  /** A yes that says what it does. Said later than right after a question, that is asked again. */
  | "approve"
  | "yes"
  | "no"

const EDGE = /^[\s\p{P}\p{S}]+|[\s\p{P}\p{S}]+$/gu
/** What ends a phrase. An apostrophe and a hyphen are part of a word. */
const BETWEEN = /[^\p{L}\p{N}\s'’-]+/u

/** An utterance without the marks around it, as it is compared with a list of phrases. */
export function plainUtterance(text: string): string {
  return text.toLowerCase().replace(EDGE, "").replace(/’/g, "'").replace(/\s+/g, " ")
}

/** Each language is a list of its own: a word is added where people say it. */
const PHRASES: Record<SpokenCommand, Record<"en" | "zh", readonly string[]>> = {
  stop: {
    en: [
      "stop",
      "stop it",
      "stop that",
      "stop now",
      "just stop",
      "please stop",
      "stop please",
      "pause",
      "halt",
    ],
    zh: [
      "停",
      "停下",
      "停下来",
      "停下來",
      "停止",
      "停一下",
      "停一停",
      "先停",
      "先停下",
      "先停一下",
      "快停",
      "快停下",
      "请停下",
      "停吧",
      "停掉",
      "暂停",
      "暫停",
      "打住",
    ],
  },
  quiet: {
    en: ["quiet", "be quiet", "stop talking", "stop speaking", "shut up", "shush"],
    zh: ["安静", "安靜", "闭嘴", "閉嘴", "别说了", "別說了", "不要说了", "不用说了", "别讲了"],
  },
  approve: {
    en: ["approve", "approve it", "approved", "i approve", "allow", "allow it", "i allow it"],
    zh: [
      "批准",
      "我批准",
      "批准执行",
      "同意",
      "我同意",
      "同意执行",
      "允许",
      "我允许",
      "允许执行",
      "允許",
    ],
  },
  yes: {
    en: [
      "yes",
      "yes please",
      "yep",
      "yeah",
      "sure",
      "ok",
      "okay",
      "go ahead",
      "do it",
      "go for it",
    ],
    zh: [
      "可以",
      "可以的",
      "好",
      "好的",
      "行",
      "行的",
      "是",
      "是的",
      "没问题",
      "沒問題",
      "执行吧",
      "做吧",
    ],
  },
  no: {
    en: [
      "no",
      "nope",
      "no thanks",
      "don't",
      "do not",
      "don't do it",
      "deny",
      "deny it",
      "reject",
      "reject it",
    ],
    zh: [
      "不",
      "不行",
      "不可以",
      "不要",
      "不用",
      "不用了",
      "不同意",
      "不批准",
      "不允许",
      "拒绝",
      "拒絕",
      "别",
      "算了",
    ],
  },
}

/** Sounds and words that may stand beside a command without changing it. */
const FILLERS: ReadonlySet<string> = new Set([
  "嗯",
  "啊",
  "呃",
  "额",
  "哎",
  "喂",
  "好了",
  "行了",
  "uh",
  "um",
  "hey",
  "well",
])

const COMMANDS: ReadonlyMap<string, SpokenCommand> = new Map(
  (Object.keys(PHRASES) as SpokenCommand[]).flatMap((command) =>
    [...PHRASES[command].en, ...PHRASES[command].zh].map((phrase) => [phrase, command] as const)
  )
)

/** A sound or an "okay" said right before a command, with nothing between them. */
const LEAD = /^(?:(?:ok|okay|hey|well|uh|um)\s+|嗯|啊|呃|额|哎|喂|好了|行了|好的|好)\s*(?=\S)/

function commandOf(phrase: string): SpokenCommand | undefined {
  // "Stop stop stop" and "停停停" say it once.
  const once = phrase.replace(/^(.+?)(?:\s?\1)+$/, "$1")
  const command = COMMANDS.get(phrase) ?? COMMANDS.get(once)
  if (command) return command
  const rest = phrase.replace(LEAD, "")
  return rest === phrase ? undefined : commandOf(rest)
}

/** The command an utterance is, when it is that and nothing else. */
export function spokenCommand(text: string): SpokenCommand | undefined {
  const said = new Set(
    text
      .split(BETWEEN)
      .map(plainUtterance)
      .filter((phrase) => phrase && !FILLERS.has(phrase))
      .map(commandOf)
  )
  if (said.has(undefined)) return undefined
  // "No, stop" and "okay, stop" both stop.
  if (said.has("stop")) return "stop"
  if (said.has("quiet")) return "quiet"
  // Somebody who asks "okay?" has not answered.
  if (/[?？]/.test(text)) return undefined
  // A yes with a no is neither.
  if (said.has("no")) return said.size === 1 ? "no" : undefined
  return said.has("approve") ? "approve" : said.has("yes") ? "yes" : undefined
}
