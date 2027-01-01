import { inferScheduleIntents } from "./schedule-intent"

const intents = (message: string) => inferScheduleIntents(message.toLocaleLowerCase())

describe("inferScheduleIntents", () => {
  it.each([
    "创建一个每天运行的定时任务",
    "帮我设个闹钟",
    "设置提醒：交报告",
    "每天早上 9 点定时提醒我汇总邮件",
    "每周一上午九点检查构建状态",
    "请每天晚上给我发一份新闻摘要",
    "我想每天早上八点汇总未读邮件",
    "别忘了明天提醒我开会",
    "提醒我不要忘记交报告",
    "不用解释原理，直接每天备份数据库",
    "以后每天下班前把当天的提交整理成日报发我",
    "Create a cron job for the nightly build",
    "Schedule a daily task to summarize my inbox every morning",
    "Every morning, summarize my inbox",
    "Please run the tests every night",
    "Send me a weekly digest of open issues",
    "I need a weekly summary of new issues",
    "I'd like you to check the dashboard each Monday",
    "Don't forget to remind me tomorrow",
  ])("is asked to schedule: %s", (message) => {
    expect(intents(message)).toEqual(["schedule-task"])
  })

  it.each([
    "明早八点叫我喝水",
    "十分钟后提醒我关火",
    "半小时后通知我",
    "下周五下午三点叫我开会",
    "明天上午 10:30 运行测试",
    "Wake me at 7 am",
    "Remind me in 20 minutes to check the oven",
    "Tomorrow at 9, message me the build status",
    "Run the migration in 2 hours",
    "Schedule the deploy for next Monday",
  ])("is asked for one time, relative or not: %s", (message) => {
    expect(intents(message)).toEqual(["schedule-task"])
  })

  it.each([
    "把提醒改到星期五",
    "把每天的日报任务改到上午九点",
    "闹钟推迟十分钟",
    "帮我删除那个定时任务",
    "取消明天的提醒",
    "把刚才的提醒删了",
    "别再提醒我了",
    "Move my reminder to Friday",
    "Pause the weekly report scheduled task",
    "Reschedule all reminders to 9 am",
    "Stop reminding me every day",
  ])("is asked to change one: %s", (message) => {
    expect(intents(message)).toEqual(["amend-schedule"])
  })

  it.each([
    "查看我所有的定时任务",
    "我有哪些提醒？",
    "提醒有哪些",
    "现在有几个定时任务在跑？",
    "List all my scheduled tasks",
    "What reminders do I have?",
  ])("is asked to list them: %s", (message) => {
    expect(intents(message)).toEqual(["inspect-schedule"])
  })

  it.each([
    "不要创建定时任务，只解释原理",
    "不用提醒我",
    "先别设置提醒",
    "解释一下原理，而不是创建定时任务",
    "明天不要叫我起床",
    "Don't create a scheduled task, just explain how it works",
    "Explain cron instead of setting up a cron job",
    "I do not want a reminder",
    "Never remind me",
  ])("is told not to: %s", (message) => {
    expect(intents(message)).toEqual([])
  })

  it.each([
    "这是每天都在做的事",
    "我每天早上检查邮件",
    "每天检查邮件很浪费时间",
    "我们团队每周一都要开会",
    "他们每天都提醒我喝水",
    "识别定期报告里的表格",
    "每天的销量趋势怎么看",
    "解释定时任务的原理",
    "I check my email every day",
    "We run the tests every night",
    "Every day we check the logs",
    "It reminds me of my old job",
    "Summarize the daily report",
    "What is a cron job?",
    "What's tomorrow's weather, tell me",
  ])("only hears about a habit or a subject: %s", (message) => {
    expect(intents(message)).toEqual([])
  })

  it.each([
    "他说每天提醒他喝水",
    "翻译“每天早上提醒我喝水”",
    "用户说：每天提醒我喝水。这句话什么意思？",
    "老板要求每周检查构建，我不同意",
    'Translate "remind me every morning" into French',
    "She said remind me tomorrow",
    "The docs say reminders are created daily",
  ])("repeats somebody else's words: %s", (message) => {
    expect(intents(message)).toEqual([])
  })

  it("still hears the request next to what it ignored", () => {
    expect(intents("老板要求每周检查构建，帮我创建一个定时任务")).toEqual(["schedule-task"])
    expect(intents("别改代码。明早八点叫我继续")).toEqual(["schedule-task"])
    expect(intents("Don't explain it, remind me tomorrow")).toEqual(["schedule-task"])
  })

  it("stays cheap on a long paste", () => {
    const started = performance.now()
    intents("每天 every day remind 提醒 the schedule, ".repeat(5_000))
    expect(performance.now() - started).toBeLessThan(2_000)
  })
})
