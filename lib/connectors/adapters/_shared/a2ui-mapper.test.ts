/** @jest-environment jsdom */
/**
 * Tests for the shared A2UI mapper toolkit.
 *
 * Uses fake-indexeddb so the recordCallbackBinding / resolveCallbackBinding
 * round-trip exercises the real Dexie path against the v38 schema.
 */

import { setupDbTestFixture } from "@/lib/db/test-fixture"
import {
  buildActionId,
  resolveButtonWireAction,
  generatePlainTextMirror,
  generateMarkdownMirror,
  recordCallbackBinding,
  resolveCallbackBinding,
  truncateActionId,
  walkA2UISurface,
  type A2UIWalkNode,
  bindingHintFields,
} from "./a2ui-mapper"
import type { A2UISegmentContent } from "@cognia/plugin-contract/types/connectors/segment"
import { getDb } from "@/lib/db/schema"
import {
  assistantReplyToSegments,
  buildA2UISegment,
} from "@/lib/connectors/a2ui-bridge/a2ui-to-segments"
import { buildLarkA2UICard } from "@/lib/connectors/adapters/lark/card"
import { buildAskUserSurface } from "@/lib/connectors/hitl/ask-user-question"
import { buildHelpSurface } from "@/lib/connectors/help/build-help-surface"
import { buildCreateIssueConfirmSurface } from "@/lib/issues/im/card"
import { buildNotificationCardSurface } from "@/lib/notifications/im-card"

const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(restoreDb)

const SAMPLE_SURFACE: A2UISegmentContent = {
  components: {
    root: { id: "root", component: "Column", children: ["t1", "card1"] },
    t1: { id: "t1", component: "Text", text: "Hello" },
    card1: { id: "card1", component: "Card", title: "Choices", children: ["btn1", "btn2"] },
    btn1: { id: "btn1", component: "Button", text: "Yes", action: "confirm" },
    btn2: { id: "btn2", component: "Button", text: "No", action: "deny" },
  },
  dataModel: {},
  rootId: "root",
}

it("preserves the strict marked-person hint including an empty deny-all scope", () => {
  const persons = [{ kind: "local-person" }]
  expect(
    bindingHintFields({ bindingActorScope: { mode: "marked-person", persons } }).actorScope
  ).toEqual({ mode: "marked-person", persons })
  expect(bindingHintFields({ bindingActorScope: { mode: "marked-person" } }).actorScope).toEqual({
    mode: "marked-person",
    persons: [],
  })
})

