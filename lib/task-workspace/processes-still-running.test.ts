import { processesStillRunning } from "./processes-still-running"

describe("processesStillRunning", () => {
  it("reads the processes the Host names, also behind a transport's prefix", () => {
    const message =
      'processes_still_running: [{"label":"Dev: \\"web\\"","pid":4711},{"label":"DB"}]'
    const processes = [{ label: 'Dev: "web"', pid: 4711 }, { label: "DB" }]
    expect(processesStillRunning(message)).toEqual(processes)
    expect(processesStillRunning(`invoke failed: ${message}`)).toEqual(processes)
  })

  it("leaves every other failure alone", () => {
    expect(processesStillRunning("cannot archive a workspace while a turn is active")).toBeNull()
    expect(processesStillRunning("processes_still_running: [cut")).toBeNull()
    expect(processesStillRunning('processes_still_running: {"label":"DB"}')).toBeNull()
  })
})
