/**
 * @jest-environment jsdom
 *
 * Tests for the Twin settings tab: distillation (the worker switch, the
 * distill LLM, the always-redacted names) and the pointer to the retrieval
 * settings, where the embedding model and vector store every twin uses live.
 */

import "fake-indexeddb/auto"
import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

let mockRuntimeSettings: unknown

// ── Module mocks ──────────────────────────────────────────────────────────────

jest.mock("@/lib/utils", () => ({
  ...jest.requireActual("@/lib/utils"),
  isTauri: jest.fn(),
}))

// usePlatform is the M4.1 replacement for the inline isTauri() UI gate in
// twin-settings-tab.tsx. We mirror the isTauri mock value so existing test
// cases keep working.
jest.mock("@/hooks/use-platform", () => ({
  usePlatform: jest.fn(),
}))

jest.mock("sonner", () => ({
  toast: {
    success: jest.fn(),
    error: jest.fn(),
  },
}))

// Bridge the Radix Select into a native <select> for accessibility testing.
// The mock bubbles aria-label + data-testid up from SelectTrigger so existing
// `screen.getByLabelText("Backend")` queries keep working.
jest.mock("@/components/ui/select", () => {
  const React = jest.requireActual("react") as typeof import("react")
  type Harvest = {
    ariaLabel?: string
    testId?: string
    options: Array<{ value: string; label: React.ReactNode }>
  }
  const collect = (node: React.ReactNode, sink: Harvest): void => {
    React.Children.forEach(node, (child) => {
      if (!React.isValidElement(child)) return
      const props = child.props as {
        children?: React.ReactNode
        value?: string
        "aria-label"?: string
        "data-testid"?: string
      }
      const kind = (child.type as React.ComponentType & { displayName?: string }).displayName
      if (kind === "SelectTriggerStub") {
        if (props["aria-label"]) sink.ariaLabel = props["aria-label"]
        if (props["data-testid"]) sink.testId = props["data-testid"]
      }
      if (kind === "SelectItemStub") {
        sink.options.push({
          value: props.value ?? "",
          label: props.children ?? "",
        })
        return
      }
      collect(props.children, sink)
    })
  }
  const Trigger = ({ children }: { children: React.ReactNode }) => <>{children}</>
  ;(Trigger as React.FC & { displayName?: string }).displayName = "SelectTriggerStub"
  const Item = ({ children }: { value: string; children: React.ReactNode }) => <>{children}</>
  ;(Item as React.FC & { displayName?: string }).displayName = "SelectItemStub"
  const Select = ({
    value,
    onValueChange,
    disabled,
    children,
  }: {
    value: string
    onValueChange: (v: string) => void
    disabled?: boolean
    children: React.ReactNode
  }) => {
    const harvest: Harvest = { options: [] }
    collect(children, harvest)
    return (
      <select
        aria-label={harvest.ariaLabel}
        data-testid={harvest.testId}
        value={value}
        disabled={disabled}
        onChange={(e) => onValueChange(e.target.value)}
      >
        {harvest.options.map((o, i) => (
          <option key={`${o.value}-${i}`} value={o.value}>
            {typeof o.label === "string" ? o.label : String(o.value)}
          </option>
        ))}
      </select>
    )
  }
  return {
    Select,
    SelectTrigger: Trigger,
    SelectContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    SelectValue: () => null,
    SelectItem: Item,
  }
})

// The component uses dexie-react-hooks. In jsdom we need fake-indexeddb +
// the real Dexie schema but we mock the twin-runtime-settings module so we
// don't need a fully seeded DB for these tests.
jest.mock("@/lib/db/twin-runtime-settings", () => ({
  observeTwinRuntimeSettings: jest.fn(),
  saveTwinRuntimeSettings: jest.fn().mockResolvedValue(undefined),
  getTwinRuntimeSettings: jest.fn(),
}))

// Dexie live-query hooks used in the outer TwinSettingsTab; stub them out so
// we can render the RuntimeConfigCard in isolation without wiring real Dexie.
jest.mock("dexie-react-hooks", () => ({
  useLiveQuery: jest.fn((fn: () => unknown, _deps: unknown[], defaultVal: unknown) => {
    // Return defaultVal synchronously — all tests only care about RuntimeConfigCard.
    void fn
    if (defaultVal && typeof defaultVal === "object" && "workerEnabled" in defaultVal) {
      return mockRuntimeSettings ?? defaultVal
    }
    return defaultVal
  }),
}))

// ── Import after mocks ────────────────────────────────────────────────────────

import { isTauri } from "@/lib/utils"
import { usePlatform } from "@/hooks/use-platform"
import { toast } from "sonner"
import { saveTwinRuntimeSettings, observeTwinRuntimeSettings } from "@/lib/db/twin-runtime-settings"
import { DEFAULT_TWIN_RUNTIME_SETTINGS } from "@cognia/plugin-contract/types/twin/index"
import { TwinSettingsTab } from "./twin-settings-tab"
import {
  registerMockExtension,
  clearAllMockExtensions,
} from "@/components/plugins/test-utils/register-mock-extension"

// ── Helpers ───────────────────────────────────────────────────────────────────

const mockedIsTauri = isTauri as jest.Mock
const mockedUsePlatform = usePlatform as jest.Mock
const mockedToast = toast as unknown as { success: jest.Mock; error: jest.Mock }
const mockedSave = saveTwinRuntimeSettings as jest.Mock
const mockedObserve = observeTwinRuntimeSettings as jest.Mock