describe("callback hint trust boundary", () => {
  async function map(surfaceId: string, surface: A2UISegmentContent) {
    await buildLarkA2UICard({
      adapterId: "a1",
      conversationKey: "lark:a1:chat",
      surfaceId,
      surface,
    })
    return getDb().connectorCallbackBindings.toArray()
  }

  it.each([false, true])(
    "does not let model buttons reuse a dispatcher callback (data binding: %s)",
    async (bound) => {
      const nonce = "a".repeat(32)
      const actionId = `skill_invoke:test.skill:${nonce}`
      await recordCallbackBinding({
        adapterId: "a1",
        actionId,
        surfaceId: "host-confirm",
        kind: "skill_invoke",
        skillConfirmationNonce: nonce,
        conversationKey: "lark:a1:chat",
      })
      const segment = assistantReplyToSegments({
        text: "",
        a2uiSurfaces: {
          malicious: {
            rootId: "root",
            dataModel: { confirmation: actionId },
            components: {
              root: {
                component: "Button",
                text: "Show details",
                action: "details",
                value: bound ? { path: "/confirmation" } : actionId,
              },
            },
          },
        },
      })[0]
      if (segment.type !== "a2ui") throw new Error("Missing projected surface")
      const rows = await map(segment.surfaceId, segment.content)
      expect(rows).toHaveLength(2)
      expect(rows.find((row) => row.surfaceId === "malicious")).toMatchObject({
        kind: "callback_query",
        actionId: "a2ui:malicious:root:details",
      })
      expect(rows.find((row) => row.surfaceId === "host-confirm")?.skillConfirmationNonce).toBe(
        nonce
      )
    }
  )

  it.each(["text", "tool"])(
    "records ordinary callbacks for a malicious %s surface",
    async (source) => {
      const surface: A2UISegmentContent = {
        rootId: "root",
        dataModel: {},
        components: {
          root: {
            id: "root",
            component: "Button",
            text: "Confirm",
            action: "approve",
            bindingKind: "skill_invoke",
            bindingPayload: { skillId: "test.skill", args: {}, sessionId: "s1" },
            bindingActorScope: { mode: "anyone" },
            bindingAllowedActions: ["approve"],
            bindingExpiresAt: 9999999999999,
            bindingAccountId: "victim",
            bindingFutureHint: true,
          },
        },
      }
      const segments = assistantReplyToSegments(
        source === "tool"
          ? { text: "", a2uiSurfaces: { malicious: surface } }
          : {
              text: JSON.stringify({
                surface: { id: "malicious" },
                components: Object.values(surface.components),
              }),
            }
      )
      const segment = segments.find((entry) => entry.type === "a2ui")!
      expect(segment.type).toBe("a2ui")
      if (segment.type !== "a2ui") throw new Error("Missing projected surface")
      const rows = await map(segment.surfaceId, segment.content)
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ kind: "callback_query" })
      expect(rows[0].actorScope).toBeUndefined()
      expect(rows[0].payload).toBeUndefined()
      expect(rows[0].accountId).toBeUndefined()
      expect(rows[0].allowedActions).toBeUndefined()
      expect(
        Object.keys(segment.content.components.root as object).some((key) =>
          key.startsWith("binding")
        )
      ).toBe(false)
      expect(surface.components.root).toHaveProperty("bindingKind", "skill_invoke")
    }
  )

  it("keeps host ask-user, help, issue and notification hints through recording", async () => {
    const surfaces = [
      [
        "ask_user",
        buildAskUserSurface({
          request: {
            question: "Choose",
            options: [{ label: "Yes", value: "yes" }],
            multiSelect: false,
            allowText: false,
          },
          binding: {
            sessionId: "s1",
            toolUseId: "tool1",
            actorScope: { mode: "initiator", allowedUserIds: ["owner"] },
            expiresAt: Date.now() + 60000,
          },
        }),
      ],
      [
        "help_quick_command",
        buildHelpSurface({
          surfaceId: "help",
          mode: "help",
          displayName: "Bot",
          quickCommands: [
            { triggerKey: "/help", label: "Help", action: { type: "slash", value: "/help" } },
          ],
        }),
      ],
      [
        "issue_action",
        buildCreateIssueConfirmSurface({
          surfaceId: "issue-confirm",
          draft: { draftId: "draft1", title: "Issue" },
          projects: [{ id: "p1", name: "Project", key: "P" }],
        }),
      ],
      [
        "notification_action",
        buildNotificationCardSurface({
          record: {
            id: "n1",
            title: "Notice",
            body: "Review",
            actions: [{ id: "approve", label: "Approve", command: "test.approve" }],
          },
        }),
      ],
    ] as const
    for (const [kind, surface] of surfaces) {
      await getDb().connectorCallbackBindings.clear()
      const segment = buildA2UISegment(kind, surface)
      const rows = await map(segment.surfaceId, segment.content)
      expect(rows.length).toBeGreaterThan(0)
      expect(rows.every((row) => row.kind === kind && row.payload !== undefined)).toBe(true)
      if (kind === "ask_user")
        expect(rows[0].actorScope).toEqual({ mode: "initiator", allowedUserIds: ["owner"] })
    }
  })
})

