import { isOpenAICompatibleEmbeddingProvider } from "./local-embedding"

// Resolve only code here. Keeping the imports outside embedding.ts lets a
// lazy compiler build the selected SDK and the shared embedding code together.
export const embeddingSdkLoaders = {
  openai: () => import("@ai-sdk/openai"),
  google: () => import("@ai-sdk/google"),
  cohere: () => import("@ai-sdk/cohere"),
  mistral: () => import("@ai-sdk/mistral"),
  "amazon-bedrock": () => import("@ai-sdk/amazon-bedrock"),
}

export function getEmbeddingSdkLoader(provider: string) {
  if (provider === "voyage" || isOpenAICompatibleEmbeddingProvider(provider)) {
    return embeddingSdkLoaders.openai
  }
  if (Object.hasOwn(embeddingSdkLoaders, provider)) {
    return embeddingSdkLoaders[provider as keyof typeof embeddingSdkLoaders]
  }
}
