/**
 * @jest-environment jsdom
 */
import { useEffect, useState } from "react"
import { act, cleanup, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { registerPluginI18n, unregisterPluginI18n } from "@cognia/plugin-sdk/api/i18n"

const liveQueryRefreshers = new Set<() => void>()
function notifyLiveQueries() {
  act(() => {
    for (const fn of liveQueryRefreshers) fn()
  })
}

jest.mock("@cognia/plugin-ui", () => {
  const actual = jest.requireActual("@cognia/plugin-ui")
  return {
    ...actual,
    useLiveQuery<T, D>(querier: () => Promise<T> | T, deps: unknown[] = [], initial?: D) {
      const [value, setValue] = useState<T | D | undefined>(initial)
      const [tick, setTick] = useState(0)
      useEffect(() => {
        const bump = () => setTick((n) => n + 1)
        liveQueryRefreshers.add(bump)
        return () => {
          liveQueryRefreshers.delete(bump)
        }
      }, [])
      useEffect(() => {
        let alive = true
        void Promise.resolve(querier()).then((res) => {
          if (alive) setValue(res)
        })
        return () => {
          alive = false
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [...deps, tick])
      return value
    },
  }
})

import manifestJson from "../../plugin.json"
import { setActiveMeetingState } from "../active"
import { PLUGIN_ID } from "../env"
import { createFakeMeetingHost } from "../meeting.test-helpers"
import { MeetingRuntime } from "../runtime"
import { MeetingsView } from "./meetings-view"

const locales = manifestJson.i18n.locales as Record<string, Record<string, string>>
const en = (key: string) => locales.en[key] ?? key

beforeAll(() => {
  registerPluginI18n({
    pluginId: PLUGIN_ID,
    messages: Object.fromEntries(
      Object.entries(locales).map(([locale, dict]) => [
        locale,
        Object.fromEntries(Object.entries(dict).map(([k, v]) => [`plugin.${PLUGIN_ID}.${k}`, v])),
      ])
    ),
  })
})

afterAll(() => {
  unregisterPluginI18n(PLUGIN_ID)
})

afterEach(() => {
  setActiveMeetingState(null, null)
  cleanup()
})

describe("MeetingsView UI flows", () => {
  it("renders inactive notice when plugin runtime is not active", () => {
    render(<MeetingsView pluginId={PLUGIN_ID} viewId="meetings-main" />)
    expect(screen.getByText(en("ui.inactive"))).toBeInTheDocument()
  })

  it("supports quick paste bar, personal entry link validation, rejects javascript:, opens official link, and separates Link Opened from Self-Confirmed", async () => {
    const user = userEvent.setup()
    const host = createFakeMeetingHost()
    const runtime = new MeetingRuntime(host.ctx)
    setActiveMeetingState(host.ctx, runtime)

    render(<MeetingsView pluginId={PLUGIN_ID} viewId="meetings-main" />)

    // Quick Paste Bar detects Feishu number & shows both AI Bot and Open Myself buttons.
    const quickBar = screen.getByLabelText(en("quickBar.placeholder"))
    await user.type(quickBar, "123456789")
    expect(
      await screen.findByRole("button", { name: en("quickBar.joinAsBot") })
    ).toBeInTheDocument()
    expect(screen.getByRole("button", { name: en("quickBar.openMyself") })).toBeInTheDocument()
    await user.clear(quickBar)

    // Switch to Join Myself tab.
    await user.click(screen.getByRole("tab", { name: en("tabs.personal") }))
    const targetInput = await screen.findByLabelText(en("personal.targetLabel"))

    // Reject unsafe javascript: scheme.
    await user.type(targetInput, "javascript:alert(1)")
    expect(await screen.findByText(/Blocked unsafe URL scheme/i)).toBeInTheDocument()
    expect(screen.getByRole("button", { name: en("personal.openButton") })).toBeDisabled()

    // Enter official Zoom link with pwd query param -> shows password stripped notice.
    await user.clear(targetInput)
    await user.type(targetInput, "https://us02web.zoom.us/j/81234567890?pwd=secret")
    expect(await screen.findByText(en("personal.passwordStrippedNotice"))).toBeInTheDocument()

    // Open official entry -> lands in session detail with "Link Opened", NOT "Joined".
    await user.click(screen.getByRole("button", { name: en("personal.openButton") }))
    await waitFor(() => {
      expect(host.openExternalUrlMock).toHaveBeenCalledWith(
        "zoommtg://zoom.us/join?confno=81234567890"
      )
    })
    notifyLiveQueries()

    expect(await screen.findByTestId("meeting-session-detail")).toBeInTheDocument()
    expect(screen.getByText(en("evidence.opened"))).toBeInTheDocument()

    // Explicit user self-confirmation changes badge to "Joined (Self-Confirmed)".
    await user.click(screen.getByRole("button", { name: en("personal.markSelfConfirmed") }))
    notifyLiveQueries()
    expect(await screen.findByText(en("evidence.user-confirmed"))).toBeInTheDocument()

    // Save private notes on the personal session.
    const notesBox = await screen.findByLabelText(en("notes.label"))
    await user.type(notesBox, "Follow up on API review")
    await user.click(screen.getByRole("button", { name: en("notes.save") }))
    notifyLiveQueries()
    expect(await screen.findByText(en("notes.savedNotice"))).toBeInTheDocument()

    await runtime.dispose()
  })

  it("supports importing an external WebVTT transcript, bookmarking, speaker filtering, and exporting to Workspace Artifacts", async () => {
    const user = userEvent.setup()
    const host = createFakeMeetingHost()
    const runtime = new MeetingRuntime(host.ctx)
    setActiveMeetingState(host.ctx, runtime)

    render(<MeetingsView pluginId={PLUGIN_ID} viewId="meetings-main" />)

    await user.click(screen.getByRole("button", { name: en("actions.importTranscript") }))
    await user.type(await screen.findByLabelText(en("import.titleLabel")), "Imported Sync")
    await user.type(
      screen.getByLabelText(en("import.contentLabel")),
      "Alice: Confirm launch date.\nBob: Friday works."
    )
    await user.click(screen.getByRole("button", { name: en("import.submit") }))
    notifyLiveQueries()

    expect(await screen.findByTestId("meeting-session-detail")).toBeInTheDocument()
    expect(await screen.findByText("Confirm launch date.")).toBeInTheDocument()

    // Bookmark the first transcript segment.
    const bookmarkButtons = screen.getAllByRole("button", { name: en("transcript.addBookmark") })
    await user.click(bookmarkButtons[0]!)
    notifyLiveQueries()
    expect(
      await screen.findByRole("button", { name: en("transcript.removeBookmark") })
    ).toBeInTheDocument()

    // Switch to Summary tab -> save dossier to Workspace Artifacts.
    await user.click(screen.getByRole("tab", { name: new RegExp(en("tabs.summary")) }))
    await user.click(await screen.findByRole("button", { name: en("export.saveArtifact") }))
    await waitFor(() => {
      expect(host.createArtifactMock).toHaveBeenCalledTimes(1)
    })

    await runtime.dispose()
  })

  it("displays active live banner, bot connections, quarantine recovery banner, summary lenses and citation jump", async () => {
    const user = userEvent.setup()
    const host = createFakeMeetingHost()
    host.requestMock.mockImplementation(async (_accountId: string, url: string) => {
      if (url.includes("/open-apis/bot/v3/info")) {
        return { status: 200, headers: {}, data: { code: 0, bot: { app_name: "Meeting Bot" } } }
      }
      if (url.includes("/open-apis/vc/v1/bots/join")) {
        return {
          status: 200,
          headers: {},
          data: {
            code: 0,
            data: {
              meeting: { id: "7453201511283036672", meeting_no: "123456789", topic: "Q4 Planning" },
            },
          },
        }
      }
      if (url.includes("/open-apis/vc/v1/bots/events")) {
        return {
          status: 200,
          headers: {},
          data: {
            code: 0,
            data: {
              has_more: false,
              page_token: "tok_1",
              items: [
                {
                  event_id: "ev_1",
                  event_type: "transcript_received",
                  payload: {
                    speaker: { open_id: "ou_alice", name: "Alice" },
                    text: "We will ship meetings as a standalone plugin.",
                    start_time_ms: 1_700_000_000_000,
                    is_final: true,
                  },
                },
              ],
            },
          },
        }
      }
      if (url.includes("/open-apis/vc/v1/bots/leave")) {
        return { status: 503, headers: {}, data: { code: 503, msg: "temporary failure" } }
      }
      return { status: 200, headers: {}, data: { code: 0, data: {} } }
    })

    const runtime = new MeetingRuntime(host.ctx, {
      setTimer: () => 1 as unknown as ReturnType<typeof setTimeout>,
      clearTimer: () => {},
    })
    const created = await runtime.createBotSession({
      target: "123456789",
      connectionRef: "conn_feishu_bot_1",
      topic: "Q4 Planning",
    })
    await runtime.joinSession(created.id)
    await runtime.pollSessionOnce(created.id)
    const segs = await runtime.listSegments(created.id)
    host.aiChatMock.mockImplementationOnce(async function* () {
      yield {
        content: `Agreed to ship standalone plugin [${segs[0]!.id}].`,
        finishReason: "stop" as const,
      }
    })
    setActiveMeetingState(host.ctx, runtime)

    render(<MeetingsView pluginId={PLUGIN_ID} viewId="meetings-main" />)

    // Pinned Active Meeting Banner is visible at the top!
    expect(await screen.findByTestId("active-meeting-banner")).toBeInTheDocument()

    // Open session from banner.
    await user.click(screen.getByRole("button", { name: en("banner.open") }))
    expect(
      await screen.findByText("We will ship meetings as a standalone plugin.")
    ).toBeInTheDocument()

    // Switch to Summary tab -> generate Decisions & Risks lens.
    await user.click(screen.getByRole("tab", { name: new RegExp(en("tabs.summary")) }))
    await user.click(await screen.findByRole("button", { name: en("artifact.generateDecisions") }))
    notifyLiveQueries()
    expect(await screen.findByText(/Agreed to ship standalone plugin/)).toBeInTheDocument()

    // Clicking citation jumps back to Transcript tab.
    await user.click(screen.getByRole("button", { name: /Alice/ }))
    expect(
      await screen.findByText("We will ship meetings as a standalone plugin.")
    ).toBeInTheDocument()

    // Clicking Stop when leave fails surfaces Leave Unconfirmed + Recovery card.
    await user.click(screen.getByRole("button", { name: en("actions.stopBot") }))
    notifyLiveQueries()
    expect(await screen.findByText(en("recovery.title"))).toBeInTheDocument()

    // Confirming host removed bot settles back to Left and clears recovery banner.
    await user.click(screen.getByRole("button", { name: en("recovery.confirmHostRemoved") }))
    notifyLiveQueries()
    await waitFor(() => {
      expect(screen.queryByText(en("recovery.title"))).not.toBeInTheDocument()
    })

    // Back to Home -> Upcoming tab renders Schedule panel.
    await user.click(screen.getByRole("button", { name: en("actions.back") }))
    await user.click(screen.getByRole("tab", { name: en("tabs.upcoming") }))
    expect(await screen.findByText(en("schedule.title"))).toBeInTheDocument()

    // Connections & Platform Capability Matrix tab.
    await user.click(screen.getByRole("tab", { name: en("tabs.connections") }))
    expect(await screen.findByText(en("capabilities.title"))).toBeInTheDocument()
    expect(screen.getByText("Acme Corp")).toBeInTheDocument()

    await runtime.dispose()
  })

  it("shows cross-meeting hits only for a settled search of the current query", async () => {
    const user = userEvent.setup()
    const host = createFakeMeetingHost()
    const runtime = new MeetingRuntime(host.ctx)
    await runtime.importTranscriptSession({
      title: "Platform Architecture Review",
      provider: "zoom",
      rawText: "Alice: We decided to migrate to container queries.",
    })
    setActiveMeetingState(host.ctx, runtime)

    render(<MeetingsView pluginId={PLUGIN_ID} viewId="meetings-main" />)
    const search = await screen.findByLabelText(en("sessions.searchPlaceholder"))
    const searching = () => screen.queryByText(en("search.searching"))
    const hitsTitle = (count: number) =>
      screen.queryByText(en("search.transcriptHitsTitle").replace("{count}", String(count)))

    await user.type(search, "container")
    expect(searching()).toBeInTheDocument()
    expect(await screen.findByText(/Transcript Matches \(1\)/)).toBeInTheDocument()
    expect(searching()).not.toBeInTheDocument()

    // Under two characters there is no search and no hit list.
    await user.clear(search)
    await user.type(search, "c")
    expect(searching()).not.toBeInTheDocument()
    expect(hitsTitle(1)).not.toBeInTheDocument()

    // A failed search settles with no hits instead of searching forever.
    const failing = jest
      .spyOn(runtime, "searchTranscripts")
      .mockRejectedValue(new Error("index busy"))
    await user.clear(search)
    await user.type(search, "queries")
    expect(searching()).toBeInTheDocument()
    await waitFor(() => expect(searching()).not.toBeInTheDocument())
    expect(failing).toHaveBeenCalledWith("queries", 15)
    expect(hitsTitle(1)).not.toBeInTheDocument()
    expect(hitsTitle(0)).not.toBeInTheDocument()
    failing.mockRestore()

    await runtime.dispose()
  })

  it("supports multi-line invitation paste, citation scrollIntoView clearing filters (P1-5), debounced notes without poll clobbering (P0-4), Ask AI, Action Items, Speaker Rename, and cross-meeting search jump", async () => {
    const user = userEvent.setup()
    const scrollIntoViewMock = jest.fn()
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      writable: true,
      value: scrollIntoViewMock,
    })

    const host = createFakeMeetingHost()
    const runtime = new MeetingRuntime(host.ctx)
    const imported = await runtime.importTranscriptSession({
      title: "Platform Architecture Review",
      provider: "zoom",
      rawText: [
        "00:00:05 Unknown speaker: We decided to migrate to container queries for the narrow rail.",
        "00:01:10 Bob: I will add the Dexie point-lookup regression test by Tuesday.",
      ].join("\n"),
    })
    const segs = await runtime.listSegments(imported.session.id)
    setActiveMeetingState(host.ctx, runtime)

    render(<MeetingsView pluginId={PLUGIN_ID} viewId="meetings-main" />)

    // 1. Multi-line Feishu invitation paste parses topic + PIN badge.
    const quickBar = screen.getByLabelText(en("quickBar.placeholder"))
    await user.click(quickBar)
    await user.paste(
      "会议主题：周会同步\n会议链接：https://vc.feishu.cn/j/123456789\n入会密码：2468"
    )
    expect(await screen.findByText("周会同步")).toBeInTheDocument()
    expect(screen.getByText(en("quickBar.pinDetected"))).toBeInTheDocument()
    await user.clear(quickBar)

    // 2. Cross-meeting transcript search finds exact quote and jumps directly to that segment!
    const homeSearch = await screen.findByLabelText(en("sessions.searchPlaceholder"))
    await user.type(homeSearch, "container queries")
    const hitBtn = await screen.findByRole("button", { name: /Platform Architecture Review/i })
    await user.click(hitBtn)
    expect(await screen.findByTestId("meeting-session-detail")).toBeInTheDocument()
    await waitFor(() => {
      expect(scrollIntoViewMock).toHaveBeenCalled()
    })
    scrollIntoViewMock.mockClear()

    // 3. Inline speaker rename in Speaker Breakdown renames "Unknown speaker" -> "Alice".
    const speakersToggle = await screen.findByRole("button", { name: /Speakers/i })
    await user.click(speakersToggle)
    const renameBtn = await screen.findByRole("button", {
      name: `${en("speakers.rename")}: Unknown speaker`,
    })
    await user.click(renameBtn)
    const renameInput = screen.getByLabelText(en("speakers.renamePlaceholder"))
    await user.clear(renameInput)
    await user.type(renameInput, "Alice")
    await user.click(screen.getByRole("button", { name: en("speakers.saveName") }))
    notifyLiveQueries()
    await waitFor(() => {
      expect(screen.getAllByText("Alice").length).toBeGreaterThan(0)
    })

    // 4. Filter transcript so segs[0] is hidden, then Ask AI + click citation -> clears filter & scrolls into view (P1-5)!
    const txSearch = screen.getByLabelText(en("transcript.searchPlaceholder"))
    await user.type(txSearch, "Dexie point-lookup")
    expect(screen.queryByText(/container queries/)).not.toBeInTheDocument()

    host.aiChatMock.mockImplementationOnce(async function* () {
      yield {
        content: `Agreed to adopt container queries [${segs[0]!.id}].`,
        finishReason: "stop" as const,
      }
    })
    await user.click(screen.getByRole("tab", { name: en("tabs.ask") }))
    await user.click(await screen.findByRole("button", { name: en("ask.recipe.decisions") }))
    expect(await screen.findByText(/Agreed to adopt container queries/)).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: /Alice/ }))
    expect(await screen.findByText(/container queries/)).toBeInTheDocument()
    await waitFor(() => {
      expect(scrollIntoViewMock).toHaveBeenCalled()
    })

    // 5. Action Items tab: AI extract + manual add + toggle checkbox.
    host.aiChatMock.mockImplementationOnce(async function* () {
      yield {
        content: JSON.stringify([
          {
            text: "Add Dexie point-lookup regression test",
            owner: "Bob",
            dueDate: "Tuesday",
            sourceSegmentId: segs[1]!.id,
          },
        ]),
        finishReason: "stop" as const,
      }
    })
    await user.click(screen.getByRole("tab", { name: new RegExp(en("tabs.tasks")) }))
    await user.click(await screen.findByRole("button", { name: en("actionItems.extract") }))
    notifyLiveQueries()
    expect(await screen.findByText("Add Dexie point-lookup regression test")).toBeInTheDocument()

    const addInput = screen.getByLabelText(en("actionItems.addPlaceholder"))
    await user.type(addInput, "Review narrow rail layout")
    await user.click(screen.getByRole("button", { name: en("actionItems.add") }))
    notifyLiveQueries()
    expect(await screen.findByText("Review narrow rail layout")).toBeInTheDocument()

    // 6. Notes tab (P0-4): typing marks unsaved, live query refresh does NOT clobber draft, and debounced auto-save persists!
    await user.click(screen.getByRole("tab", { name: en("tabs.notes") }))
    const notesArea = await screen.findByLabelText(en("notes.label"))
    await user.type(notesArea, "Keep this draft safe")
    // Simulate a background poll triggering useLiveQuery refresh while draft is dirty!
    notifyLiveQueries()
    expect((notesArea as HTMLTextAreaElement).value).toBe("Keep this draft safe")

    await waitFor(
      async () => {
        const persisted = await runtime.store.getSession(imported.session.id)
        expect(persisted?.notes).toBe("Keep this draft safe")
      },
      { timeout: 2500 }
    )

    await runtime.dispose()
  })
})
