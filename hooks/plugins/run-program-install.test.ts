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
    await expect(runProgramInstall("ffmpeg", "brew install ffmpeg")).resolves.toBe("session-1")
    expect(runInTerminalDock).toHaveBeenCalledWith("brew install ffmpeg", "/home/me", "", {
      title: "ffmpeg",
      hostKey: "here",
      reveal: false,
    })
  })

  it("does not install on another machine, where the program was not looked for", async () => {
    selectTerminalTransport.mockReturnValue("ws")
    expect(canRunProgramInstall()).toBe(false)
    await expect(runProgramInstall("ffmpeg", "brew install ffmpeg")).rejects.toThrow(/terminal/)
    expect(runInTerminalDock).not.toHaveBeenCalled()
  })

  it("does not fall back to the project folder when the home folder is unknown", async () => {
    resolveHome.mockResolvedValue(null)
    await expect(runProgramInstall("ffmpeg", "brew install ffmpeg")).rejects.toThrow(/home/)
    expect(runInTerminalDock).not.toHaveBeenCalled()
  })
})