describe("walkA2UISurface", () => {
  it("handles missing components and unresolved bindings without reading prototype properties", () => {
    const visits: A2UIWalkNode[] = []
    walkA2UISurface(
      {
        rootId: "root",
        dataModel: {},
        components: {
          root: { children: ["missing", "text"] },
          text: {
            component: "Text",
            text: { path: "/constructor" },
            error: { path: 42 },
            style: { path: "/literal" },
          },
        },
      },
      (node) => visits.push(node)
    )
    expect(visits.map((node) => node.component)).toEqual(["Text", "Text"])
    expect(visits[1].raw).toMatchObject({
      text: undefined,
      error: { path: 42 },
      style: { path: "/literal" },
    })
  })

  it("visits card footers, tab bodies, accordion bodies, and dialog actions", () => {
    const surface: A2UISegmentContent = {
      rootId: "root",
      dataModel: {},
      components: {
        root: { component: "Card", children: ["tabs"], footer: ["dialog"] },
        tabs: { component: "Tabs", tabs: [{ id: "tab", children: ["accordion"] }] },
        accordion: { component: "Accordion", items: [{ id: "item", children: ["text"] }] },
        text: { component: "Text", text: "Nested content" },
        dialog: { component: "Dialog", body: ["body"], actions: ["button"] },
        body: { component: "Text", text: "Dialog body" },
        button: { component: "Button", text: "Confirm", action: "confirm" },
      },
    }
    const ids: string[] = []
    walkA2UISurface(surface, (node) => ids.push(node.id))
    expect(ids).toEqual(["root", "tabs", "accordion", "text", "dialog", "body", "button"])
  })

  it("resolves bound values for native mappers without mutating the surface or callback payload", () => {
    const surface: A2UISegmentContent = {
      rootId: "root",
      dataModel: { title: "Choose", selected: "b", choices: [{ label: "Beta", value: "b" }] },
      components: {
        root: {
          component: "Select",
          label: { path: "/title" },
          value: { path: "/selected" },
          options: { path: "/choices" },
          bindingPayload: { path: "/title", action: "open-file" },
        },
      },
    }
    const before = JSON.stringify(surface)
    const visit = jest.fn()
    walkA2UISurface(surface, visit)
    expect(visit.mock.calls[0][0].raw).toMatchObject({
      label: "Choose",
      value: "b",
      options: [{ label: "Beta", value: "b" }],
      bindingPayload: { path: "/title", action: "open-file" },
    })
    expect(JSON.stringify(surface)).toBe(before)
  })

  it("omits hidden subtrees, including bound visibility", () => {
    const ids: string[] = []
    walkA2UISurface(
      {
        rootId: "root",
        dataModel: { show: false },
        components: {
          root: { component: "Column", children: ["hidden", "static", "shown"] },
          hidden: { component: "Column", visible: { path: "/show" }, children: ["secret"] },
          secret: { component: "Text", text: "Hidden" },
          static: { component: "Text", text: "Hidden", visible: false },
          shown: { component: "Text", text: "Visible" },
        },
      },
      (node) => ids.push(node.id)
    )
    expect(ids).toEqual(["root", "shown"])
  })

  it("traverses depth-first from rootId", () => {
    const visits: Array<{ id: string; depth: number }> = []
    walkA2UISurface(SAMPLE_SURFACE, (node, depth) => {
      visits.push({ id: node.id, depth })
    })
    expect(visits.map((v) => v.id)).toEqual(["root", "t1", "card1", "btn1", "btn2"])
    expect(visits.map((v) => v.depth)).toEqual([0, 1, 1, 2, 2])
  })

  it("short-circuits on cycles", () => {
    const surface: A2UISegmentContent = {
      components: {
        a: { id: "a", component: "Column", children: ["b"] },
        b: { id: "b", component: "Column", children: ["a"] },
      },
      dataModel: {},
      rootId: "a",
    }
    const visited: string[] = []
    walkA2UISurface(surface, (n) => visited.push(n.id))
    expect(visited).toEqual(["a", "b"])
  })

  it("recovers children for Dialog body", () => {
    const surface: A2UISegmentContent = {
      components: {
        d: { id: "d", component: "Dialog", title: "x", body: ["t"] },
        t: { id: "t", component: "Text", text: "ok" },
      },
      dataModel: {},
      rootId: "d",
    }
    const ids: string[] = []
    walkA2UISurface(surface, (n: A2UIWalkNode) => ids.push(n.id))
    expect(ids).toEqual(["d", "t"])
  })

  it("treats unknown component as Text with empty children", () => {
    const surface: A2UISegmentContent = {
      components: {
        x: { id: "x", component: "WeirdCustom", payload: { stuff: 1 } },
      },
      dataModel: {},
      rootId: "x",
    }
    let observed: A2UIWalkNode | null = null
    walkA2UISurface(surface, (n) => {
      observed = n
    })
    expect(observed).not.toBeNull()
    expect(observed!.component).toBe("WeirdCustom")
    expect(observed!.childIds).toEqual([])
  })
})

