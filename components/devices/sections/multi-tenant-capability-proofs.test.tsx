/**
 * @jest-environment jsdom
 */

import { render, screen } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, args?: Record<string, unknown>) =>
    args ? `${key}:${JSON.stringify(args)}` : key,
}))

import { MultiTenantCapabilityProofs } from "./multi-tenant-capability-proofs"

describe("MultiTenantCapabilityProofs", () => {
  it("displays multi-tenant badge, verified TTL proofs, and drift refusal codes independently", () => {
    render(
      <MultiTenantCapabilityProofs
        deploymentMode="multi-tenant"
        proofs={[
          {
            path: "processReady",
            status: "verified",
            provider: "cognia-server",
            proofDigest: "sha256:111",
            remainingSeconds: 290,
          },
          {
            path: "personalExecution",
            status: "drifted",
            provider: "docker+runsc",
            proofDigest: "sha256:222",
            remainingSeconds: 0,
            refusalCode: "runsc_binary_missing",
          },
          {
            path: "assistance",
            status: "unconfigured",
            provider: "none",
            proofDigest: "",
            remainingSeconds: 0,
            refusalCode: "p4_sharing_disabled",
          },
        ]}
      />
    )

    expect(screen.getByText("modeMultiTenant")).toBeInTheDocument()
    expect(screen.getByText('statusVerified:{"seconds":290}')).toBeInTheDocument()
    expect(screen.getByText("statusDrifted")).toBeInTheDocument()
    expect(screen.getByText("runsc_binary_missing")).toBeInTheDocument()
    expect(screen.getByText("p4_sharing_disabled")).toBeInTheDocument()
  })
})
