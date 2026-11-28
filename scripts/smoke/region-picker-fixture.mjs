#!/usr/bin/env node
/**
 * The region picker's hand-test fixture (region picker plan §7 A2/A3/A5/A8,
 * §8 P0).
 *
 *   pnpm smoke:region-picker:fixture              write the page, open it, print the checklist
 *   pnpm smoke:region-picker:fixture --no-open    write the page and print where it is
 *   pnpm smoke:region-picker:fixture --report     P0 timings of the picker sessions in the desktop log
 *       [--log <file>] [--since "YYYY-MM-DD HH:MM:SS"] [--last <n>]
 *
 * The page's calibration card comes from `lib/chat/region-capture-fixture-check.ts`,
 * loaded here with Node's type stripping: the card on screen is the card the
 * development build checks captures against.
 */
import { spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"

import { renderFixtureCard } from "../../lib/chat/region-capture-fixture-check.ts"

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
export const TEMPLATE = path.join(ROOT, "scripts/smoke/fixtures/region-picker-fixture.html")
export const OUTPUT = path.join(ROOT, ".cache/region-picker-fixture/index.html")
export const PLACEHOLDER = "/*FIXTURE_CARD*/"
/** Plan §3: from the start to seeing the frozen display. */
export const REVEAL_BUDGET_MS = 300
const IDENTIFIER = "com.cognia.desktop"

/** The template with the calibration card in it. */
export function buildFixturePage(template, card = renderFixtureCard()) {
  if (!template.includes(PLACEHOLDER)) {
    throw new Error(`the fixture template has no ${PLACEHOLDER} placeholder`)
  }
  const rgba = Buffer.from(card.data.buffer, card.data.byteOffset, card.data.byteLength)
  const json = JSON.stringify({
    width: card.width,
    height: card.height,
    rgba: rgba.toString("base64"),
  })
  return template.replace(PLACEHOLDER, () => json)
}

/** How to open a file in the default browser; `null` where the picker does not exist. */
export function openCommand(platform, file) {
  switch (platform) {
    case "darwin":
      return { command: "open", args: [file] }
    case "win32":
      // `start` takes its first quoted argument as a window title.
      return { command: "cmd", args: ["/c", "start", "", file] }
    default:
      // Linux and the rest: the picker is dormant there (plan D2).
      return null
  }
}

/** Where the desktop app's `log` lines go (Tauri's app log directory). */
export function defaultLogDir(platform = process.platform, env = process.env, home = os.homedir()) {
  switch (platform) {
    case "darwin":
      return path.join(home, "Library", "Logs", IDENTIFIER)
    case "win32":
      return path.join(env.LOCALAPPDATA ?? path.join(home, "AppData", "Local"), IDENTIFIER, "logs")
    default:
      return path.join(env.XDG_DATA_HOME ?? path.join(home, ".local", "share"), IDENTIFIER, "logs")
  }
}

const SESSION_END = "region picker: session end "
const NUMERIC = /^-?\d+(\.\d+)?$/

/**
 * One `region picker: session end` line as fields; numbers as numbers, `-`
 * (a figure the session never reached) as `null`. `null` for other lines.
 */
export function parseSessionEnd(line) {
  const index = line.indexOf(SESSION_END)
  if (index < 0) return null
  const stamp = /^\[(\d{4}-\d{2}-\d{2})\]\[(\d{2}:\d{2}:\d{2})\]/.exec(line)
  const session = { at: stamp ? `${stamp[1]} ${stamp[2]}` : null }
  for (const pair of line
    .slice(index + SESSION_END.length)
    .trim()
    .split(/\s+/)) {
    const separator = pair.indexOf("=")
    if (separator <= 0) continue
    const key = pair.slice(0, separator)
    const value = pair.slice(separator + 1)
    session[key] = value === "-" ? null : NUMERIC.test(value) ? Number(value) : value
  }
  return session
}

/** Every session end line in the given log text, oldest first. */
export function parseSessions(text) {
  return text.split(/\r?\n/).map(parseSessionEnd).filter(Boolean)
}

/** Nearest-rank percentile of the non-null values; `null` when there are none. */
export function percentile(values, rank) {
  const sorted = values.filter((value) => typeof value === "number").sort((a, b) => a - b)
  if (sorted.length === 0) return null
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((rank / 100) * sorted.length) - 1)
  )
  return sorted[index]
}

