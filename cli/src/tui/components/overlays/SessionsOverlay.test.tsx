import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import React from "react"
import { act, render, waitFor } from "@testing-library/react"
import { __fireInput, __resetInk } from "ink"

import { appendTranscript } from "../../../agent/transcript"
import { DEFAULT_RESOLVED_CONFIG } from "../../../config/schema"
import { CliI18nProvider, type CliLocale } from "../../i18n"
import {
  __resetSessionBodyIndexForTesting,
  searchSessionBodies,
  type SessionBodySearcher,
} from "../../runtime/session-body-index"
import { createInitialState } from "../../state/initial"
import { tuiReducer } from "../../state/reducer"
import type { SessionSummary } from "../../state/types"
import { SessionsOverlay } from "./SessionsOverlay"

jest.mock("../../input/element-position", () => ({
  absoluteTopLeft: () => ({ top: 0, left: 0 }),
}))

let home: string
beforeEach(() => {
  __resetInk()
  home = fs.mkdtempSync(path.join(os.tmpdir(), "tui-sessions-overlay-"))
})
afterEach(() => {
  __resetSessionBodyIndexForTesting()
  fs.rmSync(home, { recursive: true, force: true })
})

const items: SessionSummary[] = [
  { sessionId: "ui", title: "Make the button blue", turns: 1, updatedAt: 3 },
  { sessionId: "db", title: "Dev server will not start", turns: 2, updatedAt: 2 },
]

function seed() {
  const day = new Date(2026, 2, 3, 10, 0).getTime()
  appendTranscript(home, "ui", { role: "user", content: "Make the button blue" }, undefined, day)
  appendTranscript(
    home,
    "db",
    { role: "user", content: "Dev server will not start" },
    undefined,
    day
  )
  appendTranscript(
    home,
    "db",
    { role: "assistant", content: "It failed: connect ECONNREFUSED 127.0.0.1:5432" },
    undefined,
    day + 1
  )
}

function mount({
  search,
  locale = "en",
}: { search?: SessionBodySearcher; locale?: CliLocale } = {}) {
  const onResume = jest.fn()
  const onFind = jest.fn()
  function Picker() {
    const [state, dispatch] = React.useReducer(tuiReducer, undefined, () =>
      tuiReducer(
        createInitialState({ ...DEFAULT_RESOLVED_CONFIG, cwd: home }, "current", true, []),
        {
          type: "OVERLAY_OPEN",
          overlay: { kind: "sessions", items, index: 0 },
        }
      )
    )
    if (state.overlay.kind !== "sessions") return <>closed</>
    return (
      <SessionsOverlay
        overlay={state.overlay}
        dispatch={dispatch}
        width={120}
        maxRows={10}
        searchBodies={search}
        onResume={onResume}
        onFind={onFind}
      />
    )
  }
  const view = render(
    <CliI18nProvider locale={locale}>
      <Picker />
    </CliI18nProvider>
  )
  return {
    onResume,
    onFind,
    text: () => view.container.textContent ?? "",
    key: (input: string, flags: Record<string, boolean> = {}) =>
      act(() => __fireInput(input, flags)),
    type: (text: string) => {
      for (const char of text) act(() => __fireInput(char, {}))
    },
  }
}

const searchHome: SessionBodySearcher = (query, ids, options) =>
  searchSessionBodies(home, query, ids, options)

it("filters titles until Tab, then finds a session by what was said and resumes at the match", async () => {
  seed()
  const { key, type, text, onFind, onResume } = mount({ search: searchHome })
  expect(text()).toContain("Resume session")
  expect(text()).toContain("2 turns")
  expect(text()).toContain("Tab Search messages")

  type("ECONNrefused")
  // By title, nothing matches the error.
  expect(text()).toContain("no sessions match")

  key("", { tab: true })
  expect(text()).toContain("searching messages")
  await waitFor(() => expect(text()).toContain("ECONNREFUSED 127.0.0.1:5432"))
  expect(text()).toContain("Dev server will not start")
  expect(text()).not.toContain("Make the button blue")
  expect(text()).toContain("Mar 3")
  expect(text()).toContain("Enter Resume at match")

  key("", { return: true })
  // The find bar gets the query as typed; it matches without regard to case.
  expect(onFind).toHaveBeenCalledWith("db", "ECONNrefused")
  expect(onResume).toHaveBeenCalledWith("db")
  expect(onFind.mock.invocationCallOrder[0]).toBeLessThan(onResume.mock.invocationCallOrder[0]!)
  expect(text()).toBe("closed")
})

it("says when nothing was said, and returns to titles on Tab", async () => {
  seed()
  const { key, type, text, onFind, onResume } = mount({ search: searchHome })
  key("", { tab: true })
  type("e")
  expect(text()).toContain("Type at least 2 characters")
  type("xit code 137")
  await waitFor(() => expect(text()).toContain("No messages match"))

  // Titles again, filtered by the same query.
  key("", { tab: true })
  expect(text()).not.toContain("searching messages")
  expect(text()).toContain("no sessions match")
  for (let i = 0; i < "exit code 137".length; i++) key("", { backspace: true })
  expect(text()).toContain("Make the button blue")
  key("", { return: true })
  expect(onFind).not.toHaveBeenCalled()
  expect(onResume).toHaveBeenCalledWith("ui")
})

it("offers no message search when sessions are not saved", () => {
  const { key, text } = mount()
  expect(text()).not.toContain("Tab")
  key("", { tab: true })
  expect(text()).toContain("Resume session")
  expect(text()).not.toContain("searching messages")
  expect(text()).toContain("1 turn")
})

it("speaks the picker's language", async () => {
  seed()
  const { key, type, text } = mount({ search: searchHome, locale: "zh-CN" })
  expect(text()).toContain("恢复会话")
  key("", { tab: true })
  type("econnrefused")
  await waitFor(() => expect(text()).toContain("3月3日"))
  expect(text()).toContain("恢复会话 · 搜索消息")
})
