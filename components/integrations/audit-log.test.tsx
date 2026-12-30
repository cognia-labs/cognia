import { render, screen, within } from "@testing-library/react"
import type { IntegrationAuditEntry } from "@cognia/plugin-contract/types/plugin/plugin-integration"
import { accountRow } from "@/lib/integrations/github-test-support"
import { AuditLog } from "./audit-log"
import type { IntegrationEntry } from "./integration-labels"

const entries = [
  {
    pluginId: "github-delivery",
    definition: {
      id: "github",
      eventTypes: [],
      actions: [{ id: "mergePr", label: "mergePr", operationId: "github.mergePr" }],
    },
  },
] as unknown as IntegrationEntry[]
let id = 0
const record = (kind: string, patch: Partial<IntegrationAuditEntry> = {}) =>
  ({
    id: `r${++id}`,
    pluginId: "github-delivery",
    integrationId: "github",
    accountId: "octo",
    kind,
    outcome: "succeeded",
    createdAt: new Date().toISOString(),
    ...patch,
  }) as IntegrationAuditEntry
const show = (...audit: IntegrationAuditEntry[]) =>
  render(<AuditLog audit={audit} accounts={[accountRow("octo")]} entries={entries} />)
const lines = () => screen.getAllByRole("listitem").map((line) => line.children[1].textContent)

it("says what happened in words, and through which account", () => {
  show(
    record("github.token.refused", { outcome: "failed" }),
    record("event.issues.opened"),
    record("action.mergePr"),
    record("action.mergePr.fenced", { outcome: "denied" }),
    record("something.new", { accountId: undefined })
  )
  expect(lines()).toEqual([
    "GitHub refused a token · octo",
    "Event received: Issue opened · octo",
    "Merge pull request · octo",
    "Action denied: Merge pull request · octo",
    "something.new",
  ])
  expect(screen.getByText("Failed")).toHaveClass("text-destructive")
  expect(screen.getByText("Denied")).toHaveClass("text-destructive")
})

it("does not show an event nobody took as a success", () => {
  show(record("event.issues.opened", { outcome: "skipped" }))
  expect(screen.getByText("Skipped")).toBeInTheDocument()
  expect(screen.queryByText("Succeeded")).not.toBeInTheDocument()
})

it("keeps the days apart", () => {
  const ago = (days: number) => {
    const at = new Date()
    at.setDate(at.getDate() - days)
    return { createdAt: at.toISOString() }
  }
  show(record("a.today"), record("a.yesterday", ago(1)), record("a.earlier", ago(9)))
  expect(screen.getAllByRole("region")).toHaveLength(3)
  expect(within(screen.getByRole("region", { name: "Today" })).getByText(/a\.today/)).toBeVisible()
  expect(
    within(screen.getByRole("region", { name: "Yesterday" })).getByText(/a\.yesterday/)
  ).toBeVisible()
})

it("says what will be recorded while there is nothing", () => {
  show()
  expect(screen.getByText(/^Nothing yet/)).toBeInTheDocument()
})
