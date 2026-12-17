import { buildLarkClosedApprovalSegment } from "./approval-card"

it.each([
  "approved",
  "denied",
  "expired",
  "processed",
  "failed",
  "answered",
  "skipped",
  "cancelled",
] as const)("removes every action and renders a compact headerless receipt for %s", (state) => {
  const segment = buildLarkClosedApprovalSegment(state)
  const payload = (segment as { card: { payload: Record<string, unknown> } }).card.payload
  expect(JSON.stringify(segment)).not.toContain('"button"')
  expect(payload.schema).toBe("2.0")
  expect(payload.header).toBeUndefined()
  expect((payload.config as { width_mode?: string }).width_mode).toBe("compact")
})

it("renders each closed state with its own semantic icon and colour", () => {
  const leadMarkdown = (state: Parameters<typeof buildLarkClosedApprovalSegment>[0]) => {
    const payload = (
      buildLarkClosedApprovalSegment(state) as {
        card: {
          payload: {
            body: {
              elements: Array<{ columns: Array<{ elements: Array<Record<string, unknown>> }> }>
            }
          }
        }
      }
    ).card.payload
    return payload.body.elements[0]!.columns[0]!.elements[0]!
  }
  expect(leadMarkdown("answered")).toMatchObject({
    content: "**已回答**",
    icon: { token: "succeed_filled", color: "green" },
  })
  expect(leadMarkdown("skipped")).toMatchObject({
    content: "**已跳过**",
    icon: { token: "done_outlined", color: "grey" },
  })
  expect(leadMarkdown("failed")).toMatchObject({
    content: "**处理失败**",
    icon: { token: "error_filled", color: "red" },
  })
  expect(leadMarkdown("cancelled")).toMatchObject({
    content: "**已停止**",
    icon: { token: "stop_outlined", color: "grey" },
  })
})

it("keeps the detail's markdown but disarms a mention in it", () => {
  const text = JSON.stringify(buildLarkClosedApprovalSegment("answered", "**Q** <at id=all></at>"))
  expect(text).toContain("**Q**")
  expect(text).not.toMatch(/<at\b/)
})

it("keeps multi-line details as a notation block and skips blank detail", () => {
  const withDetail = JSON.stringify(
    buildLarkClosedApprovalSegment("answered", "**Q**\n> Selected: A")
  )
  expect(withDetail).toContain("Selected: A")
  const blank = JSON.stringify(buildLarkClosedApprovalSegment("answered", "   "))
  expect(blank).not.toContain("> ")
})

it("inlines short subject names and renders actor + local_datetime metadata on the right", () => {
  const seg = buildLarkClosedApprovalSegment("approved", "shell_exec", {
    actorName: "林夕",
    closedAtMs: 1733707800000,
  })
  const text = JSON.stringify(seg)
  expect(text).toContain("**已批准** `shell_exec`")
  expect(text).toContain("林夕")
  expect(text).toContain("local_datetime millisecond='1733707800000'")
})

it("never inlines carriage returns or raw angle-bracket tags into the headline or summary", () => {
  const seg = buildLarkClosedApprovalSegment("denied", "line1\rline2 <at id=all")
  const text = JSON.stringify(seg)
  expect(text).not.toMatch(/<at\b/)
  expect(
    (seg as { card: { payload: { config: { summary: { content: string } } } } }).card.payload.config
      .summary.content
  ).toBe("已拒绝")
})
