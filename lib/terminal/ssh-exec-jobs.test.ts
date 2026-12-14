jest.mock("@/lib/tauri/transport-instance", () => ({
  localTransport: { call: jest.fn(async () => true) },
}))

import { localTransport } from "@/lib/tauri/transport-instance"
import {
  cancelSshExec,
  listSshExecJobs,
  mintSshExecId,
  readSshExecJob,
  readSshExecJobTail,
  waitSshExecJob,
  type SshExecCall,
} from "./ssh-exec-jobs"

function recorder() {
  return jest.fn(async () => ({})) as jest.Mock & SshExecCall
}

describe("ssh exec jobs client", () => {
  it("mints ids the registry accepts, unique per call", () => {
    const job = mintSshExecId("job")
    const exec = mintSshExecId("exec")
    expect(job).toMatch(/^ssh-job-[0-9a-f-]{36}$/)
    expect(exec).toMatch(/^ssh-exec-[0-9a-f-]{36}$/)
    expect(job.length).toBeLessThanOrEqual(160)
    expect(/^[A-Za-z0-9._:-]+$/.test(job)).toBe(true)
    expect(mintSshExecId("job")).not.toBe(job)
  })

  it("lists one conversation's jobs, or every job when none is named", async () => {
    const call = recorder()
    await listSshExecJobs("sess-1", call)
    await listSshExecJobs(undefined, call)
    expect(call).toHaveBeenNthCalledWith(1, "ssh_exec_job_list", { sessionId: "sess-1" })
    expect(call).toHaveBeenNthCalledWith(2, "ssh_exec_job_list", {})
  })

  it("reads from an offset, never a negative one", async () => {
    const call = recorder()
    await readSshExecJob("ssh-job-1", -5, 1024, call)
    await readSshExecJob("ssh-job-1", 10, undefined, call)
    expect(call).toHaveBeenNthCalledWith(1, "ssh_exec_job_read", {
      jobId: "ssh-job-1",
      fromOffset: 0,
      maxBytes: 1024,
    })
    expect(call).toHaveBeenNthCalledWith(2, "ssh_exec_job_read", {
      jobId: "ssh-job-1",
      fromOffset: 10,
      maxBytes: 8192,
    })
  })

  it("reads a job's tail from the end of what it wrote", async () => {
    const call = recorder()
    await readSshExecJobTail({ id: "ssh-job-1", totalOutputBytes: 100_000 }, 65_536, call)
    await readSshExecJobTail({ id: "ssh-job-1", totalOutputBytes: 10 }, 65_536, call)
    expect(call).toHaveBeenNthCalledWith(1, "ssh_exec_job_read", {
      jobId: "ssh-job-1",
      fromOffset: 100_000 - 65_536,
      maxBytes: 65_536,
    })
    expect(call).toHaveBeenNthCalledWith(2, "ssh_exec_job_read", {
      jobId: "ssh-job-1",
      fromOffset: 0,
      maxBytes: 65_536,
    })
  })

  it("long-polls with the given wait, and answers at once without one", async () => {
    const call = recorder()
    await waitSshExecJob("ssh-job-1", 7, { maxBytes: 4096, waitMs: 25_000 }, call)
    await waitSshExecJob("ssh-job-1", -1, {}, call)
    expect(call).toHaveBeenNthCalledWith(1, "ssh_exec_job_wait", {
      jobId: "ssh-job-1",
      fromOffset: 7,
      maxBytes: 4096,
      waitMs: 25_000,
    })
    expect(call).toHaveBeenNthCalledWith(2, "ssh_exec_job_wait", {
      jobId: "ssh-job-1",
      fromOffset: 0,
      maxBytes: 8192,
      waitMs: 0,
    })
  })

  it("cancels a job or a one-shot command by id", async () => {
    const call = jest.fn(async () => false) as jest.Mock & SshExecCall
    await expect(cancelSshExec("ssh-exec-1", call)).resolves.toBe(false)
    expect(call).toHaveBeenCalledWith("ssh_exec_cancel", { id: "ssh-exec-1" })
  })

  it("goes to this desktop's own Host by default, never a selected remote one", async () => {
    await expect(cancelSshExec("ssh-job-1")).resolves.toBe(true)
    expect(localTransport.call).toHaveBeenCalledWith("ssh_exec_cancel", { id: "ssh-job-1" })
  })
})
