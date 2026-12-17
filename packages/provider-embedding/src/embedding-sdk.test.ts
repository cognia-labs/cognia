import { embeddingSdkLoaders, getEmbeddingSdkLoader } from "./embedding-sdk"
import { OPENAI_COMPATIBLE_EMBEDDING_PROVIDERS } from "./local-embedding"

it.each(["openai", "voyage", ...OPENAI_COMPATIBLE_EMBEDDING_PROVIDERS])(
  "shares the OpenAI chunk for %s",
  (provider) => {
    expect(getEmbeddingSdkLoader(provider)).toBe(embeddingSdkLoaders.openai)
  }
)

it.each(["google", "cohere", "mistral", "amazon-bedrock"] as const)(
  "selects only the configured SDK for %s",
  (provider) => {
    expect(getEmbeddingSdkLoader(provider)).toBe(embeddingSdkLoaders[provider])
  }
)

it.each(["ollama", "transformersjs", "azure", "unknown", "constructor", "__proto__"])(
  "does not request a provider SDK for %s",
  (provider) => {
    expect(getEmbeddingSdkLoader(provider)).toBeUndefined()
  }
)
