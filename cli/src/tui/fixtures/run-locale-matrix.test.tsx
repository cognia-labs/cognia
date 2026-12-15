import React from "react"
import { render } from "@testing-library/react"
import { renderToString } from "ink"

import { useCliLocale } from "../i18n"
import {
  DEFAULT_PROBE_LOCALES,
  DEFAULT_PROBE_SIZES,
  emitLocaleMatrix,
  noop,
  renderLocaleMatrix,
} from "./run-locale-matrix"

jest.mock("ink", () => ({
  renderToString: jest.fn(),
}))

const renderToStringMock = jest.mocked(renderToString)

function LocaleEcho({ columns, rows }: { columns: number; rows: number }) {
  const locale = useCliLocale()
  return <span>{`${locale}:${columns}x${rows}`}</span>
}

describe("run-locale-matrix", () => {
  beforeEach(() => {
    renderToStringMock.mockReset()
    renderToStringMock.mockImplementation((element) => {
      const view = render(element)
      const text = view.container.textContent ?? ""
      view.unmount()
      return text
    })
  })

  it("exports noop and the default locale/size matrix constants", () => {
    expect(noop()).toBeUndefined()
    expect(DEFAULT_PROBE_LOCALES).toEqual(["en", "zh-CN"])
    expect(DEFAULT_PROBE_SIZES).toEqual([
      [80, 24],
      [120, 40],
    ])
  })

  it("renders every (locale, size) combination inside CliI18nProvider with matching columns", () => {
    const frames = renderLocaleMatrix(({ columns, rows }) => (
      <LocaleEcho columns={columns} rows={rows} />
    ))

    expect(frames).toEqual([
      { locale: "en", columns: 80, rows: 24, frame: "en:80x24" },
      { locale: "en", columns: 120, rows: 40, frame: "en:120x40" },
      { locale: "zh-CN", columns: 80, rows: 24, frame: "zh-CN:80x24" },
      { locale: "zh-CN", columns: 120, rows: 40, frame: "zh-CN:120x40" },
    ])
    expect(renderToStringMock.mock.calls.map(([, opts]) => opts)).toEqual([
      { columns: 80 },
      { columns: 120 },
      { columns: 80 },
      { columns: 120 },
    ])
  })

  it("emits serialized JSON frames via the supplied writer and defaults to process.stdout.write", () => {
    const chunks: string[] = []
    const frames = emitLocaleMatrix(
      ({ locale, columns, rows }) => <span>{`${locale}@${columns}/${rows}`}</span>,
      { locales: ["en"], sizes: [[80, 24]] },
      (chunk) => chunks.push(chunk)
    )
    expect(frames).toEqual([{ locale: "en", columns: 80, rows: 24, frame: "en@80/24" }])
    expect(JSON.parse(chunks.join(""))).toEqual(frames)

    const stdoutSpy = jest.spyOn(process.stdout, "write").mockReturnValue(true)
    try {
      emitLocaleMatrix(({ locale }) => <span>{locale}</span>, {
        locales: ["zh-CN"],
        sizes: [[120, 40]],
      })
      expect(stdoutSpy).toHaveBeenCalledWith(
        JSON.stringify([{ columns: 120, rows: 40, locale: "zh-CN", frame: "zh-CN" }])
      )
    } finally {
      stdoutSpy.mockRestore()
    }
  })
})
