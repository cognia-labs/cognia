import type { ChatSession } from "@cognia/agent-config-types"
import type { SelectedGuild } from "@/stores/ui"
import {
  sessionMatchesGuild,
  latestMatchingSession,
  planGuildReconcile,
} from "./guild-session-sync"

function session(partial: Partial<ChatSession>): ChatSession {
  return {
    id: "s",
    title: "t",
    kind: "direct",
    createdAt: 0,
    updatedAt: 0,
    ...partial,
  } as unknown as ChatSession
}

const dm: SelectedGuild = { kind: "dm" }
const teamA: SelectedGuild = { kind: "team", teamId: "A" }

describe("sessionMatchesGuild", () => {
  it("matches team sessions to their own team only", () => {
    expect(sessionMatchesGuild(session({ kind: "team", teamId: "A" }), teamA)).toBe(true)
    expect(sessionMatchesGuild(session({ kind: "team", teamId: "B" }), teamA)).toBe(false)
    expect(sessionMatchesGuild(session({ kind: "direct" }), teamA)).toBe(false)
  })

  it("treats non-team, non-workflow sessions as the DM bucket", () => {
    expect(sessionMatchesGuild(session({ kind: "direct" }), dm)).toBe(true)
    expect(sessionMatchesGuild(session({ kind: "team", teamId: "A" }), dm)).toBe(false)
    expect(sessionMatchesGuild(session({ kind: "workflow-editor" }), dm)).toBe(false)
    // Hidden imported-subagent sessions never belong to any guild bucket.
    expect(sessionMatchesGuild(session({ kind: "subagent" }), dm)).toBe(false)
  })
})

describe("latestMatchingSession", () => {
  it("returns the most recently updated matching session", () => {
    const sessions = [
      session({ id: "old", kind: "team", teamId: "A", updatedAt: 1 }),
      session({ id: "new", kind: "team", teamId: "A", updatedAt: 9 }),
      session({ id: "other", kind: "team", teamId: "B", updatedAt: 99 }),
    ]
    expect(latestMatchingSession(sessions, teamA)?.id).toBe("new")
  })

  it("returns null when nothing matches", () => {
    expect(latestMatchingSession([session({ kind: "direct" })], teamA)).toBeNull()
  })

  it("treats a missing updatedAt as 0 when comparing", () => {
    const sessions = [
      session({ id: "a", kind: "team", teamId: "A", updatedAt: undefined as unknown as number }),
      session({ id: "b", kind: "team", teamId: "A", updatedAt: 5 }),
      session({ id: "c", kind: "team", teamId: "A", updatedAt: undefined as unknown as number }),
    ]
    expect(latestMatchingSession(sessions, teamA)?.id).toBe("b")
  })
})

