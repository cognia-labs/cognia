import { inferBuiltInSkillIntents } from "./intent-resolver"

describe("inferBuiltInSkillIntents", () => {
  it.each([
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

  it("does not treat a generic graph mention as quantitative chart intent", () => {
    expect(inferBuiltInSkillIntents("Explain the dependency graph conceptually")).toEqual([])
  })
})
