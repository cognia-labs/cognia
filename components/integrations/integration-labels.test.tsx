import { act, renderHook } from "@testing-library/react"
import { __resetIntegrationRegistryForTesting } from "@/lib/integrations/registry"
import { installGithubPlugin } from "@/lib/integrations/github-test-support"
import {
  integrationEntryOf,
  useIntegrationEntries,
  useIntegrationLabels,
  type IntegrationEntry,
} from "./integration-labels"

const entry = (pluginId: string) =>
  ({
    pluginId,
    definition: {
      id: "tracker",
      label: "Tracker",
      description: "Tickets and boards.",
      eventTypes: [{ id: "issues.opened", label: "Ticket opened" }],
      inboxProjections: [{ id: "issue-thread", label: "Ticket" }],
      actions: [],
    },
  }) as unknown as IntegrationEntry

const labels = () => renderHook(() => useIntegrationLabels()).result.current

it("translates what the bundled GitHub integration declares", () => {
  const github = entry("github-delivery")
  expect(labels().service(github)).toMatch(/issues, pull requests/)
  expect(labels().event(github, "issues.opened")).toBe("Issue opened")
  expect(labels().inboxView(github, "issue-thread")).toBe("Issue thread")
  expect(labels().action({ label: "createIssue", operationId: "github.createIssue" }, "x")).toBe(
    "Create issue"
  )
})

it("keeps the words of any other plugin, and the id of what nobody declares", () => {
  const other = entry("tracker-plugin")
  expect(labels().service(other)).toBe("Tickets and boards.")
  expect(labels().event(other, "issues.opened")).toBe("Ticket opened")
  expect(labels().event(undefined, "board.moved")).toBe("board.moved")
  expect(labels().inboxView(other, "issue-thread")).toBe("Ticket")
  expect(labels().action({ label: "Move ticket" }, "move")).toBe("Move ticket")
  expect(labels().action(undefined, "move")).toBe("move")
})

it("follows plugins that start and stop", () => {
  const { result } = renderHook(() => useIntegrationEntries())
  expect(result.current).toEqual([])
  act(() => installGithubPlugin())
  const row = { pluginId: "github-delivery", integrationId: "github" }
  expect(integrationEntryOf(result.current, row)?.definition.label).toBe("GitHub")
  expect(integrationEntryOf(result.current, { ...row, pluginId: "copy" })).toBeUndefined()
  act(() => __resetIntegrationRegistryForTesting())
  expect(result.current).toEqual([])
})
