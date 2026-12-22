import { createFakeMeetingHost } from "./meeting.test-helpers"
import { MeetingRuntime } from "./runtime"
import { checkMeetingHealth } from "./integration"

// Post-commit delivery runs independently of the join and leave promises.
const settleDelivery = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

describe("MeetingRuntime: full lifecycle, PIN sealing, stop/recovery, polling, personal entry", () => {
  it("seals meeting PIN in ctx.secrets, joins once, wipes PIN, polls transcript, and confirms remote leave", async () => {
    const host = createFakeMeetingHost()
    host.requestMock.mockImplementation(async (_accountId: string, url: string) => {
      if (url.includes("/open-apis/bot/v3/info")) {
        return { status: 200, headers: {}, data: { code: 0, bot: { app_name: "Meeting Bot" } } }
      }
      if (url.includes("/open-apis/vc/v1/bots/join")) {
        return {
          status: 200,
          headers: { "x-tt-logid": "req_join" },
          data: {
            code: 0,
            data: {
              meeting: { id: "7453201511283036672", meeting_no: "123456789", topic: "Standup" },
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
              page_token: "tok_next",
              items: [
                {
                  event_id: "ev_1",
                  event_type: "transcript_received",
                  payload: {
                    speaker: { open_id: "ou_1", name: "Alice" },
                    text: "Let's verify Feishu bot recovery.",
                    start_time_ms: 1_700_000_001_000,
                    is_final: true,
                  },
                },
              ],
            },
          },
        }
      }
      if (url.includes("/open-apis/vc/v1/bots/leave")) {
        return { status: 200, headers: { "x-tt-logid": "req_leave" }, data: { code: 0, data: {} } }
      }
      return { status: 200, headers: {}, data: { code: 0, data: {} } }
    })

    const runtime = new MeetingRuntime(host.ctx, {
      setTimer: () => 1 as unknown as ReturnType<typeof setTimeout>,
      clearTimer: () => {},
    })

    const prepared = await runtime.createBotSession({
      target: "123 456 789",
      connectionRef: "conn_feishu_bot_1",
      password: "4321",
    })
    expect(prepared.attendance).toBe("prepared")
    expect(prepared.pinSecretKey).toBeTruthy()
    expect(host.secrets.get(prepared.pinSecretKey!)).toBe("4321")
    expect(JSON.stringify(prepared)).not.toContain("4321")

    const { session: joined } = await runtime.joinSession(prepared.id, {
      expectedControlRevision: prepared.controlRevision,
    })
    expect(joined.attendance).toBe("joined")
    expect(joined.ref.instanceId).toBe("7453201511283036672")
    expect(host.secrets.size).toBe(0) // PIN wiped immediately

    const polled = await runtime.pollSessionOnce(joined.id)
    expect(polled.pagesFetched).toBe(1)
    expect(polled.segmentsInserted).toBe(1)

    const artifact = await runtime.generateSummary(joined.id)
    await runtime.generateSummary(joined.id)
    const stopped = await runtime.stopSession(joined.id, "user-stop")
    expect(stopped.localStopped).toBe(true)
    expect(stopped.remoteOutcome).toBe("confirmed")
    expect(stopped.session.attendance).toBe("left")
    expect(runtime.hasActivePoller(joined.id)).toBe(false)
    await settleDelivery()
    const events = jest
      .mocked(host.ctx.integrations.publishEvent)
      .mock.calls.map(([event]) => event)
    expect(events.map((event) => event.payload.attendance ?? event.eventType)).toEqual([
      "prepared",
      "joining",
      "joined",
      "meeting.artifact.ready",
      "stopping",
      "left",
    ])
    expect(events[3]).toMatchObject({
      accountId: host.accounts[0]!.id,
      resource: { kind: "meeting", id: joined.id },
      payload: { artifactId: artifact.id, kind: "summary" },
    })
    expect(new Set(events.map((event) => event.deliveryId)).size).toBe(events.length)
    expect(JSON.stringify(events)).not.toMatch(/4321|Standup|Alice|Decided to ship|verify Feishu/)

    await runtime.dispose()
  })

  it("enters join_unknown on post-dispatch 5xx, blocks new joins, and reconciles via user_active + leave", async () => {
    const host = createFakeMeetingHost()
    host.requestMock.mockImplementation(async (_accountId: string, url: string) => {
      if (url.includes("/open-apis/bot/v3/info")) {
        return { status: 200, headers: {}, data: { code: 0, bot: { app_name: "Bot" } } }
      }
      if (url.includes("/open-apis/vc/v1/bots/join")) {
        return { status: 504, headers: {}, data: { code: 504, msg: "gateway timeout" } }
      }
      if (url.includes("/open-apis/vc/v1/bots/user_active")) {
        return {
          status: 200,
          headers: {},
          data: {
            code: 0,
            data: {
              items: [
                { meeting_id: "7453201511283036999", meeting_no: "123456789", topic: "Recovered" },
              ],
            },
          },
        }
      }
      if (url.includes("/open-apis/vc/v1/bots/leave")) {
        return { status: 200, headers: {}, data: { code: 0, data: {} } }
      }
      return { status: 200, headers: {}, data: { code: 0, data: {} } }
    })

    const runtime = new MeetingRuntime(host.ctx, {
      setTimer: () => 1 as unknown as ReturnType<typeof setTimeout>,
      clearTimer: () => {},
    })

    const prepared = await runtime.createBotSession({
      target: "123456789",
      connectionRef: "conn_feishu_bot_1",
      readbackUserOpenId: "ou_user_1",
    })
    const { session: unknownSession, operation } = await runtime.joinSession(prepared.id)
    expect(unknownSession.attendance).toBe("join_unknown")
    expect(operation).toMatchObject({ status: "unknown", remoteOutcome: "unknown" })

    // Second session on same bot connection is blocked while quarantined.
    await expect(
      runtime.createBotSession({ target: "987654321", connectionRef: "conn_feishu_bot_1" })
    ).rejects.toMatchObject({ code: "owner-conflict" })

    // Reconcile discovers exact single matching instance and executes leave.
    const reconciled = await runtime.reconcileSession({
      sessionId: prepared.id,
      stopIfFound: true,
    })
    expect(reconciled.outcome).toBe("reconciled-left")
    expect(reconciled.session.attendance).toBe("left")
    expect(reconciled.session.ref.instanceId).toBe("7453201511283036999")

    await runtime.dispose()
  })

  it("never dispatches a join if stopped while reading the PIN", async () => {
    const host = createFakeMeetingHost()
    const runtime = new MeetingRuntime(host.ctx)
    const prepared = await runtime.createBotSession({
      target: "123456789",
      connectionRef: "conn_feishu_bot_1",
      password: "4321",
    })
    host.requestMock.mockClear()
    host.requestMock.mockResolvedValueOnce({
      status: 200,
      headers: {},
      data: { code: 0, data: { meeting: { id: "7453201511283036888" } } },
    })
    jest.mocked(host.ctx.secrets.get).mockImplementationOnce(async (key) => {
      const pin = host.secrets.get(key)
      await runtime.stopSession(prepared.id)
      return pin ?? null
    })

    const result = await runtime.joinSession(prepared.id, { requestId: "join-pin" })
    expect(host.requestMock).not.toHaveBeenCalled()
    expect(result.session).toMatchObject({ attendance: "cancelled", joinDispatched: false })
    expect(result.operation).toMatchObject({ status: "failed", remoteOutcome: "no-effect" })
    expect(await runtime.store.findOperationByRequestId(prepared.id, "join-pin")).toEqual(
      result.operation
    )
    expect(host.secrets.size).toBe(0)
    await runtime.dispose()
  })

  it("persists late-arriving meeting.id when stop races with in-flight join and immediately leaves", async () => {
    const host = createFakeMeetingHost()
    let resolveJoin!: (value: unknown) => void
    const leaveCalls: string[] = []
    host.requestMock.mockImplementation(
      async (_accountId: string, url: string, init?: { body?: string }) => {
        if (url.includes("/open-apis/bot/v3/info")) {
          return { status: 200, headers: {}, data: { code: 0, bot: { app_name: "Bot" } } }
        }
        if (url.includes("/open-apis/vc/v1/bots/join")) {
          return new Promise((resolve) => {
            resolveJoin = resolve
          })
        }
        if (url.includes("/open-apis/vc/v1/bots/leave")) {
          leaveCalls.push(String(init?.body ?? ""))
          return { status: 200, headers: {}, data: { code: 0, data: {} } }
        }
        return { status: 200, headers: {}, data: { code: 0, data: {} } }
      }
    )

    const runtime = new MeetingRuntime(host.ctx, {
      setTimer: () => 1 as unknown as ReturnType<typeof setTimeout>,
      clearTimer: () => {},
    })

    const prepared = await runtime.createBotSession({
      target: "123456789",
      connectionRef: "conn_feishu_bot_1",
    })
    const joinPromise = runtime.joinSession(prepared.id)
    // Wait a tick for join to cross markJoinDispatched & hit requestMock.
    await new Promise((r) => setTimeout(r, 10))

    // User clicks Stop while join is still in flight -> join_unknown & generation bumped.
    const midStop = await runtime.stopSession(prepared.id, "user-cancelled-mid-join")
    expect(midStop.session.attendance).toBe("join_unknown")

    // Remote join arrives late with meeting.id -> runtime records it and calls leave!
    resolveJoin({
      status: 200,
      headers: {},
      data: { code: 0, data: { meeting: { id: "7453201511283036888", meeting_no: "123456789" } } },
    })
    const finalRes = await joinPromise
    expect(leaveCalls).toHaveLength(1)
    expect(leaveCalls[0]).toContain("7453201511283036888")
    expect(finalRes.session.attendance).toBe("left")
    expect(finalRes.operation).toMatchObject({ status: "succeeded", remoteOutcome: "confirmed" })

    await runtime.dispose()
  })

  it("refuses to guess on ambiguous active candidates and keeps leave_unconfirmed honest on leave network failure", async () => {
    const host = createFakeMeetingHost()
    host.requestMock.mockImplementation(async (_accountId: string, url: string) => {
      if (url.includes("/open-apis/bot/v3/info")) {
        return { status: 200, headers: {}, data: { code: 0, bot: { app_name: "Bot" } } }
      }
      if (url.includes("/open-apis/vc/v1/bots/join")) {
        return {
          status: 200,
          headers: {},
          data: { code: 0, data: { meeting: { id: "7453201511283036111" } } },
        }
      }
      if (url.includes("/open-apis/vc/v1/bots/leave")) {
        return { status: 503, headers: {}, data: { code: 503, msg: "service unavailable" } }
      }
      if (url.includes("/open-apis/vc/v1/bots/user_active")) {
        return {
          status: 200,
          headers: {},
          data: {
            code: 0,
            data: {
              items: [
                { meeting_id: "7453201511283036111", meeting_no: "123456789" },
                { meeting_id: "7453201511283036222", meeting_no: "123456789" },
              ],
            },
          },
        }
      }
      return { status: 200, headers: {}, data: { code: 0, data: {} } }
    })

    const runtime = new MeetingRuntime(host.ctx, {
      setTimer: () => 1 as unknown as ReturnType<typeof setTimeout>,
      clearTimer: () => {},
    })

    const s = await runtime.createBotSession({
      target: "123456789",
      connectionRef: "conn_feishu_bot_1",
    })
    await runtime.joinSession(s.id)

    const stopRes = await runtime.stopSession(s.id, "user-stop")
    expect(stopRes.remoteOutcome).toBe("unconfirmed")
    expect(stopRes.operation).toMatchObject({ status: "unknown", remoteOutcome: "unconfirmed" })
    expect(stopRes.session.attendance).toBe("leave_unconfirmed")

    // Explicit operator confirmation settles external removal cleanly.
    const confirmed = await runtime.reconcileSession({
      sessionId: s.id,
      confirmExternalAbsence: true,
    })
    expect(confirmed.outcome).toBe("reconciled-left")
    expect(confirmed.session.attendance).toBe("left")

    await runtime.dispose()
  })

  it("opens personal entry via ctx.ui.openExternalUrl and keeps opened/guided distinct from user-confirmed", async () => {
    const host = createFakeMeetingHost()
    const runtime = new MeetingRuntime(host.ctx)

    const opened = await runtime.openPersonalEntry({
      target: "https://us02web.zoom.us/j/81234567890?pwd=secret",
      topic: "Design Sync",
      preferDeepLink: true,
    })
    expect(opened.dispatched).toBe(true)
    expect(opened.hasEmbeddedPasswordHint).toBe(true)
    expect(host.openExternalUrlMock).toHaveBeenCalledWith(
      "zoommtg://zoom.us/join?confno=81234567890"
    )
    expect(opened.session.personalEvidence).toBe("opened")
    expect(opened.session.ref.officialUrl).toBe("https://us02web.zoom.us/j/81234567890")

    const confirmed = await runtime.confirmPersonalJoined(opened.session.id)
    expect(confirmed.personalEvidence).toBe("user-confirmed")

    // Fallback when opener returns false -> guided.
    host.openExternalUrlMock.mockResolvedValue(false)
    const guided = await runtime.openPersonalEntry({
      target: "https://meet.google.com/abc-defg-hij",
    })
    expect(guided.dispatched).toBe(false)
    expect(guided.session.personalEvidence).toBe("guided")

    // Default sendInMeetingText stays disabled.
    await expect(runtime.sendInMeetingText(opened.session.id, "hi")).rejects.toMatchObject({
      code: "unsupported-capability",
    })

    await runtime.dispose()
  })

  it("imports external transcripts, supports bookmarks, private notes, 4 AI lenses, deadline extension, reactions, and workspace export", async () => {
    const clock = 10_000_000
    const host = createFakeMeetingHost({ config: { allowSendText: true } })
    host.requestMock.mockImplementation(async (_accountId: string, url: string) => {
      if (url.includes("/open-apis/bot/v3/info")) {
        return { status: 200, headers: {}, data: { code: 0, bot: { app_name: "Bot" } } }
      }
      if (url.includes("/open-apis/vc/v1/bots/join")) {
        return {
          status: 200,
          headers: {},
          data: { code: 0, data: { meeting: { id: "7453201511283036555" } } },
        }
      }
      if (url.includes("/open-apis/vc/v1/bots/messages")) {
        return { status: 200, headers: {}, data: { code: 0, data: { message_id: "msg_react_1" } } }
      }
      return { status: 200, headers: {}, data: { code: 0, data: {} } }
    })

    const runtime = new MeetingRuntime(host.ctx, {
      now: () => clock,
      setTimer: () => 1 as unknown as ReturnType<typeof setTimeout>,
      clearTimer: () => {},
    })

    // Import WebVTT transcript for Zoom (artifact-import mode).
    const imported = await runtime.importTranscriptSession({
      title: "Zoom Architecture Sync",
      provider: "zoom",
      rawText:
        "WEBVTT\n\n00:00:02.000 --> 00:00:06.000\n<v Alice>We decided to keep meetings as a standalone plugin.</v>",
      sourceLabel: "zoom-recording.vtt",
    })
    expect(imported.format).toBe("webvtt")
    expect(imported.insertedSegments).toBe(1)
    expect(imported.session.mode).toBe("artifact-import")

    // Bookmark segment + update private notes + generate Decisions lens + export to Workspace Artifact.
    const segs = await runtime.listSegments(imported.session.id)
    const starred = await runtime.toggleSegmentBookmark(segs[0]!.id)
    expect(starred.bookmarked).toBe(true)

    const withNotes = await runtime.updateNotes(imported.session.id, "Agenda: confirm Q4 rollout")
    expect(withNotes.notes).toBe("Agenda: confirm Q4 rollout")

    const decisions = await runtime.generateSummary(imported.session.id, { kind: "decisions" })
    expect(decisions.kind).toBe("decisions")
    expect(decisions.title).toContain("Decisions & Risks")

    const exported = await runtime.exportToWorkspaceArtifact(imported.session.id, "en")
    expect(exported.artifactId).toBe("ws_art_1")
    expect(exported.session.workspaceArtifactId).toBe("ws_art_1")

    // Active Feishu bot session supports deadline extension & gated VC reaction.
    const botSess = await runtime.createBotSession({
      target: "123456789",
      connectionRef: "conn_feishu_bot_1",
    })
    const { session: joined } = await runtime.joinSession(botSess.id)
    const extended = await runtime.extendDeadline(joined.id, 30)
    expect(extended.deadlineAt).toBe(joined.deadlineAt + 30 * 60 * 1000)

    await settleDelivery()
    expect(host.ctx.integrations.publishEvent).toHaveBeenCalledTimes(3)
    await runtime.connectFeishuBot()
    const reaction = await runtime.sendInMeetingReaction(joined.id, "VC_SoundsClear")
    expect(reaction.messageId).toBe("msg_react_1")

    await runtime.dispose()
  })

  it("manages upcoming schedules: notifies within 5m, expires missed (>10m) without late join, and starts on demand", async () => {
    const clock = 1_700_000_000_000
    const host = createFakeMeetingHost()
    const runtime = new MeetingRuntime(host.ctx, { now: () => clock })

    const soon = await runtime.createSchedule({
      title: "Design Critique",
      target: "https://us02web.zoom.us/j/81234567890",
      mode: "personal-entry",
      startAt: clock + 3 * 60 * 1000, // starts in 3 minutes
      durationMinutes: 45,
      notes: "Review mobile layout",
    })
    const late = await runtime.createSchedule({
      title: "Missed Standup",
      target: "https://vc.feishu.cn/j/123456789",
      mode: "participant-bot",
      connectionRef: "conn_feishu_bot_1",
      startAt: clock - 12 * 60 * 1000, // missed by 12 minutes (>10m)
    })

    const maint = await runtime.runMaintenance()
    expect(maint.notifiedSchedules).toBe(1)
    expect(maint.expiredSchedules).toBe(1)
    expect((await runtime.store.getSchedule(soon.id))?.status).toBe("notified")
    expect((await runtime.store.getSchedule(late.id))?.status).toBe("expired")

    // Starting the upcoming schedule launches personal entry and carries over prep notes.
    const started = await runtime.startFromSchedule(soon.id)
    expect(started.schedule.status).toBe("started")
    expect(started.session.mode).toBe("personal-entry")
    expect(started.session.notes).toBe("Review mobile layout")

    await runtime.dispose()
  })

  async function waitWithoutInstance() {
    const host = createFakeMeetingHost()
    const runtime = new MeetingRuntime(host.ctx, {
      setTimer: () => 1 as unknown as ReturnType<typeof setTimeout>,
      clearTimer: () => {},
    })
    const { id } = await runtime.createBotSession({
      target: "123456789",
      connectionRef: "conn_feishu_bot_1",
      readbackUserOpenId: "ou_user_1",
    })
    host.requestMock.mockResolvedValueOnce({
      status: 200,
      headers: {},
      data: { code: 0, data: { status: "waiting" } },
    })
    const { session } = await runtime.joinSession(id)
    expect(session.attendance).toBe("waiting")
    expect(session.ref.instanceId).toBeUndefined()
    host.requestMock.mockClear()
    return { runtime, host, id }
  }

  it("requires one exact meeting number match before admitting a waiting bot", async () => {
    const { runtime, host, id } = await waitWithoutInstance()
    const other = { meeting_id: "7453201511283036999", meeting_no: "987654321" }
    const target = { meeting_id: "7453201511283036888", meeting_no: "123456789" }
    const pollWith = async (items: (typeof target)[]) => {
      host.requestMock.mockResolvedValueOnce({
        status: 200,
        headers: {},
        data: { code: 0, data: { items } },
      })
      await runtime.pollSessionOnce(id)
      return runtime.store.getSession(id)
    }
    const mismatch = await pollWith([other])
    expect(mismatch?.attendance).toBe("waiting")
    expect(mismatch?.ref.instanceId).toBeUndefined()
    const ambiguous = await pollWith([target, { ...other, meeting_no: target.meeting_no }])
    expect(ambiguous?.attendance).toBe("waiting")
    expect(await pollWith([other, target])).toMatchObject({
      attendance: "joined",
      ref: { instanceId: target.meeting_id },
    })
    await runtime.dispose()
  })

  it("keeps a stopped lobby without an instance recoverable until external absence is confirmed", async () => {
    const { runtime, host, id } = await waitWithoutInstance()
    const stopped = await runtime.stopSession(id)
    expect(stopped.session.attendance).toBe("needs_operator")
    expect(stopped.remoteOutcome).toBe("unknown")
    expect(stopped.operation).toMatchObject({ status: "unknown", remoteOutcome: "unknown" })
    expect((await runtime.stopSession(id)).session.attendance).toBe("needs_operator")
    expect(runtime.hasActivePoller(id)).toBe(false)
    expect(host.requestMock).not.toHaveBeenCalled()
    const resolved = await runtime.reconcileSession({ sessionId: id, confirmExternalAbsence: true })
    expect(resolved.session.attendance).toBe("left")
    await runtime.dispose()
  })

  it("P0-3: polls waiting-room sessions until host admits (waiting -> joined) and settles to failed on explicit rejection", async () => {
    const host = createFakeMeetingHost()
    let eventPollCount = 0
    host.requestMock.mockImplementation(async (_accountId: string, url: string) => {
      if (url.includes("/open-apis/bot/v3/info")) {
        return { status: 200, headers: {}, data: { code: 0, bot: { app_name: "Bot" } } }
      }
      if (url.includes("/open-apis/vc/v1/bots/join")) {
        return {
          status: 200,
          headers: {},
          data: {
            code: 0,
            data: {
              status: "waiting",
              in_waiting_room: true,
              meeting: { id: "7453201511283037001", meeting_no: "123456789", topic: "Lobby Test" },
            },
          },
        }
      }
      if (url.includes("/open-apis/vc/v1/bots/events")) {
        eventPollCount += 1
        if (eventPollCount === 1) {
          return { status: 200, headers: {}, data: { code: 121015, msg: "still in waiting room" } }
        }
        return {
          status: 200,
          headers: {},
          data: {
            code: 0,
            data: {
              has_more: false,
              page_token: "tok_admitted",
              items: [
                {
                  event_id: "ev_admit_1",
                  event_type: "transcript_received",
                  payload: {
                    speaker: { open_id: "ou_1", name: "Alice" },
                    text: "Welcome from the lobby!",
                    is_final: true,
                  },
                },
              ],
            },
          },
        }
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
    })
    const { session: waiting } = await runtime.joinSession(created.id)
    expect(waiting.attendance).toBe("waiting")
    expect(runtime.hasActivePoller(waiting.id)).toBe(true)

    // First probe returns waiting-admission -> stays waiting cleanly.
    const probe1 = await runtime.pollSessionOnce(waiting.id)
    expect(probe1.pagesFetched).toBe(0)
    expect((await runtime.store.getSession(waiting.id))?.attendance).toBe("waiting")

    // Second probe succeeds -> promotes waiting -> joined AND commits page immediately!
    const probe2 = await runtime.pollSessionOnce(waiting.id)
    expect(probe2.pagesFetched).toBe(1)
    expect(probe2.segmentsInserted).toBe(1)
    expect((await runtime.store.getSession(waiting.id))?.attendance).toBe("joined")

    await runtime.dispose({ leaveActive: false })

    // Verify recoverOnStart() resumes poller for waiting session, and explicit host rejection -> failed.
    const host2 = createFakeMeetingHost()
    host2.requestMock.mockImplementation(async (_accountId: string, url: string) => {
      if (url.includes("/open-apis/bot/v3/info")) {
        return { status: 200, headers: {}, data: { code: 0, bot: { app_name: "Bot" } } }
      }
      if (url.includes("/open-apis/vc/v1/bots/join")) {
        return {
          status: 200,
          headers: {},
          data: {
            code: 0,
            data: {
              status: "waiting",
              meeting: { id: "7453201511283037002", meeting_no: "123456789" },
            },
          },
        }
      }
      if (url.includes("/open-apis/vc/v1/bots/events")) {
        return { status: 200, headers: {}, data: { code: 121016, msg: "host rejected admission" } }
      }
      return { status: 200, headers: {}, data: { code: 0, data: {} } }
    })

    const rt2 = new MeetingRuntime(host2.ctx, {
      setTimer: () => 1 as unknown as ReturnType<typeof setTimeout>,
      clearTimer: () => {},
    })
    const c2 = await rt2.createBotSession({
      target: "123456789",
      connectionRef: "conn_feishu_bot_1",
    })
    await rt2.joinSession(c2.id)
    await rt2.dispose({ leaveActive: false })

    const rt2Restarted = new MeetingRuntime(host2.ctx, {
      setTimer: () => 1 as unknown as ReturnType<typeof setTimeout>,
      clearTimer: () => {},
    })
    await rt2Restarted.recoverOnStart()
    expect(rt2Restarted.hasActivePoller(c2.id)).toBe(true)

    await rt2Restarted.pollSessionOnce(c2.id)
    expect((await rt2Restarted.store.getSession(c2.id))?.attendance).toBe("failed")
    expect(rt2Restarted.hasActivePoller(c2.id)).toBe(false)
    await rt2Restarted.dispose()
  })

  it("P1-6: preserves meeting.id and quarantines in join_unknown if connection revision drifts after joinBot succeeds", async () => {
    const host = createFakeMeetingHost()
    host.requestMock.mockImplementation(async (_accountId: string, url: string) => {
      if (url.includes("/open-apis/bot/v3/info")) {
        return { status: 200, headers: {}, data: { code: 0, bot: { app_name: "Bot" } } }
      }
      if (url.includes("/open-apis/vc/v1/bots/join")) {
        // Simulate connection revision rotating while remote join was in flight!
        host.connections[0]!.revision = 2
        return {
          status: 200,
          headers: {},
          data: {
            code: 0,
            data: {
              meeting: { id: "7453201511283037777", meeting_no: "123456789", topic: "Drift" },
            },
          },
        }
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
    })
    const { session: quarantined } = await runtime.joinSession(created.id)
    expect(quarantined.attendance).toBe("join_unknown")
    expect(quarantined.ref.instanceId).toBe("7453201511283037777")
    expect(quarantined.lastError?.code).toBe("revision-conflict")

    await runtime.dispose()
  })

  it("P1-8: prevents orphan PIN on duplicate requestId, fences immediately on connection change, and best-effort leaves on dispose", async () => {
    const host = createFakeMeetingHost()
    const leaveCalls: string[] = []
    host.requestMock.mockImplementation(
      async (_accountId: string, url: string, init?: { body?: string }) => {
        if (url.includes("/open-apis/bot/v3/info")) {
          return { status: 200, headers: {}, data: { code: 0, bot: { app_name: "Bot" } } }
        }
        if (url.includes("/open-apis/vc/v1/bots/join")) {
          return {
            status: 200,
            headers: {},
            data: {
              code: 0,
              data: { meeting: { id: "7453201511283038888", meeting_no: "123456789" } },
            },
          }
        }
        if (url.includes("/open-apis/vc/v1/bots/leave")) {
          leaveCalls.push(init?.body ?? "")
          return { status: 200, headers: {}, data: { code: 0, data: {} } }
        }
        return { status: 200, headers: {}, data: { code: 0, data: {} } }
      }
    )

    const runtime = new MeetingRuntime(host.ctx, {
      setTimer: () => 1 as unknown as ReturnType<typeof setTimeout>,
      clearTimer: () => {},
    })

    // Full invitation paste with transient PIN + idempotent retry with same requestId.
    const invite = "会议主题：研发例会\nhttps://vc.feishu.cn/j/123456789\n入会密码：7788"
    const s1 = await runtime.createBotSession({
      target: invite,
      connectionRef: "conn_feishu_bot_1",
      requestId: "req_idem_1",
    })
    expect(s1.ref.topic).toBe("研发例会")
    expect(host.secrets.size).toBe(1)

    const s1Dup = await runtime.createBotSession({
      target: invite,
      connectionRef: "conn_feishu_bot_1",
      requestId: "req_idem_1",
    })
    expect(s1Dup.id).toBe(s1.id)
    expect(host.secrets.size).toBe(1) // No orphan PIN created!

    await runtime.joinSession(s1.id)
    expect(runtime.hasActivePoller(s1.id)).toBe(true)

    // Connection revision change immediately stops poller and marks capture degraded.
    await runtime.handleConnectionChanges({
      added: [],
      removed: [],
      changed: [{ ...host.connections[0]!, revision: 9 }],
    })
    expect(runtime.hasActivePoller(s1.id)).toBe(false)
    expect((await runtime.store.getSession(s1.id))?.capture).toBe("degraded")

    // Restore revision 1 so leave on dispose succeeds cleanly.
    host.connections[0]!.revision = 1
    await runtime.dispose()
    expect(leaveCalls).toHaveLength(1)
    expect(leaveCalls[0]).toContain("7453201511283038888")
    expect((await runtime.store.getSession(s1.id))?.attendance).toBe("left")
  })

  it("supports askMeeting, extractActionItems, action-item CRUD, speaker rename, and cross-meeting transcript search", async () => {
    const host = createFakeMeetingHost()
    const runtime = new MeetingRuntime(host.ctx)
    const imported = await runtime.importTranscriptSession({
      title: "Architecture Sync",
      provider: "zoom",
      rawText: "00:00:01 Unknown speaker: We will deploy the new meeting plugin on Monday.",
    })
    const segs = await runtime.listSegments(imported.session.id)

    // Rename speaker
    const renamed = await runtime.renameSpeaker(
      imported.session.id,
      { currentDisplayName: "Unknown speaker" },
      "Dana"
    )
    expect(renamed.updatedCount).toBe(1)

    // Cross-meeting search
    const hits = await runtime.searchTranscripts("deploy the new meeting plugin")
    expect(hits).toHaveLength(1)
    expect(hits[0]).toMatchObject({
      sessionId: imported.session.id,
      segmentId: segs[0]!.id,
      displayName: "Dana",
    })

    // Ask meeting
    host.aiChatMock.mockImplementationOnce(async function* () {
      yield { content: `Deploying on Monday [${segs[0]!.id}].`, finishReason: "stop" as const }
    })
    const qa = await runtime.askMeeting(imported.session.id, "When do we deploy?", { locale: "en" })
    expect(qa.answer).toContain("Monday")
    expect(qa.citations[0]?.segmentId).toBe(segs[0]!.id)

    // Extract action items + toggle + delete
    host.aiChatMock.mockImplementationOnce(async function* () {
      yield {
        content: JSON.stringify([
          {
            text: "Deploy meeting plugin",
            owner: "Dana",
            dueDate: "Monday",
            sourceSegmentId: segs[0]!.id,
          },
        ]),
        finishReason: "stop" as const,
      }
    })
    const extracted = await runtime.extractActionItems(imported.session.id, { locale: "en" })
    expect(extracted.added).toHaveLength(1)
    const toggled = await runtime.toggleActionItem(imported.session.id, extracted.added[0]!.id)
    expect(toggled.actionItems?.[0]?.done).toBe(true)
    const deleted = await runtime.deleteActionItem(imported.session.id, extracted.added[0]!.id)
    expect(deleted.actionItems).toHaveLength(0)

    await runtime.dispose()
  })
})

describe("MeetingRuntime account bindings and side effects", () => {
  async function prepareMeeting() {
    const host = createFakeMeetingHost({ config: { allowSendText: true } })
    host.requestMock.mockImplementation(async (_id, url) => ({
      status: 200,
      headers: {},
      data: {
        code: 0,
        data: url.endsWith("/join")
          ? { meeting: { id: "7453201511283036672", meeting_no: "123456789", topic: "Standup" } }
          : { has_more: false, items: [], page_token: "tok2" },
      },
    }))
    const runtime = new MeetingRuntime(host.ctx, {
      setTimer: () => 1 as never,
      clearTimer: () => {},
    })
    const session = await runtime.createBotSession({
      target: "123456789",
      connectionRef: "conn_feishu_bot_1",
    })
    return { host, runtime, id: session.id }
  }

  async function openMeeting() {
    const meeting = await prepareMeeting()
    const joined = await meeting.runtime.joinSession(meeting.id)
    expect(joined.session.attendance).toBe("joined")
    return { ...meeting, joined }
  }

  it.each(["disabled", "deleted", "replaced"])(
    "does not poll an account that is %s",
    async (change) => {
      const { host, runtime, id } = await openMeeting()
      if (change === "disabled") host.accounts[0]!.enabled = false
      if (change === "deleted") host.accounts.pop()
      if (change === "replaced") host.accounts[0]!.id = "another-account"
      host.requestMock.mockClear()
      await expect(runtime.pollSessionOnce(id)).rejects.toMatchObject({ code: "needs-grant" })
      expect(host.ctx.integrations.updateAccount).not.toHaveBeenCalled()
      expect(host.ctx.integrations.createAccount).not.toHaveBeenCalled()
      expect(host.requestMock).not.toHaveBeenCalled()
    }
  )

  it("returns committed operation records even when event delivery fails", async () => {
    const { host, runtime, id, joined } = await openMeeting()
    jest.mocked(host.ctx.integrations.publishEvent).mockRejectedValue(new Error("unavailable"))
    const stopped = await runtime.stopSession(id)
    const ops = await runtime.store.listOperations(id)
    for (const result of [joined, stopped]) {
      expect(result.operation).toEqual(
        ops.find((op) => op.operationId === result.operation.operationId)
      )
      expect(result.operation).toMatchObject({ status: "succeeded", remoteOutcome: "confirmed" })
    }
  })

  it("replays a failed leave event after restart in order, without repeating the remote leave", async () => {
    const { host, runtime, id } = await openMeeting()
    await settleDelivery()
    const publish = jest.mocked(host.ctx.integrations.publishEvent).mockClear()
    publish.mockRejectedValueOnce(new Error("offline"))
    host.requestMock.mockClear()
    const stopped = await runtime.stopSession(id)
    expect(stopped.remoteOutcome).toBe("confirmed")
    await settleDelivery()
    expect(publish).toHaveBeenCalledTimes(1)
    const [first] = publish.mock.calls[0]!
    expect(first.payload.attendance).toBe("stopping")
    await runtime.dispose()

    let now = Date.now() + 120_000
    const restarted = new MeetingRuntime(host.ctx, { now: () => now })
    publish.mockResolvedValueOnce({ inserted: false })
    await restarted.recoverOnStart()
    await settleDelivery()
    expect(publish.mock.calls.map(([event]) => event.payload.attendance)).toEqual([
      "stopping",
      "stopping",
      "left",
    ])
    expect(publish.mock.calls[1]![0]).toEqual(first)
    now += 120_000
    await restarted.runMaintenance()
    expect(publish).toHaveBeenCalledTimes(3)
    expect(host.requestMock).toHaveBeenCalledTimes(1)
    await restarted.dispose()
  })

  it("persists retry backoff and skips a disabled account until it is re-enabled", async () => {
    const host = createFakeMeetingHost()
    let now = 1_700_000_000_000
    const runtime = new MeetingRuntime(host.ctx, { now: () => now })
    const publish = jest.mocked(host.ctx.integrations.publishEvent)
    publish.mockRejectedValueOnce(new Error("unavailable"))
    await runtime.createBotSession({
      target: "123456789",
      connectionRef: "conn_feishu_bot_1",
      topic: "Confidential",
    })
    await settleDelivery()
    await runtime.runMaintenance()
    expect(publish).toHaveBeenCalledTimes(1)
    host.accounts[0]!.enabled = false
    now += 60_000
    await runtime.runMaintenance()
    expect(publish).toHaveBeenCalledTimes(1)
    host.accounts[0]!.enabled = true
    now += 60_000
    await runtime.runMaintenance()
    expect(publish).toHaveBeenCalledTimes(1)
    now += 60_000
    await runtime.runMaintenance()
    expect(publish).toHaveBeenCalledTimes(2)
    expect(publish.mock.calls[1]![0]).toEqual(publish.mock.calls[0]![0])
    expect(JSON.stringify(publish.mock.calls)).not.toContain("Confidential")
    await runtime.dispose()
  })

  it("never republishes pending metadata for a deleted session", async () => {
    const host = createFakeMeetingHost()
    const publish = jest
      .mocked(host.ctx.integrations.publishEvent)
      .mockRejectedValueOnce(new Error("offline"))
    const runtime = new MeetingRuntime(host.ctx)
    const session = await runtime.createBotSession({
      target: "123456789",
      connectionRef: "conn_feishu_bot_1",
    })
    await settleDelivery()
    expect(publish).toHaveBeenCalledTimes(1)
    await runtime.store.deleteSessionCascade(session.id, { force: true })
    expect(await host.ctx.dexie!.table("eventOutbox").toArray()).toEqual([])
    const reopened = new MeetingRuntime(host.ctx, { now: () => Date.now() + 120_000 })
    await reopened.recoverOnStart()
    await reopened.runMaintenance()
    expect(publish).toHaveBeenCalledTimes(1)
  })

  async function failedArtifact() {
    const { host, runtime, id } = await openMeeting()
    await settleDelivery()
    const publish = jest.mocked(host.ctx.integrations.publishEvent).mockClear()
    publish.mockRejectedValueOnce(new Error("offline"))
    await runtime.store.saveArtifact({
      id: "artifact1",
      sessionId: id,
      kind: "summary",
      coverageRevision: 1,
      title: "Not for publication",
      markdown: "Private transcript",
      citations: [],
      privateOnly: true,
      coverageSummary: {
        segmentCount: 1,
        unknownSpeakerCount: 0,
        gapCount: 0,
        sharedDocMissingCount: 0,
        partialReasons: [],
      },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    await settleDelivery()
    return { host, runtime, id, publish }
  }

  it("delivers a failed artifact notice once across concurrent maintenance runs", async () => {
    const { host, runtime, publish } = await failedArtifact()
    const next = () => Date.now() + 90_000
    const a = new MeetingRuntime(host.ctx, { now: next })
    const b = new MeetingRuntime(host.ctx, { now: next })
    await Promise.all([a.runMaintenance(), b.runMaintenance()])
    expect(publish).toHaveBeenCalledTimes(2)
    expect(publish.mock.calls[1]![0]).toEqual(publish.mock.calls[0]![0])
    expect(publish.mock.calls[1]![0].payload).toEqual({ artifactId: "artifact1", kind: "summary" })
    expect(await host.ctx.dexie!.table("eventOutbox").toArray()).toEqual([])
    await runtime.dispose()
  })

  it("announces a regenerated artifact again although it keeps its id", async () => {
    const { host, runtime, id, publish } = await failedArtifact()
    const [stored] = await host.ctx.dexie!.table("artifacts").toArray()
    const artifact = stored as Parameters<typeof runtime.store.saveArtifact>[0]
    await runtime.store.saveArtifact({ ...artifact, updatedAt: artifact.updatedAt + 1 })
    const next = new MeetingRuntime(host.ctx, { now: () => Date.now() + 90_000 })
    await next.runMaintenance()
    const events = publish.mock.calls.map(([event]) => event)
    expect(events.map((event) => event.payload)).toEqual(
      Array(3).fill({ artifactId: artifact.id, kind: "summary" })
    )
    // The failed notice is retried under its own id; the second one is new.
    expect(events[1]!.deliveryId).toBe(events[0]!.deliveryId)
    expect(events[2]!.deliveryId).not.toBe(events[0]!.deliveryId)
    expect(events[2]!.resource).toEqual({ kind: "meeting", id })
    await runtime.dispose()
    await next.dispose()
  })

  it("skips expired artifacts on restart while preserving subsequent attendance events", async () => {
    const { host, runtime, publish, id } = await failedArtifact()
    await runtime.stopSession(id)
    await runtime.dispose()
    host.ctx.config.summaryRetentionDays = 1
    const next = new MeetingRuntime(host.ctx, { now: () => Date.now() + 2 * 86_400_000 })
    await next.recoverOnStart()
    await settleDelivery()
    expect(publish.mock.calls.map(([e]) => e.payload.attendance ?? e.eventType)).toEqual([
      "meeting.artifact.ready",
      "stopping",
      "left",
    ])
    expect(await host.ctx.dexie!.table("eventOutbox").toArray()).toEqual([])
    await next.dispose()
  })

  it("bounds a hung publish, retries it later and ignores its late response", async () => {
    const { host, runtime, publish, id } = await failedArtifact()
    await runtime.stopSession(id)
    await runtime.dispose()
    jest.useFakeTimers()
    try {
      let unblock!: () => void
      const blocked = new Promise<void>((resolve) => {
        unblock = resolve
      })
      publish.mockImplementationOnce(async () => {
        await blocked
        return { inserted: true }
      })
      const next = new MeetingRuntime(host.ctx)
      await jest.advanceTimersByTimeAsync(60_000)
      const done = jest.fn()
      const maintenance = next.runMaintenance().then(done)
      await jest.advanceTimersByTimeAsync(15_000)
      expect(done).toHaveBeenCalledTimes(1)
      await maintenance
      expect(publish).toHaveBeenCalledTimes(2)
      await jest.advanceTimersByTimeAsync(120_000)
      await next.runMaintenance()
      unblock()
      await jest.advanceTimersByTimeAsync(0)
      expect(publish).toHaveBeenCalledTimes(5)
      expect(publish.mock.calls[2]![0]).toEqual(publish.mock.calls[1]![0])
      expect(await host.ctx.dexie!.table("eventOutbox").toArray()).toEqual([])
      await next.dispose()
    } finally {
      jest.useRealTimers()
    }
  })

  it("coalesces simultaneous leave requests and does not replay a persisted request", async () => {
    const { runtime, id, host } = await openMeeting()
    let unblock!: () => void, seen!: () => void
    const promise = new Promise<void>((resolve) => {
      unblock = resolve
    })
    const first = new Promise<void>((resolve) => {
      seen = resolve
    })
    host.requestMock.mockClear().mockImplementation(async () => {
      seen()
      await promise
      return { status: 200, headers: {}, data: { code: 0, data: {} } }
    })
    const req = () => runtime.stopSession(id, "user-requested", "stop-one")
    const p = req()
    await first
    const q = req()
    const persisted = await runtime.store.fenceSessionForStop({
      sessionId: id,
      requestId: "stop-one",
      reason: "replayed",
      operationId: "other-id",
    })
    unblock()
    const results = await Promise.all([p, q])
    expect(persisted.needsRemoteLeave).toBe(false)
    expect(results[1]).toEqual(results[0])
    expect(await req()).toEqual(results[0])
    expect(host.requestMock).toHaveBeenCalledTimes(1)
  })

  it("shares a pending leave across deadline, manual and other-window stops", async () => {
    const { runtime, id, host } = await openMeeting()
    let unblock!: () => void, seen!: () => void
    const gate = new Promise<void>((resolve) => {
      unblock = resolve
    })
    const entered = new Promise<void>((resolve) => {
      seen = resolve
    })
    host.requestMock.mockClear().mockImplementation(async () => {
      seen()
      await gate
      return { status: 200, headers: {}, data: { code: 0, data: {} } }
    })
    const deadline = runtime.stopSession(id, "deadline-reached")
    await entered
    const user = runtime.stopSession(id)
    const otherWindow = new MeetingRuntime(host.ctx)
    const other = otherWindow.stopSession(id)
    await new Promise((resolve) => setImmediate(resolve))
    unblock()
    const results = await Promise.all([deadline, user, other])
    expect(results[0]).toEqual(results[1])
    expect(results[2].operation.operationId).toBe(results[0].operation.operationId)
    expect(results[2].remoteOutcome).toBe("unknown")
    expect(host.requestMock).toHaveBeenCalledTimes(1)
    const leaves = (await runtime.store.listOperations(id)).filter((op) => op.kind === "leave")
    expect(leaves).toEqual([results[0].operation])
  })

  it.each([200, 504])(
    "honors stop while joining after the exact instance ID is saved (leave HTTP %i)",
    async (status) => {
      const { runtime, id, host } = await prepareMeeting()
      let unblock!: () => void, seen!: () => void
      const gate = new Promise<void>((resolve) => {
        unblock = resolve
      })
      const persisted = new Promise<void>((resolve) => {
        seen = resolve
      })
      const record = runtime.store.recordLateInstanceIdentity.bind(runtime.store)
      jest
        .spyOn(runtime.store, "recordLateInstanceIdentity")
        .mockImplementation(async (...args) => {
          const saved = await record(...args)
          seen()
          await gate
          return saved
        })
      const joining = runtime.joinSession(id)
      await persisted
      host.requestMock
        .mockClear()
        .mockResolvedValue({ status, headers: {}, data: { code: 0, data: {} } })
      const stopped = await runtime.stopSession(id).finally(unblock)
      const joined = await joining
      expect(stopped.session.attendance).toBe(status === 200 ? "left" : "leave_unconfirmed")
      expect(joined.session.attendance).toBe(stopped.session.attendance)
      expect(joined.operation.status).toBe("succeeded")
      expect(host.requestMock).toHaveBeenCalledTimes(1)
      expect(
        (await runtime.store.listOperations(id)).filter((op) => op.kind === "leave")
      ).toHaveLength(1)
      expect(runtime.hasActivePoller(id)).toBe(false)
    }
  )

  it("allows only an explicit stop to recover an interrupted leave after its request timeout", async () => {
    const { runtime, id, host } = await openMeeting()
    const first = await runtime.store.fenceSessionForStop({
      sessionId: id,
      requestId: "interrupted",
      operationId: "abandoned",
      reason: "deadline",
    })
    host.requestMock.mockClear()
    const reopened = new MeetingRuntime(host.ctx, { now: () => first.operation.updatedAt + 60000 })
    await reopened.stopSession(id, "deadline-reached")
    expect(host.requestMock).not.toHaveBeenCalled()
    const stopped = await reopened.stopSession(id, "user-stop")
    expect(stopped.session.attendance).toBe("left")
    expect(host.requestMock).toHaveBeenCalledTimes(1)
    expect(
      (await reopened.store.listOperations(id)).find((op) => op.operationId === "abandoned")
    ).toMatchObject({ status: "unknown", remoteOutcome: "unconfirmed" })
  })

  it("sends neither text nor reactions under the join grant alone and respects revocation", async () => {
    const { runtime, id, host } = await openMeeting()
    const execute = jest.mocked(host.ctx.integrations.executeAction)
    host.requestMock.mockClear()
    await expect(runtime.sendInMeetingText(id, "hello")).rejects.toMatchObject({
      code: "needs-grant",
    })
    await expect(runtime.sendInMeetingReaction(id, "LOVE")).rejects.toMatchObject({
      code: "needs-grant",
    })
    expect(host.requestMock).not.toHaveBeenCalled()
    await runtime.connectFeishuBot()
    expect(host.requestGrantMock).toHaveBeenLastCalledWith("conn_feishu_bot_1", {
      operations: ["feishu-meetings.sendText", "feishu-meetings.sendReaction"],
      scopes: ["vc:meeting.message:write"],
    })
    host.requestMock.mockResolvedValueOnce({
      status: 200,
      headers: {},
      data: { code: 0, data: { message_id: "msg1" } },
    })
    await expect(runtime.sendInMeetingText(id, "hello", "msg-id")).resolves.toEqual({
      messageId: "msg1",
    })
    expect(execute).toHaveBeenLastCalledWith(
      expect.objectContaining({
        accountId: host.accounts[0]!.id,
        actionId: "sendText",
        integrationId: "feishu-meetings",
        input: { meetingId: "7453201511283036672", text: "hello", uuid: "msg-id" },
      })
    )
    host.requestMock.mockClear()
    execute.mockRejectedValue(new Error("ConsumerGrantRequired"))
    await expect(runtime.sendInMeetingText(id, "revoked")).rejects.toThrow()
    await expect(runtime.sendInMeetingReaction(id, "THUMBSUP")).rejects.toThrow()
    expect(execute).toHaveBeenLastCalledWith(expect.objectContaining({ actionId: "sendReaction" }))
    expect(host.requestMock).not.toHaveBeenCalled()
  })

  it.each([
    ["text", "stop", "revision-conflict"],
    ["reaction", "stop", "revision-conflict"],
    ["text", "dispose", "host-unavailable"],
    ["reaction", "settings", "unsupported-capability"],
    ["text", "instance", "revision-conflict"],
    ["reaction", "generation", "revision-conflict"],
    ["text", "account", "needs-grant"],
  ])("blocks a granted %s after a concurrent %s change", async (kind, change, code) => {
    const { runtime, id, host } = await openMeeting()
    await runtime.connectFeishuBot()
    const save = runtime.store.putOperation.bind(runtime.store)
    jest.spyOn(runtime.store, "putOperation").mockImplementationOnce(async (op) => {
      const saved = await save(op)
      expect(saved.status).toBe("dispatched")
      if (change === "stop") await runtime.stopSession(id)
      if (change === "dispose") await runtime.dispose({ leaveActive: false })
      if (change === "settings") Object.assign(host.ctx.config!, { allowSendText: false })
      if (change === "instance")
        await runtime.store.recordLateInstanceIdentity(id, "7453201511283036999")
      if (change === "generation")
        await runtime.store.transitionSession({
          sessionId: id,
          toAttendance: "joined",
          bumpGeneration: true,
        })
      if (change === "account") host.accounts[0]!.enabled = false
      return saved
    })
    const send =
      kind === "text"
        ? runtime.sendInMeetingText(id, "hi", "attempt")
        : runtime.sendInMeetingReaction(id, "LOVE", "attempt")
    await expect(send).rejects.toMatchObject({ code })
    expect(host.ctx.integrations.executeAction).not.toHaveBeenCalled()
    expect(
      (await runtime.store.listOperations(id)).find((op) => op.requestId === "attempt")
    ).toMatchObject({ status: "failed", remoteOutcome: "no-effect" })
  })

  it("cancels pending jobs and never reports an unconfirmed message as sent", async () => {
    const { host, runtime, id } = await openMeeting()
    jest.mocked(host.ctx.integrations.executeAction).mockResolvedValueOnce({
      status: "awaiting_approval",
      id: "held",
    } as never)
    await expect(runtime.sendInMeetingText(id, "hello")).rejects.toMatchObject({
      code: "host-unavailable",
    })
    expect(host.ctx.integrations.cancelAction).toHaveBeenCalledWith("held")
    expect(
      (await runtime.store.listOperations(id)).find((op) => op.kind === "send-text")?.status
    ).toBe("failed")
  })

  it("does not bind the account when the separate messaging grant is denied", async () => {
    const host = createFakeMeetingHost({ config: { allowSendText: true } })
    host.accounts[0]!.enabled = false
    host.requestGrantMock
      .mockResolvedValueOnce({ granted: true })
      .mockResolvedValueOnce({ granted: true })
      .mockResolvedValueOnce({ granted: false })
    await expect(new MeetingRuntime(host.ctx).connectFeishuBot()).rejects.toMatchObject({
      code: "needs-grant",
    })
    expect(host.accounts[0]!.enabled).toBe(false)
  })

  it("keeps display name probing optional but does not report a failed health request as healthy", async () => {
    const host = createFakeMeetingHost()
    host.requestMock.mockRejectedValue(new Error("offline"))
    await expect(new MeetingRuntime(host.ctx).connectFeishuBot()).resolves.toMatchObject({
      botDisplayName: undefined,
    })
    const result = await checkMeetingHealth({
      connection: host.connections[0],
      authenticatedRequest: host.requestMock,
    } as never)
    expect(result.health).toBe("degraded")
    expect(result.lastHealthyAt).toBeUndefined()
  })
})
