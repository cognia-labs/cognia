import type { ConsentAction, ConsentRequestEvent } from "@/lib/automation/client"
import { desktopStepOf } from "./spoken-click"

const step = (
  target: NonNullable<ConsentAction["target"]>,
  over: Partial<ConsentAction> = {},
  request: Partial<ConsentRequestEvent> = {}
) =>
  desktopStepOf({
    command: "perform_action",
    action: { verb: "click", app: "Notes", target: { role: "AXButton", ...target }, ...over },
    ...request,
  } as ConsentRequestEvent)

it.each(["Next page", "Zoom in", "下一页", "Bold", "View as list"])(
  "lets a yes allow an ordinary click: %s",
  (name) => {
    expect(step({ name })).toEqual({ what: `click ${JSON.stringify(name)} in Notes`, name })
  }
)

it.each([
  "Send",
  "Reply all",
  "Delete note",
  "deleteNote",
  "Move to Trash",
  "Pay $4.00",
  "$12",
  "Buy now",
  "Place order",
  "Confirm",
  "OK",
  "Sign in",
  "Push to origin",
  "Show password",
  "Senden",
  "Bezahlen",
  "发送",
  "删除",
  "立即付款",
  "确定",
  "合并请求",
  "Отправить",
  "送信",
  "削除",
  "Löschen",
  "보내기",
])("needs a click for %s", (name) => {
  expect(step({ name }).name).toBeUndefined()
})

it.each([
  "Post comment",
  "Email",
  "Call",
  "Upload",
  "Vote",
  "Follow",
  "Join meeting",
  "Move to Bin",
  "Book",
  "Bid",
  "Go live",
  "Like",
  "Start free trial",
  "Create account",
  "Upgrade",
  "Deactivate",
  "评论",
  "发邮件",
  "上传",
  "停用",
  "预约",
  "投票",
  "关注",
  "点赞",
])("needs a click for %s, which others see or which is hard to take back", (name) => {
  expect(step({ name }).name).toBeUndefined()
})

it.each(["AXButton", "Button", "push button", "AXLink", "MenuItem", "AXCheckBox", "TabItem"])(
  "lets a yes allow a click on a control of the kind %s",
  (role) => expect(step({ name: "Next page", role }).name).toBe("Next page")
)

it.each([undefined, "AXStaticText", "AXGroup", "AXImage", "AXTextField", "AXUnheardOf"])(
  "needs a click for what is no plain control: %s",
  (role) => expect(step({ name: "Next page", role }).name).toBeUndefined()
)

it("needs a click for a place in the picture, whatever is thought to be there", () => {
  expect(step({ name: "Next page" }, { point: { x: 4, y: 8 } }).name).toBeUndefined()
})

it.each([undefined, "", "  ", "x", "→", "3"])("needs a click without a name: %j", (name) => {
  expect(step({ name }).name).toBeUndefined()
})

it("needs a click when the name does not say which control it is", () => {
  expect(step({ name: "Open", position: { index: 1, total: 3 } }).name).toBeUndefined()
  expect(step({ name: "Yes please", within: "Delete 3 notes?" }).name).toBeUndefined()
  expect(step({ name: "Open", within: "Recent notes" }).name).toBe("Open")
})

it.each([
  "doubleClick",
  "rightClick",
  "drag",
  "typeText",
  "setValue",
  "pressKey",
  "secondaryAction",
] as const)("needs a click for anything but one plain click: %s", (verb) => {
  expect(step({ name: "Title" }, { verb }).name).toBeUndefined()
})

it("says that text is typed, and never which", () => {
  expect(step({ name: "Title" }, { verb: "typeText", textLength: 12 }).what).toBe(
    'type into "Title" in Notes'
  )
})

it("needs a click for another command and on another machine", () => {
  expect(step({ name: "Open" }, {}, { command: "shell_execute" }).name).toBeUndefined()
  expect(step({ name: "Open" }, {}, { remote: true }).name).toBeUndefined()
  expect(desktopStepOf({ command: "screenshot" } as ConsentRequestEvent)).toEqual({
    what: "look at the window",
  })
})
