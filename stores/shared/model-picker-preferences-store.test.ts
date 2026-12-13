import {
  RECENT_MODEL_LIMIT,
  modelChoiceKey,
  useModelPickerPreferencesStore,
} from "./model-picker-preferences-store"

describe("useModelPickerPreferencesStore", () => {
  beforeEach(() => {
    useModelPickerPreferencesStore.setState({ favoriteModels: [], recentModels: [] })
  })

  it("toggles a provider-scoped favorite model on and off", () => {
    const store = useModelPickerPreferencesStore.getState()
    expect(store.isFavorite("anthropic", "claude-sonnet-4-6")).toBe(false)

    store.toggleFavorite("anthropic", "claude-sonnet-4-6")
    expect(useModelPickerPreferencesStore.getState().favoriteModels).toEqual([
      modelChoiceKey("anthropic", "claude-sonnet-4-6"),
    ])
    expect(
      useModelPickerPreferencesStore.getState().isFavorite("anthropic", "claude-sonnet-4-6")
    ).toBe(true)
    expect(
      useModelPickerPreferencesStore.getState().isFavorite("openai", "claude-sonnet-4-6")
    ).toBe(false)

    store.toggleFavorite("anthropic", "claude-sonnet-4-6")
    expect(useModelPickerPreferencesStore.getState().favoriteModels).toEqual([])
  })

  it("deduplicates recently used models, promotes repeats to the front, and caps length", () => {
    const { recordRecent } = useModelPickerPreferencesStore.getState()
    for (let i = 0; i < RECENT_MODEL_LIMIT + 3; i += 1) {
      recordRecent("openai", `model-${i}`)
    }
    const list = useModelPickerPreferencesStore.getState().recentModels
    expect(list).toHaveLength(RECENT_MODEL_LIMIT)
    expect(list[0]).toBe("openai:model-10")

    recordRecent("openai", "model-5")
    const updated = useModelPickerPreferencesStore.getState().recentModels
    expect(updated).toHaveLength(RECENT_MODEL_LIMIT)
    expect(updated[0]).toBe("openai:model-5")
    expect(updated.filter((k) => k === "openai:model-5")).toHaveLength(1)
  })
})