function renderTab() {
  mockedObserve.mockResolvedValue(DEFAULT_TWIN_RUNTIME_SETTINGS)
  return render(<TwinSettingsTab twinId="twin_test" />)
}

const saveButton = () => screen.getByRole("button", { name: /save runtime settings/i })
const distillFieldset = () => screen.getByText("Distill LLM").closest("fieldset") as HTMLElement

beforeEach(() => {
  jest.clearAllMocks()
  mockRuntimeSettings = DEFAULT_TWIN_RUNTIME_SETTINGS
  mockedSave.mockResolvedValue(undefined)
  mockedIsTauri.mockReturnValue(false)
  mockedUsePlatform.mockReturnValue("tauri")
})

afterEach(() => {
  clearAllMockExtensions()
})

describe("TwinSettingsTab — retrieval lives on the retrieval page", () => {
  it("shows no embedding, vector store, rerank or expansion controls", () => {
    renderTab()
    expect(screen.queryByText("Embedding")).toBeNull()
    expect(screen.queryByText("Vector store")).toBeNull()
    expect(screen.queryByLabelText("Backend")).toBeNull()
    expect(screen.queryByLabelText(/rerank/i)).toBeNull()
    expect(screen.queryByLabelText(/query expansion/i)).toBeNull()
    expect(screen.queryByTestId("twin-embedding-card")).toBeNull()
  })

  it("points to the retrieval settings", () => {
    renderTab()
    expect(screen.getByTestId("twin-settings-retrieval-note")).toHaveTextContent(
      "set on the Retrieval page"
    )
    expect(screen.getByRole("link", { name: "Open Retrieval settings" })).toHaveAttribute(
      "href",
      "/settings?section=retrieval"
    )
  })
})

describe("TwinSettingsTab — distillation", () => {
  it("persists the worker switch, which gates distillation only", async () => {
    mockRuntimeSettings = {
      ...DEFAULT_TWIN_RUNTIME_SETTINGS,
      llm: { ...DEFAULT_TWIN_RUNTIME_SETTINGS.llm, apiKey: "sk-distill" },
    }
    const user = userEvent.setup()
    renderTab()

    await user.click(screen.getByLabelText(/distill style and playbooks/i))
    await user.click(saveButton())

    await waitFor(() =>
      expect(mockedSave).toHaveBeenCalledWith(expect.objectContaining({ workerEnabled: true }))
    )
  })

  it("keeps the switch off in the browser and says ingest still runs there", () => {
    mockedUsePlatform.mockReturnValue("web")
    renderTab()
    expect(screen.getByLabelText(/distill style and playbooks/i)).toBeDisabled()
    expect(screen.getByText(/sources are still indexed in the browser/i)).toBeInTheDocument()
  })

  it("does not save distillation turned on without the distill LLM key", () => {
    mockRuntimeSettings = {
      ...DEFAULT_TWIN_RUNTIME_SETTINGS,
      workerEnabled: true,
      llm: { ...DEFAULT_TWIN_RUNTIME_SETTINGS.llm, apiKey: "" },
    }
    renderTab()
    expect(screen.getByText(/add the distill LLM API key/i)).toBeInTheDocument()
    expect(saveButton()).toBeDisabled()
  })

  it("persists extraNameHints parsed from the always-redact names textarea", async () => {
    const user = userEvent.setup()
    renderTab()

    await user.type(screen.getByTestId("twin-settings-extra-name-hints"), "Alice, 张伟")
    await user.click(saveButton())

    await waitFor(() =>
      expect(mockedSave).toHaveBeenCalledWith(
        expect.objectContaining({ extraNameHints: ["Alice", "张伟"] })
      )
    )
  })

  it("persists the chosen distill LLM provider on save", async () => {
    const user = userEvent.setup()
    renderTab()

    const provider = within(distillFieldset()).getByLabelText("Provider") as HTMLSelectElement
    expect(Array.from(provider.options).map((o) => o.value)).toEqual([
      "anthropic",
      "openai",
      "google",
      "mistral",
      "cohere",
    ])
    await user.selectOptions(provider, "openai")
    await user.click(saveButton())

    await waitFor(() =>
      expect(mockedSave).toHaveBeenCalledWith(
        expect.objectContaining({ llm: expect.objectContaining({ provider: "openai" }) })
      )
    )
  })

  it("surfaces save failures instead of reporting a false success", async () => {
    mockedSave.mockRejectedValue(new Error("keyring locked"))
    const user = userEvent.setup()
    renderTab()

    await user.click(saveButton())

    await waitFor(() =>
      expect(mockedToast.error).toHaveBeenCalledWith(expect.stringContaining("keyring locked"))
    )
    expect(screen.queryByText(/^saved /i)).not.toBeInTheDocument()
  })
})

describe("TwinSettingsTab — plugin slot", () => {
  it("mounts the twin.settings.cards plugin slot at the foot of the column", () => {
    registerMockExtension("twin.settings.cards", () => (
      <span data-testid="settings-plugin">settings plugin</span>
    ))
    renderTab()
    expect(screen.getByTestId("settings-plugin")).toBeInTheDocument()
  })
})

it("lets the distill fieldset shrink within its grid track", async () => {
  render(<TwinSettingsTab twinId="twin_layout" />)
  const groups = await screen.findAllByRole("group")
  const fieldsets = groups.filter((group) => group.tagName === "FIELDSET")
  expect(fieldsets.length).toBeGreaterThanOrEqual(1)
  for (const fieldset of fieldsets) expect(fieldset).toHaveClass("min-w-0")
})
