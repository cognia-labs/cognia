import type { ProviderDiagnosticTarget } from "@cognia/provider-types"

jest.mock("./refresh", () => ({
  resumeProviderReachabilityRefresh: jest.fn(async () => undefined),
}))
import { resumeProviderReachabilityRefresh } from "./refresh"

import {
  cancelProviderDiagnosticJob,
  cancelProviderDiagnosticTarget,
  startProviderDiagnosticJob,
  type ResolvedProviderDiagnosticTarget,
} from "./service"

function target(id: string): ResolvedProviderDiagnosticTarget {
  const publicTarget: ProviderDiagnosticTarget = {
    id,
    providerId: "openai",
    modelId: `model-${id}`,
    credentialFingerprint: "credential:primary",
    endpoint: "https://api.openai.com/v1",
    capability: "text-generation",
  }
  return {
    ...publicTarget,
    credentials: { protocol: "openai", apiKey: "secret", baseURL: publicTarget.endpoint },
    estimatedMaxCostUsd: 0.01,
    billable: true,
  }
}

describe("startProviderDiagnosticJob spend ceiling", () => {
  // ADR-0104 caps a job at 50 requests and USD 0.25. Preferences used to be
  // spread over the defaults and then read back as *the* limit, so anything
  // that could write a settings row — a restored backup, an imported profile,
  // a companion payload — could raise the budget to whatever it liked.
  const many = (count: number) => Array.from({ length: count }, (_, i) => target(`t${i}`))

  it("refuses a request count over the hard cap even when the caller raises the limit", async () => {
    await expect(
      startProviderDiagnosticJob(
        {
          providerId: "openai",
          mode: "quick",
          capability: "text-generation",
          targets: many(51),
          unknownCostConfirmed: true,
          preferences: { maxRequestsPerJob: 5_000 },
        },
        { executeSample: async () => ({ metrics: { ttftMs: 1, totalDurationMs: 1 } }) }
      )
    ).rejects.toThrow("50 request limit")
  })

  it("refuses a cost over the hard cap even when the caller raises the budget", async () => {
    // 30 × $0.01 = $0.30, over the $0.25 ceiling but under the request cap.
    await expect(
      startProviderDiagnosticJob(
        {
          providerId: "openai",
          mode: "quick",
          capability: "text-generation",
          targets: many(30),
          unknownCostConfirmed: true,
          preferences: { maxEstimatedCostUsd: 100 },
        },
        { executeSample: async () => ({ metrics: { ttftMs: 1, totalDurationMs: 1 } }) }
      )
    ).rejects.toThrow("0.25 USD")
  })

  it("still honours a caller that asks for a tighter budget than the cap", async () => {
    await expect(
      startProviderDiagnosticJob(
        {
          providerId: "openai",
          mode: "quick",
          capability: "text-generation",
          targets: many(2),
          unknownCostConfirmed: true,
          preferences: { maxRequestsPerJob: 1 },
        },
        { executeSample: async () => ({ metrics: { ttftMs: 1, totalDurationMs: 1 } }) }
      )
    ).rejects.toThrow("1 request limit")
  })
})

describe("startProviderDiagnosticJob when its record cannot be written", () => {
  const input = {
    jobId: "job-unrecorded",
    providerId: "openai",
    mode: "quick" as const,
    capability: "text-generation" as const,
    targets: [target("a"), target("b")],
  }
  const executeSample = jest.fn(async () => ({ metrics: { totalDurationMs: 1 } }))
  beforeEach(() => executeSample.mockClear())

  it("sends nothing, reports the error and lets the same job start again", async () => {
    await expect(
      startProviderDiagnosticJob(input, {
        executeSample,
        recordJob: async () => {
          throw new Error("disk full")
        },
      })
    ).rejects.toThrow("disk full")
    expect(executeSample).not.toHaveBeenCalled()

    await expect(
      startProviderDiagnosticJob(input, {
        executeSample,
        recordJob: async (job) => job,
        recordSample: async (sample) => sample,
      })
    ).resolves.toEqual(expect.objectContaining({ status: "completed" }))
  })

  it("does not leave a job on record as running", async () => {
    const recorded: string[] = []
    let slowSettled: Promise<unknown> = Promise.resolve()
    await expect(
      startProviderDiagnosticJob(input, {
        executeSample: async (entry, _role, signal) => {
          if (entry.id === "a") return { metrics: { totalDurationMs: 1 } }
          return new Promise((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true })
          })
        },
        recordJob: async (job) => {
          recorded.push(job.status)
          return job
        },
        recordSample: (sample) => {
          if (sample.targetId === "a") return Promise.reject(new Error("quota"))
          slowSettled = Promise.resolve(sample)
          return slowSettled as Promise<typeof sample>
        },
      })
    ).rejects.toThrow("quota")
    await slowSettled
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(recorded[0]).toBe("running")
    expect(new Set(recorded.slice(1))).toEqual(new Set(["failed"]))
  })
})

