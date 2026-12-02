import { fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { ReproSessionBanner } from "./repro-session-banner"

const messages = {
  workflows: {
    reproBanner: {
      badge: "Isolated repro",
      source: "From {runId} ({version})",
      draftVersion: "draft",
      pinsSummary: "{pins} pinned · {redacted} redacted",
      diffSummary: "Draft differs: +{added} ~{modified} -{removed}",
      runPreview: "Test draft",
      exit: "Exit repro",
    },
  },
}

describe("ReproSessionBanner (Gap 1)", () => {
  it("renders source run, version, diff summary, and triggers preview/exit callbacks", () => {
    const onRunPreview = jest.fn()
    const onExit = jest.fn()
    render(
      <NextIntlClientProvider locale="en" messages={messages}>
        <ReproSessionBanner
          session={{
            workflowId: "wf_1",
            sourceRunId: "run_fail_9",
            sourceRunStatus: "failed",
            sourceRunStartedAt: 100,
            sourceVersionId: "ver_3",
            pinnedNodeIds: ["n_a", "n_b"],
            pinData: { n_a: {}, n_b: {} },
            redactedCount: 3,
            redactionConfirmed: true,
            diff: {
              sameVersion: false,
              addedNodeIds: ["n_c"],
              removedNodeIds: [],
              modifiedNodeIds: ["n_b"],
            },
            stagedAt: 200,
          }}
          onRunPreview={onRunPreview}
          onExit={onExit}
        />
      </NextIntlClientProvider>
    )

    expect(screen.getByTestId("workflow-repro-banner")).toHaveTextContent("run_fail_9")
    expect(screen.getByTestId("workflow-repro-banner")).toHaveTextContent("ver_3")
    expect(screen.getByTestId("workflow-repro-diff")).toHaveTextContent("+1 ~1 -0")

    fireEvent.click(screen.getByTestId("workflow-repro-run"))
    expect(onRunPreview).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId("workflow-repro-exit"))
    expect(onExit).toHaveBeenCalledTimes(1)
  })
})
