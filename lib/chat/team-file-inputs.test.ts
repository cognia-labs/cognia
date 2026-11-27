import type { SendOptions } from "@cognia/agent-config-types"
import type { TeamFileRunInputsPort } from "@/types/modules/ports/team-file-run-inputs"
import type { TeamFileRunInput } from "@/types/team-files"

import enChat from "@/i18n/messages/en/chat.json"
import zhChat from "@/i18n/messages/zh-CN/chat.json"

import {
  formatTeamFileInputsSection,
  TEAM_FILE_INPUTS_MESSAGE_KEYS,
  teamFileInputsMessage,
  parseTeamFileInputs,
  placeTeamFileInputs,
  prepareTeamFileInputs,
  TEAM_FILE_INPUTS_MAX,
  TEAM_INPUTS_IGNORE_FILE,
  TeamFileInputsError,
  teamFileInputsErrorCode,
  teamFileInputsErrorPath,
  teamFileInputsOf,
  teamFileInputsOfMetadata,
  withTeamFileInputs,
} from "./team-file-inputs"

const input = (overrides: Partial<TeamFileRunInput> = {}): TeamFileRunInput => ({
  workspaceId: "ws_1",
  workspaceName: "Design",
  entryId: "tfe_1",
  versionId: "tfv_1",
  path: "data/input.csv",
  byteLength: 2048,
  sha256: "a".repeat(64),
  mediaType: "text/csv",
  ...overrides,
})

describe("parseTeamFileInputs", () => {
  it("reads absent as none and keeps the first of the same file", () => {
    expect(parseTeamFileInputs(undefined)).toEqual([])
    expect(parseTeamFileInputs(null)).toEqual([])
    const first = input()
    expect(parseTeamFileInputs([first, input({ versionId: "tfv_2" })])).toEqual([first])
  })

  it("refuses a malformed list rather than dropping entries", () => {
    expect(() => parseTeamFileInputs("x")).toThrow(TeamFileInputsError)
    for (const bad of [
      { path: "../escape" },
      { path: "/abs" },
      { path: "a//b" },
      { path: "a\\b" },
      { sha256: "XYZ" },
      { byteLength: -1 },
      { byteLength: 1.5 },
      { versionId: "" },
    ]) {
      let code: string | undefined
      try {
        parseTeamFileInputs([input(bad as Partial<TeamFileRunInput>)])
      } catch (error) {
        code = teamFileInputsErrorCode(error)
      }
      expect(code).toBe("invalid")
    }
  })

  it("refuses more files than a turn takes", () => {
    const many = Array.from({ length: TEAM_FILE_INPUTS_MAX + 1 }, (_, index) =>
      input({ path: `f${index}.txt` })
    )
    expect(() => parseTeamFileInputs(many)).toThrow(/at most/)
    expect(parseTeamFileInputs(many.slice(0, TEAM_FILE_INPUTS_MAX))).toHaveLength(
      TEAM_FILE_INPUTS_MAX
    )
  })

  it("defaults an empty media type", () => {
    expect(parseTeamFileInputs([input({ mediaType: "" })])[0]!.mediaType).toBe(
      "application/octet-stream"
    )
  })
})

describe("send options", () => {
  it("carries the inputs and reads them back; none removes the field", () => {
    const options = withTeamFileInputs({ model: "m" } as SendOptions, [input()])
    expect(teamFileInputsOf(options)).toEqual([input()])
    expect("teamFileInputs" in withTeamFileInputs(options, [])).toBe(false)
    expect(teamFileInputsOf(undefined)).toEqual([])
  })
})

describe("teamFileInputsOfMetadata", () => {
  it("reads a persisted turn's inputs, and a malformed value as none", () => {
    expect(teamFileInputsOfMetadata({ teamFileInputs: [input()] })).toEqual([input()])
    expect(teamFileInputsOfMetadata({ teamFileInputs: [{ path: "../x" }] })).toEqual([])
    expect(teamFileInputsOfMetadata({ teamFileInputs: "x" })).toEqual([])
    expect(teamFileInputsOfMetadata(undefined)).toEqual([])
    expect(teamFileInputsOfMetadata({})).toEqual([])
  })
})