/** The P0 figures over all sessions (plan §6 诊断, §8 P0). */
export function summarize(sessions) {
  const reveals = sessions.map((session) => session.reveal_ms)
  const hovers = sessions.reduce((sum, session) => sum + (session.hovers ?? 0), 0)
  const hoverTime = sessions.reduce(
    (sum, session) => sum + (session.hover_mean_ms ?? 0) * (session.hovers ?? 0),
    0
  )
  const growth = sessions
    .filter(
      (session) =>
        typeof session.host_mib_peak === "number" && typeof session.host_mib_start === "number"
    )
    .map((session) => session.host_mib_peak - session.host_mib_start)
  return {
    sessions: sessions.length,
    revealP50: percentile(reveals, 50),
    revealP95: percentile(reveals, 95),
    revealMax: percentile(reveals, 100),
    overBudget: reveals.filter((value) => typeof value === "number" && value > REVEAL_BUDGET_MS)
      .length,
    freezeP50: percentile(
      sessions.map((session) => session.freeze_ms),
      50
    ),
    freezeMax: percentile(
      sessions.map((session) => session.freeze_ms),
      100
    ),
    followMax: percentile(
      sessions.map((session) => session.follow_max_ms),
      100
    ),
    hovers,
    hoverMean: hovers > 0 ? Math.round(hoverTime / hovers) : null,
    hoverMax: percentile(
      sessions.map((session) => session.hover_max_ms),
      100
    ),
    confirmMax: percentile(
      sessions.map((session) => session.confirm_ms),
      100
    ),
    hostPeakMax: percentile(
      sessions.map((session) => session.host_mib_peak),
      100
    ),
    hostGrowthMax: percentile(growth, 100),
  }
}

const show = (value, unit = "") => (value === null || value === undefined ? "-" : `${value}${unit}`)

export function formatReport(sessions) {
  if (sessions.length === 0) {
    return "没有找到框选会话。先在开发版里框选几次，或用 --log 指向日志文件。"
  }
  const lines = [
    "时间(UTC)            入口        结果        冻结   显示      跟随   悬停(次/均/最大)    确认   内存峰值",
  ]
  for (const session of sessions) {
    const reveal = session.reveal_ms
    const mark = typeof reveal === "number" ? (reveal <= REVEAL_BUDGET_MS ? "✓" : "✗") : " "
    lines.push(
      [
        (session.at ?? "-").padEnd(20),
        String(session.source ?? "-").padEnd(11),
        String(session.reason ?? "-").padEnd(11),
        show(session.freeze_ms, "ms").padStart(6),
        `${show(reveal, "ms")}${mark}`.padStart(8),
        show(session.follow_max_ms, "ms").padStart(7),
        `${session.hovers ?? 0}/${show(session.hover_mean_ms)}/${show(session.hover_max_ms)}ms`.padStart(
          18
        ),
        show(session.confirm_ms, "ms").padStart(7),
        show(session.host_mib_peak, "MiB").padStart(10),
      ].join(" ")
    )
  }
  const total = summarize(sessions)
  lines.push(
    "",
    `会话 ${total.sessions} 次。显示冻结画面 p50 ${show(total.revealP50, "ms")}，p95 ${show(total.revealP95, "ms")}，最大 ${show(total.revealMax, "ms")}；超过 ${REVEAL_BUDGET_MS} ms 的 ${total.overBudget} 次（A2）。`,
    `冻结 p50 ${show(total.freezeP50, "ms")}，最大 ${show(total.freezeMax, "ms")}；跨屏跟随最大 ${show(total.followMax, "ms")}。`,
    `悬停命中 ${total.hovers} 次，平均 ${show(total.hoverMean, "ms")}，最大 ${show(total.hoverMax, "ms")}。确认（裁切）最大 ${show(total.confirmMax, "ms")}。`,
    `宿主内存峰值 ${show(total.hostPeakMax, " MiB")}，单次会话最大增长 ${show(total.hostGrowthMax === null ? null : Math.round(total.hostGrowthMax * 10) / 10, " MiB")}。`,
    `确认到加入草稿：在应用日志里搜 "region picker: result delivered"（confirmToDraftMs）。`
  )
  return lines.join("\n")
}

