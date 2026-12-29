const runInTerminalDock = jest.fn()
const selectTerminalTransport = jest.fn()
const resolveHome = jest.fn()

jest.mock("@/lib/terminal/run-in-dock", () => ({
  runInTerminalDock: (...args: unknown[]) => runInTerminalDock(...args),
}))
jest.mock("@/lib/terminal/pick-transport", () => ({
  selectTerminalTransport: () => selectTerminalTransport(),
}))
jest.mock("@/lib/terminal/host-capabilities", () => ({ currentTerminalHostKey: () => "here" }))
const getLiveSession = jest.fn()
jest.mock("@/lib/terminal/session-registry", () => ({
  getLiveSession: (id: string) => getLiveSession(id),
}))
const awaitCommandEnd = jest.fn()
jest.mock("@/lib/terminal/await-command-end", () => ({
  awaitCommandEnd: (...args: unknown[]) => awaitCommandEnd(...args),
}))
jest.mock("@/lib/memory/external/home", () => ({ resolveHome: () => resolveHome() }))

import { canRunProgramInstall, runProgramInstall } from "./run-program-install"

beforeEach(() => {
  jest.clearAllMocks()
  runInTerminalDock.mockResolvedValue("session-1")
  resolveHome.mockResolvedValue("/home/me")
  selectTerminalTransport.mockReturnValue("tauri-channel")
})

describe("runProgramInstall", () => {
  it("runs the command on this computer, outside the open project", async () => {
    const { sessionId } = await runProgramInstall("ffmpeg", "brew install ffmpeg", 1_000)
    expect(sessionId).toBe("session-1")
    expect(runInTerminalDock).toHaveBeenCalledWith("brew install ffmpeg", "/home/me", "", {
      title: "ffmpeg",
      hostKey: "here",
      reveal: false,
    })
  })

  it.each([
    ["ended", true],
    ["exited", true],
    ["timeout", false],
    ["unsupported", false],
  ])("tells whether the end of the command was seen (%s)", async (kind, seen) => {
    const live = {}
    getLiveSession.mockReturnValue(live)
    awaitCommandEnd.mockResolvedValue({ kind })
    const started = await runProgramInstall("ffmpeg", "brew install ffmpeg", 1_000)
    await expect(started.ended).resolves.toBe(seen)
    expect(awaitCommandEnd).toHaveBeenCalledWith(live, { timeoutMs: 1_000 })
  })

  it("does not wait for a terminal that is gone already", async () => {
    getLiveSession.mockReturnValue(null)
    const started = await runProgramInstall("ffmpeg", "brew install ffmpeg", 1_000)
    await expect(started.ended).resolves.toBe(false)
  })

  it("does not install on another machine, where the program was not looked for", async () => {
    selectTerminalTransport.mockReturnValue("ws")
    expect(canRunProgramInstall()).toBe(false)
    await expect(runProgramInstall("ffmpeg", "brew install ffmpeg", 1_000)).rejects.toThrow(/terminal/)
    expect(runInTerminalDock).not.toHaveBeenCalled()
  })

  it("does not fall back to the project folder when the home folder is unknown", async () => {
    resolveHome.mockResolvedValue(null)
    await expect(runProgramInstall("ffmpeg", "brew install ffmpeg", 1_000)).rejects.toThrow(/home/)
    expect(runInTerminalDock).not.toHaveBeenCalled()
  })
})