describe("placeTeamFileInputs", () => {
  it("lands each input under its workspace's folder", () => {
    expect(placeTeamFileInputs([input()]).map((placement) => placement.relPath)).toEqual([
      ".cognia/team-inputs/Design/data/input.csv",
    ])
  })

  it("makes a usable folder of any workspace name", () => {
    const paths = placeTeamFileInputs([
      input({ workspaceId: "ws_a", workspaceName: 'Q3: plans/"draft"', path: "a" }),
      input({ workspaceId: "ws_b", workspaceName: "...", path: "b" }),
      input({ workspaceId: "ws_c", workspaceName: "CON", path: "c" }),
    ]).map((placement) => placement.relPath)
    expect(paths).toEqual([
      ".cognia/team-inputs/Q3- plans--draft-/a",
      ".cognia/team-inputs/ws_b/b",
      ".cognia/team-inputs/CON_/c",
    ])
  })

  it("tells apart two workspaces whose names make the same folder", () => {
    const paths = placeTeamFileInputs([
      input({ workspaceId: "ws_1", workspaceName: "Design", path: "a" }),
      input({ workspaceId: "ws_2", workspaceName: "design", path: "a" }),
      input({ workspaceId: "ws_1", workspaceName: "Design", path: "b" }),
    ]).map((placement) => placement.relPath)
    expect(paths).toEqual([
      ".cognia/team-inputs/Design/a",
      ".cognia/team-inputs/design-ws_2/a",
      ".cognia/team-inputs/Design/b",
    ])
  })
})

describe("formatTeamFileInputsSection", () => {
  it("lists where each file is, which version, and that it is a copy", () => {
    const text = formatTeamFileInputsSection([input()])
    expect(text).toContain("`.cognia/team-inputs/Design/data/input.csv`")
    expect(text).toContain("team:ws_1/data/input.csv")
    expect(text).toContain("version tfv_1, 2.0 KiB, text/csv")
    expect(text).toContain("team_files_upload")
    expect(formatTeamFileInputsSection([])).toBe("")
  })
})

describe("prepareTeamFileInputs", () => {
  const provider = (): TeamFileRunInputsPort & { prepare: jest.Mock } => ({
    prepare: jest.fn(async () => undefined),
  })

  it("hands the placements and the ignore file to the provider", async () => {
    const port = provider()
    await prepareTeamFileInputs({
      runId: "run_1",
      root: "/run",
      inputs: [input()],
      loadProvider: async () => port,
    })
    expect(port.prepare).toHaveBeenCalledWith({
      runId: "run_1",
      root: "/run",
      placements: placeTeamFileInputs([input()]),
      ignoreFile: TEAM_INPUTS_IGNORE_FILE,
    })
  })

  it("does nothing without inputs, and refuses without a folder or a provider", async () => {
    const port = provider()
    await prepareTeamFileInputs({
      runId: "r",
      root: undefined,
      inputs: [],
      loadProvider: async () => port,
    })
    expect(port.prepare).not.toHaveBeenCalled()
    await expect(
      prepareTeamFileInputs({
        runId: "r",
        root: undefined,
        inputs: [input()],
        loadProvider: async () => port,
      })
    ).rejects.toMatchObject({ code: "no_folder" })
    await expect(
      prepareTeamFileInputs({
        runId: "r",
        root: "/run",
        inputs: [input()],
        loadProvider: async () => null,
      })
    ).rejects.toMatchObject({ code: "no_provider" })
  })

  it("reads a provider's failure code and path", async () => {
    const failure = Object.assign(new Error("gone"), {
      name: "TeamFileRunInputsFailure",
      code: "not_found",
      path: "data/input.csv",
    })
    const port = provider()
    port.prepare.mockRejectedValueOnce(failure)
    const error = await prepareTeamFileInputs({
      runId: "r",
      root: "/run",
      inputs: [input()],
      loadProvider: async () => port,
    }).catch((caught: unknown) => caught)
    expect(teamFileInputsErrorCode(error)).toBe("not_found")
    expect(teamFileInputsErrorPath(error)).toBe("data/input.csv")
    expect(teamFileInputsErrorCode(new Error("x"))).toBe("failed")
    expect(teamFileInputsErrorPath(new Error("x"))).toBeUndefined()
  })
})

describe("teamFileInputsMessage", () => {
  it("has a message in both locales for every code (lint:i18n cannot see these keys)", () => {
    for (const catalog of [enChat, zhChat]) {
      const messages = catalog.inlineError.teamFileInputs as Record<string, string>
      for (const key of [...Object.values(TEAM_FILE_INPUTS_MESSAGE_KEYS), "aFile"]) {
        expect(typeof messages[key]).toBe("string")
      }
    }
  })

  it("names the file, or a team file when the failure is about none", () => {
    const t = (key: string, values?: Record<string, string | number>) =>
      key === "aFile" ? "a team file" : `${key}:${values?.path}:${values?.max}`
    const failure = Object.assign(new Error("x"), {
      name: "TeamFileRunInputsFailure",
      code: "not_found",
      path: "a.csv",
    })
    expect(teamFileInputsMessage(failure, t)).toBe(`notFound:a.csv:${TEAM_FILE_INPUTS_MAX}`)
    expect(teamFileInputsMessage(new TeamFileInputsError("too_many", "x"), t)).toBe(
      `tooMany:a team file:${TEAM_FILE_INPUTS_MAX}`
    )
  })
})
