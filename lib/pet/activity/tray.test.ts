import { EMPTY_ISLAND_STATE, NO_ISLAND_CAPABILITIES } from "@/lib/island/types"
import type { IslandRowProjection } from "@/lib/island/types"
import {
  activityConversationId,
  buildPetActivity,
  decodePetActivity,
  highestPetActivity,
  NO_PET_ACTIVITY,
  PET_ACTIVITY_SECTION_MAX,
  type PetActivityConversation,
  type PetActivityInputs,
} from "./tray"

const row = (over: Partial<IslandRowProjection>): IslandRowProjection => ({
  id: "run:r1",
  source: "run",
  owner: { kind: "run", runId: "r1" },
  status: "working",
  priority: 0,
  title: "Report",
  summary: "",
  startedAt: 10,
  updatedAt: 20,
  capabilities: NO_ISLAND_CAPABILITIES,
  stale: false,
  ...over,
})
const conversation = (over: Partial<PetActivityConversation> = {}): PetActivityConversation => ({
  id: "c1",
  title: "Trip",
  listed: true,
  unreadCount: 0,
  lastMessageAt: 50,
  ...over,
})
const quiet: PetActivityInputs["attention"] = {
  needsYou: new Map(),
  working: new Set(),
  snoozed: new Set(),
}
const build = (over: Partial<PetActivityInputs> & { rows?: IslandRowProjection[] } = {}) => {
  const { rows, ...inputs } = over
  return buildPetActivity({
    island: rows ? { ...EMPTY_ISLAND_STATE, rows } : null,
    attention: quiet,
    conversations: [],
    petConversationId: "pet",
    ...inputs,
  })
}
const lines = (activity: ReturnType<typeof build>) =>
  activity.rows.map((entry) => `${entry.section} ${entry.id} ${entry.state}`)

it("orders what needs the person, what is unread and what runs", () => {
  const activity = build({
    rows: [
      row({ id: "run:working" }),
      row({ id: "run:done", status: "done", unread: { key: "workflow:1", at: 30 } }),
      row({ id: "run:failed", status: "failed", unread: { key: "workflow:2", at: 40 } }),
      row({ id: "gate:late", source: "gate", status: "blocked", waitingSince: 9 }),
      row({ id: "gate:early", source: "gate", status: "blocked", waitingSince: 5 }),
    ],
  })
  expect(lines(activity)).toEqual([
    "needs-you gate:early waiting",
    "needs-you gate:late waiting",
    "unread run:failed failed",
    "unread run:done finished",
    "working run:working working",
  ])
  expect(activity.counts).toEqual({ "needs-you": 2, unread: 2, working: 1 })
  expect(highestPetActivity(activity)).toBe("needs-you")
})

it("leaves out idle, stale and lingering finished rows", () => {
  const rows = (["idle", "stale", "done"] as const).map((status) =>
    row({ id: status, status, stale: status === "stale" })
  )
  expect(build({ rows })).toBe(NO_PET_ACTIVITY)
  expect(highestPetActivity(NO_PET_ACTIVITY)).toBeNull()
})

it("draws conversations from the list's own answer", () => {
  const activity = build({
    attention: {
      needsYou: new Map([
        ["ask", ["question"]],
        ["bad", ["error"]],
      ]),
      working: new Set(["busy"]),
      snoozed: new Set(),
    },
    conversations: [
      conversation({ id: "ask", lastMessageAt: 1 }),
      conversation({ id: "bad", lastMessageAt: 2, unreadCount: 3 }),
      conversation({ id: "busy", unreadCount: 1 }),
      conversation({ id: "news", unreadCount: 2 }),
      conversation({ id: "read" }),
      conversation({ id: "hidden", listed: false, unreadCount: 1 }),
      conversation({ id: "pet", unreadCount: 4 }),
    ],
  })
  expect(lines(activity)).toEqual([
    "needs-you chat:ask question",
    "needs-you chat:bad failed",
    "unread chat:news unread",
    "working chat:busy working",
  ])
})

it("takes from the island only a conversation's running turn, and no snoozed one", () => {
  const chat = (id: string, status: IslandRowProjection["status"]) =>
    row({ id: `chat:${id}`, source: "chat", owner: { kind: "chat", sessionId: id }, status })
  const activity = build({
    rows: [
      chat("bg", "working"),
      chat("asks", "blocked"),
      chat("zz", "working"),
      chat("pet", "working"),
    ],
    attention: { ...quiet, snoozed: new Set(["zz"]) },
    conversations: [conversation({ id: "bg", title: "Background" })],
  })
  expect(activity.rows).toEqual([
    expect.objectContaining({ id: "chat:bg", title: "Background", section: "working" }),
  ])
})

it("lets a scheduled run speak for the conversation it ran in", () => {
  const activity = build({
    rows: [
      row({
        id: "scheduled:e1",
        source: "scheduled",
        owner: { kind: "scheduled", item: "app", taskId: "t", runId: "e1", sessionId: "c1" },
        status: "done",
        unread: { key: "scheduled:e1", at: 5 },
      }),
    ],
    conversations: [conversation({ unreadCount: 1 })],
  })
  expect(lines(activity)).toEqual(["unread scheduled:e1 finished"])
})

it("never lists the pet conversation's own gates or agents", () => {
  const rows = [
    row({
      id: "gate:1",
      source: "gate",
      owner: { kind: "gate", gateKey: { scope: "s", id: "1" }, sessionId: "pet" },
      status: "blocked",
    }),
    row({
      id: "external:a:1",
      source: "external",
      owner: { kind: "external", agent: "acp", sessionId: "1", chatSessionId: "pet" },
    }),
  ]
  expect(build({ rows })).toBe(NO_PET_ACTIVITY)
  // Without a pet conversation, a gate of no conversation is still work.
  const loose = row({
    id: "gate:2",
    source: "gate",
    owner: { kind: "gate", gateKey: { scope: "s", id: "2" } },
    status: "blocked",
  })
  expect(build({ rows: [loose], petConversationId: null }).rows).toHaveLength(1)
})

it("lists a bounded number per section and counts them all", () => {
  const conversations = Array.from({ length: PET_ACTIVITY_SECTION_MAX + 5 }, (_, index) =>
    conversation({ id: `c${index}`, unreadCount: 1, lastMessageAt: index })
  )
  const activity = build({ conversations })
  expect(activity.rows).toHaveLength(PET_ACTIVITY_SECTION_MAX)
  expect(activity.rows[0].id).toBe(`chat:c${PET_ACTIVITY_SECTION_MAX + 4}`)
  expect(activity.counts.unread).toBe(PET_ACTIVITY_SECTION_MAX + 5)
})

it("names the conversation behind a row", () => {
  expect(activityConversationId("chat:c1")).toBe("c1")
  expect(activityConversationId("run:r1")).toBeNull()
})

it("decodes only a well-formed activity", () => {
  const activity = build({ rows: [row({})] })
  expect(decodePetActivity(structuredClone(activity))).toEqual(activity)
  expect(decodePetActivity(NO_PET_ACTIVITY)).toBe(NO_PET_ACTIVITY)
  for (const bad of [
    null,
    { rows: [] },
    { rows: [], counts: { "needs-you": 1, unread: -1, working: 0 } },
    { ...activity, rows: [{ ...activity.rows[0], section: "other" }] },
    { ...activity, rows: [{ ...activity.rows[0], kind: "chat" }] },
    { ...activity, rows: [{ ...activity.rows[0], state: "?" }] },
    { ...activity, rows: [{ ...activity.rows[0], id: "" }] },
  ]) {
    expect(decodePetActivity(bad)).toBeNull()
  }
})