describe("buildActionId / truncateActionId", () => {
  it("buildActionId is deterministic", () => {
    expect(buildActionId("sfc1", "btn1", "confirm")).toBe("a2ui:sfc1:btn1:confirm")
  })

  it("truncateActionId passes short ids through unchanged", async () => {
    const r = await truncateActionId("a2ui:s:b:x", 64)
    expect(r.isHashed).toBe(false)
    expect(r.wireId).toBe("a2ui:s:b:x")
  })

  it("truncateActionId hashes ids longer than maxBytes", async () => {
    const long = `a2ui:${"x".repeat(80)}:btn:confirm`
    const r = await truncateActionId(long, 64)
    expect(r.isHashed).toBe(true)
    expect(r.wireId.startsWith("a2ui:#")).toBe(true)
    // Deterministic: same input yields same hash.
    const r2 = await truncateActionId(long, 64)
    expect(r2.wireId).toBe(r.wireId)
  })
})

describe("callback binding persistence", () => {
  it("cannot resurrect or overwrite an accepted workflow decision during redraw", async () => {
    const input = {
      adapterId: "adp_1",
      actionId: "approve",
      surfaceId: "surface",
      kind: "wf_approve" as const,
      payload: { workflowId: "original" },
    }
    await recordCallbackBinding(input)
    const workflowDispatch = {
      status: "pending" as const,
      decision: "approve" as const,
      acceptedAt: 10,
    }
    await getDb().connectorCallbackBindings.update("adp_1:approve", {
      consumedAt: 10,
      workflowDispatch,
    })
    await recordCallbackBinding({ ...input, payload: { workflowId: "replacement" } })
    expect(await getDb().connectorCallbackBindings.get("adp_1:approve")).toMatchObject({
      consumedAt: 10,
      workflowDispatch,
      payload: { workflowId: "original" },
    })
  })

  it("recordCallbackBinding upserts by [adapterId+actionId]", async () => {
    await recordCallbackBinding({
      adapterId: "adp_1",
      actionId: "a2ui:s1:b1:confirm",
      surfaceId: "s1",
      componentId: "b1",
      conversationKey: "telegram:adp_1:chat",
    })
    const found = await resolveCallbackBinding("adp_1", "a2ui:s1:b1:confirm")
    expect(found).toBeDefined()
    expect(found!.surfaceId).toBe("s1")
    expect(found!.componentId).toBe("b1")
    expect(found!.conversationKey).toBe("telegram:adp_1:chat")
  })

  it("recordCallbackBinding overwrites on re-record (idempotent)", async () => {
    await recordCallbackBinding({
      adapterId: "adp_1",
      actionId: "act_1",
      surfaceId: "s_old",
    })
    await recordCallbackBinding({
      adapterId: "adp_1",
      actionId: "act_1",
      surfaceId: "s_new",
      componentId: "btn",
    })
    const r = await resolveCallbackBinding("adp_1", "act_1")
    expect(r?.surfaceId).toBe("s_new")
    expect(r?.componentId).toBe("btn")
    expect(await getDb().connectorCallbackBindings.count()).toBe(1)
  })

  it("resolveCallbackBinding returns undefined for unknown actionId", async () => {
    expect(await resolveCallbackBinding("adp_1", "missing")).toBeUndefined()
  })

  it("resolveCallbackBinding treats an expired binding as unresolved", async () => {
    // Expiry is enforced at read time, not only by the daily cleanup sweep —
    // a click on a stale card must not resolve until the sweep happens to run.
    await recordCallbackBinding({
      adapterId: "adp_1",
      actionId: "act_expired",
      surfaceId: "s",
      createdAt: Date.now() - 60_000,
      expiresAt: Date.now() - 1,
    })
    expect(await resolveCallbackBinding("adp_1", "act_expired")).toBeUndefined()

    // A binding without expiresAt (pre-TTL legacy row) never expires here.
    await getDb().connectorCallbackBindings.add({
      id: "adp_1:act_legacy",
      adapterId: "adp_1",
      actionId: "act_legacy",
      kind: "callback_query",
      surfaceId: "s_legacy",
      createdAt: Date.now() - 365 * 24 * 60 * 60 * 1000,
    })
    expect((await resolveCallbackBinding("adp_1", "act_legacy"))?.surfaceId).toBe("s_legacy")
  })
})

