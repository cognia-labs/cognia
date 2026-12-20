/**
 * @jest-environment jsdom
 */

import { render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import { GlanceProvider, type GlanceContextValue } from "@/components/glance/glance-context"
import { DEFAULT_GLANCE_PANEL_SETTINGS } from "@/lib/glance/presets"
import type { GlanceRequestBody } from "@/lib/glance/requests"
import {
  GLANCE_SNAPSHOT_VERSION,
  type GlanceSnapshotV1,
  type GlanceStartSlice,
} from "@/lib/glance/snapshot"
import type { GlanceModuleSize } from "@cognia/plugin-contract/types/glance/layout"

import { GlanceStartModule } from "./glance-start-module"

const NOW = 1_900_000_000_000

const FRESH: GlanceStartSlice = {
  updatedAt: NOW,
  steps: [
    { id: "folder", done: true },
    { id: "group-chat", done: false, create: false },
    { id: "schedule", done: false },
  ],
}

const ALL_DONE: GlanceStartSlice = {
  updatedAt: NOW,
  steps: [
    { id: "folder", done: true },
    { id: "group-chat", done: true, create: false },
    { id: "schedule", done: true },
  ],
}

function snapshotWith(start: GlanceStartSlice | null | undefined): GlanceSnapshotV1 {
  return {
    version: GLANCE_SNAPSHOT_VERSION,
    epoch: 0,
    revision: 0,
    generatedAt: NOW,
    config: DEFAULT_GLANCE_PANEL_SETTINGS,
    workspace: null,
    when: {} as GlanceSnapshotV1["when"],
    actions: [],
    fleet: null,
    usage: null,
    quota: null,
    agenda: null,
    activity: null,
    recents: null,
    pet: null,
    ...(start === undefined ? {} : { start }),
  }
}

function setup(
  start: GlanceStartSlice | null | undefined,
  size: GlanceModuleSize = "standard",
  {
    sendResult = null,
    platform = "desktop",
  }: { sendResult?: string | null; platform?: "desktop" | "mobile" } = {}
) {
  const route = jest.fn<void, [GlanceRequestBody]>()
  const send = jest.fn(async (_body: GlanceRequestBody) => sendResult)
  const value: GlanceContextValue = {
    snapshot: snapshotWith(start),
    platform,
    width: "standard",
    now: NOW,
    send,
    route,
  }
  render(
    <GlanceProvider value={value}>
      <GlanceStartModule size={size} />
    </GlanceProvider>
  )
  return { route, send, user: userEvent.setup() }
}

describe("GlanceStartModule", () => {
  it.each([null, undefined])("says it is checking while the slice is %s", (start) => {
    setup(start)
    const section = screen.getByRole("region", { name: "Get started" })
    expect(section).toHaveAttribute("data-glance-module", "start")
    expect(within(section).getByText("Checking your first steps…")).toBeInTheDocument()
  })

  describe("standard", () => {
    it("lists the steps with the progress, a done step struck through and inert", () => {
      setup(FRESH)
      const section = screen.getByRole("region", { name: "Get started" })
      expect(within(section).getByText("1 of 3 done")).toBeInTheDocument()
      const steps = within(section).getByTestId("glance-start-steps")
      const items = within(steps).getAllByRole("listitem")
      expect(items.map((item) => item.getAttribute("data-glance-start-step"))).toEqual([
        "folder",
        "group-chat",
        "schedule",
      ])
      const folder = items[0]
      expect(folder).toHaveAttribute("data-done", "true")
      expect(within(folder).getByText("Open a project folder")).toHaveClass("line-through")
      expect(within(folder).getByText("Done")).toHaveClass("sr-only")
      expect(within(folder).queryByRole("button")).not.toBeInTheDocument()
    })

    it("takes a step through its own request", async () => {
      const { route, user } = setup(FRESH)
      await user.click(
        screen.getByRole("button", {
          name: "Talk in a group chat: Open group chat",
        })
      )
      expect(route).toHaveBeenCalledWith({ kind: "start-step", step: "group-chat" })
      await user.click(screen.getByRole("button", { name: "Create a scheduled task: New task" }))
      expect(route).toHaveBeenLastCalledWith({ kind: "start-step", step: "schedule" })
    })

    it("offers to create a group chat when there is none", () => {
      setup({
        updatedAt: NOW,
        steps: [{ id: "group-chat", done: false, create: true }],
      })
      expect(
        screen.getByRole("button", {
          name: "Talk in a group chat: Create group chat",
        })
      ).toBeInTheDocument()
    })

    it("hides itself from this surface's layout", async () => {
      const { send, route, user } = setup(FRESH)
      await user.click(screen.getByRole("button", { name: "Hide Get started" }))
      expect(send).toHaveBeenCalledWith({ kind: "hide-module", id: "start" })
      expect(route).not.toHaveBeenCalled()
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    })

    it("says so when hiding fails", async () => {
      const { user } = setup(FRESH, "standard", { sendResult: "errors.requestFailed" })
      await user.click(screen.getByRole("button", { name: "Hide Get started" }))
      expect(await screen.findByRole("alert")).toHaveTextContent("Cognia couldn't do that.")
    })

    it("shows a quiet all-set line, still hideable, once every step is done", async () => {
      const { send, user } = setup(ALL_DONE)
      expect(screen.getByText("All set: every first step is done.")).toBeInTheDocument()
      expect(screen.queryByTestId("glance-start-steps")).not.toBeInTheDocument()
      expect(screen.queryByText(/of 3 done/)).not.toBeInTheDocument()
      await user.click(screen.getByRole("button", { name: "Hide Get started" }))
      expect(send).toHaveBeenCalledWith({ kind: "hide-module", id: "start" })
    })
  })

  describe("compact", () => {
    it("is one line with the progress and the next step, which a click takes", async () => {
      const { route, user } = setup(FRESH, "compact")
      const row = screen.getByRole("button", { name: "Open group chat" })
      expect(row).toHaveTextContent("1 of 3 done")
      expect(row).toHaveTextContent("Talk in a group chat")
      await user.click(row)
      expect(route).toHaveBeenCalledWith({ kind: "start-step", step: "group-chat" })
      expect(screen.queryByRole("button", { name: "Hide Get started" })).not.toBeInTheDocument()
    })

    it("shows an all-set line with Hide once every step is done", async () => {
      const { send, user } = setup(ALL_DONE, "compact")
      expect(screen.getByText("All set: every first step is done.")).toBeInTheDocument()
      await user.click(screen.getByRole("button", { name: "Hide Get started" }))
      expect(send).toHaveBeenCalledWith({ kind: "hide-module", id: "start" })
    })

    it("reports hide failure inside the compact section when all steps are done", async () => {
      const { user } = setup(ALL_DONE, "compact", { sendResult: "errors.requestFailed" })
      await user.click(screen.getByRole("button", { name: "Hide Get started" }))
      const alert = await screen.findByRole("alert")
      expect(alert).toHaveTextContent("Cognia couldn't do that.")
      expect(screen.getByRole("region", { name: "Get started" })).toContainElement(alert)
    })
  })

  describe("expanded", () => {
    it("adds what each step is for, and only the steps left are buttons", async () => {
      const { route, user } = setup(FRESH, "expanded")
      const steps = screen.getByTestId("glance-start-steps")
      // As many columns as fit, and no empty ones: two steps fill the row with two.
      expect(steps).toHaveClass("grid-cols-[repeat(auto-fit,minmax(12rem,1fr))]")
      expect(within(steps).getByText("Agents read and change the files in it.")).toBeInTheDocument()
      expect(
        within(steps).getByText("A prompt that runs on a schedule, like a morning digest.")
      ).toBeInTheDocument()
      const items = within(steps).getAllByRole("listitem")
      expect(within(items[0]).queryByRole("button")).not.toBeInTheDocument()
      expect(within(items[0]).queryByText("Open folder")).not.toBeInTheDocument()
      const schedule = within(items[2]).getByRole("button")
      expect(schedule).toHaveTextContent("New task")
      await user.click(schedule)
      expect(route).toHaveBeenCalledWith({ kind: "start-step", step: "schedule" })
    })

    it("stands the steps on the card, unframed: only hover or focus paints a step", () => {
      setup(FRESH, "expanded")
      const tile = within(screen.getByTestId("glance-start-steps")).getAllByRole("button")[0]
      expect(tile.className).not.toMatch(/(^|\s)ring-1(\s|$)/)
      expect(tile).toHaveClass("hover:bg-accent", "focus-visible:bg-accent")
    })

    it("uses the phone's larger type on a phone", () => {
      setup(FRESH, "expanded", { platform: "mobile" })
      const tile = within(screen.getByTestId("glance-start-steps")).getAllByRole("button")[0]
      expect(tile).toHaveClass("text-[14px]")
    })
  })
})
