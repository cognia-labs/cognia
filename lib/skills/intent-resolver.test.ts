import { inferBuiltInSkillIntents } from "./intent-resolver"

describe("inferBuiltInSkillIntents", () => {
  it.each([
    ["Use $hatch-pet for a clockwork owl", ["create-pet"]],
    ["请用 $hatch-pet生成小狐狸", ["create-pet"]],
    ["Create an animated desktop pet from this sketch", ["create-pet"]],
    ["Redraw my sprite pet with a better walk cycle", ["create-pet"]],
    ["帮我画一套会挥手的桌宠精灵图", ["create-pet"]],
    ["帮我创作一只桌宠", ["create-pet"]],
    ["把这个宠物精灵图打包", ["create-pet"]],
    ["帮我重绘一只桌面宠物", ["create-pet"]],
    ["把这些帧拼成一套桌宠", ["create-pet"]],
    ["Create a pet sprite sheet", ["create-pet"]],
    ["把我的桌宠重新设计一下", ["create-pet"]],
    ["Plot this as a doughnut chart", ["chart"]],
    ["画一个系统架构图", ["diagram"]],
    // `diagram-design` now owns the Mermaid route and a much wider grammar
    // list, so naming the tool or one of those grammars has to reach it. These
    // all used to resolve to no intent at all, which meant the contract was
    // written and never delivered.
    ["用 mermaid 画一下这个流程", ["diagram"]],
    ["draw this as a mermaid graph", ["diagram"]],
    ["give me a mind map of the modules", ["diagram"]],
    ["帮我出一张思维导图", ["diagram"]],
    ["a gantt for the rollout", ["diagram"]],
    ["从这张截图里识别文字", ["extract-text-from-image"]],
    ["请上网核实当前版本", ["research-web"]],
    ["Schedule a daily task to summarize my inbox every morning", ["schedule-task"]],
    ["每天早上 9 点定时提醒我汇总邮件", ["schedule-task"]],
    ["List all my scheduled tasks", ["inspect-schedule"]],
    ["查看我所有的定时任务", ["inspect-schedule"]],
    ["Pause the weekly report scheduled task", ["amend-schedule"]],
    ["帮我删除那个定时任务", ["amend-schedule"]],
  ])("recognizes a narrow contextual request: %s", (prompt, expected) => {
    expect(inferBuiltInSkillIntents(prompt)).toEqual(expected)
  })

  it.each([
    "Feed my desktop pet",
    "Create a pet care schedule",
    "解释如何导入桌宠",
    "给宠物喂食",
    "查看动画桌宠设置",
    "关闭动画桌宠",
    "如何让动画桌宠保持静止",
    "$hatch-pet-extra",
    "修复桌宠设置页面",
  ])("does not offer pet creation for %s", (prompt) => {
    expect(inferBuiltInSkillIntents(prompt)).not.toContain("create-pet")
  })

  it("does not treat a generic graph mention as quantitative chart intent", () => {
    expect(inferBuiltInSkillIntents("Explain the dependency graph conceptually")).toEqual([])
  })
})
