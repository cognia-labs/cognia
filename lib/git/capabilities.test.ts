jest.mock("@/lib/runtime/operation-availability", () => ({
  resolveUserActionAvailability: jest.fn(),
}))

import { getCommandDescriptor } from "@/lib/tauri/command-descriptors"
import {
  resolveUserActionAvailability,
  type OperationAvailability,
  type RuntimeSnapshot,
} from "@/lib/runtime/operation-availability"
import {
  isSourceControlTool,
  SOURCE_CONTROL_FEATURES,
  SOURCE_CONTROL_TOOLS,
  sourceControlCapabilities,
  type SourceControlSurface,
} from "./capabilities"

const snapshot = { target: { kind: "companion" } } as unknown as RuntimeSnapshot
const GRANT: OperationAvailability = {
  state: "requires-grant",
  reason: "missing-grant",
  requiredGrant: "git.write",
}
const MISSING: OperationAvailability = { state: "unsupported", reason: "operation-unavailable" }
const OFFLINE: OperationAvailability = { state: "offline", reason: "connection-offline" }

/** What the page can do where these commands are refused and no other is. */
function capabilities(
  surface: SourceControlSurface,
  refused: Record<string, OperationAvailability> = {}
) {
  ;(resolveUserActionAvailability as jest.Mock).mockImplementation(
    (_snapshot, command: string) => refused[command] ?? { state: "available", reason: "local-host" }
  )
  return new Map(sourceControlCapabilities(snapshot, surface).map((entry) => [entry.id, entry]))
}

const WIDE: SourceControlSurface = { layout: "wide", place: "host" }
const PHONE: SourceControlSurface = { layout: "compact", place: "host" }

describe("sourceControlCapabilities", () => {
  it("asks only for commands that exist", () => {
    const named = SOURCE_CONTROL_FEATURES.flatMap((feature) => [
      ...("read" in feature ? feature.read : []),
      ...("write" in feature ? feature.write : []),
    ])
    expect(named.filter((command) => !getCommandDescriptor(command))).toEqual([])
  })

  it("does everything on a wide screen whose Host allows it", () => {
    expect([...capabilities(WIDE).values()].filter((entry) => entry.state !== "works")).toEqual([])
  })

  it("leaves exactly the tools without a narrow layout to the computer", () => {
    const left = [...capabilities(PHONE).values()].filter((entry) => entry.state !== "works")
    expect(left.every((entry) => entry.state === "computer")).toBe(true)
    expect(left.map((entry) => "tool" in entry && entry.tool).sort()).toEqual(
      [...SOURCE_CONTROL_TOOLS].sort()
    )
  })

  it("tells what can be looked at from what cannot be used at all", () => {
    const found = capabilities(WIDE, { git_stash_push: GRANT, git_commit: GRANT })
    expect(found.get("stash")).toEqual({ id: "stash", state: "viewOnly", why: GRANT })
    expect(found.get("commit")).toEqual({ id: "commit", state: "blocked", why: GRANT })
  })

  it("names what keeps it from being read before what keeps it from being used", () => {
    const found = capabilities(WIDE, { git_stash_list: OFFLINE, git_stash_push: GRANT })
    expect(found.get("stash")).toEqual({ id: "stash", state: "blocked", why: OFFLINE })
  })

  it("sends a phone without the permission to the computer, and not to a Host that lacks the tool", () => {
    const found = capabilities(PHONE, { git_create_tag: GRANT, git_blame: MISSING })
    expect(found.get("tags")).toEqual({ id: "tags", state: "computer", tool: "tags" })
    expect(found.get("blame")).toEqual({ id: "blame", state: "blocked", why: MISSING })
  })

  it("reads a folder on an SSH host and leaves the rest to a terminal there", () => {
    const found = [...capabilities({ layout: "wide", place: "ssh" }).values()]
    expect(found.filter((entry) => entry.state === "works").map((entry) => entry.id)).toEqual([
      "changes",
      "agentChanges",
    ])
    expect(found.every((entry) => ["works", "terminal"].includes(entry.state))).toBe(true)
    // No Git command of a Host reaches it, so none is asked about.
    expect(resolveUserActionAvailability).not.toHaveBeenCalled()
  })
})

beforeEach(() => (resolveUserActionAvailability as jest.Mock).mockClear())

it("knows a tool from any other word in a link", () => {
  expect(isSourceControlTool("tags")).toBe(true)
  expect(isSourceControlTool("commit")).toBe(false)
  expect(isSourceControlTool(null)).toBe(false)
})