describe("planGuildReconcile", () => {
  it("does nothing for canvas / plugin-view guilds", () => {
    expect(
      planGuildReconcile({
        guild: { kind: "canvas" },
        conversationChosen: true,
        guildWins: true,
        activeSession: session({ kind: "direct" }),
        sessions: [],
      })
    ).toEqual({ type: "none" })
  })

  it("waits while the active session id has not been resolved to a row", () => {
    // A conversation that was just created / branched / forked is already the
    // active one before the session list carries its row. Redirecting here is
    // what bounced the user back to the previous conversation.
    expect(
      planGuildReconcile({
        guild: dm,
        conversationChosen: true,
        guildWins: true,
        activeSession: null,
        activeSessionPending: true,
        sessions: [session({ id: "previous", kind: "direct", updatedAt: 9 })],
      })
    ).toEqual({ type: "none" })
    expect(
      planGuildReconcile({
        guild: teamA,
        conversationChosen: true,
        guildWins: false,
        activeSession: null,
        activeSessionPending: true,
        sessions: [session({ id: "previous", kind: "team", teamId: "A", updatedAt: 9 })],
      })
    ).toEqual({ type: "none" })
  })

  it("does nothing when the active session already belongs to the guild", () => {
    const active = session({ id: "a", kind: "team", teamId: "A" })
    expect(
      planGuildReconcile({
        guild: teamA,
        conversationChosen: true,
        guildWins: true,
        activeSession: active,
        sessions: [active],
      })
    ).toEqual({ type: "none" })
  })

  describe("guild wins (deliberate guild navigation)", () => {
    it("resumes the most recent matching conversation", () => {
      const sessions = [
        session({ id: "t1", kind: "team", teamId: "A", updatedAt: 1 }),
        session({ id: "t2", kind: "team", teamId: "A", updatedAt: 5 }),
      ]
      expect(
        planGuildReconcile({
          guild: teamA,
          conversationChosen: true,
          guildWins: true,
          activeSession: session({ id: "d", kind: "direct" }),
          sessions,
        })
      ).toEqual({ type: "select", sessionId: "t2" })
    })

    it("clears to the welcome state for a team with no conversations (never creates)", () => {
      expect(
        planGuildReconcile({
          guild: teamA,
          conversationChosen: true,
          guildWins: true,
          activeSession: session({ id: "d", kind: "direct" }),
          sessions: [session({ id: "d", kind: "direct" })],
        })
      ).toEqual({ type: "clear" })
    })

    it("is a no-op for an empty team bucket with nothing already active", () => {
      expect(
        planGuildReconcile({
          guild: teamA,
          conversationChosen: true,
          guildWins: true,
          activeSession: null,
          sessions: [],
        })
      ).toEqual({ type: "none" })
    })

    it("clears the active session when switching to an empty DM bucket", () => {
      expect(
        planGuildReconcile({
          guild: dm,
          conversationChosen: true,
          guildWins: true,
          activeSession: session({ id: "t", kind: "team", teamId: "A" }),
          sessions: [],
        })
      ).toEqual({ type: "clear" })
    })

    it("is a no-op for an empty DM bucket with nothing already active", () => {
      expect(
        planGuildReconcile({
          guild: dm,
          guildWins: true,
          activeSession: null,
          conversationChosen: true,
          sessions: [],
        })
      ).toEqual({ type: "none" })
    })
  })

  describe("session wins (resume / fork / deletion / deep link)", () => {
    it("pulls the guild over to the active session's bucket", () => {
      expect(
        planGuildReconcile({
          guild: dm,
          conversationChosen: true,
          guildWins: false,
          activeSession: session({ id: "t", kind: "team", teamId: "A" }),
          sessions: [],
        })
      ).toEqual({ type: "sync-guild", guild: { kind: "team", teamId: "A" } })
    })

    it("auto-selects a sibling when the active session was cleared", () => {
      expect(
        planGuildReconcile({
          guild: teamA,
          conversationChosen: true,
          guildWins: false,
          activeSession: null,
          sessions: [session({ id: "t1", kind: "team", teamId: "A", updatedAt: 3 })],
        })
      ).toEqual({ type: "select", sessionId: "t1" })
    })

    it("does nothing when there is no active session and no sibling (no recreate on delete)", () => {
      expect(
        planGuildReconcile({
          guild: teamA,
          guildWins: false,
          activeSession: null,
          conversationChosen: true,
          sessions: [],
        })
      ).toEqual({ type: "none" })
    })
  })

  describe("cold start (ADR-0270 §1)", () => {
    const earlier = [
      session({ id: "d1", kind: "direct", updatedAt: 3 }),
      session({ id: "t1", kind: "team", teamId: "A", updatedAt: 5 }),
    ]

    it("lands on the welcome instead of resuming the latest conversation", () => {
      expect(
        planGuildReconcile({
          guild: dm,
          guildWins: false,
          activeSession: null,
          conversationChosen: false,
          sessions: earlier,
        })
      ).toEqual({ type: "none" })
    })

    it("keeps the welcome when the direct scope is picked before anything is opened", () => {
      // Canvas → Conversations re-selects the direct scope; that is not a
      // conversation choice, so the home stays the welcome.
      expect(
        planGuildReconcile({
          guild: dm,
          guildWins: true,
          activeSession: null,
          conversationChosen: false,
          sessions: earlier,
        })
      ).toEqual({ type: "none" })
    })

    it("still opens a team's latest conversation when the user picks the team", () => {
      expect(
        planGuildReconcile({
          guild: teamA,
          guildWins: true,
          activeSession: null,
          conversationChosen: false,
          sessions: earlier,
        })
      ).toEqual({ type: "select", sessionId: "t1" })
    })

    it("follows a deep link: the linked conversation is a choice and pulls the scope over", () => {
      // `?session=`, a permalink or a notification selects the conversation,
      // which stamps the session epoch before the reconcile sees it.
      expect(
        planGuildReconcile({
          guild: dm,
          guildWins: false,
          activeSession: earlier[1],
          conversationChosen: true,
          sessions: earlier,
        })
      ).toEqual({ type: "sync-guild", guild: { kind: "team", teamId: "A" } })
    })

    it("keeps the open conversation on an in-app return to the home", () => {
      expect(
        planGuildReconcile({
          guild: dm,
          guildWins: false,
          activeSession: earlier[0],
          conversationChosen: true,
          sessions: earlier,
        })
      ).toEqual({ type: "none" })
    })
  })
})