describe("startProviderDiagnosticJob", () => {
  it("does not take an answer without the key as proof that the key works again", async () => {
    jest.mocked(resumeProviderReachabilityRefresh).mockClear()
    await startProviderDiagnosticJob(
      {
        providerId: "openai",
        mode: "quick",
        capability: "probe",
        targets: [{ ...target("relay"), capability: "probe", billable: false, withoutKey: true }],
      },
      {
        executeSample: async () => ({ metrics: { totalDurationMs: 1 } }),
        recordJob: async (job) => job,
        recordSample: async (sample) => sample,
      }
    )
    expect(resumeProviderReachabilityRefresh).not.toHaveBeenCalled()
  })
  it("resumes an authentication-paused reachability clock only after a successful manual probe", async () => {
    jest.mocked(resumeProviderReachabilityRefresh).mockClear()
    await startProviderDiagnosticJob(
      {
        providerId: "openai",
        mode: "quick",
        capability: "probe",
        targets: [{ ...target("probe"), capability: "probe", billable: false }],
      },
      {
        executeSample: async () => ({ metrics: { totalDurationMs: 1 } }),
        recordJob: async (job) => job,
        recordSample: async (sample) => sample,
      }
    )
    expect(resumeProviderReachabilityRefresh).toHaveBeenCalledWith("openai")
    jest.mocked(resumeProviderReachabilityRefresh).mockClear()
    await startProviderDiagnosticJob(
      {
        providerId: "openai",
        mode: "quick",
        capability: "probe",
        targets: [{ ...target("bad-probe"), capability: "probe", billable: false }],
      },
      {
        executeSample: async () => {
          throw new Error("401")
        },
        recordJob: async (job) => job,
        recordSample: async (sample) => sample,
      }
    )
    expect(resumeProviderReachabilityRefresh).not.toHaveBeenCalled()
  })
  it("runs warm-up plus three measured samples in precise mode and persists every outcome", async () => {
    const jobs: string[] = []
    const samples: Array<{ targetId: string; sampleRole: string }> = []
    const result = await startProviderDiagnosticJob(
      {
        providerId: "openai",
        mode: "precise",
        capability: "text-generation",
        targets: [target("a"), target("b")],
        unknownCostConfirmed: true,
      },
      {
        createId: (() => {
          let id = 0
          return () => `id-${++id}`
        })(),
        now: (() => {
          let at = 1_000
          return () => ++at
        })(),
        executeSample: async () => ({ metrics: { ttftMs: 10, totalDurationMs: 50 } }),
        recordJob: async (job) => {
          jobs.push(job.status)
          return job
        },
        recordSample: async (sample) => {
          samples.push({ targetId: sample.targetId, sampleRole: sample.sampleRole })
          return sample
        },
      }
    )

    expect(result.status).toBe("completed")
    expect(result.completedCount).toBe(8)
    expect(jobs[0]).toBe("running")
    expect(jobs.at(-1)).toBe("completed")
    expect(jobs.filter((status) => status === "running")).toHaveLength(9)
    expect(samples.filter((sample) => sample.sampleRole === "warmup")).toHaveLength(2)
    expect(samples.filter((sample) => sample.sampleRole === "measured")).toHaveLength(6)
  })

  it("rejects jobs that exceed request or known-price limits before sending", async () => {
    await expect(
      startProviderDiagnosticJob({
        providerId: "openai",
        mode: "precise",
        capability: "text-generation",
        targets: Array.from({ length: 13 }, (_, index) => target(String(index))),
        unknownCostConfirmed: true,
      })
    ).rejects.toThrow("50 request")

    await expect(
      startProviderDiagnosticJob({
        providerId: "openai",
        mode: "quick",
        capability: "text-generation",
        targets: [{ ...target("expensive"), estimatedMaxCostUsd: 0.3 }],
        unknownCostConfirmed: true,
      })
    ).rejects.toThrow("0.25 USD")
  })

  it("aborts active work, stops queued samples, and persists a cancelled partial result", async () => {
    let entered!: () => void
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    const samples: string[] = []
    const running = startProviderDiagnosticJob(
      {
        jobId: "cancel-job",
        providerId: "openai",
        mode: "quick",
        capability: "text-generation",
        targets: [target("a"), target("b")],
        unknownCostConfirmed: true,
        preferences: { concurrency: 1 },
      },
      {
        executeSample: async (_target, _role, signal) => {
          entered()
          await new Promise((_, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason), { once: true })
          )
          throw new Error("unreachable")
        },
        recordJob: async (job) => job,
        recordSample: async (sample) => {
          samples.push(sample.status)
          return sample
        },
      }
    )
    await started
    expect(cancelProviderDiagnosticJob("cancel-job")).toBe(true)

    const result = await running
    expect(result.status).toBe("cancelled")
    expect(samples).toEqual(["cancelled"])
    expect(result.completedCount).toBe(1)
  })

  it("cancels one active target without cancelling the rest of the job", async () => {
    let entered!: () => void
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    const statuses: Record<string, string> = {}
    const running = startProviderDiagnosticJob(
      {
        jobId: "target-cancel-job",
        providerId: "openai",
        mode: "quick",
        capability: "text-generation",
        targets: [target("a"), target("b")],
        unknownCostConfirmed: true,
        preferences: { concurrency: 1 },
      },
      {
        executeSample: async (current, _role, signal) => {
          if (current.id === "a") {
            entered()
            await new Promise((_, reject) =>
              signal.addEventListener("abort", () => reject(signal.reason), { once: true })
            )
          }
          return { metrics: { totalDurationMs: 1 } }
        },
        recordJob: async (job) => job,
        recordSample: async (sample) => {
          statuses[sample.targetId] = sample.status
          return sample
        },
      }
    )
    await started
    expect(cancelProviderDiagnosticTarget("target-cancel-job", "a")).toBe(true)

    const result = await running
    expect(result.status).toBe("completed")
    expect(statuses).toEqual({ a: "cancelled", b: "completed" })
  })

  it("enforces the capability timeout per sample", async () => {
    let persistedFailure: string | undefined
    const result = await startProviderDiagnosticJob(
      {
        jobId: "timeout-job",
        providerId: "openai",
        mode: "quick",
        capability: "text-generation",
        targets: [target("slow")],
        unknownCostConfirmed: true,
        preferences: { textTimeoutMs: 5 },
      },
      {
        executeSample: async (_target, _role, signal) => {
          await new Promise((_, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason), { once: true })
          )
          return { metrics: { totalDurationMs: 1 } }
        },
        recordJob: async (job) => job,
        recordSample: async (sample) => {
          persistedFailure = sample.failure?.code
          return sample
        },
      }
    )

    expect(result.status).toBe("completed")
    expect(result.completedCount).toBe(1)
    expect(persistedFailure).toBe("timeout")
  })
})

