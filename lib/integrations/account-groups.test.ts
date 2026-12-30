import type { AuthConnectionKey, AuthConnectionRow } from "@/lib/db/auth-connections"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import type { IntegrationAccountUse } from "./account-consumers"
import {
  accountCondition,
  accountLanes,
  groupIntegrationAccounts,
  type IntegrationAccountGroup,
} from "./account-groups"
import { accountRow, appWith, connectionRow, tokenRow } from "./github-test-support"

const NOW = 1_000_000

function group(
  rows: IntegrationAccountRow[],
  ...connections: AuthConnectionRow[]
): IntegrationAccountGroup {
  const groups = groupIntegrationAccounts(rows, connections)
  expect(groups).toHaveLength(1)
  return groups[0]
}

const use = (
  kind: IntegrationAccountUse["kind"],
  id: string,
  ...repositories: string[]
): IntegrationAccountUse => ({ kind, id, repositories })

const drawn = (
  of: IntegrationAccountGroup,
  uses: Record<string, IntegrationAccountUse[]> = {},
  now = NOW
) =>
  accountLanes(of, new Map(Object.entries(uses)), now).map(({ id, state, uses: fed }) => [
    `${id} ${state}`,
    ...fed.map((entry) => [entry.id, ...entry.repositories].join(" ")),
  ])

describe("groupIntegrationAccounts", () => {
  it("shows the accounts of one GitHub person as one, named after the oldest", () => {
    const groups = groupIntegrationAccounts(
      [
        accountRow("newer", { connectionId: "octo", createdAt: "2026-12-03T00:00:00.000Z" }),
        accountRow("app", { providerId: "github-app", createdAt: "2026-12-02T00:00:00.000Z" }),
        accountRow("older", { connectionId: "octo", createdAt: "2026-12-01T00:00:00.000Z" }),
      ],
      [connectionRow("octo", [])]
    )
    expect(groups.map(({ id, rows }) => [id, rows.map((row) => row.id)])).toEqual([
      ["older", ["older", "newer"]],
      ["app", ["app"]],
    ])
  })

  it("keeps accounts apart that GitHub has not confirmed, whatever they are called", () => {
    expect(
      groupIntegrationAccounts(
        [accountRow("a", { label: "x" }), accountRow("b", { label: "x" })],
        []
      )
    ).toHaveLength(2)
  })

  it("does not take another service's connection for one with tokens", () => {
    const [calendar] = groupIntegrationAccounts(
      [accountRow("a", { providerId: "lark-user", connectionId: "lark" })],
      [connectionRow("lark", undefined)]
    )
    expect(calendar.connection).toBeUndefined()
  })
})

describe("accountCondition", () => {
  const verified = (keys: AuthConnectionKey[], patch: Partial<AuthConnectionRow> = {}) =>
    group([accountRow("a", { connectionId: "octo" })], connectionRow("octo", keys, patch))
  const mine = tokenRow("mine", { kind: "self" })
  const paused = (until: number) =>
    accountRow("a", {
      health: "unknown",
      status: {
        health: "unknown",
        checkedAt: "",
        code: "github-paused",
        rateLimit: { retryAt: new Date(until).toISOString() },
      },
    })
  const refused = tokenRow("org", { kind: "owner", owner: "acme" }, { status: "rejected" })

  it.each([
    ["every token works", verified([mine]), { kind: "ok" }],
    ["one token was refused", verified([mine, refused]), { kind: "refused", count: 1 }],
    ["the last token was removed", verified([]), { kind: "no-token" }],
    [
      "GitHub asked to wait",
      verified([mine], { pausedUntil: NOW + 1 }),
      { kind: "waiting", until: NOW + 1 },
    ],
    ["the wait is over", verified([mine], { pausedUntil: NOW }), { kind: "ok" }],
    [
      "an account from before was not asked about",
      group([accountRow("a", { health: "unknown" })]),
      { kind: "checking" },
    ],
    [
      "GitHub answered without saying who it is",
      group([
        accountRow("a", {
          health: "unknown",
          status: { health: "unknown", checkedAt: "", code: "github-blocked" },
        }),
      ]),
      { kind: "unclear" },
    ],
    [
      "GitHub asked to wait before it was checked",
      group([paused(NOW + 1)]),
      { kind: "waiting", until: NOW + 1 },
    ],
    ["that wait is over", group([paused(NOW)]), { kind: "checking" }],
    ["an App works", appWith(), { kind: "ok" }],
    [
      "GitHub refused an App's key",
      appWith({ key: { status: "rejected" } }),
      { kind: "refused", count: 1 },
    ],
    [
      "GitHub asked an App to wait",
      appWith({ connection: { pausedUntil: NOW + 1 } }),
      { kind: "waiting", until: NOW + 1 },
    ],
    [
      "GitHub refused the token of an account from before",
      group([accountRow("a", { health: "revoked" })]),
      { kind: "refused", count: 1 },
    ],
    [
      "an App from before has yet to move, whatever was said about it then",
      group([accountRow("a", { providerId: "github-app", health: "revoked" })]),
      { kind: "checking" },
    ],
    [
      "an App from before has no key",
      group([
        accountRow("a", {
          providerId: "github-app",
          health: "revoked",
          status: { health: "revoked", checkedAt: "", code: "token-refused" },
        }),
      ]),
      { kind: "refused", count: 1 },
    ],
    [
      "the App was suspended",
      appWith({ account: { installation: "suspended" } }),
      { kind: "attention" },
    ],
    [
      "another service ended the sign-in",
      group([accountRow("a", { providerId: "lark-user", health: "revoked" })]),
      { kind: "refused", count: 1 },
    ],
    [
      "nobody has checked another service yet",
      group([accountRow("a", { providerId: "lark-user", health: "unknown" })]),
      { kind: "unknown" },
    ],
  ])("when %s", (_name, of, expected) => {
    expect(accountCondition(of, NOW)).toEqual(expected)
  })

  it("is paused only when a person switched off every account behind it", () => {
    const rows = (...enabled: boolean[]) =>
      group(
        enabled.map((on, index) => accountRow(`${index}`, { connectionId: "octo", enabled: on })),
        connectionRow("octo", [refused])
      )
    expect(accountCondition(rows(false, false), NOW)).toEqual({ kind: "paused" })
    expect(accountCondition(rows(false, true), NOW)).toEqual({ kind: "refused", count: 1 })
  })
})

