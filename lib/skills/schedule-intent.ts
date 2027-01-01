/**
 * Whether a message asks for something to be scheduled, or to see or change
 * what already is. A cheap hint for offering the scheduling skill, not a parser
 * of times: what counts is that somebody asks, so a phrase that is negated,
 * quoted or only describes a habit does not.
 */
export type ScheduleIntent = "inspect-schedule" | "amend-schedule" | "schedule-task"

const QUOTED = /“[^”\n]*”|「[^」\n]*」|『[^』\n]*』|"[^"\n]*"|`[^`\n]*`/g

/** Somebody else's words, up to the end of the clause they start. */
const REPORTED = [
  /(?:他|她|它|他们|她们|有人|别人|对方|老板|领导|经理|同事|客户|用户|老师|文档|文章|手册)[^，,。！？!?；;\n我你]{0,4}(?:说|提到|问|写着|写道|要求|建议|讲)(?:过|了|道)?[:：，,]?[^，,。！？!?；;\n]*/g,
  /\b(?:he|she|they|it|someone|(?:the|my|our|his|her|their|a|an) [a-z]+)\s+(?:said|says|say|asked|asks|told|tells|mentioned|mentions|wrote|writes|suggested|suggests|wants|wanted)\b[:,]?[^,.!?;\n]*/g,
]

const SENTENCE_END = /[。！？!?；;\n]+|\.(?=\s|$)/
const CLAUSE_END = /[，,]|但是|不过|\bbut\b/

/**
 * From here on a clause says what is not wanted. "Don't forget to remind me"
 * and "别忘了提醒我" ask for the reminder.
 */
const NEGATION =
  /(?:不要|不用|不必|无需|无须|不需要|不想|不准|不许|禁止|先不|暂不|没让|没叫|没要|而不是|不是要|不是让|(?<![特分识区级类性个辨告])别)(?!忘)|\b(?:don't|do not|dont|don’t|doesn't|does not|never|no need|not to|without|instead of|rather than)\b(?! forget)/

/** What is left of a sentence once the parts that ask for nothing are gone. */
function askedSentences(text: string): string[] {
  let own = text.replace(QUOTED, " ")
  for (const reported of REPORTED) own = own.replace(reported, " ")
  return own
    .split(SENTENCE_END)
    .map((sentence) =>
      sentence
        .split(CLAUSE_END)
        .map((clause) => clause.slice(0, clause.match(NEGATION)?.index).trim())
        .filter(Boolean)
        .join(",")
    )
    .filter(Boolean)
}

// "提醒我" is the verb; the noun is never followed by who is reminded.
const ZH_THING = "(?:定时任务|计划任务|周期任务|排程|闹钟|提醒(?!一?下?[我你他她它咱大]))"
const EN_THING =
  "(?:scheduled (?:task|job|run|prompt)s?|recurring (?:task|job)s?|cron ?jobs?|schedules?|reminders?|alarms?)"

const ZH_RECURRING =
  "(?:每(?:个|隔)?(?:\\d+|[一二两三四五六七八九十半几])?(?:个)?(?:天|日|周|星期|礼拜|月|季度|年|小时|分钟|早|晚|晨|工作日)|工作日|定时|定期)"
const ZH_CLOCK = "(?:\\d{1,2}[:：]\\d{2}|(?:\\d{1,2}|[一二两三四五六七八九十]{1,3})\\s*点)"
const ZH_ONCE = `(?:今晚|今天|明[天早晚晨]|后天|下?个?(?:周|星期|礼拜)[一二三四五六日天]|下(?:周|个月)|(?:\\d+|[一二两三四五六七八九十半几]{1,3})\\s*个?半?(?:分钟|小时|钟头|天|周|月)之?后|待会|等会|一会儿?后?|稍后|早上|上午|中午|下午|傍晚|晚上|${ZH_CLOCK})`

const EN_UNIT = "(?:minute|hour|day|week|month|quarter|year)s?"
const EN_DAY = "(?:mon|tues|wednes|thurs|fri|satur|sun)days?"
const EN_RECURRING = `(?:\\b(?:every|each) (?:other |single |\\d+ |few )?(?:${EN_UNIT}|${EN_DAY}|weekdays?|weekends?|mornings?|afternoons?|evenings?|nights?)\\b|\\bonce an? (?:hour|day|week|month)\\b|\\b(?:hourly|nightly|daily|weekly|monthly)\\b(?!\\s+[a-z]))`
const EN_ONCE = `(?:\\b(?:in|after) (?:an?|one|two|three|four|five|ten|half an|a few|\\d+) ${EN_UNIT}\\b|\\btomorrow\\b(?!['’]s)|\\btonight\\b|\\blater\\b|\\bnext (?:week|month|${EN_DAY})\\b|\\bthis (?:afternoon|evening)\\b|\\b(?:at|by|on) (?:noon|midnight|${EN_DAY}|\\d{1,2}(?::\\d{2})?\\s*(?:am|pm|o'clock)?)\\b)`

const ZH_POLITE =
  "(?:请你?|麻烦你?|帮我|帮忙|给我|替我|让你|自动|直接|以后|然后|能不能|能否|可以|可不可以|我(?:想|要|希望|需要)(?:让?你)?|你|,|\\s)*"
const EN_POLITE =
  "(?:please |can you |could you |would you |will you |i(?:'d| would) like (?:you )?to |i (?:want|need) (?:you )?to |help me (?:to )?|let's |automatically |then |and |,|\\s)*"

const ZH_RECURRING_WORK =
  "(?:汇总|总结|检查|发送|发我|发给|发一|推送|生成|运行|执行|备份|同步|整理|拉取|统计|监控|清理|抓取|更新|巡检|跑一?[次遍下])"
