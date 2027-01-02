/**
 * @jest-environment jsdom
 */

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${JSON.stringify(vars)}` : key,
}))

import { render, screen } from "@testing-library/react"

import { CogsetOutcomeList } from "./cogset-outcome-list"

describe("CogsetOutcomeList", () => {
  it("lists only the problems, with localized reasons and dependency names", () => {
    render(
      <CogsetOutcomeList
        pluginName={(id) => `name:${id}`}
        outcomes={[
          { pluginId: "ok", action: "enable", ok: true },
          {
            pluginId: "pdf",
            action: "enable",
            ok: false,
            reason: "version-mismatch",
            installedVersion: "1.0.0",
            expectedVersion: "2.0.0",
          },
          {
            pluginId: "writer",
            action: "enable",
            ok: false,
            reason: "dependency-missing",
            dependencyId: "docs",
            dependencyConstraint: "^1",
            optional: true,
          },
          {
            pluginId: "loop",
            action: "enable",
            ok: false,
            reason: "dependency-cycle",
            cycle: ["loop", "back"],
          },
          {
            pluginId: "tool",
            action: "enable",
            ok: false,
            reason: "enable-failed",
            message: "activate() threw",
          },
        ]}
      />
    )
    expect(screen.queryByText("name:ok")).toBeNull()
    expect(screen.getByText("name:pdf")).toBeTruthy()
    expect(
      screen.getByText(
        'reason.version-mismatch:{"installed":"1.0.0","expected":"2.0.0","dependency":"","constraint":"any","found":"","cycle":"","wait":"unknown","service":"","providers":""}'
      )
    ).toBeTruthy()
    expect(
      screen.getByText(
        'reason.dependency-missing:{"installed":"","expected":"","dependency":"name:docs","constraint":"^1","found":"","cycle":"","wait":"unknown","service":"","providers":""}'
      )
    ).toBeTruthy()
    expect(
      screen.getByText(
        'reason.dependency-cycle:{"installed":"","expected":"","dependency":"","constraint":"any","found":"","cycle":"name:loop → name:back","wait":"unknown","service":"","providers":""}'
      )
    ).toBeTruthy()
    expect(screen.getByText("activate() threw")).toBeTruthy()
    expect(screen.getByText("activation.optional")).toBeTruthy()
  })

  it("shows a wait for a service apart from a failure, worded by what can be done (C02)", () => {
    const wait = (pluginId: string, extra: object) => ({
      pluginId,
      action: "enable" as const,
      ok: false,
      reason: "waiting-for-service" as const,
      ...extra,
    })
    const { container } = render(
      <CogsetOutcomeList
        pluginName={(id) => `name:${id}`}
        outcomes={[
          wait("none", { serviceId: "auth", dependencyConstraint: "^1" }),
          wait("version", { serviceId: "auth", dependencyConstraint: "^1", dependencyFound: "2.0.0" }),
          wait("choose", { serviceId: "auth", serviceProviders: ["a", "b"] }),
          wait("behind", { serviceId: "auth", dependencyId: "none" }),
          wait("unknown", {}),
        ]}
      />
    )
    const texts = screen.getAllByText(/^reason\.waiting-for-service/).map((node) => {
      const args = node.textContent!.slice("reason.waiting-for-service:".length)
      const { wait: kind, service, providers, dependency, constraint, found } = JSON.parse(args)
      return [kind, service, providers, dependency, constraint, found]
    })
    expect(texts).toEqual([
      ["none", "auth", "", "", "^1", ""],
      ["version", "auth", "", "", "^1", "2.0.0"],
      ["choose", "auth", "name:a, name:b", "", "any", ""],
      ["behind", "auth", "", "name:none", "any", ""],
      ["unknown", "", "", "", "any", ""],
    ])
    expect(container.querySelectorAll("svg.lucide-hourglass")).toHaveLength(5)
    expect(container.querySelector("svg.lucide-circle-alert")).toBeNull()
  })

  it("renders nothing without problems", () => {
    const { container } = render(
      <CogsetOutcomeList
        pluginName={(id) => id}
        outcomes={[{ pluginId: "a", action: "keep", ok: true }]}
      />
    )
    expect(container.innerHTML).toBe("")
  })
})