describe("accountLanes", () => {
  const mine = tokenRow("mine", { kind: "self" })
  const acme = tokenRow("acme", { kind: "owner", owner: "acme" })

  it("puts each consumer on the token the Host would open for its repositories", () => {
    const of = group(
      [accountRow("a", { connectionId: "octo" })],
      connectionRow("octo", [mine, acme])
    )
    expect(
      drawn(of, {
        a: [
          use("backup", "backup", "octo/backup"),
          use("inbox", "inbox", "acme/web", "Octo/docs", "acme/api"),
          use("bot", "everywhere"),
          use("issues", "issues", "else/public"),
        ],
      })
    ).toEqual([
      ["mine ok", "backup octo/backup", "inbox Octo/docs", "everywhere", "issues else/public"],
      ["acme ok", "inbox acme/web acme/api"],
    ])
  })

  it("leaves a consumer on the token GitHub refused, where the person has to act", () => {
    const of = group(
      [accountRow("a", { connectionId: "octo" })],
      connectionRow("octo", [mine, { ...acme, status: "rejected" }])
    )
    expect(drawn(of, { a: [use("issues", "issues", "acme/web")] })).toEqual([
      ["mine ok"],
      ["acme refused", "issues acme/web"],
    ])
  })

  it("keeps the consumers of merged accounts on the token each came with", () => {
    const first = tokenRow("first", { kind: "unknown" })
    const second = tokenRow("second", { kind: "unknown" })
    const of = group(
      [
        accountRow("a", { connectionId: "octo", connectionKeyId: "first" }),
        accountRow("b", { connectionId: "octo", connectionKeyId: "second" }),
      ],
      connectionRow("octo", [first, second])
    )
    expect(
      drawn(of, {
        a: [use("bot", "triage", "acme/web")],
        b: [use("workflow", "nightly", "acme/web")],
      })
    ).toEqual([
      ["first ok", "triage acme/web"],
      ["second ok", "nightly acme/web"],
    ])
  })

  it("lists a consumer once that listens to several accounts of one person", () => {
    const of = group(
      [accountRow("a", { connectionId: "octo" }), accountRow("b", { connectionId: "octo" })],
      connectionRow("octo", [mine])
    )
    expect(
      drawn(of, {
        a: [use("workflow", "any", "octo/a")],
        b: [use("workflow", "any", "octo/a", "octo/b")],
      })
    ).toEqual([["mine ok", "any octo/a octo/b"]])
  })

  it("holds every token back while GitHub asks to wait or the person paused", () => {
    const waiting = connectionRow("octo", [mine, acme], { pausedUntil: NOW + 1 })
    expect(drawn(group([accountRow("a", { connectionId: "octo" })], waiting))).toEqual([
      ["mine waiting"],
      ["acme waiting"],
    ])
    expect(
      drawn(group([accountRow("a", { connectionId: "octo", enabled: false })], waiting))
    ).toEqual([["mine off"], ["acme off"]])
  })

  it.each(["suspended", "revoked"] as const)(
    "holds an App back whose installation is %s",
    (installation) => {
      expect(drawn(appWith({ account: { installation } }))).toEqual([["k1 off"]])
    }
  )

  it("draws one lane for an account without tokens of its own", () => {
    expect(
      drawn(group([accountRow("a", { health: "unknown" })]), { a: [use("bot", "triage")] })
    ).toEqual([["a checking", "triage"]])
    expect(drawn(group([accountRow("a", { providerId: "lark-user" })]))).toEqual([["a ok"]])
    expect(
      drawn(group([accountRow("a", { connectionId: "octo" })], connectionRow("octo", [])), {
        a: [use("bot", "triage")],
      })
    ).toEqual([])
  })
})
