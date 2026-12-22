/** @jest-environment jsdom */
import { render, screen } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}(${Object.values(values).join(",")})` : key,
  useFormatter: () => ({ dateTime: (date: Date) => `date(${date.getTime()})` }),
}))

import type { ServerAnswer } from "@/hooks/collab/use-server-answer"
import { CollabError, type CollabMemberResources } from "@/lib/collab/client"
import { impactPending, StandingImpact } from "./standing-impact"

const service = (serviceId: string, state: "active" | "paused_owner_departed") => ({
  serviceId,
  entryKind: "im_bot" as const,
  workspaceId: "w",
  workspaceName: "W",
  responsibleUserId: "u",
  responsibleName: "U",
  budgetCentsMonthly: 1,
  state,
  revision: 1,
})
const held: CollabMemberResources = {
  storageActive: true,
  sealedStorage: [{ userId: "u", displayName: "U", sealedAt: 1, keptUntil: 9 }],
  activeRuns: 2,
  runGrants: 1,
  services: [service("bot", "active"), service("cron", "paused_owner_departed")],
}
const answer = (over: Partial<ServerAnswer<CollabMemberResources>>) => ({
  value: null,
  readAt: null,
  error: null,
  reload: jest.fn(),
  ...over,
})
const lines = () => screen.getAllByRole("listitem").map((line) => line.textContent)

it("says what pausing ends, and only that", () => {
  render(<StandingImpact answer={answer({ value: held })} />)
  expect(lines()).toEqual([
    "impact.runs(2)",
    "impact.storage",
    "impact.grants(1)",
    "impact.services(1,bot)",
  ])
})

it("says what restoring does not bring back", () => {
  render(<StandingImpact restoring answer={answer({ value: held })} />)
  expect(lines()).toEqual([
    "impact.stillSealed(date(9))",
    "impact.stillPaused(2,bot, cron)",
    "impact.grantAgain",
  ])
})

it("tells nothing affected from not knowing, and leaves an older server unmentioned", () => {
  const nothing = {
    storageActive: false,
    sealedStorage: [],
    activeRuns: 0,
    runGrants: 0,
    services: [],
  }
  const { rerender, container } = render(<StandingImpact answer={answer({ value: nothing })} />)
  expect(screen.getByText("impact.none")).toBeInTheDocument()
  rerender(<StandingImpact answer={answer({})} />)
  expect(screen.getByText("impact.loading")).toBeInTheDocument()
  expect(impactPending(answer({}))).toBe(true)
  const failed = answer({ error: new CollabError(500, "down") })
  rerender(<StandingImpact answer={failed} />)
  expect(screen.getByRole("alert")).toHaveTextContent("impact.failed(errors.server(down))")
  // A failed check does not stand in the way of taking access away.
  expect(impactPending(failed)).toBe(false)
  rerender(<StandingImpact answer={answer({ error: new CollabError(404, "no") })} />)
  expect(container).toBeEmptyDOMElement()
})