/** The log files of a log directory, oldest first (rotation keeps old ones). */
export function logFiles(dir) {
  if (!fs.existsSync(dir)) return []
  return fs
    .readdirSync(dir)
    .filter((name) => name.startsWith("cognia") && name.endsWith(".log"))
    .map((name) => path.join(dir, name))
    .sort((a, b) => fs.statSync(a).mtimeMs - fs.statSync(b).mtimeMs)
}

export function checklist(page) {
  return `区域框选手测夹具
页面：${page}

准备
  1. 用开发版启动：pnpm tauri dev。只有开发版会自动读回校准卡。
  2. 设置 → 桌面 → 框选区域：打开「启用框选区域」；测 A8 时再打开「吸附到控件」。两个平台在验收前默认都关闭。
  3. 设置 → 快捷键：给「框选屏幕区域」绑定一个快捷键，方便在夹具窗口前台时直接启动。

A2 冻结与对齐
  从按下快捷键到看见冻结画面不超过 ${REVEAL_BUDGET_MS} ms（--report 里的「显示」列）。冻结后页面上的时钟和蓝条静止。
  把夹具窗口拖到 Retina 屏和负坐标副屏上各测一次，冻结画面与屏幕对齐。

A3 输入隔离
  在页面上选场景，按「开始一轮」，打开框选，在计数目标上方完成该场景，再结束会话。
  然后用 ⌘Tab / Alt+Tab 回到夹具窗口（不要点计数目标），按 Enter 结束本轮。
  点击、拖动、跨屏抬起、按住鼠标时取消四个场景都应「通过」，即按下、抬起、点击都为 0。用「复制结果 JSON」存证。

A5 图像
  框住整张校准卡（吸附到它，或自由框出带边距的矩形），点「添加图片」。Cognia 会弹出校准卡的结果，日志里有明细。
  覆盖 Retina、负坐标副屏，以及 Windows 100% 和 150% 缩放。

A8 控件引用
  把「A8 目标」作为控件引用加入草稿，让智能体读取界面状态或点击它，点击次数会增加。
  依次移动、改名、销毁、重建它，或在第二个窗口里选同名控件，再让智能体读取，应报告引用失效。
  另外对一个原生应用（macOS 的备忘录或访达，Windows 的记事本）和一个 Electron 应用各做一遍，并在重启 Cognia 后再解析一次。

P0 计时
  pnpm smoke:region-picker:fixture --report
  读出每次会话的冻结、显示、悬停命中、确认耗时和宿主内存峰值。`
}

function openPage(file) {
  const opener = openCommand(process.platform, file)
  if (!opener) {
    console.log("这个平台没有框选（仅 macOS 和 Windows），页面已写好但不打开。")
    return
  }
  const child = spawn(opener.command, opener.args, { stdio: "ignore", detached: true })
  child.on("error", (error) => console.error(`无法打开页面：${error.message}`))
  child.unref()
}

export function main(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv[0] === "--" ? argv.slice(1) : argv,
    options: {
      report: { type: "boolean", default: false },
      log: { type: "string" },
      since: { type: "string" },
      last: { type: "string" },
      "no-open": { type: "boolean", default: false },
    },
  })
  if (values.report) {
    const files = values.log ? [path.resolve(values.log)] : logFiles(defaultLogDir())
    let sessions = files.flatMap((file) => parseSessions(fs.readFileSync(file, "utf8")))
    if (values.since) sessions = sessions.filter((session) => (session.at ?? "") >= values.since)
    if (values.last) sessions = sessions.slice(-Math.max(1, Number.parseInt(values.last, 10) || 1))
    console.log(
      files.length > 0 ? `日志：${files.join(", ")}\n` : `日志目录里没有日志：${defaultLogDir()}\n`
    )
    console.log(formatReport(sessions))
    return
  }
  const page = buildFixturePage(fs.readFileSync(TEMPLATE, "utf8"))
  fs.mkdirSync(path.dirname(OUTPUT), { recursive: true })
  fs.writeFileSync(OUTPUT, page)
  console.log(checklist(OUTPUT))
  if (!values["no-open"]) openPage(OUTPUT)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
