#!/usr/bin/env node
/**
 * Write the table in the external agents' support-matrix page, in both
 * languages, from the rules the app itself uses
 * (`lib/agent-ecosystem/preset-support.ts`).
 *
 * Only the lines between the two markers are generated. `--check` fails when
 * they are stale (run by `pnpm audit:external-agent-runtimes`).
 *
 * Usage:
 *   node scripts/build/gen-agent-support-matrix.mjs          # write the tables
 *   node scripts/build/gen-agent-support-matrix.mjs --check  # fail if they drifted
 */

import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { loadTsExports, readText, REPO_ROOT, writeOrCheck } from "./lib/generated-json.mjs"

export const PAGES = {
  en: "docs/content/docs/en/chat/external-agents/support-matrix.mdx",
  zh: "docs/content/docs/zh/chat/external-agents/support-matrix.mdx",
}
export const START = "{/* support-matrix:start (pnpm gen:agent-support-matrix) */}"
export const END = "{/* support-matrix:end */}"

const PLATFORMS = { darwin: "macOS", linux: "Linux", win32: "Windows" }

/** What a cell says. A reason with no wording here fails the generator. */
export const WORDING = {
  en: {
    columns: [
      "Preset",
      "Runs",
      "Settings",
      "CLI",
      "Sub-tasks, Squads",
      "Sandbox image",
      "Continues a closed session",
      "Continues an imported session",
      "Tested versions",
    ],
    place: {
      host: "Host",
      managed: "Host, installed by Cognia",
      service: "its own running service",
      remote: "your server",
    },
    reason: {
      experimental: "documented only",
      "no-launch": "nothing to start",
      "managed-engine": "Cognia prepares its engine first",
      service: "a service, not a command",
      "user-installed": "you install it",
      "no-checksum": "the vendor publishes no checksum",
      "no-linux-release": "no pinned Linux release",
      "command-conflict": "clashes with OpenCode V2",
      "host-managed": "runs outside sandboxes",
      remote: "a server to connect to",
      negotiated: "known once connected",
      "replay-only": "imports, read only",
      "no-resume": "imports, cannot continue",
      "no-importer": "no importer",
    },
    resume: {
      native: "✓",
      "relaunch-with-session": "✓ restarts the engine",
      "history-replay": "— Cognia sends it again",
      unsupported: "— starts empty",
    },
    noAlpine: "not on Alpine",
    untested: "untested",
    noneTested: "none",
    supported: "supports",
  },
  zh: {
    columns: [
      "预设",
      "执行位置",
      "设置",
      "CLI",
      "子任务、Squad",
      "沙箱镜像",
      "继续已关闭的会话",
      "继续导入的会话",
      "已测试版本",
    ],
    place: {
      host: "Host",
      managed: "Host，由 Cognia 安装",
      service: "它自己正在运行的服务",
      remote: "你的服务器",
    },
    reason: {
      experimental: "仅有文档",
      "no-launch": "没有可启动的程序",
      "managed-engine": "需由 Cognia 先准备引擎",
      service: "是服务，不是命令",
      "user-installed": "由你自己安装",
      "no-checksum": "厂商没有发布校验和",
      "no-linux-release": "没有可固定的 Linux 版本",
      "command-conflict": "与 OpenCode V2 冲突",
      "host-managed": "只在沙箱外运行",
      remote: "是需要连接的服务",
      negotiated: "连接后才能确定",
      "replay-only": "可导入，只读",
      "no-resume": "可导入，不能继续",
      "no-importer": "不支持导入",
    },
    resume: {
      native: "✓",
      "relaunch-with-session": "✓ 重新启动引擎",
      "history-replay": "— Cognia 重新发送内容",
      unsupported: "— 从空白开始",
    },
    noAlpine: "不支持 Alpine",
    untested: "未测试",
    noneTested: "无",
    supported: "支持",
  },
}

const MARK = { yes: "✓", no: "—", unknown: "?" }

function worded(table, key) {
  if (!Object.hasOwn(table, key)) throw new Error(`no wording for "${key}"`)
  return table[key]
}

/** The platforms are the engine's, so they say nothing about a server's. */
function placeCell(words, { place, platforms }) {
  const text = worded(words.place, place)
  if (place !== "host" && place !== "managed") return text
  return `${text} (${platforms.map((id) => PLATFORMS[id]).join(", ")})`
}

function verdictCell(words, { state, reason }) {
  return state === "yes" ? MARK.yes : `${MARK[state]} ${worded(words.reason, reason)}`
}

function sandboxCell(words, sandbox) {
  if (sandbox.state !== "yes") return verdictCell(words, sandbox)
  const notes = [
    ...(sandbox.tested ? [] : [words.untested]),
    ...(sandbox.libc.includes("musl") ? [] : [words.noAlpine]),
  ]
  return `✓ ${sandbox.version}${notes.length > 0 ? ` (${notes.join(", ")})` : ""}`
}

function testedCell(words, row) {
  const tested = row.testedVersions.join(", ") || words.noneTested
  return row.supportedRange ? `${tested}; ${words.supported} \`${row.supportedRange}\`` : tested
}

/** The table's Markdown for one language. */
export function renderTable(rows, locale) {
  const words = WORDING[locale]
  const line = (cells) => `| ${cells.join(" | ")} |`
  return [
    line(words.columns),
    line(words.columns.map(() => "---")),
    ...rows.map((row) =>
      line([
        `\`${row.presetId}\``,
        placeCell(words, row),
        verdictCell(words, row.picker),
        verdictCell(words, row.cli),
        verdictCell(words, row.subtask),
        sandboxCell(words, row.sandbox),
        row.resume ? worded(words.resume, row.resume) : `? ${words.reason.negotiated}`,
        verdictCell(words, row.history),
        testedCell(words, row),
      ])
    ),
  ].join("\n")
}

/** `page` with the text between its markers replaced. */
export function withTable(page, table) {
  const start = page.indexOf(START)
  const end = page.indexOf(END)
  if (start === -1 || end < start) throw new Error(`the page has no "${START}" … "${END}" block`)
  return `${page.slice(0, start + START.length)}\n\n${table}\n\n${page.slice(end)}`
}

export async function loadMatrix() {
  const { buildPresetSupportMatrix } = await loadTsExports(
    `export { buildPresetSupportMatrix } from "@/lib/agent-ecosystem/preset-support"`,
    {
      // The one import of the preset catalog that reaches the desktop bridge.
      stubs: {
        "@/lib/native/external-agent":
          "export const checkExternalAgentCommandExists = async () => false",
      },
    }
  )
  return buildPresetSupportMatrix()
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const rows = await loadMatrix()
  for (const [locale, page] of Object.entries(PAGES)) {
    const path = join(REPO_ROOT, page)
    const current = readText(path)
    const failed = writeOrCheck(path, current, withTable(current, renderTable(rows, locale)), {
      check: process.argv.includes("--check"),
      label: "gen-agent-support-matrix",
      hint: "Run: pnpm gen:agent-support-matrix",
    })
    if (failed) process.exitCode = failed
  }
}
