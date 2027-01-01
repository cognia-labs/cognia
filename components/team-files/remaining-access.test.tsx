import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"

import type { ServerRead } from "@/hooks/team-files/use-server-read"
import enTeamFiles from "@/i18n/messages/en/teamFiles.json"
import type { TeamFileAccessSource, TeamFilePersonAccess } from "@/types/team-files"

import { RemainingAccess } from "./remaining-access"

function show(read: Partial<ServerRead<TeamFilePersonAccess>>) {
  return render(
    <NextIntlClientProvider locale="en" timeZone="UTC" messages={{ teamFiles: enTeamFiles }}>
      <RemainingAccess
        person="Bob"
        resourceId="fle_plan"
        read={{
          value: undefined,
          loadedAt: undefined,
          pending: false,
          settled: true,
          error: undefined,
          reload: jest.fn(),
          ...read,
        }}
      />
    </NextIntlClientProvider>
  )
}

const answer = (sources: TeamFileAccessSource[]): TeamFilePersonAccess => ({
  userId: "usr_bob",
  access: sources[0]?.access ?? "none",
  sources,
})

describe("RemainingAccess", () => {
  it("names every source that is left, strongest first, with what it gives and until when", () => {
    show({
      value: answer([
        { via: "workspace", role: "maintainer", access: "manage" },
        {
          via: "grant",
          grantId: "g_folder",
          resourceKind: "folder",
          resourceId: "fdr_docs",
          path: "Docs/2027",
          access: "write",
          expiresAt: Date.UTC(2027, 2, 4),
        },
        {
          via: "grant",
          grantId: "g_file",
          resourceKind: "entry",
          resourceId: "fle_plan",
          path: "Docs/2027/plan.md",
          access: "read",
        },
      ]),
    })
    expect(screen.getByText("Bob can still manage this:")).toBeInTheDocument()
    const rows = screen.getAllByRole("listitem").map((row) => row.textContent)
    expect(rows).toHaveLength(3)
    expect(rows[0]).toBe("Their role in the workspace: MaintainerManage")
    expect(rows[1]).toMatch(/^Given on the folder “Docs\/2027”Writeuntil .*2027/)
    expect(rows[2]).toBe("Given to them directly" + "Read")
  })

  it("says nothing is left only when the server said so", () => {
    show({ value: answer([]) })
    expect(screen.getByRole("status")).toHaveTextContent("Bob can no longer open this.")
  })

  it("is not an answer while it is being asked, or when it could not be", async () => {
    const reload = jest.fn()
    const view = show({ pending: true, settled: false })
    expect(screen.getByRole("status")).toHaveAttribute("aria-busy", "true")
    expect(screen.getByRole("status")).toHaveTextContent("Checking what Bob can still open…")
    view.unmount()
    show({ error: "team_files_unavailable", reload })
    expect(screen.getByRole("status")).toHaveTextContent(/could not be checked/)
    await userEvent.setup().click(screen.getByTestId("team-access-remaining-retry"))
    expect(reload).toHaveBeenCalled()
  })
})