it("records an invalid-response benchmark as a failed sample even if the request completed", async () => {
  const recordSample = jest.fn(async (sample) => sample)
  await startProviderDiagnosticJob(
    {
      providerId: "openai",
      mode: "quick",
      capability: "text-generation",
      targets: [target("empty")],
      unknownCostConfirmed: true,
    },
    {
      executeSample: async () => ({
        metrics: { totalDurationMs: 1 },
        failure: { code: "invalid-response", message: "No text", retryable: false },
      }),
      recordJob: async (job) => job,
      recordSample,
    }
  )
  expect(recordSample).toHaveBeenCalledWith(
    expect.objectContaining({
      status: "failed",
      failure: expect.objectContaining({ code: "invalid-response" }),
    })
  )
})

const mockReserve = jest.fn()
jest.mock("@/lib/router-fusion/gate/current-settings", () => ({
  currentRouterFusionGateSettings: async () =>
    mockReserve.getMockImplementation()
      ? { routerFusion: { enabled: true, surfaces: { utilityLedger: true } } }
      : null,
}))
jest.mock("@/lib/router-fusion/gate/load-engine", () => ({
  loadRouterFusionHost: async () => ({ beginLedgeredUtilityCall: mockReserve }),
}))

jest.mock("@/lib/ai/providers/sidecar-models", () => ({
  createSidecarLanguageModel: () => ({ modelId: "fixture" }),
}))
it("reserves each diagnostic text sample by the original app deployment before the sidecar", async () => {
  mockReserve.mockResolvedValue({ kind: "refused", code: "BUDGET_EXHAUSTED" })
  const samples: string[] = []
  await startProviderDiagnosticJob(
    {
      providerId: "openai",
      mode: "precise",
      capability: "text-generation",
      targets: [target("m")],
      unknownCostConfirmed: true,
    },
    {
      recordJob: async (job) => job,
      recordSample: async (sample) => {
        samples.push(sample.status)
        expect(sample.failure).toMatchObject({ code: "quota", retryable: false })
        return sample
      },
    }
  )
  expect(mockReserve).toHaveBeenCalledWith(
    expect.objectContaining({
      providerId: "openai",
      modelId: "model-m",
      featureId: "provider-diagnostics",
    })
  )
  expect(mockReserve).toHaveBeenCalledTimes(1)
  expect(samples).toEqual(["failed"])
})
