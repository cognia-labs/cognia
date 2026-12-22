import { fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"

import enTeamFiles from "@/i18n/messages/en/teamFiles.json"
import type { ServerRead } from "@/hooks/team-files/use-server-read"

import { ServerList } from "./server-list"

const reload = jest.fn()

function show(read: Partial<ServerRead<string[]>>, signedOut = false) {
  render(
    <NextIntlClientProvider locale="en" timeZone="UTC" messages={{ teamFiles: enTeamFiles }}>
      <ServerList
        read={{
          value: undefined,
          loadedAt: undefined,
          pending: false,
          settled: true,
          error: undefined,
          reload,
          ...read,
        }}
        testId="list"
        emptyText="Nothing"
        signedOut={signedOut}
        codeText={(code) => `text:${code}`}
      >
        {(items) => <p data-testid="rows">{items.join(",")}</p>}
      </ServerList>
    </NextIntlClientProvider>
  )
}

describe("ServerList", () => {
  it("tells loading, empty and filled apart", () => {
    show({ pending: true })
    expect(screen.getByTestId("list-loading")).toBeInTheDocument()
    show({ value: [] })
    expect(screen.getByTestId("list-empty")).toHaveTextContent("Nothing")
    show({ value: ["a", "b"] })
    expect(screen.getByTestId("rows")).toHaveTextContent("a,b")
  })

  it("keeps the rows of an earlier read beside the failure, with Retry", () => {
    show({ value: ["a"], loadedAt: 0, error: "gone" })
    expect(screen.getByTestId("list-stale")).toHaveTextContent("text:gone")
    expect(screen.getByTestId("rows")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("list-retry"))
    expect(reload).toHaveBeenCalled()
  })

  it("offers no Retry to somebody who is signed out", () => {
    show({}, true)
    expect(screen.getByTestId("list-error")).toHaveTextContent("text:team_files_signed_out")
    expect(screen.queryByTestId("list-retry")).toBeNull()
  })
})
