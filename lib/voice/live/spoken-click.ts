/**
 * What the desktop asks before a step in the window a task was given, and
 * whether a spoken yes may allow it (ADR-0290 §6). One plain click on a control
 * with a name of its own may be allowed, unless the name says that the click
 * sends, deletes, pays or agrees to something. Pure rules: whatever they do not
 * know needs a click.
 */

import type { ConsentAction, ConsentRequestEvent } from "@/lib/automation/client"
import { controlKindOf, type ControlKind } from "@/lib/automation/control-roles"

/** Words by how they begin. A word too many costs the person a click. */
const STEMS = [
  // Sends or shows it to others.
  ...["send", "sent", "submit", "post", "publish", "share", "repl", "forward", "invit", "dial"],
  ...["comment", "tweet", "mail", "email", "messag", "call", "upload", "vote", "follow", "join"],
  ...["report", "react"],
  // Takes away, or takes the place of something.
  ...["delet", "remov", "eras", "clear", "empty", "trash", "discard", "wipe", "reset", "uninstall"],
  ...["format", "overwrit", "destroy", "revok", "terminat", "kill", "quit", "shut", "restart"],
  ...["deactivat", "drop"],
  // Costs money.
  ...["pay", "buy", "purchas", "order", "checkout", "donat", "transfer", "withdraw", "renew"],
  ...["subscri", "unsubscri", "reserv", "upgrad", "trial"],
  // Agrees to what stands beside it.
  ...["confirm", "accept", "agree", "allow", "approv", "authori", "grant", "trust", "continu"],
  ...["proceed", "finish", "apply", "install", "login", "logout", "sign", "okay", "creat"],
  ...["account"],
  // Hands code on, or shows a secret.
  ...["merg", "push", "deploy", "releas", "commit", "passw", "secret", "token", "credential"],
  // Languages next to English that use its letters alone.
  ...["senden", "absend", "entfern", "bezahl", "kauf", "bestell", "envoy", "supprim", "effac"],
  ...["achet", "command", "valid", "envi", "elimin", "borr", "compr", "acept", "exclu", "apag"],
  ...["invi", "cancella", "acquist", "conferm"],
] as const

/** Too short, or too often the start of another word. */
const WORDS: ReadonlySet<string> = new Set([
  "ok",
  "yes",
  "done",
  "run",
  "log",
  "end",
  "key",
  "keys",
  "bin",
  "book",
  "bid",
  "live",
  "like",
])

const PHRASES = [
  ...["发送", "發送", "傳送", "发布", "發佈", "发表", "發表", "提交", "分享", "转发", "轉發"],
  ...["回复", "回覆", "邀请", "邀請", "拨打", "撥打", "呼叫", "投递", "寄出", "群发"],
  ...["评论", "評論", "留言", "发帖", "發帖", "发文", "發文", "发言", "發言", "发消息", "發消息"],
  ...["发邮件", "發郵件", "上传", "上傳", "公开", "投票", "举报", "舉報", "关注", "關注", "加入"],
  ...["赞", "讚"],
  ...["删", "刪", "移除", "清空", "清除", "清理", "抹掉", "丢弃", "捨棄", "舍弃", "放弃", "放棄"],
  ...["卸载", "解除安裝", "重置", "还原", "還原", "格式化", "覆盖", "覆蓋", "替换", "取代"],
  ...["注销", "登出", "退出", "退订", "解散", "终止", "終止", "销毁", "关机", "重启", "拉黑"],
  ...["粉碎", "扔掉", "丢掉", "丟掉", "停用", "账号", "帐号", "帳號", "账户", "帐户", "帳戶"],
  ...[
    "付款",
    "支付",
    "付费",
    "付費",
    "购买",
    "購買",
    "下单",
    "下單",
    "结算",
    "結算",
    "结账",
    "結帳",
  ],
  ...["订购", "訂購", "订阅", "訂閱", "充值", "转账", "轉帳", "提现", "捐", "打赏", "续费", "开通"],
  ...["预订", "預訂", "预约", "預約", "抢购", "买", "買", "兑换", "兌換", "报名", "報名"],
  ...[
    "确定",
    "確定",
    "确认",
    "確認",
    "好的",
    "同意",
    "接受",
    "允许",
    "允許",
    "授权",
    "授權",
    "批准",
  ],
  ...["继续", "繼續", "完成", "应用", "套用", "安装", "安裝", "运行", "執行", "登录", "登入", "签"],
  ...["合并", "合併", "推送", "部署", "上线", "密码", "密碼", "密钥", "令牌", "信任"],
  // Japanese names that use its characters alone.
  ...["送信", "返信", "転送", "投稿", "共有", "公開", "削除", "消去", "退会", "解約", "終了"],
  ...["購入", "注文", "支払", "決済", "予約", "承認", "許可", "登録", "実行", "適用"],
] as const

/** Letters the lists above know. A name in others says something nobody here can judge. */
const KNOWN_LETTERS = /^[\x20-\x7e\p{Script=Han}\u3000-\u303f\uff00-\uffef\u2010-\u2026]+$/u
const AMOUNT = /[$€£¥￥₩₹]|\d[.,]\d\d\b/

function saysNothingRisky(text: string): boolean {
  if (!KNOWN_LETTERS.test(text) || AMOUNT.test(text)) return false
  if (PHRASES.some((phrase) => text.includes(phrase))) return false
  const words = text
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .match(/[a-z]+/g)
  return !words?.some((word) => WORDS.has(word) || STEMS.some((stem) => word.startsWith(stem)))
}

/** At least a word, so that a symbol or a lone letter does not pass for a name. */
const isName = (name: string) => /[a-z]{2}|\p{Script=Han}{2}/iu.test(name)

/** What answers a plain click the way its name says. Anything else may do more, or nothing. */
const CLICKED: ReadonlySet<ControlKind | undefined> = new Set<ControlKind>([
  "button",
  "checkbox",
  "radio",
  "comboBox",
  "menuItem",
  "link",
  "tab",
  "listItem",
  "cell",
])

const VERBS: Readonly<Record<ConsentAction["verb"], string>> = {
  focus: "go to",
  click: "click",
  doubleClick: "double-click",
  rightClick: "right-click",
  middleClick: "middle-click",
  drag: "drag in",
  scroll: "scroll in",
  pressKey: "press keys in",
  typeText: "type into",
  setValue: "fill in",
  selectText: "select text in",
  secondaryAction: "use the menu of",
}

export interface DesktopStep {
  /** The step in a few words, without what would be typed. */
  what: string
  /** The name that has to be heard before a yes counts. Absent when a click is needed. */
  name?: string
}

export function desktopStepOf({ action, command, remote }: ConsentRequestEvent): DesktopStep {
  if (!action) return { what: "look at the window" }
  const { verb, target, app, point } = action
  const name = target?.name?.trim()
  const what = `${VERBS[verb]} ${name ? JSON.stringify(name) : "a control without a name"} in ${app}`
  const byVoice =
    command === "perform_action" &&
    !remote &&
    verb === "click" &&
    // A click on a place in the picture can land on something else than it names.
    !point &&
    CLICKED.has(controlKindOf(target?.role)) &&
    !!name &&
    isName(name) &&
    // Several controls share the name, so hearing it does not say which one.
    !target!.position &&
    saysNothingRisky(name) &&
    (!target!.within || saysNothingRisky(target!.within))
  return { what, ...(byVoice ? { name } : {}) }
}