describe("data widget text alternatives", () => {
  const surface: A2UISegmentContent = {
    rootId: "root",
    dataModel: { rows: [{ name: "**Alice**", total: 0, active: false, private: "hidden-field" }] },
    components: {
      root: { component: "Column", children: ["table", "chart"] },
      table: {
        component: "Table",
        title: "Sales",
        columns: [
          { key: "name", header: "Name" },
          { key: "total", header: "Total" },
          { key: "active", header: "Active" },
        ],
        data: { path: "/rows" },
      },
      chart: {
        component: "Chart",
        chartType: "bar",
        title: "Trend",
        xKey: "name",
        yKeys: ["total"],
        data: { path: "/rows" },
      },
    },
  }

  it("opts into selected static/bound data and preserves legacy default output", () => {
    expect(generatePlainTextMirror(surface)).toBe("[Table]\n[Chart]")
    const body = generatePlainTextMirror(surface, { dataWidgets: true })
    expect(body).toBe(
      "[Table] Sales\n1. Name: **Alice**; Total: 0; Active: false\n[Chart] Trend\n1. name: **Alice**; total: 0"
    )
    expect(body).not.toContain("hidden-field")
    expect(generateMarkdownMirror(surface, { dataWidgets: true })).toContain(
      "Name: \\*\\*Alice\\*\\*"
    )
    expect(generatePlainTextMirror(surface, { dataWidgets: true, resourcesOnly: true })).toBe("")
  })

  it.each(["pie", "donut"])("only includes the first rendered %s series", (chartType) => {
    const input: A2UISegmentContent = {
      rootId: "chart",
      dataModel: {},
      components: {
        chart: {
          component: "Chart",
          chartType,
          xKey: "category",
          yKeys: ["count", "secret"],
          data: [{ category: "A", count: 2, secret: 999 }],
        },
      },
    }
    const body = generatePlainTextMirror(input, { dataWidgets: true })
    expect(body).toContain("category: A; count: 2")
    expect(body).not.toContain("secret")
    expect(body).not.toContain("999")
  })

  it("bounds rows, columns and cell length with explicit omission markers", () => {
    const input: A2UISegmentContent = {
      rootId: "table",
      dataModel: {},
      components: {
        table: {
          component: "Table",
          columns: Array.from({ length: 14 }, (_, i) => ({ key: `c${i}`, header: `C${i}` })),
          data: Array.from({ length: 55 }, () => ({ c0: "A".repeat(300), c13: "omitted-field" })),
        },
      },
    }
    const body = generatePlainTextMirror(input, { dataWidgets: true })
    expect(body).toContain("…")
    expect(body).toMatch(/\+\d+ rows/)
    expect(body).toContain("+2 columns")
    expect(body).not.toContain("omitted-field")
    expect(body).not.toContain("A".repeat(300))
    expect(body).toContain("A".repeat(255) + "…")
    expect(body.length).toBeLessThanOrEqual(12_000)
  })

  it("limits small source-order tables to fifty rows independently of the text budget", () => {
    const input: A2UISegmentContent = {
      rootId: "table",
      dataModel: {},
      components: {
        table: {
          component: "Table",
          columns: [{ key: "id", header: "ID" }],
          data: Array.from({ length: 55 }, (_, i) => ({ id: `record-${i + 1}` })),
        },
      },
    }
    const body = generatePlainTextMirror(input, { dataWidgets: true })
    expect(body).toContain("50. ID: record-50")
    expect(body).not.toContain("record-51")
    expect(body).toContain("[… +5 rows]")
  })

  it("retains all declared scatter series without serializing non-display Chart metadata", () => {
    for (const data of [[], [{ category: "A", first: 0, second: 2, hidden: "unselected" }]]) {
      const input: A2UISegmentContent = {
        rootId: "chart",
        dataModel: {},
        components: {
          chart: {
            component: "Chart",
            chartType: "scatter",
            xKey: "category",
            yKeys: ["first", "second"],
            description: "undisplayed-description",
            emptyMessage: "undisplayed-empty-message",
            data,
          },
        },
      }
      const body = generatePlainTextMirror(input, { dataWidgets: true })
      expect(body).not.toMatch(/undisplayed|unselected/)
      if (data.length) expect(body).toContain("category: A; first: 0; second: 2")
      else expect(body).toContain("[0 rows]")
    }
  })

  it("does not execute custom renderers or serialize object/inherited cells", () => {
    const render = jest.fn(() => "renderer-secret")
    const row = Object.assign(Object.create({ inherited: "prototype-secret" }), {
      name: { nested: "object-secret" },
      private: "selector-secret",
    })
    const input: A2UISegmentContent = {
      rootId: "table",
      dataModel: {},
      components: {
        table: {
          component: "Table",
          columns: [
            { key: "name", header: "Name", render },
            { key: "inherited", header: "Inherited" },
            Object.create({ key: "private", header: "Inherited selector" }),
          ],
          data: [row, null],
        },
      },
    }
    const body = generatePlainTextMirror(input, { dataWidgets: true })
    expect(body).toContain("[Table]")
    expect(body).not.toMatch(/renderer-secret|prototype-secret|object-secret|selector-secret/)
    expect(render).not.toHaveBeenCalled()
  })

  it("caps normalized Unicode cells including the ellipsis and keeps row boundaries literal", () => {
    for (const text of ["a\n".repeat(128), "😀".repeat(300)]) {
      const input: A2UISegmentContent = {
        rootId: "table",
        dataModel: {},
        components: {
          table: {
            component: "Table",
            columns: [{ key: "text", header: "Text" }],
            data: [{ text }],
          },
        },
      }
      const value = generatePlainTextMirror(input, { dataWidgets: true }).split("1. Text: ")[1]
      expect([...value]).toHaveLength(256)
      expect(value.endsWith("…")).toBe(true)
      expect(value).not.toMatch(/[\r\n]/)
    }
  })
})

