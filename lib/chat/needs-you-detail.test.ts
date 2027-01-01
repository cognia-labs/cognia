import { approvalDetail, oneLineDetail } from "./needs-you-detail"

const approval = (over: Record<string, unknown>) => ({ toolName: "Bash", input: {}, ...over })

describe("approvalDetail", () => {
  it("prefers the agent's own title", () => {
    expect(approvalDetail([approval({ title: "Push to main" })])).toBe("Push to main")
  })

  it("names the tool and its target when there is no title", () => {
    expect(approvalDetail([approval({ input: { command: "pnpm test" } })])).toBe("Bash: pnpm test")
  })

  it("skips an interrupted approval: it was already denied", () => {
    expect(
      approvalDetail([
        approval({ title: "gone", status: "interrupted" }),
        approval({ title: "waiting" }),
      ])
    ).toBe("waiting")
    expect(approvalDetail([approval({ title: "gone", status: "interrupted" })])).toBe("")
    expect(approvalDetail(undefined)).toBe("")
  })
})

describe("oneLineDetail", () => {
  it("joins a wrapped message into one line and cuts a long one", () => {
    expect(oneLineDetail("first\n  second\t third")).toBe("first second third")
    const cut = oneLineDetail("x".repeat(400))
    expect(cut).toHaveLength(160)
    expect(cut.endsWith("…")).toBe(true)
    expect(oneLineDetail(null)).toBe("")
  })
})
