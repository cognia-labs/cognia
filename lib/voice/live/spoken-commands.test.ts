import { plainUtterance, spokenCommand } from "./spoken-commands"

describe("spokenCommand", () => {
  it.each([
    "停",
    "停。",
    "停停停",
    "停，停，停！",
    "嗯，停下",
    "先停一下",
    "暂停",
    "Stop.",
    "stop, stop",
    "Please stop!",
    "Hey, stop it",
    "好的，停",
    "No, stop!",
    "stop stop stop",
    "停 停 停",
    "停下停下",
    "OK stop",
    "嗯停",
    "停？",
  ])("%s is a stop", (text) => {
    expect(spokenCommand(text)).toBe("stop")
  })

  it.each([
    "停掉第二个",
    "停车场在哪",
    "别停",
    "不要停",
    "先别停下",
    "stop the second one",
    "don't stop",
    "stop when the tests pass",
    "how do I stop it",
    "please don't stop",
    "ok don't stop",
    "好停车场",
    "",
    "。",
  ])("%s is left to the model", (text) => {
    expect(spokenCommand(text)).toBeUndefined()
  })

  it.each(["别说了", "安静！", "Stop talking.", "Be quiet"])("%s ends only the voice", (text) => {
    expect(spokenCommand(text)).toBe("quiet")
  })

  it.each([
    ["可以", "yes"],
    ["好的，可以", "yes"],
    ["Yes, go ahead.", "yes"],
    ["批准", "approve"],
    ["好的，批准", "approve"],
    ["Yes, approve it", "approve"],
    ["不行", "no"],
    ["不，不要", "no"],
    ["Don’t do it", "no"],
    ["OK go ahead", "yes"],
    ["好好好", "yes"],
    ["不不不", "no"],
  ] as const)("%s answers with %s", (text, answer) => {
    expect(spokenCommand(text)).toBe(answer)
  })

  it.each(["不，可以", "可以，但是先跑测试", "yes but not that one", "嗯", "好不好"])(
    "%s is no answer by itself",
    (text) => {
      expect(spokenCommand(text)).toBeUndefined()
    }
  )
})

it.each(["可以？", "好?", "Okay?", "同意？", "Yes?", "不行？"])(
  "%s asks and answers nothing",
  (text) => {
    expect(spokenCommand(text)).toBeUndefined()
  }
)

it("compares an utterance without case, marks and extra spaces", () => {
  expect(plainUtterance("  “Go   Ahead!” ")).toBe("go ahead")
})