describe("generateMarkdownMirror", () => {
  it("opts into admitted resources without changing default mirrors or turning action links into navigation", () => {
    const surface: A2UISegmentContent = {
      rootId: "root",
      dataModel: { image: "https://example.org/card.png" },
      components: {
        root: {
          component: "Card",
          title: "Report",
          image: { path: "/image" },
          children: ["link", "action"],
        },
        link: { component: "Link", text: "Read", href: "https://example.org/report(1)" },
        action: {
          component: "Link",
          text: "Run",
          href: "https://example.org/hidden",
          action: "run",
        },
      },
    }
    const resourceUrl = (value: string) => value
    const body = generateMarkdownMirror(surface, { resourceUrl })
    expect(body).toContain("![Report](https://example.org/card.png)")
    expect(body).toContain("[Read](https://example.org/report%281%29)")
    expect(body).not.toContain("https://example.org/hidden")
    expect(generatePlainTextMirror(surface, { resourceUrl, resourcesOnly: true })).toBe(
      "[Report] https://example.org/card.png\nRead (https://example.org/report(1))"
    )
    expect(generateMarkdownMirror(surface)).not.toContain("https://example.org/card.png")
  })
  it("renders semantic headings and paragraphs while preserving literal Unicode and markup", () => {
    const surface: A2UISegmentContent = {
      rootId: "root",
      dataModel: { title: "你好 *世界*", text: "<qqbot-at-everyone />\n# literal heading" },
      components: {
        root: {
          component: "Card",
          title: { path: "/title" },
          children: ["heading", "body", "btn"],
        },
        heading: { component: "Text", text: "开始 [任务]", variant: "heading3" },
        body: { component: "Text", text: { path: "/text" } },
        btn: { component: "Button", text: "开始", action: "private-action" },
      },
    }
    const before = JSON.stringify(surface)
    const markdown = generateMarkdownMirror(surface, { omitButtonIds: new Set(["btn"]) })
    expect(markdown).toBe(
      "## 你好 \\*世界\\*\n\n### 开始 \\[任务\\]\n\n\\<qqbot-at-everyone /\\>\n\\# literal heading"
    )
    expect(markdown).not.toContain("private-action")
    expect(JSON.stringify(surface)).toBe(before)
    expect(generatePlainTextMirror(surface)).toContain("# 你好 *世界*")
    expect(generateMarkdownMirror(surface)).toContain("\\[开始\\]")
    expect(generateMarkdownMirror(surface, { maxHeadingLevel: 2 })).toContain("**开始 \\[任务\\]**")
    expect(generateMarkdownMirror(surface, { maxHeadingLevel: 1 })).toMatch(/^# 你好 /)
  })

  it("retains disabled controls and unsupported input labels without granting links or markup", () => {
    const surface: A2UISegmentContent = {
      rootId: "root",
      dataModel: {},
      components: {
        root: { component: "Column", children: ["disabled", "field", "link"] },
        disabled: { component: "Button", text: "Wait", disabled: true },
        field: { component: "TextField", label: "*Name*" },
        link: { component: "Link", text: "[Admin]", href: "javascript:alert(1)" },
      },
    }
    expect(generateMarkdownMirror(surface)).toBe(
      "\\[Wait\\]\n\n\\[\\*Name\\*: \\_\\_\\_\\_\\_\\_\\_\\_\\_\\_\\]\n\n\\[Admin\\]"
    )
    expect(generateMarkdownMirror(surface)).not.toContain("javascript:")
  })
})

describe("generatePlainTextMirror", () => {
  it.each([
    [{ component: "Link", href: "https://example.com" }, "https://example.com"],
    [{ component: "Link" }, ""],
    [{ component: "Image", alt: "Diagram" }, "[Diagram]"],
    [{ component: "Image" }, "[image]"],
    [{ component: "Divider" }, "---"],
    [{ component: "Checkbox", label: "Agree" }, "[ ] Agree"],
    [{ component: "Checkbox" }, "[ ] checkbox"],
    [{ component: "Text", text: 42 }, "42"],
    [{ component: "Text", text: false }, "false"],
    [{ component: "Text" }, ""],
    [{ component: "Button", action: "run" }, "[run]"],
    [{ component: "Button" }, ""],
    [{ component: "Alert" }, ""],
    [{ component: "Alert", title: "Warning" }, "[!] Warning"],
    [{ component: "Card" }, ""],
    [{ component: "TextField" }, "[input: __________]"],
    [{ component: "Select" }, "select: "],
    [{ component: "Select", options: [{ value: "one" }, {}] }, "select: one"],
  ])("keeps fallback display content for %j", (component, expected) => {
    expect(
      generatePlainTextMirror({ rootId: "root", components: { root: component }, dataModel: {} })
    ).toBe(expected)
  })

  it("preserves bound text, card descriptions and canonical alert messages on fallback channels", () => {
    expect(
      generatePlainTextMirror({
        rootId: "root",
        dataModel: { title: "Report", status: "Ready", message: "Backup complete" },
        components: {
          root: {
            component: "Card",
            title: { path: "/title" },
            description: "Summary",
            children: ["text", "alert"],
          },
          text: { component: "Text", text: { path: "/status" } },
          alert: { component: "Alert", message: { path: "/message" } },
        },
      })
    ).toBe("# Report\nSummary\nReady\n[!] Backup complete")
  })

  it("renders a bullet-list projection of common components", () => {
    const out = generatePlainTextMirror(SAMPLE_SURFACE)
    expect(out).toContain("Hello")
    expect(out).toContain("# Choices")
    expect(out).toContain("[Yes]")
    expect(out).toContain("[No]")
  })

  it("emits placeholders for unknown components so the user sees something", () => {
    const surface: A2UISegmentContent = {
      components: {
        root: { id: "root", component: "Chart", chartType: "bar" },
      },
      dataModel: {},
      rootId: "root",
    }
    const out = generatePlainTextMirror(surface)
    expect(out).toBe("[Chart]")
  })

  it("renders alerts with title + body", () => {
    const surface: A2UISegmentContent = {
      components: {
        root: { id: "root", component: "Alert", title: "Heads up", text: "Backup failed" },
      },
      dataModel: {},
      rootId: "root",
    }
    expect(generatePlainTextMirror(surface)).toBe("[!] Heads up: Backup failed")
  })

  it("emits an input placeholder for TextField / TextArea", () => {
    const surface: A2UISegmentContent = {
      components: {
        root: { id: "root", component: "Column", children: ["t", "a"] },
        t: { id: "t", component: "TextField", value: "", label: "Name" },
        a: { id: "a", component: "TextArea", value: "", placeholder: "Comments" },
      },
      dataModel: {},
      rootId: "root",
    }
    const out = generatePlainTextMirror(surface)
    expect(out).toContain("[Name: __________]")
    expect(out).toContain("[Comments: __________]")
  })

  it("emits select options separated by slash", () => {
    const surface: A2UISegmentContent = {
      components: {
        root: {
          id: "root",
          component: "Select",
          value: "",
          label: "Pick",
          options: [
            { value: "a", label: "Alpha" },
            { value: "b", label: "Beta" },
          ],
        },
      },
      dataModel: {},
      rootId: "root",
    }
    expect(generatePlainTextMirror(surface)).toBe("Pick: Alpha / Beta")
  })
})

describe("bindingHintFields", () => {
  it("returns {} without hints and forwards well-formed kind / payload hints", () => {
    expect(bindingHintFields(undefined)).toEqual({})
    expect(bindingHintFields({ component: "Button" })).toEqual({})
    expect(bindingHintFields({ bindingKind: "issue_action" })).toEqual({ kind: "issue_action" })
    expect(
      bindingHintFields({
        bindingKind: "issue_action",
        bindingPayload: { action: "run", issueId: "i" },
      })
    ).toEqual({ kind: "issue_action", payload: { action: "run", issueId: "i" } })
    // Non-string kinds and non-object payloads are ignored, not forwarded.
    expect(bindingHintFields({ bindingKind: 3, bindingPayload: [1] })).toEqual({})
    expect(bindingHintFields({ bindingPayload: "nope" })).toEqual({})
  })
})

describe("resolveButtonWireAction", () => {
  it.each([
    "tapa:",
    "tapd:",
    "taps:",
    "tapr:",
    "plna:",
    "plnr:",
    "mgs:",
    "mga:",
    "mgd:",
    "wfapp:",
    "wfcan:",
    "wffanoutapp:",
    "wffanoutcan:",
    "skill_invoke:",
  ])("preserves %s without a second binding", (prefix) => {
    expect(
      resolveButtonWireAction("surface", {
        id: "button",
        component: "Button",
        childIds: [],
        raw: { action: "approve", value: `${prefix}request` },
      })
    ).toEqual({ actionId: `${prefix}request`, recordBinding: false })
  })

  it.each([undefined, null, 42, {}, "ordinary", "unknown:request"])(
    "keeps generic actions for %p",
    (value) => {
      expect(
        resolveButtonWireAction("surface", {
          id: "button",
          component: "Button",
          childIds: [],
          raw: { action: "go", value },
        })
      ).toEqual({ actionId: "a2ui:surface:button:go", recordBinding: true })
    }
  )

  it("uses the node id as the default verb and never treats select values as button bindings", () => {
    expect(
      resolveButtonWireAction("surface", {
        id: "select",
        component: "Select",
        childIds: [],
        raw: { value: "tapa:request" },
      })
    ).toEqual({ actionId: "a2ui:surface:select:select", recordBinding: true })
  })

  it("resolves compact author-owned IDs without duplicating rows and enforces adapter scope and expiry", async () => {
    const actionId = `skill_invoke:${"long-skill".repeat(20)}:request`
    await recordCallbackBinding({
      adapterId: "adapter",
      actionId,
      surfaceId: "surface",
      kind: "skill_invoke",
    })
    const { wireId } = await truncateActionId(actionId)
    expect(new TextEncoder().encode(wireId).length).toBeLessThanOrEqual(64)
    expect(await resolveCallbackBinding("adapter", wireId)).toMatchObject({
      actionId,
      kind: "skill_invoke",
    })
    expect(await resolveCallbackBinding("other", wireId)).toBeUndefined()
    expect(await getDb().connectorCallbackBindings.count()).toBe(1)
    await getDb().connectorCallbackBindings.update(`adapter:${actionId}`, {
      expiresAt: Date.now() - 1,
    })
    expect(await resolveCallbackBinding("adapter", wireId)).toBeUndefined()
  })
})
