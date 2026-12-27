/**
 * @jest-environment node
 */
import { runExec, runGit, type ExecFn } from "./run-git"

describe("runExec", () => {
  it("captures stdout and a zero exit code", async () => {
    const res = await runExec(process.execPath, ["-e", "process.stdout.write('hi')"])
    expect(res.code).toBe(0)
    expect(res.stdout).toBe("hi")
  })

  it("keeps all standard streams connected for tool children", async () => {
    const res = await runExec(process.execPath, [
      "-e",
      "const fs=require('node:fs');process.stdout.write([0,1,2].map((fd)=>{try{fs.fstatSync(fd);return 'open'}catch{return 'closed'}}).join(','))",
    ])
    expect(res.code).toBe(0)
    expect(res.stdout).toBe("open,open,open")
  })

  it("surfaces a non-zero exit code without throwing", async () => {
    const res = await runExec(process.execPath, ["-e", "process.exit(3)"])
    expect(res.code).toBe(3)
  })

  it("writes input to the child's stdin and closes it", async () => {
    const res = await runExec(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"], {
      input: "line one\nline two\n",
    })
    expect(res.code).toBe(0)
    expect(res.stdout).toBe("line one\nline two\n")
  })

  it("keeps the exit code when the child exits without reading its input", async () => {
    const res = await runExec(process.execPath, ["-e", "process.exit(4)"], {
      input: "x".repeat(1024 * 1024),
    })
    expect(res.code).toBe(4)
  })

  it("reports 127 when the executable is not found", async () => {
    const res = await runExec("definitely-not-a-real-binary-xyz", ["--version"])
    expect(res.code).toBe(127)
  })
})

describe("runGit", () => {
  it("prefixes safety flags and passes cwd through the exec seam", async () => {
    const calls: { file: string; args: string[]; cwd?: string }[] = []
    const fake: ExecFn = (file, args, opts) => {
      calls.push({ file, args, cwd: opts?.cwd })
      return Promise.resolve({ stdout: "", stderr: "", code: 0 })
    }
    await runGit(["status", "--porcelain"], "/repo", fake)
    expect(calls[0]).toEqual({
      file: "git",
      args: ["-c", "core.quotepath=false", "--no-optional-locks", "status", "--porcelain"],
      cwd: "/repo",
    })
  })

  it("passes stdin input through the exec seam only when given", async () => {
    const opts: (Parameters<ExecFn>[2] | undefined)[] = []
    const fake: ExecFn = (_file, _args, o) => {
      opts.push(o)
      return Promise.resolve({ stdout: "", stderr: "", code: 0 })
    }
    await runGit(["status"], "/repo", fake)
    await runGit(["interpret-trailers"], "/repo", fake, "feat: x\n")
    const env = { GIT_EDITOR: "true", GIT_SEQUENCE_EDITOR: "true" }
    expect(opts).toEqual([
      { cwd: "/repo", env },
      { cwd: "/repo", input: "feat: x\n", env },
    ])
  })

  it("never lets git start an editor it cannot show", async () => {
    // A git step that wants an editor would otherwise block until the timeout.
    const res = await runExec(
      process.execPath,
      ["-e", "process.stdout.write(process.env.GIT_EDITOR ?? '')"],
      {
        env: { GIT_EDITOR: "true" },
      }
    )
    expect(res.stdout).toBe("true")
    const inherited = await runExec(
      process.execPath,
      ["-e", "process.stdout.write(process.env.PATH ?? '')"],
      {
        env: { GIT_EDITOR: "true" },
      }
    )
    expect(inherited.stdout).toBe(process.env.PATH)
  })
})

it("distinguishes a truncated capture from a normal diff exit code 1", async () => {
  const overflow = await runExec(process.execPath, [
    "-e",
    "process.stdout.write('x'.repeat(17 * 1024 * 1024))",
  ])
  expect(overflow.code).not.toBe(0)
  expect(overflow.error).toMatch(/maxBuffer/i)
  const difference = await runExec(process.execPath, ["-e", "process.exit(1)"])
  expect(difference.error).toBeUndefined()
})

it("preserves timeout errors for callers that accept diff exit code 1", async () => {
  const timeout = await runExec(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], {
    timeoutMs: 30,
  })
  expect(timeout.code).not.toBe(0)
  expect(timeout.error).toBeTruthy()
})

it("cancels a pending review command through the child signal", async () => {
  const controller = new AbortController()
  const pending = runExec(process.execPath, ["-e", "setTimeout(()=>{},400)"], {
    signal: controller.signal,
  })
  controller.abort()
  expect((await pending).error).toMatch(/abort/i)
})