const EN_RECURRING_WORK =
  "(?:summari[sz]e|check|send|post|email|message|give|generate|run|execute|back ?up|sync|review|collect|fetch|report|monitor|clean|scan|update|compile|draft|publish)"
// Once at a time: "check the weather tomorrow" wants it checked now.
const ZH_ONCE_WORK = "(?:发送|发给|推送|运行|执行|启动|发布(?!会)|跑一?[次遍下])"
const EN_ONCE_WORK = "(?:send|post|run|execute|start|trigger|publish|deploy)"

/** "每天检查邮件很累" and "他每天提醒我" talk about a habit. */
const ZH_REMARK =
  /[他她它]们?每|都[在会要得是有]|的(?:事|时候|习惯)|已经|通常|总是|很|太|为什么|有什么|好处|浪费/

const any = (...sources: string[]) => new RegExp(sources.join("|"))

const INSPECT = any(
  `(?:查看|列出|检查|有哪些|有几个|有多少|看看|看一?下|显示|查一?下|查询).{0,10}${ZH_THING}`,
  `${ZH_THING}.{0,6}(?:有哪些|有几个|有多少|列表|列出来)`,
  `\\b(?:list|show|check|inspect|view|see|which|what(?!(?:'s| is) an? )(?:'s| is| are)?)\\b.{0,24}\\b${EN_THING}\\b`
)
const AMEND = any(
  `(?:暂停|恢复|停止|停掉|停用|取消|删除|删掉|修改|更改|调整|关闭|关掉|开启|启用|禁用|编辑|更新|推迟|延后|提前).{0,10}${ZH_THING}`,
  `${ZH_THING}.{0,10}(?:改[到成为在]|换[到成]|调[到整]|挪到|推迟|延后|提前|暂停|恢复|停[掉了一]|取消|删[掉了除]|关[掉了])`,
  `(?:把|将).{0,16}任务.{0,4}(?:改[到成为在]|换到|调[到整]|挪到|推迟|延后|提前).{0,6}(?:${ZH_RECURRING}|${ZH_ONCE})`,
  `\\b(?:pause|resume|stop|cancel|delete|remove|edit|update|change|amend|disable|enable|move|reschedule|postpone|delay|snooze|turn (?:off|on)|push back)\\b.{0,24}\\b${EN_THING}\\b`,
  "\\bstop reminding\\b"
)
/** Asking for an end to it, which the negation would otherwise hide. */
const NO_LONGER = /(?:别|不要|不用)再(?:提醒|通知|叫)/

const CREATE = any(
  `(?:创建|新建|设置|设定|添加|安排|配置|建|设|加|定)(?:立|好)?(?:一?个|条)?.{0,8}${ZH_THING}`,
  `\\b(?:create|set up|set|add|make|schedule)\\b.{0,24}\\b(?:scheduled (?:task|job|run)|recurring (?:task|job)|cron ?job|reminder|alarm)s?\\b`
)
/** Weaker: these also turn up in a request to see or change a schedule. */
const REQUEST = any(
  "提醒一?下?(?:我|咱)",
  `(?:${ZH_RECURRING}|${ZH_ONCE}).{0,16}(?:叫|喊|通知|告诉|催)一?下?(?:我|咱)`,
  `^${ZH_POLITE}${ZH_RECURRING}.{0,14}?${ZH_RECURRING_WORK}`,
  `^${ZH_POLITE}${ZH_ONCE}.{0,10}?${ZH_ONCE_WORK}`,
  "\\bremind (?:me|us)\\b(?! of\\b)",
  `\\b(?:remind|wake|ping|notify|alert|tell|message|email|text|call) (?:me|us)\\b.{0,80}(?:${EN_RECURRING}|${EN_ONCE})`,
  `(?:${EN_RECURRING}|${EN_ONCE}).{0,40}\\b(?:remind|wake|ping|notify|alert|tell|message|email|text|call) (?:me|us)\\b`,
  `^${EN_POLITE}${EN_RECURRING_WORK}\\b.{0,80}${EN_RECURRING}`,
  `^${EN_POLITE}${EN_ONCE_WORK}\\b.{0,80}${EN_ONCE}`,
  `^${EN_POLITE}${EN_RECURRING}(?:(?!\\b(?:i|we|he|she|they|it|you|people)\\b)[^,]){0,24},?${EN_POLITE}${EN_RECURRING_WORK}\\b`,
  `^${EN_POLITE}(?:schedule|set up|create|add|send|email|post|give|i (?:want|need))\\b.{0,24}\\b(?:hourly|nightly|daily|weekly|monthly|recurring)\\b.{0,20}\\b(?:task|job|run|check|summary|report|digest|alert|notification|reminder|backup)s?\\b`,
  `^${EN_POLITE}schedule\\b.{0,80}(?:${EN_RECURRING}|${EN_ONCE})`
)

/** @param text Lower-cased. */
export function inferScheduleIntents(text: string): ScheduleIntent[] {
  const intents = new Set<ScheduleIntent>()
  if (NO_LONGER.test(text)) intents.add("amend-schedule")
  for (const sentence of askedSentences(text)) {
    const inspect = INSPECT.test(sentence)
    const amend = AMEND.test(sentence)
    if (inspect) intents.add("inspect-schedule")
    if (amend) intents.add("amend-schedule")
    if (
      CREATE.test(sentence) ||
      (!inspect && !amend && REQUEST.test(sentence) && !ZH_REMARK.test(sentence))
    )
      intents.add("schedule-task")
  }
  return [...intents]
}
