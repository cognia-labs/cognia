import en from "@/i18n/messages/en/workflows/library.json"
import { createDifyReport, DIFY_BLOCKERS, DIFY_WARNINGS } from "./dify-issues"

it("has the same English text in the UI and in errors", () => {
  const texts = Object.fromEntries(
    Object.entries({ ...DIFY_BLOCKERS, ...DIFY_WARNINGS }).map(([reason, { text }]) => [
      reason,
      text,
    ])
  )
  expect(en.difyImport.issues).toEqual(texts)
})

it("fills in the values and counts a problem once per place", () => {
  const report = createDifyReport()
  report.block("nodeUnsupported", "nodes[0]", { type: "code" })
  report.block("nodeUnsupported", "nodes[0]", { type: "code" })
  report.block("nodeUnsupported", "nodes[1]", { type: "code" })
  report.warn("memory", "nodes[0]")
  expect(report.blockers.map(({ path }) => path)).toEqual(["nodes[0]", "nodes[1]"])
  expect(report.blockers[0]).toEqual({
    code: "unsupported_node",
    reason: "nodeUnsupported",
    path: "nodes[0]",
    message: "Dify node type code has no counterpart in Cognia",
    values: { type: "code" },
  })
  expect(report.warnings).toEqual([
    expect.objectContaining({ code: "feature_not_ported", reason: "memory" }),
  ])
})
